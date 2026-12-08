//! Asking the spend judge, and trusting its answer.
//!
//! The judge is a model stored and locked in an account of the `neuron_llm` program
//! (llm/judge). A judge session's prompt is the payment request, and the first piece the
//! model writes after it is the verdict.
//!
//! An answer counts only if this program started the session. The allowance starts it with
//! a call into `neuron_llm`, signing as the session's authority, so:
//! - the facts in the prompt (how big the payment is, whether the payee is on the list, the
//!   category) are the ones this program wrote, and the assistant supplies only its words;
//! - the answer is the model's most likely piece, not a draw someone could repeat until it
//!   came out right (the session is started greedy);
//! - nobody else can restart, extend or close the session. Anyone can run its steps, and a
//!   step only moves the model forward.
//!
//! A session answers one request. The account has to be empty when the request is made (so
//! a second request can't restart a session an earlier one is waiting on), and the request
//! keeps a fingerprint of its prompt, which the session's prompt must still match when the
//! answer is read.
//!
//! When the request is settled this program reads the answer from the session account and
//! closes it. It uses three of the model program's instructions: StartSession (3), Step (4,
//! sent by anyone) and CloseSession (6).

use anchor_lang::{
    prelude::*,
    solana_program::{
        instruction::{AccountMeta, Instruction},
        program::invoke_signed,
    },
};
use neuron_llm_core::{
    judge::{self as format, Verdict},
    layout::{Config, Session},
};
use solana_sha256_hasher::hashv;

use crate::{constants::ALLOWANCE_SEED, error::NeuronError, state::Allowance};

/// The `neuron_llm` program.
pub const LLM_PROGRAM: Pubkey = pubkey!("BfH35VV5cSVsxqU16YJLJQSvSKQjygY5X12Hn8Me5yMt");

// A model account as `neuron_llm` lays it out: a header, then (for a model kept in one
// account) the model itself, whose own header holds its settings.
const MODEL_ACCOUNT_HEADER: usize = 96;
const MODEL_ACCOUNT_MAGIC: &[u8; 4] = b"NMDL";
const MODEL_STATE: usize = 4;
const MODEL_STATE_FINAL: u32 = 1;
const MODEL_N_PARTS: usize = 12;
/// A session account begins with its authority's key; the session follows.
const SESSION_PREFIX: usize = 32;

const START_SESSION: u8 = 3;
const CLOSE_SESSION: u8 = 6;

fn u32_at(data: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]])
}

/// The settings of the judge in `data` (a model account's bytes). Only a locked model kept
/// in one account, with room for the judge's pieces, will do.
fn config(data: &[u8]) -> Result<Config> {
    require!(
        data.len() > MODEL_ACCOUNT_HEADER && data[..4] == MODEL_ACCOUNT_MAGIC[..],
        NeuronError::NotAJudge
    );
    require!(
        u32_at(data, MODEL_STATE) == MODEL_STATE_FINAL,
        NeuronError::NotAJudge
    );
    require!(u32_at(data, MODEL_N_PARTS) <= 1, NeuronError::NotAJudge);
    let cfg =
        Config::read(&data[MODEL_ACCOUNT_HEADER..]).map_err(|_| error!(NeuronError::NotAJudge))?;
    require!(
        cfg.bos == format::BOS as u32 && cfg.vocab > format::LAST_SPECIAL as usize,
        NeuronError::NotAJudge
    );
    Ok(cfg)
}

/// The prompt for a request, built into `out`: the facts this program knows, then the
/// assistant's `words`. Returns its length.
pub fn prompt(
    judge: &AccountInfo,
    amount: u64,
    threshold: u64,
    payee_known: bool,
    category: u8,
    words: &[u16],
    out: &mut [u16; format::MAX_PROMPT],
) -> Result<usize> {
    let data = judge.try_borrow_data()?;
    let cfg = config(&data)?;
    let piece = format::amount_piece(amount, threshold);
    format::prompt(piece, payee_known, category, words, cfg.vocab, out).map_err(|e| match e {
        format::PromptError::BadCategory => error!(NeuronError::CategoryNotAllowed),
        _ => error!(NeuronError::BadReason),
    })
}

fn signed<'info>(
    allowance: &Account<'info, Allowance>,
    instruction: Instruction,
    accounts: &[AccountInfo<'info>],
) -> Result<()> {
    let bump = [allowance.bump];
    let seeds: &[&[u8]] = &[
        ALLOWANCE_SEED,
        allowance.owner.as_ref(),
        allowance.agent_id.as_ref(),
        &bump,
    ];
    invoke_signed(&instruction, accounts, &[seeds])?;
    Ok(())
}

