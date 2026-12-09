use anchor_lang::prelude::*;

use crate::{constants::MAX_PAYEES, error::NeuronError, lookalike::MARK_LEN};

/// The rules an owner sets for an assistant. Shown to users as:
/// "Spend up to $20 a week" / "Ask me before anything over $10" / "Only buy from these stores".
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct AllowanceRules {
    /// Max the assistant may spend on its own per period, in mint base units.
    pub period_limit: u64,
    /// Period length in seconds (604_800 = one week).
    pub period_seconds: i64,
    /// Single payments above this need the owner's approval (a spend request).
    pub approval_threshold: u64,
    /// When true, the assistant may only pay wallets on the allowlist.
    pub restrict_payees: bool,
}

impl AllowanceRules {
    pub fn validate(&self) -> Result<()> {
        require!(self.period_seconds > 0, NeuronError::InvalidPeriod);
        Ok(())
    }
}

/// One allowance per (owner, assistant). Holds the rules and owns the USDC vault.
#[account]
#[derive(InitSpace)]
pub struct Allowance {
    pub owner: Pubkey,
    /// Session key the assistant signs with. Rotating it revokes the old key instantly.
    pub agent: Pubkey,
    /// Stable assistant id (e.g. sha256 of the runtime's agent id). PDA seed, so it
    /// survives session-key rotation.
    pub agent_id: [u8; 32],
    pub mint: Pubkey,
    /// Associated token account of this PDA for `mint`.
    pub vault: Pubkey,
    pub period_limit: u64,
    pub period_seconds: i64,
    pub period_start: i64,
    /// Autonomous spend so far this period. Owner-approved requests don't count.
    pub spent_in_period: u64,
    pub approval_threshold: u64,
    pub restrict_payees: bool,
    /// The Pause button. Blocks all assistant actions; the owner can still act.
    pub paused: bool,
    /// Monotonic id for the next spend request.
    pub request_count: u64,
    pub pending_requests: u32,
    /// Number of allowlist entries; must be zero to close.
    pub payee_count: u32,
    pub bump: u8,
    /// The judge this allowance asks about payments outside its rules: a model account of
    /// the `neuron_llm` program. The default key means no judge.
    pub judge: Pubkey,
    /// Categories the assistant may ask the judge about: bit `i` is the judge's category `i`.
    pub judge_categories: u16,
    /// A mark for each payee on the list, for catching addresses made to look like one.
    #[max_len(MAX_PAYEES)]
    pub payee_marks: Vec<[u8; MARK_LEN]>,
}

impl Allowance {
    pub fn has_judge(&self) -> bool {
        self.judge != Pubkey::default()
    }

    /// Apply new rules. If the period length changes, the current period is first
    /// closed out under the old length, then a new period starts now and carries
    /// over what was already spent, so changing "per month" to "per week" can't
    /// erase spending made this period.
    pub fn apply_rules(&mut self, rules: &AllowanceRules, now: i64) {
        if rules.period_seconds != self.period_seconds {
            self.roll_period(now);
            self.period_start = now;
        }
        self.period_limit = rules.period_limit;
        self.period_seconds = rules.period_seconds;
        self.approval_threshold = rules.approval_threshold;
        self.restrict_payees = rules.restrict_payees;
    }

    /// Start a fresh period if the current one has ended. Periods stay aligned to
    /// the original start, so a weekly allowance always resets on the same weekday.
    pub fn roll_period(&mut self, now: i64) {
        if self.period_seconds <= 0 || now < self.period_start {
            return;
        }
        let elapsed = now - self.period_start;
        if elapsed >= self.period_seconds {
            let periods = elapsed / self.period_seconds;
            self.period_start = self
                .period_start
                .saturating_add(periods.saturating_mul(self.period_seconds));
            self.spent_in_period = 0;
        }
    }

    pub fn remaining(&self) -> u64 {
        self.period_limit.saturating_sub(self.spent_in_period)
    }
}

/// Presence of this PDA means `payee` is on the allowance's allowlist.
#[account]
#[derive(InitSpace)]
pub struct PayeeEntry {
    pub allowance: Pubkey,
    /// Wallet (token account owner) allowed to receive payments.
    pub payee: Pubkey,
    pub bump: u8,
}

