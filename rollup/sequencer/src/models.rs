//! Models in the genesis state. A model can enter a chain the way a program does: its accounts
//! are part of slot 0, byte for byte what the Neuron LLM program (`rollup/programs/neuron_llm`)
//! holds once a model has been uploaded, sealed and finalized. Nothing has to be uploaded, and
//! the genesis state root commits to every weight.
//!
//! The account formats are the program's (see its module docs): the model account is
//! `[header 96 bytes][part table][first part]`, each later part `[header 48 bytes][bytes]`.

use {
    neuron_llm_core::{
        host::convert::{genesis_part_lens, genesis_part_lens_big, MAX_BIG_ACCOUNT},
        layout::{Model, MAX_PARTS},
    },
    sha2::{Digest, Sha256},
    solana_account::{AccountSharedData, WritableAccount},
    solana_pubkey::Pubkey,
    solana_rent::Rent,
};

pub const MODEL_HEADER: usize = 96;
pub const PART_HEADER: usize = 48;
/// The largest account (Solana's 10 MiB).
pub const MAX_ACCOUNT: usize = 10 * 1024 * 1024;
/// On a chain with room for big models (`RollupConfig::big_models`), the largest account that
/// holds one unit of a model placed at genesis. Solana's loader refuses to hand a program an
/// account over 10 MiB, so no program ever sees one of these as its own account: the layer
/// syscall reads it in place from the transaction's accounts.
pub const MAX_BIG_MODEL_ACCOUNT: usize = MAX_BIG_ACCOUNT;
/// SealModel hashes the blob this many bytes at a time.
pub const SEAL_CHUNK: usize = 1 << 20;
/// SealModel checks the vocabulary this many tokens at a time.
const SEAL_VOCAB_BATCH: usize = 8192;
const STATE_FINAL: u32 = 1;

/// Where a genesis model's part `i` (1..) lives: `create_with_seed(model, "part{i}", program)`,
/// so the addresses follow from the model's.
pub fn part_address(model: &Pubkey, i: usize, program: &Pubkey) -> Pubkey {
    Pubkey::create_with_seed(model, &format!("part{i}"), program).expect("a short seed")
}

/// How a blob is stored: in the model account if it fits, otherwise cut between whole units
/// (`part_lens_by_region`), each big unit in its own account. With `big_models`, a unit too
/// big for a 10 MiB account gets a bigger one of its own; without, such a model is refused.
pub fn part_lens(blob: &[u8], big_models: bool) -> Result<Vec<usize>, String> {
    if big_models {
        genesis_part_lens_big(blob)
    } else {
        genesis_part_lens(blob).map_err(|e| format!("{e} (a model with a unit over 10 MiB needs a chain with big models: [upgrades] big_models = true)"))
    }
}

/// A finalized model's fingerprint: the SHA-256 of the blob in one part; in several,
/// `h = SHA-256(h ‖ chunk)` over 1 MiB chunks from 32 zero bytes (what SealModel computes).
pub fn fingerprint(blob: &[u8], n_parts: usize) -> [u8; 32] {
    if n_parts == 1 {
        return Sha256::digest(blob).into();
    }
    let mut h = [0u8; 32];
    for chunk in blob.chunks(SEAL_CHUNK) {
        let mut d = Sha256::new();
        d.update(h);
        d.update(chunk);
        h = d.finalize().into();
    }
    h
}

/// The accounts of `blob` as a finalized model at `model`, owned by `program`, cut into parts
/// of `lens` bytes. Checked as FinalizeModel and SealModel check an upload: the blob parses, its
/// length is exact, its vocabulary is well formed and no region crosses a part.
pub fn model_accounts(program: &Pubkey, model: &Pubkey, authority: &Pubkey, blob: &[u8], lens: &[usize], big_models: bool) -> Result<Vec<(Pubkey, AccountSharedData)>, String> {
    let n = lens.len();
    if n == 0 || n > MAX_PARTS || lens.iter().sum::<usize>() != blob.len() {
        return Err(format!("{n} parts of {} bytes in all for a {}-byte blob", lens.iter().sum::<usize>(), blob.len()));
    }
    let mut slices = Vec::with_capacity(n);
    let mut at = 0;
    for &len in lens {
        slices.push(&blob[at..at + len]);
        at += len;
    }
    let m = Model::parse_final_parts(&slices).map_err(|e| format!("not a model: {e:?}"))?;
    if m.total_len() != blob.len() || m.len() != blob.len() {
        return Err(format!("the blob is {} bytes, its layout says {}", blob.len(), m.len()));
    }
    m.check_vocab(0, m.cfg.vocab + 1).map_err(|e| format!("vocabulary: {e:?}"))?;
    m.check_regions().map_err(|e| format!("a region crosses a part: {e:?}"))?;

    // The model's own account is always one a program can be handed.
    let account = |data: Vec<u8>, is_part: bool| -> Result<AccountSharedData, String> {
        let max = if is_part && big_models { MAX_BIG_MODEL_ACCOUNT } else { MAX_ACCOUNT };
        if data.len() > max {
            return Err(format!("an account of {} bytes; at most {max}", data.len()));
        }
        let mut a = AccountSharedData::new(Rent::default().minimum_balance(data.len()), data.len(), program);
        a.data_as_mut_slice().copy_from_slice(&data);
        Ok(a)
    };
    let parts: Vec<Pubkey> = (1..n).map(|i| part_address(model, i, program)).collect();
    let mut head = vec![0u8; MODEL_HEADER + 32 * (n - 1)];
    head[0..4].copy_from_slice(b"NMDL");
    head[4..8].copy_from_slice(&STATE_FINAL.to_le_bytes());
    head[8..12].copy_from_slice(&(blob.len() as u32).to_le_bytes());
    head[12..16].copy_from_slice(&(n as u32).to_le_bytes());
    head[16..48].copy_from_slice(authority.as_ref());
    head[48..80].copy_from_slice(&fingerprint(blob, n));
    if n > 1 {
        let sealed = blob.len().div_ceil(SEAL_CHUNK) + (m.cfg.vocab + 1).div_ceil(SEAL_VOCAB_BATCH);
        head[80..84].copy_from_slice(&(sealed as u32).to_le_bytes());
    }
    for (i, k) in parts.iter().enumerate() {
        head[MODEL_HEADER + 32 * i..MODEL_HEADER + 32 * (i + 1)].copy_from_slice(k.as_ref());
    }
    head.extend_from_slice(slices[0]);
    let mut out = vec![(*model, account(head, false)?)];
    let mut start = lens[0];
    for (i, (key, bytes)) in parts.iter().zip(&slices[1..]).enumerate() {
        let mut d = vec![0u8; PART_HEADER];
        d[0..4].copy_from_slice(b"NMPT");
        d[4..8].copy_from_slice(&((i + 1) as u32).to_le_bytes());
        d[8..12].copy_from_slice(&(start as u32).to_le_bytes());
        d[12..16].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
        d[16..48].copy_from_slice(model.as_ref());
        d.extend_from_slice(bytes);
        out.push((*key, account(d, true)?));
        start += bytes.len();
    }
    Ok(out)
}