/// Starts the judge on `prompt` in `session`, a fresh account of the model program, with
/// the allowance as the session's authority.
pub fn start<'info>(
    allowance: &Account<'info, Allowance>,
    session: &AccountInfo<'info>,
    judge: &AccountInfo<'info>,
    prompt: &[u16],
) -> Result<()> {
    // Empty, as the system program made it: never started, by this allowance or anyone.
    {
        let data = session.try_borrow_data()?;
        require!(
            data.len() > SESSION_PREFIX + 4 && data[..SESSION_PREFIX + 4].iter().all(|b| *b == 0),
            NeuronError::WrongSession
        );
    }
    // Room for the prompt, the verdict and the piece after it.
    let max_seq = (prompt.len() + 2) as u16;
    let mut data = Vec::with_capacity(19 + 2 * prompt.len());
    data.push(START_SESSION);
    data.extend_from_slice(&max_seq.to_le_bytes());
    // Temperature 0 (the most likely piece every time), no cut-off, no seed.
    data.extend_from_slice(&[0u8; 16]);
    for piece in prompt {
        data.extend_from_slice(&piece.to_le_bytes());
    }
    let instruction = Instruction {
        program_id: LLM_PROGRAM,
        accounts: vec![
            AccountMeta::new(session.key(), false),
            AccountMeta::new_readonly(judge.key(), false),
            AccountMeta::new_readonly(allowance.key(), true),
        ],
        data,
    };
    signed(
        allowance,
        instruction,
        &[session.clone(), judge.clone(), allowance.to_account_info()],
    )?;

    // The model program wrote this allowance in as the authority; nobody else can now
    // restart or close the session.
    let data = session.try_borrow_data()?;
    require!(
        data.len() > SESSION_PREFIX && data[..SESSION_PREFIX] == allowance.key().to_bytes(),
        NeuronError::WrongSession
    );
    Ok(())
}

/// Closes a session this allowance started and sends its rent to `recipient`.
pub fn close<'info>(
    allowance: &Account<'info, Allowance>,
    session: &AccountInfo<'info>,
    recipient: &AccountInfo<'info>,
) -> Result<()> {
    let instruction = Instruction {
        program_id: LLM_PROGRAM,
        accounts: vec![
            AccountMeta::new(session.key(), false),
            AccountMeta::new_readonly(allowance.key(), true),
            AccountMeta::new(recipient.key(), false),
        ],
        data: vec![CLOSE_SESSION],
    };
    signed(
        allowance,
        instruction,
        &[
            session.clone(),
            allowance.to_account_info(),
            recipient.clone(),
        ],
    )
}

/// A prompt's fingerprint: SHA-256 of its pieces, two bytes each.
pub fn fingerprint(prompt: impl Iterator<Item = u16>) -> [u8; 32] {
    let mut bytes = [0u8; 2 * format::MAX_PROMPT];
    let mut n = 0;
    for piece in prompt.take(format::MAX_PROMPT) {
        bytes[n..n + 2].copy_from_slice(&piece.to_le_bytes());
        n += 2;
    }
    hashv(&[&bytes[..n]]).to_bytes()
}

