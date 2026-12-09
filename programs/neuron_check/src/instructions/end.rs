//! The check's last step: compare what the wallet holds now with what `begin` wrote down,
//! and refuse the whole transaction if a rule is broken.
//!
//! - The wallet is still an ordinary wallet, and each of its token accounts is still its
//!   own, with nobody new allowed to spend from it or close it.
//! - No address the transaction could pay looks like a saved contact without being one.
//! - What left stays inside this period's limits: SOL against the SOL limit, each token
//!   against its own. A token with no limit can't leave at all. SOL means the wallet's own
//!   and what its token accounts hold (their deposits, and wrapped SOL), counting only the
//!   accounts that nobody but the wallet could close, when the check began and now.
//! - Tokens or wrapped SOL moved into one of the wallet's accounts that a delegate could
//!   take from count as leaving too, up to what the delegate may take.
//!
//! An error here undoes every instruction before it, so nothing leaves.

use anchor_lang::{prelude::*, solana_program::system_program, Discriminator};

use crate::{
    constants::{INSTRUCTIONS_SYSVAR, NATIVE_MINT, NATIVE_MINT_2022, RULES_SEED},
    error::CheckError,
    events::Checked,
    marks::{compare, Likeness},
    state::WalletRules,
    token,
    txn::Txn,
};

#[derive(Accounts)]
pub struct End<'info> {
    /// The wallet being checked. It signed `begin`.
    /// CHECK: `rules` names it.
    pub wallet: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [RULES_SEED, wallet.key().as_ref()],
        bump = rules.bump,
        has_one = wallet
    )]
    pub rules: Account<'info, WalletRules>,

    /// The transaction's own instructions.
    /// CHECK: the address is fixed.
    #[account(address = INSTRUCTIONS_SYSVAR)]
    pub instructions: UncheckedAccount<'info>,
    // Then the same accounts `begin` was shown.
}