/// A payment outside the rules, waiting for the owner ("Found a $274 flight. Book it?").
#[account]
#[derive(InitSpace)]
pub struct SpendRequest {
    pub allowance: Pubkey,
    pub id: u64,
    /// Token account that receives the funds if approved.
    pub destination: Pubkey,
    /// Owner of `destination` when the request was made: what the owner reviews.
    /// Approval fails if the account's owner has changed since.
    pub destination_owner: Pubkey,
    /// Session key that made the request. Approval fails if it has been rotated out.
    pub agent: Pubkey,
    pub amount: u64,
    pub memo: [u8; 32],
    /// Who paid rent for this account; refunded on approve or cancel.
    pub payer: Pubkey,
    pub created_at: i64,
    pub bump: u8,
    pub status: RequestStatus,
    /// What the judge said, for a request that went to it.
    pub verdict: JudgeVerdict,
    /// Why a payment the judge approved is waiting for the owner anyway.
    pub held: Held,
    /// The judge's session for this request and the judge that was asked (the default key
    /// for a request that never went to one). The session account is closed when the
    /// request is settled; its transactions stay on chain as the record of the decision.
    pub session: Pubkey,
    pub judge: Pubkey,
    /// What the judge was told: the ask-first amount the payment was compared with, whether
    /// the payee was on the list, the category, and how many pieces the prompt had.
    pub threshold: u64,
    pub payee_known: bool,
    pub category: u8,
    pub prompt_len: u8,
    /// SHA-256 of the prompt the judge was started on. The session must still hold it when
    /// the answer is read.
    pub prompt_fingerprint: [u8; 32],
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestStatus {
    /// The owner approves or cancels it.
    Waiting,
    /// The judge hasn't answered yet.
    Judging,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum JudgeVerdict {
    /// The request never went to a judge, or the judge hasn't answered.
    None,
    Approve,
    Ask,
    Block,
}

/// Why an approved payment went to the owner instead of being paid.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Held {
    None,
    Paused,
    /// It would take the assistant past this period's limit.
    OverLimit,
    /// Payees are restricted and this one isn't on the list.
    PayeeNotListed,
    /// The ask-first amount, the judge, the payee list or the judge's categories changed
    /// after the judge was asked, or a payee listed since then looks like the destination.
    RulesChanged,
    /// The assistant's key was replaced after it asked.
    AgentReplaced,
    /// The destination token account changed owner after the request was made.
    DestinationChanged,
}

/// How a request that went to the judge ended.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Paid,
    /// Waiting for the owner.
    Waiting,
    Refused,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowance(period_start: i64, period_seconds: i64, spent: u64) -> Allowance {
        Allowance {
            owner: Pubkey::default(),
            agent: Pubkey::default(),
            agent_id: [0; 32],
            mint: Pubkey::default(),
            vault: Pubkey::default(),
            period_limit: 100,
            period_seconds,
            period_start,
            spent_in_period: spent,
            approval_threshold: 50,
            restrict_payees: false,
            paused: false,
            request_count: 0,
            pending_requests: 0,
            payee_count: 0,
            bump: 0,
            judge: Pubkey::default(),
            judge_categories: 0,
            payee_marks: Vec::new(),
        }
    }

    #[test]
    fn same_period_keeps_spend() {
        let mut a = allowance(1_000, 604_800, 40);
        a.roll_period(1_000 + 604_799);
        assert_eq!(a.spent_in_period, 40);
        assert_eq!(a.period_start, 1_000);
        assert_eq!(a.remaining(), 60);
    }

    #[test]
    fn next_period_resets_spend() {
        let mut a = allowance(1_000, 604_800, 40);
        a.roll_period(1_000 + 604_800);
        assert_eq!(a.spent_in_period, 0);
        assert_eq!(a.period_start, 1_000 + 604_800);
    }

    #[test]
    fn skipped_periods_stay_aligned() {
        let mut a = allowance(1_000, 100, 90);
        a.roll_period(1_000 + 350);
        assert_eq!(a.spent_in_period, 0);
        assert_eq!(a.period_start, 1_300);
    }

    #[test]
    fn clock_before_start_is_ignored() {
        let mut a = allowance(1_000, 100, 90);
        a.roll_period(500);
        assert_eq!(a.spent_in_period, 90);
        assert_eq!(a.period_start, 1_000);
    }

    #[test]
    fn shortening_the_period_keeps_what_was_spent() {
        let day = 86_400;
        let mut a = allowance(0, 30 * day, 80);
        let weekly = AllowanceRules {
            period_limit: 20,
            period_seconds: 7 * day,
            approval_threshold: 20,
            restrict_payees: false,
        };
        a.apply_rules(&weekly, 26 * day);
        assert_eq!(a.period_start, 26 * day, "new period starts at the change");
        assert_eq!(a.spent_in_period, 80, "spend this period still counts");
        assert_eq!(a.remaining(), 0);
        // Not erased by the next spend's roll_period either.
        a.roll_period(27 * day);
        assert_eq!(a.spent_in_period, 80);
        // A full new week later it resets.
        a.roll_period(33 * day);
        assert_eq!(a.spent_in_period, 0);
    }

    #[test]
    fn same_period_length_keeps_period_start() {
        let mut a = allowance(1_000, 604_800, 40);
        let rules = AllowanceRules {
            period_limit: 500,
            period_seconds: 604_800,
            approval_threshold: 100,
            restrict_payees: true,
        };
        a.apply_rules(&rules, 5_000);
        assert_eq!(a.period_start, 1_000);
        assert_eq!(a.spent_in_period, 40);
        assert_eq!(a.period_limit, 500);
    }

    #[test]
    fn rejects_zero_period() {
        let rules = AllowanceRules {
            period_limit: 1,
            period_seconds: 0,
            approval_threshold: 1,
            restrict_payees: false,
        };
        assert!(rules.validate().is_err());
    }
}