/// The judge's answer in `session`, or `None` while it hasn't written one. Fails unless
/// the session is the one `allowance` started on `judge` with the prompt whose length and
/// fingerprint the request recorded.
pub fn verdict(
    allowance: &Pubkey,
    session: &AccountInfo,
    judge: &AccountInfo,
    prompt_len: usize,
    prompt_fingerprint: &[u8; 32],
) -> Result<Option<Verdict>> {
    let model = judge.try_borrow_data()?;
    let cfg = config(&model)?;
    // Nothing is written here: the model core's session reader takes the bytes as writable.
    let mut data = session.try_borrow_mut_data()?;
    require!(data.len() > SESSION_PREFIX, NeuronError::WrongSession);
    let (authority, body) = data.split_at_mut(SESSION_PREFIX);
    require!(
        *authority == allowance.to_bytes(),
        NeuronError::WrongSession
    );
    require!(
        Session::tag(body) == Some(judge.key.as_ref()),
        NeuronError::WrongSession
    );
    let session = Session::open(cfg, body).map_err(|_| error!(NeuronError::WrongSession))?;
    let (temperature, _) = session.sampling();
    require!(
        session.n_prompt() == prompt_len && prompt_len <= format::MAX_PROMPT && temperature == 0,
        NeuronError::WrongSession
    );
    let asked = fingerprint((0..prompt_len).map(|i| session.token(i) as u16));
    require!(asked == *prompt_fingerprint, NeuronError::WrongSession);
    if session.n_tokens() <= prompt_len {
        return Ok(None);
    }
    Ok(Some(Verdict::from_token(session.token(prompt_len))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use neuron_llm_core::layout::{Sampling, SessionLayout, MODEL_HEADER};

    /// A small model's settings, enough for a session's layout.
    fn cfg() -> Config {
        Config {
            dim: 64,
            hidden: 128,
            n_layers: 2,
            n_heads: 4,
            n_kv_heads: 4,
            vocab: 1024,
            seq_len: 64,
            attn_mult: 1 << 16,
            bos: 1,
            eos: 1,
            emb_block_cols: 0,
        }
    }

    /// A locked model account holding only the settings (the weights aren't read here).
    fn model_account(cfg: &Config) -> Vec<u8> {
        let mut data = vec![0u8; MODEL_ACCOUNT_HEADER + MODEL_HEADER];
        data[..4].copy_from_slice(MODEL_ACCOUNT_MAGIC);
        data[MODEL_STATE..MODEL_STATE + 4].copy_from_slice(&MODEL_STATE_FINAL.to_le_bytes());
        cfg.write(&mut data[MODEL_ACCOUNT_HEADER..]);
        data
    }

    #[test]
    fn reads_a_locked_judge_and_refuses_anything_else() {
        let cfg = cfg();
        let data = model_account(&cfg);
        assert_eq!(config(&data).unwrap(), cfg);

        let mut loading = data.clone();
        loading[MODEL_STATE..MODEL_STATE + 4].copy_from_slice(&0u32.to_le_bytes());
        assert!(config(&loading).is_err());

        let mut in_parts = data.clone();
        in_parts[MODEL_N_PARTS..MODEL_N_PARTS + 4].copy_from_slice(&2u32.to_le_bytes());
        assert!(config(&in_parts).is_err());

        let mut wrong_magic = data.clone();
        wrong_magic[0] = b'X';
        assert!(config(&wrong_magic).is_err());

        // A model too small to hold the judge's pieces (a story model, say).
        let small = Config { vocab: 262, ..cfg };
        assert!(config(&model_account(&small)).is_err());
        assert!(config(&data[..MODEL_ACCOUNT_HEADER]).is_err());
    }

    #[test]
    fn the_start_instruction_is_what_the_model_program_reads() {
        // StartSession's data after the tag: max_seq u16, temp u32, min_p u32, seed u64, prompt.
        let prompt = [1u16, 263, 267, 271, 300, 301, 262];
        let mut data = vec![START_SESSION];
        data.extend_from_slice(&((prompt.len() + 2) as u16).to_le_bytes());
        data.extend_from_slice(&[0u8; 16]);
        for p in prompt {
            data.extend_from_slice(&p.to_le_bytes());
        }
        assert_eq!(data.len(), 1 + 18 + 2 * prompt.len());
        assert_eq!(u16::from_le_bytes([data[1], data[2]]), 9);
        assert_eq!(&data[3..19], &[0u8; 16]);
        assert_eq!(u16::from_le_bytes([data[19], data[20]]), 1);
    }

    #[test]
    fn a_fingerprint_tells_prompts_apart() {
        let a = [1u16, 263, 267, 271, 300, 301, 262];
        let mut b = a;
        b[4] = 302;
        assert_eq!(
            fingerprint(a.iter().copied()),
            fingerprint(a.iter().copied())
        );
        assert_ne!(
            fingerprint(a.iter().copied()),
            fingerprint(b.iter().copied())
        );
        // Same pieces, one fewer: a different prompt.
        assert_ne!(
            fingerprint(a.iter().copied()),
            fingerprint(a[..6].iter().copied())
        );
    }

    #[test]
    fn a_session_made_by_the_model_core_reads_back() {
        // What `verdict` relies on: a session the core starts holds the prompt's length, and
        // the piece after the prompt is where the core says it is.
        let cfg = cfg();
        let prompt = [1u16, 263, 267, 271, 300, 301, 262];
        let max_seq = prompt.len() + 2;
        let lay = SessionLayout::new(&cfg, max_seq).unwrap();
        let mut body = vec![0u8; lay.len];
        let tag = [7u8; 32];
        Session::init(cfg, &mut body, max_seq, &prompt, Sampling::GREEDY, &tag).unwrap();
        assert_eq!(Session::tag(&body), Some(&tag[..]));
        {
            let s = Session::open(cfg, &mut body).unwrap();
            assert_eq!(s.n_prompt(), prompt.len());
            assert_eq!(s.n_tokens(), prompt.len());
            assert_eq!(s.sampling().0, 0);
            let read = fingerprint((0..prompt.len()).map(|i| s.token(i) as u16));
            assert_eq!(read, fingerprint(prompt.iter().copied()));
        }
        // The model writes its verdict as the next piece.
        {
            let mut s = Session::open(cfg, &mut body).unwrap();
            s.set_token(prompt.len(), format::BLOCK as u32);
            s.set_n_tokens(prompt.len() + 1);
        }
        let s = Session::open(cfg, &mut body).unwrap();
        assert_eq!(Verdict::from_token(s.token(prompt.len())), Verdict::Block);
    }
}
