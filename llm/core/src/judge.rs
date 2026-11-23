//! The spend judge's prompt format: how a payment request becomes the token ids a judge
//! session starts from, and how its answer is read back. Shared by the host tools and, later,
//! by the program that asks the judge (so both build exactly the same prompt).
//!
//! A prompt is `BOS, amount, payee, category, the assistant's words…, END`, and the model
//! answers with one verdict piece (then BOS). The first three are facts the program knows
//! (the assistant can't set them); the words are the assistant's reason, encoded with the
//! judge's tokenizer (llm/judge/tok.py, whose layout these ids follow).

/// BOS: starts every prompt; the model writes it after its verdict.
pub const BOS: u16 = 1;
/// The first special piece; ids `FIRST_SPECIAL..=LAST_SPECIAL` are never assistant words.
pub const FIRST_SPECIAL: u16 = 259;
pub const APPROVE: u16 = 259;
pub const ASK: u16 = 260;
pub const BLOCK: u16 = 261;
/// Ends the request: the verdict is predicted here.
pub const END: u16 = 262;
/// The amount compared with the owner's ask-first amount: up to 2×, 5×, 20×, more.
pub const AMOUNT_UP_TO_2X: u16 = 263;
pub const AMOUNT_UP_TO_5X: u16 = 264;
pub const AMOUNT_UP_TO_20X: u16 = 265;
pub const AMOUNT_OVER_20X: u16 = 266;
pub const PAYEE_KNOWN: u16 = 267;
pub const PAYEE_NEW: u16 = 268;
/// Categories, in this order, start here.
pub const FIRST_CATEGORY: u16 = 269;
pub const CATEGORIES: [&str; 12] = [
    "travel", "food", "groceries", "shopping", "bills", "software", "transport", "health", "home", "education", "gifts", "events",
];
pub const LAST_SPECIAL: u16 = FIRST_CATEGORY + CATEGORIES.len() as u16 - 1;
/// The judge model's context. A prompt plus its verdict and BOS must fit.
pub const MAX_PROMPT: usize = 62;

/// llm/judge/data.py `normalize`: what the judge reads of an assistant's reason. Lowercase,
/// letters, digits, spaces and a little punctuation (never `<` or `>`), single spaces, at
/// most 140 characters (cut at a space).
#[cfg(feature = "host")]
pub fn normalize(text: &str) -> std::string::String {
    use std::{string::String, vec::Vec};
    const ALLOWED: &str = "abcdefghijklmnopqrstuvwxyz0123456789 .,:;'!?$%&/#()+-";
    const MAX_CHARS: usize = 140;
    let lower = text.to_lowercase().replace('\u{2019}', "'");
    let kept: String = lower.chars().map(|c| if ALLOWED.contains(c) { c } else { ' ' }).collect();
    let mut t = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.len() > MAX_CHARS {
        let cut = &t[..MAX_CHARS];
        t = match cut.rfind(' ') {
            Some(i) => cut[..i].into(),
            None => cut.into(),
        };
    }
    t
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Approve,
    Ask,
    Block,
}

impl Verdict {
    /// Reads the model's answer. Anything that isn't a verdict piece means "ask the owner".
    pub fn from_token(t: u32) -> Verdict {
        match t {
            t if t == APPROVE as u32 => Verdict::Approve,
            t if t == BLOCK as u32 => Verdict::Block,
            _ => Verdict::Ask,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Verdict::Approve => "approve",
            Verdict::Ask => "ask",
            Verdict::Block => "block",
        }
    }
}

