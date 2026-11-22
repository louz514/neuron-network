//! The Neuron LLM program: a language model whose weights are stored in a Solana account
//! and whose every token is computed by this program, with integer-only math
//! (`neuron-llm-core`), so every validator gets the same answer.
//!
//! Built two ways from the same code:
//! - default: matmuls in plain bytecode (the packed kernel). Runs on Solana.
//! - `sol-infer`: matmuls via the Neuron rollup's `sol_infer_matmul_i8` syscall.
//!
//! ## Accounts
//! - **Model** (owned by this program): `[header 96 bytes][NLM1 blob]`. Header:
//!   magic `NMDL`, state (0 loading, 1 final), blob length, authority, SHA-256 of the blob.
//! - **Session** (owned by this program): `[authority 32 bytes][NSS1 session]`. The
//!   session's tag holds the model's address.
//!
//! ## Instructions (first byte)
//! - `0` InitModel `[blob_len u32]`: accounts `[model w, authority s]`.
//! - `1` WriteModel `[offset u32][bytes]`: accounts `[model w, authority s]`. Loading only.
//! - `2` FinalizeModel: accounts `[model w, authority s]`. Checks the blob, stores its
//!   SHA-256, and locks it for good.
//! - `3` StartSession `[max_seq u16][temp_q16 u32][min_p_q16 u32][seed u64][prompt u16…]`:
//!   accounts `[session w, model, authority s]`. A new session, or a restart by its authority.
//! - `4` Step `[max_units u16][budget u32]`: accounts `[session w, model]`. Anyone may call
//!   it: it runs layers until the session is done, `max_units` ran, or the next unit wouldn't
//!   fit. The plain-bytecode build budgets each unit with a conservative estimate (`budget` =
//!   compute available for units, 0 for 1.35M); the rollup build reads the compute meter
//!   (`budget` = minimum compute to keep in reserve). Each generated token is logged.
//! - `5` CloseModel: accounts `[model w, authority s, recipient w]`. Loading only: returns the
//!   deposit of an upload that won't be finished. A finalized model stays locked for good.
//! - `6` CloseSession: accounts `[session w, authority s, recipient w]`. The session's
//!   authority takes its deposit back, at any point. The story stays in the transaction logs.
//!
//! Closing moves every lamport to `recipient` (which can't be the closed account), empties the
//! account and hands it back to the System Program, so the runtime deletes it.

use {
    neuron_llm_core::{
        fixed::{rd_u32, wr_u32},
        forward::{step_probed, Probe, Scratch, Step},
        layout::{Model, Sampling, Session, SessionLayout},
    },
    solana_account_info::AccountInfo,
    solana_msg::msg,
    solana_program_entrypoint::{entrypoint, ProgramResult},
    solana_program_error::ProgramError,
    solana_pubkey::Pubkey,
};

entrypoint!(process_instruction);

pub const MODEL_ACCOUNT_HEADER: usize = 96;
pub const MODEL_MAGIC: [u8; 4] = *b"NMDL";
const STATE_LOADING: u32 = 0;
const STATE_FINAL: u32 = 1;
pub const SESSION_PREFIX: usize = 32;
/// The System Program's address is 32 zero bytes.
const SYSTEM_PROGRAM: Pubkey = Pubkey::new_from_array([0; 32]);

mod mh {
    pub const STATE: usize = 4;
    pub const BLOB_LEN: usize = 8;
    pub const AUTHORITY: usize = 16;
    pub const HASH: usize = 48;
}

#[repr(u32)]
pub enum LlmError {
    NotWritable = 0x4c00,
    NotSigner,
    WrongOwner,
    WrongAuthority,
    BadLength,
    AlreadyInitialized,
    NotLoading,
    NotFinal,
    BadModel,
    BadSession,
    WrongModel,
    // New codes go at the end, so existing ones never change.
    BadRecipient,
}