pub fn handler(ctx: Context<End>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let wallet = ctx.accounts.wallet.key();
    let rules_key = ctx.accounts.rules.key();
    require!(ctx.accounts.rules.open, CheckError::NotBegun);
    let shown = ctx.remaining_accounts;

    // Handing the wallet to a program, or giving it data, takes its SOL out of the owner's reach.
    require!(
        ctx.accounts.wallet.owner == &system_program::ID && ctx.accounts.wallet.data_is_empty(),
        CheckError::ControlHandedOver
    );

    {
        let data = ctx.accounts.instructions.try_borrow_data()?;
        let txn = Txn::new(&data).ok_or(ProgramError::InvalidAccountData)?;
        let me = txn.current();
        let here = txn
            .instruction(me)
            .ok_or(ProgramError::InvalidAccountData)?;
        require!(
            here.calls(&crate::ID)
                && here
                    .data
                    .starts_with(crate::instruction::End::DISCRIMINATOR),
            CheckError::NotTopLevel
        );
        require!(me + 1 == txn.count(), CheckError::NotLast);

        // `begin` made sure nothing of this program sits between it and here.
        let begin = (0..me)
            .find(|i| txn.instruction(*i).is_some_and(|ix| ix.calls(&crate::ID)))
            .ok_or(CheckError::NotBegun)?;

        let contacts = &ctx.accounts.rules.contacts;
        let mut seen = vec![false; shown.len()];
        for i in begin + 1..me {
            let ix = txn.instruction(i).ok_or(ProgramError::InvalidAccountData)?;
            for key in ix.writable() {
                if key == wallet.as_ref() || key == rules_key.as_ref() {
                    continue;
                }
                let at = shown
                    .iter()
                    .position(|a| a.key.as_ref() == key)
                    .ok_or(CheckError::AccountNotListed)?;
                if seen[at] {
                    continue;
                }
                seen[at] = true;
                if contacts.is_empty() {
                    continue;
                }
                // An address that can be paid: the account itself, or the wallet behind a
                // token account.
                let account = &shown[at];
                require!(
                    compare(contacts, account.key) != Likeness::Lookalike,
                    CheckError::LookalikeContact
                );
                let data = account.try_borrow_data()?;
                if let Some(token) = token::read(account.owner, &data) {
                    require!(
                        token.owner == wallet
                            || compare(contacts, &token.owner) != Likeness::Lookalike,
                        CheckError::LookalikeContact
                    );
                }
            }
        }
    }

    // What left each of the wallet's token accounts, added up by token, and the SOL the
    // wallet and those accounts still hold.
    let mut left: Vec<(Pubkey, i128)> = Vec::new();
    let mut lamports = ctx.accounts.wallet.lamports();
    // Wrapped SOL moved within a delegate's reach.
    let mut sol_reached = 0u64;
    for before in ctx.accounts.rules.watched.iter() {
        let account = shown
            .iter()
            .find(|a| *a.key == before.account)
            .ok_or(CheckError::AccountNotListed)?;
        let wrapped = before.mint == NATIVE_MINT || before.mint == NATIVE_MINT_2022;
        // What a delegate other than the wallet could take from the account when the check
        // began. It can only shrink (`DelegateAdded`), so any growth comes from more tokens
        // put in the account, which a delegate could then take with no signature from the
        // wallet: that growth counts as leaving.
        let reach_before = if before.delegate == wallet {
            0
        } else {
            before.amount.min(before.delegated)
        };
        let data = account.try_borrow_data()?;
        let (after, reach_after) = match token::read(account.owner, &data) {
            Some(token) if token.mint == before.mint => {
                require!(token.owner == wallet, CheckError::ControlHandedOver);
                if let Some(delegate) = token.delegate {
                    require!(
                        delegate == before.delegate && token.delegated_amount <= before.delegated,
                        CheckError::DelegateAdded
                    );
                }
                if let Some(closer) = token.close_authority {
                    require!(
                        closer == before.close_authority,
                        CheckError::ControlHandedOver
                    );
                }
                // Counted only if the wallet alone could close it at `begin` too, so SOL
                // can't count as the wallet's on one side and not the other.
                let closer_before = if before.close_authority == Pubkey::default() {
                    wallet
                } else {
                    before.close_authority
                };
                let counted = closer_before == wallet && token.closer() == wallet;
                if counted {
                    lamports = lamports
                        .checked_add(account.lamports())
                        .ok_or(CheckError::Overflow)?;
                }
                let balance = token.balance(account.lamports());
                let reach = match token.delegate {
                    Some(delegate) if delegate != wallet => balance.min(token.delegated_amount),
                    _ => 0,
                };
                // Wrapped SOL in an account whose SOL isn't counted has left already.
                if wrapped && counted {
                    sol_reached = sol_reached
                        .checked_add(reach.saturating_sub(reach_before))
                        .ok_or(CheckError::Overflow)?;
                }
                (balance, reach)
            }
            // Closed, or made into something else: what it held is gone, its SOL too unless
            // that went back to the wallet.
            _ => (0, 0),
        };
        // Wrapped SOL is counted as SOL, above.
        if wrapped {
            continue;
        }
        let change = before.amount as i128 - after as i128
            + reach_after.saturating_sub(reach_before) as i128;
        match left.iter_mut().find(|(mint, _)| *mint == before.mint) {
            Some(entry) => entry.1 += change,
            None => left.push((before.mint, change)),
        }
    }

    let rules = &mut ctx.accounts.rules;
    rules.roll_period(now);

    let sol_out = rules
        .lamports_before
        .saturating_sub(lamports)
        .checked_add(sol_reached)
        .ok_or(CheckError::Overflow)?;
    let sol_spent = rules
        .sol_spent
        .checked_add(sol_out)
        .ok_or(CheckError::Overflow)?;
    require!(sol_spent <= rules.sol_limit, CheckError::OverLimit);
    rules.sol_spent = sol_spent;

    let mut tokens_out = 0u8;
    for (mint, change) in left {
        if change <= 0 {
            continue;
        }
        let amount = u64::try_from(change).map_err(|_| CheckError::Overflow)?;
        let token = rules
            .tokens
            .iter_mut()
            .find(|t| t.mint == mint)
            .ok_or(CheckError::NoLimitForToken)?;
        let spent = token
            .spent
            .checked_add(amount)
            .ok_or(CheckError::Overflow)?;
        require!(spent <= token.limit, CheckError::OverLimit);
        token.spent = spent;
        tokens_out += 1;
    }

    let watched = rules.watched.len() as u8;
    rules.open = false;
    rules.watched.clear();
    rules.passed = rules.passed.saturating_add(1);

    emit!(Checked {
        wallet,
        sol_out,
        sol_spent,
        watched,
        tokens_out,
    });
    Ok(())
}