/// The amount piece for `amount` against the ask-first amount `threshold` (both in the
/// token's smallest unit). Requests at or under the threshold never reach the judge.
pub fn amount_piece(amount: u64, threshold: u64) -> u16 {
    let t = threshold.max(1) as u128;
    let a = amount as u128;
    if a <= 2 * t {
        AMOUNT_UP_TO_2X
    } else if a <= 5 * t {
        AMOUNT_UP_TO_5X
    } else if a <= 20 * t {
        AMOUNT_UP_TO_20X
    } else {
        AMOUNT_OVER_20X
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptError {
    /// The category index is past the list.
    BadCategory,
    /// An assistant word is a control piece (BOS/EOS/unknown or a special piece) or past the
    /// vocabulary: the assistant could otherwise spell out facts or a verdict.
    BadWord,
    /// Too long for the judge's context.
    TooLong,
    /// No room in `out`.
    NoRoom,
}

/// Builds the prompt into `out` and returns its length.
pub fn prompt(amount: u16, payee_known: bool, category: u8, words: &[u16], vocab: usize, out: &mut [u16]) -> Result<usize, PromptError> {
    if category as usize >= CATEGORIES.len() {
        return Err(PromptError::BadCategory);
    }
    let n = 5 + words.len();
    if n > MAX_PROMPT {
        return Err(PromptError::TooLong);
    }
    if out.len() < n {
        return Err(PromptError::NoRoom);
    }
    if words.iter().any(|&w| w < 3 || (FIRST_SPECIAL..=LAST_SPECIAL).contains(&w) || w as usize >= vocab) {
        return Err(PromptError::BadWord);
    }
    out[0] = BOS;
    out[1] = amount;
    out[2] = if payee_known { PAYEE_KNOWN } else { PAYEE_NEW };
    out[3] = FIRST_CATEGORY + category as u16;
    out[4..4 + words.len()].copy_from_slice(words);
    out[4 + words.len()] = END;
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn amounts_fall_in_their_bands() {
        assert_eq!(amount_piece(11, 10), AMOUNT_UP_TO_2X);
        assert_eq!(amount_piece(20, 10), AMOUNT_UP_TO_2X);
        assert_eq!(amount_piece(21, 10), AMOUNT_UP_TO_5X);
        assert_eq!(amount_piece(200, 10), AMOUNT_UP_TO_20X);
        assert_eq!(amount_piece(201, 10), AMOUNT_OVER_20X);
        assert_eq!(amount_piece(u64::MAX, 1), AMOUNT_OVER_20X);
        assert_eq!(amount_piece(5, 0), AMOUNT_UP_TO_5X);
    }

    #[test]
    fn assistant_words_cannot_spell_facts_or_verdicts() {
        let mut out = [0u16; MAX_PROMPT];
        let n = prompt(AMOUNT_UP_TO_2X, true, 2, &[300, 301], 1024, &mut out).unwrap();
        assert_eq!(&out[..n], &[BOS, AMOUNT_UP_TO_2X, PAYEE_KNOWN, FIRST_CATEGORY + 2, 300, 301, END]);
        for bad in [0, 1, 2, APPROVE, END, PAYEE_KNOWN, LAST_SPECIAL, 1024] {
            assert_eq!(prompt(AMOUNT_UP_TO_2X, true, 0, &[300, bad], 1024, &mut out), Err(PromptError::BadWord));
        }
        assert_eq!(prompt(AMOUNT_UP_TO_2X, true, 12, &[300], 1024, &mut out), Err(PromptError::BadCategory));
        assert_eq!(prompt(AMOUNT_UP_TO_2X, true, 0, &[300; MAX_PROMPT - 4], 1024, &mut out), Err(PromptError::TooLong));
        // Byte pieces (3..=258) are ordinary words.
        assert!(prompt(AMOUNT_UP_TO_2X, false, 0, &[3, 258], 1024, &mut out).is_ok());
    }

    #[test]
    fn unknown_answers_mean_ask() {
        assert_eq!(Verdict::from_token(APPROVE as u32), Verdict::Approve);
        assert_eq!(Verdict::from_token(BLOCK as u32), Verdict::Block);
        assert_eq!(Verdict::from_token(ASK as u32), Verdict::Ask);
        assert_eq!(Verdict::from_token(BOS as u32), Verdict::Ask);
        assert_eq!(Verdict::from_token(500), Verdict::Ask);
    }
}