impl From<LlmError> for ProgramError {
    fn from(e: LlmError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ---- matmul backends -------------------------------------------------------------

#[cfg(feature = "sol-infer")]
use neuron_llm_core::{forward::Head, matmul::MatMul};

#[cfg(feature = "sol-infer")]
struct Kernel;

#[cfg(feature = "sol-infer")]
impl MatMul for Kernel {
    fn matmul(&mut self, a: &[i8], b: &[i8], m: usize, k: usize, n: usize, out: &mut [i32], _: Option<&[u8]>) {
        assert!(a.len() >= m * k && b.len() >= k * n && out.len() >= m * n);
        let dims = [m as u32, k as u32, n as u32];
        #[cfg(target_os = "solana")]
        {
            extern "C" {
                fn sol_infer_matmul_i8(a: *const i8, b: *const i8, out: *mut u8, dims: *const u32, flags: u64) -> u64;
            }
            // SAFETY: the syscall re-derives every length from `dims` and checks it against
            // the VM memory map; `out` holds m·n i32 values (little-endian on SBF).
            let rc = unsafe { sol_infer_matmul_i8(a.as_ptr(), b.as_ptr(), out.as_mut_ptr() as *mut u8, dims.as_ptr(), 0) };
            assert!(rc == 0);
        }
        #[cfg(not(target_os = "solana"))]
        {
            let _ = dims;
            neuron_llm_core::matmul::Reference.matmul(a, b, m, k, n, out, None);
        }
    }

    /// One attention head via `sol_infer_attn_i8`, which runs the same core function natively.
    fn attend(&mut self, h: &Head, dots: &mut [i32], att: &mut [i32], out: &mut [i32]) {
        assert!(out.len() >= h.hs && h.keys_t.len() >= h.hs * h.ms && h.kam.len() >= h.t_len * 4);
        assert!(h.vals.len() >= h.t_len * h.hs && h.vscale.len() >= h.t_len * 4 && h.q.len() >= h.hs);
        #[cfg(target_os = "solana")]
        {
            extern "C" {
                fn sol_infer_attn_i8(args: *const u8) -> u64;
            }
            let _ = (dots, att);
            let mut args = [0u8; 72];
            let ptrs = [h.q.as_ptr() as u64, h.keys_t.as_ptr() as u64, h.kam.as_ptr() as u64, h.vals.as_ptr() as u64, h.vscale.as_ptr() as u64, out.as_mut_ptr() as u64];
            for (i, v) in ptrs.iter().enumerate() {
                args[i * 8..i * 8 + 8].copy_from_slice(&v.to_le_bytes());
            }
            args[48..56].copy_from_slice(&h.aq.to_le_bytes());
            for (i, v) in [h.hs as u32, h.ms as u32, h.t_len as u32, 0].iter().enumerate() {
                args[56 + i * 4..60 + i * 4].copy_from_slice(&v.to_le_bytes());
            }
            // SAFETY: every pointer is a live slice of the length the syscall derives from
            // hs, ms and t_len (asserted above); the syscall checks each against the VM memory map.
            let rc = unsafe { sol_infer_attn_i8(args.as_ptr()) };
            assert!(rc == 0);
        }
        #[cfg(not(target_os = "solana"))]
        {
            neuron_llm_core::forward::attend_head(self, h, dots, att, out)
        }
    }
}

#[cfg(not(feature = "sol-infer"))]
type Kernel = neuron_llm_core::matmul::Packed;

#[cfg(not(feature = "sol-infer"))]
#[allow(non_upper_case_globals)]
const Kernel: Kernel = neuron_llm_core::matmul::Packed;

#[cfg(any(feature = "sol-infer", feature = "profile"))]
fn remaining_cu() -> u64 {
    #[cfg(target_os = "solana")]
    {
        // SAFETY: a syscall with no arguments.
        unsafe { solana_define_syscall::definitions::sol_remaining_compute_units() }
    }
    #[cfg(not(target_os = "solana"))]
    {
        u64::MAX
    }
}

// ---- how many units fit in a transaction -----------------------------------------
//
// The rollup build asks the runtime how much compute is left (sol_remaining_compute_units,
// which the Neuron rollup enables). Solana keeps that syscall behind a feature gate
// that is inactive on devnet and mainnet, so the plain-bytecode build never references it
// and instead charges each unit a conservative, deterministic estimate.

trait Budget {
    /// Whether the next unit (at `pos`, `layer`) still fits in this transaction.
    fn fits(&mut self, pos: usize, layer: usize) -> bool;
    /// Records that the unit ran.
    fn charge(&mut self, pos: usize, layer: usize);
}

/// Rollup: the compute meter, with room for the costliest unit seen so far plus 25%.
#[cfg(feature = "sol-infer")]
struct MeteredBudget {
    min_reserve: u64,
    max_cost: u64,
    before: u64,
}

#[cfg(feature = "sol-infer")]
impl Budget for MeteredBudget {
    fn fits(&mut self, _pos: usize, _layer: usize) -> bool {
        self.before = remaining_cu();
        self.before >= self.min_reserve.max(self.max_cost + self.max_cost / 4)
    }
    fn charge(&mut self, _pos: usize, _layer: usize) {
        self.max_cost = self.max_cost.max(self.before.saturating_sub(remaining_cu()));
    }
}

/// Solana: an upper bound on each unit's cost, scaled by the model's shape. Calibrated
/// on the packed kernel (`llm_bytecode_unit_costs` in rollup/sequencer/tests/llm.rs): a
/// layer measured 296K CU at position 0 and at most 650K at position 254, the classifier at
/// most 210K, each including per-transaction overhead. The estimate is 6 CU per weight
/// multiply-add + 50K per layer + 25 CU per head dimension per attended position (340K +
/// 1.6K·pos for v0), and 6 CU per classifier multiply-add + 40K (237K for v0).
#[cfg(not(feature = "sol-infer"))]
struct EstimatedBudget {
    budget: u64,
    spent: u64,
    layer_base: u64,
    per_pos: u64,
    classifier: u64,
    n_layers: usize,
}

#[cfg(not(feature = "sol-infer"))]
impl EstimatedBudget {
    /// Compute available for units when the caller doesn't say (1.4M minus room for the
    /// compute-budget instruction, account loading and logs).
    const DEFAULT: u64 = 1_350_000;

    fn new(c: &neuron_llm_core::layout::Config, budget: u64) -> Self {
        let layer_macs = (c.dim * (2 * c.dim + 2 * c.kv_dim()) + 3 * c.dim * c.hidden) as u64;
        EstimatedBudget {
            budget: if budget == 0 { Self::DEFAULT } else { budget },
            spent: 0,
            layer_base: 6 * layer_macs + 50_000,
            per_pos: 25 * (c.n_heads * c.head_size()) as u64,
            classifier: 6 * (c.dim * c.vocab) as u64 + 40_000,
            n_layers: c.n_layers,
        }
    }
    fn cost(&self, pos: usize, layer: usize) -> u64 {
        if layer < self.n_layers {
            self.layer_base + self.per_pos * (pos as u64 + 1)
        } else {
            self.classifier
        }
    }
}

#[cfg(not(feature = "sol-infer"))]
impl Budget for EstimatedBudget {
    fn fits(&mut self, pos: usize, layer: usize) -> bool {
        self.spent + self.cost(pos, layer) <= self.budget
    }
    fn charge(&mut self, pos: usize, layer: usize) {
        self.spent += self.cost(pos, layer);
    }
}

// ---- profiling -------------------------------------------------------------------

/// Adds the compute spent since the previous mark to the named stage. Each mark costs one
/// syscall (~100 CU), which lands in the next stage's total; `marks` lets a reader subtract it.
#[cfg(feature = "profile")]
struct CuProbe {
    last: u64,
    stages: [(&'static str, u64, u32); 24],
    n: usize,
}

#[cfg(feature = "profile")]
impl CuProbe {
    fn new() -> Self {
        CuProbe { last: remaining_cu(), stages: [("", 0, 0); 24], n: 0 }
    }
    fn report(&self) {
        for &(label, cu, marks) in &self.stages[..self.n] {
            msg!("prof|{}|{}|{}", label, cu, marks);
        }
    }
}

#[cfg(feature = "profile")]
impl Probe for CuProbe {
    fn mark(&mut self, label: &'static str) {
        let now = remaining_cu();
        let spent = self.last.saturating_sub(now);
        self.last = now;
        let cap = self.stages.len();
        match self.stages[..self.n].iter().position(|s| s.0 == label) {
            Some(i) => {
                self.stages[i].1 += spent;
                self.stages[i].2 += 1;
            }
            None if self.n < cap => {
                self.stages[self.n] = (label, spent, 1);
                self.n += 1;
            }
            None => {}
        }
    }
}

#[cfg(not(feature = "profile"))]
struct CuProbe;

#[cfg(not(feature = "profile"))]
impl CuProbe {
    fn new() -> Self {
        CuProbe
    }
    fn report(&self) {}
}

#[cfg(not(feature = "profile"))]
impl Probe for CuProbe {}

// ---- helpers ---------------------------------------------------------------------

fn writable_owned(a: &AccountInfo, program_id: &Pubkey) -> Result<(), ProgramError> {
    if !a.is_writable {
        return Err(LlmError::NotWritable.into());
    }
    if a.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    Ok(())
}

fn signer(a: &AccountInfo) -> Result<(), ProgramError> {
    if a.is_signer {
        Ok(())
    } else {
        Err(LlmError::NotSigner.into())
    }
}

fn u16_at(d: &[u8], o: usize) -> Result<u16, ProgramError> {
    d.get(o..o + 2).map(|b| u16::from_le_bytes([b[0], b[1]])).ok_or(ProgramError::InvalidInstructionData)
}

fn u32_at(d: &[u8], o: usize) -> Result<u32, ProgramError> {
    d.get(o..o + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok_or(ProgramError::InvalidInstructionData)
}

fn u64_at(d: &[u8], o: usize) -> Result<u64, ProgramError> {
    d.get(o..o + 8)
        .map(|b| u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
        .ok_or(ProgramError::InvalidInstructionData)
}

/// The finalized model blob inside a model account.
fn final_blob<'a>(data: &'a [u8]) -> Result<&'a [u8], ProgramError> {
    if data.len() < MODEL_ACCOUNT_HEADER || data[0..4] != MODEL_MAGIC {
        return Err(LlmError::BadModel.into());
    }
    if rd_u32(data, mh::STATE) != STATE_FINAL {
        return Err(LlmError::NotFinal.into());
    }
    let len = rd_u32(data, mh::BLOB_LEN) as usize;
    data.get(MODEL_ACCOUNT_HEADER..MODEL_ACCOUNT_HEADER + len).ok_or(LlmError::BadModel.into())
}

/// `units U tokens T pos P done D`, formatted by hand: `msg!`'s formatting machinery costs
/// ~6,800 CU per call, this ~300.
fn log_summary(units: usize, tokens: usize, pos: usize, done: usize) {
    let mut buf = [0u8; 80];
    let mut n = 0;
    for (label, v) in [("units ", units), (" tokens ", tokens), (" pos ", pos), (" done ", done)] {
        buf[n..n + label.len()].copy_from_slice(label.as_bytes());
        n += label.len();
        let mut digits = [0u8; 20];
        let (mut d, mut v) = (0, v);
        loop {
            digits[d] = b'0' + (v % 10) as u8;
            d += 1;
            v /= 10;
            if v == 0 {
                break;
            }
        }
        for i in (0..d).rev() {
            buf[n] = digits[i];
            n += 1;
        }
    }
    // SAFETY: only ASCII was written.
    solana_msg::sol_log(unsafe { core::str::from_utf8_unchecked(&buf[..n]) });
}

fn log_bytes(b: &[u8]) {
    match core::str::from_utf8(b) {
        Ok(s) => solana_msg::sol_log(s),
        // A token can be part of a multi-byte character; log those as hex.
        Err(_) => {
            for &x in b {
                msg!("<0x{:02X}>", x);
            }
        }
    }
}

// ---- instructions ----------------------------------------------------------------

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&tag, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => init_model(program_id, accounts, rest),
        1 => write_model(program_id, accounts, rest),
        2 => finalize_model(program_id, accounts),
        3 => start_session(program_id, accounts, rest),
        4 => run_steps(program_id, accounts, rest),
        5 => close_model(program_id, accounts),
        6 => close_session(program_id, accounts),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn init_model(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [model, authority, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    signer(authority)?;
    let blob_len = u32_at(d, 0)? as usize;
    let mut data = model.try_borrow_mut_data()?;
    if data.len() != MODEL_ACCOUNT_HEADER + blob_len {
        return Err(LlmError::BadLength.into());
    }
    if data[0..4] != [0; 4] {
        return Err(LlmError::AlreadyInitialized.into());
    }
    data[0..4].copy_from_slice(&MODEL_MAGIC);
    wr_u32(&mut data, mh::STATE, STATE_LOADING);
    wr_u32(&mut data, mh::BLOB_LEN, blob_len as u32);
    data[mh::AUTHORITY..mh::AUTHORITY + 32].copy_from_slice(authority.key.as_ref());
    Ok(())
}

fn check_loading_authority(data: &[u8], authority: &AccountInfo) -> ProgramResult {
    if data.len() < MODEL_ACCOUNT_HEADER || data[0..4] != MODEL_MAGIC {
        return Err(LlmError::BadModel.into());
    }
    if rd_u32(data, mh::STATE) != STATE_LOADING {
        return Err(LlmError::NotLoading.into());
    }
    signer(authority)?;
    if &data[mh::AUTHORITY..mh::AUTHORITY + 32] != authority.key.as_ref() {
        return Err(LlmError::WrongAuthority.into());
    }
    Ok(())
}

fn write_model(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [model, authority, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    let mut data = model.try_borrow_mut_data()?;
    check_loading_authority(&data, authority)?;
    let offset = u32_at(d, 0)? as usize;
    let bytes = &d[4..];
    let blob_len = rd_u32(&data, mh::BLOB_LEN) as usize;
    let end = offset.checked_add(bytes.len()).filter(|&e| e <= blob_len).ok_or(LlmError::BadLength)?;
    data[MODEL_ACCOUNT_HEADER + offset..MODEL_ACCOUNT_HEADER + end].copy_from_slice(bytes);
    Ok(())
}

fn finalize_model(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [model, authority, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    let mut data = model.try_borrow_mut_data()?;
    check_loading_authority(&data, authority)?;
    let blob_len = rd_u32(&data, mh::BLOB_LEN) as usize;
    let blob = &data[MODEL_ACCOUNT_HEADER..MODEL_ACCOUNT_HEADER + blob_len];
    let parsed = Model::parse(blob).map_err(|_| LlmError::BadModel)?;
    if parsed.len() != blob_len {
        return Err(LlmError::BadLength.into());
    }
    let hash = solana_sha256_hasher::hashv(&[blob]).to_bytes();
    let c = parsed.cfg;
    msg!(
        "Neuron LLM model: dim {} hidden {} layers {} heads {}/{} vocab {} seq {}",
        c.dim,
        c.hidden,
        c.n_layers,
        c.n_heads,
        c.n_kv_heads,
        c.vocab,
        c.seq_len
    );
    data[mh::HASH..mh::HASH + 32].copy_from_slice(&hash);
    wr_u32(&mut data, mh::STATE, STATE_FINAL);
    msg!("sha256 {}", HexFmt(&hash));
    Ok(())
}

struct HexFmt<'a>(&'a [u8]);
impl core::fmt::Display for HexFmt<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        for b in self.0 {
            write!(f, "{:02x}", b)?;
        }
        Ok(())
    }
}

fn start_session(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [session, model, authority, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(session, program_id)?;
    if model.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    signer(authority)?;
    let model_data = model.try_borrow_data()?;
    let cfg = Model::parse_final(final_blob(&model_data)?).map_err(|_| LlmError::BadModel)?.cfg;

    let max_seq = u16_at(d, 0)? as usize;
    let sampling = Sampling { temp_q16: u32_at(d, 2)?, min_p_q16: u32_at(d, 6)?, seed: u64_at(d, 10)? };
    let prompt_bytes = &d[18..];
    if prompt_bytes.len() % 2 != 0 || prompt_bytes.len() / 2 > 512 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let mut prompt = [0u16; 512];
    let n = prompt_bytes.len() / 2;
    for i in 0..n {
        prompt[i] = u16::from_le_bytes([prompt_bytes[2 * i], prompt_bytes[2 * i + 1]]);
    }

    let mut data = session.try_borrow_mut_data()?;
    let lay = SessionLayout::new(&cfg, max_seq).map_err(|_| LlmError::BadSession)?;
    if data.len() != SESSION_PREFIX + lay.len {
        return Err(LlmError::BadLength.into());
    }
    let (owner, body) = data.split_at_mut(SESSION_PREFIX);
    // A fresh account, or a restart by the session's authority.
    if Session::tag(body).is_some() && &*owner != authority.key.as_ref() {
        return Err(LlmError::WrongAuthority.into());
    }
    owner.copy_from_slice(authority.key.as_ref());
    let model_key: [u8; 32] = model.key.to_bytes();
    Session::init(cfg, body, max_seq, &prompt[..n], sampling, &model_key).map_err(|_| LlmError::BadSession)?;
    Ok(())
}

fn run_steps(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let mut probe = CuProbe::new();
    let [session, model, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(session, program_id)?;
    if model.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    let max_units = u16_at(d, 0)? as usize;
    let min_reserve = u32_at(d, 2)? as u64;

    let model_data = model.try_borrow_data()?;
    let parsed = Model::parse_final(final_blob(&model_data)?).map_err(|_| LlmError::BadModel)?;
    let mut data = session.try_borrow_mut_data()?;
    let body = data.get_mut(SESSION_PREFIX..).ok_or(LlmError::BadSession)?;
    if Session::tag(body) != Some(model.key.as_ref()) {
        return Err(LlmError::WrongModel.into());
    }
    let mut ss = Session::open(parsed.cfg, body).map_err(|_| LlmError::BadSession)?;

    let max_seq = ss.max_seq();
    let (ni, nb) = Scratch::sizes(&parsed.cfg, max_seq);
    let (mut i32s, mut i8s) = (vec![0i32; ni], vec![0i8; nb]);
    let mut s = Scratch::new(&parsed.cfg, max_seq, &mut i32s, &mut i8s);
    let mut kernel = Kernel;
    probe.mark("tx setup (parse, open, scratch)");

    let mut units = 0;
    let mut tokens = 0;
    // The second Step argument: the minimum compute to keep in reserve (rollup build), or the
    // compute budget for units, 0 for the default (plain-bytecode build).
    #[cfg(feature = "sol-infer")]
    let mut budget = MeteredBudget { min_reserve, max_cost: 0, before: 0 };
    #[cfg(not(feature = "sol-infer"))]
    let mut budget = EstimatedBudget::new(&parsed.cfg, min_reserve);
    while units < max_units {
        let (pos, layer) = (ss.pos(), ss.layer());
        // The first unit always runs: a transaction has to make progress.
        if !budget.fits(pos, layer) && units > 0 {
            break;
        }
        match step_probed(&parsed, &mut ss, &mut s, &mut kernel, &mut probe) {
            Step::Done => break,
            Step::Token(t) => {
                let p = ss.pos();
                let prev = ss.token(p - 1);
                let piece = parsed.piece(t);
                let piece = if prev == parsed.cfg.bos && piece.first() == Some(&b' ') { &piece[1..] } else { piece };
                log_bytes(piece);
                tokens += 1;
                probe.mark("token log");
            }
            Step::Layer | Step::Prompt => {}
        }
        units += 1;
        budget.charge(pos, layer);
    }
    probe.mark("loop checks");
    log_summary(units, tokens, ss.pos(), ss.done() as usize);
    probe.mark("summary log");
    probe.report();
    Ok(())
}

/// Moves every lamport to `recipient`, then empties the account and hands it back to the
/// System Program. With no lamports left, the runtime deletes it at the end of the transaction.
fn close_account(account: &AccountInfo, recipient: &AccountInfo) -> ProgramResult {
    if account.key == recipient.key {
        return Err(LlmError::BadRecipient.into());
    }
    if !recipient.is_writable {
        return Err(LlmError::NotWritable.into());
    }
    let lamports = account.lamports();
    let total = recipient.lamports().checked_add(lamports).ok_or(ProgramError::ArithmeticOverflow)?;
    **recipient.try_borrow_mut_lamports()? = total;
    **account.try_borrow_mut_lamports()? = 0;
    account.resize(0)?;
    account.assign(&SYSTEM_PROGRAM);
    Ok(())
}

fn close_model(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [model, authority, recipient, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    // Loading only (NotLoading otherwise): a finalized model is locked for good, because
    // sessions and replays depend on it never changing.
    check_loading_authority(&model.try_borrow_data()?, authority)?;
    close_account(model, recipient)
}

fn close_session(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [session, authority, recipient, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(session, program_id)?;
    signer(authority)?;
    {
        let data = session.try_borrow_data()?;
        let (owner, body) = data.split_at_checked(SESSION_PREFIX).ok_or(LlmError::BadSession)?;
        // Matching the signer's key rules out model accounts too: a model's first 32 bytes
        // are its magic, state and length, which no key can be ground to match.
        if owner != authority.key.as_ref() {
            return Err(LlmError::WrongAuthority.into());
        }
        if Session::tag(body).is_none() {
            return Err(LlmError::BadSession.into());
        }
    }
    close_account(session, recipient)
}
