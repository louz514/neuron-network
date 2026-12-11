//! `sol_infer`: inference syscalls that only exist on the Neuron rollup.
//!
//! v0 has one primitive, the Tier 2 building block from docs/03-llm-on-solana.md:
//!
//! ```text
//! sol_infer_matmul_i8(a, b, out, dims, flags) -> 0
//!   dims = [m, k, n] as three little-endian u32
//!   a    = m×k int8, row-major
//!   b    = k×n int8, row-major
//!   out  = m×n int32 (little-endian), row-major, out[i][j] = Σ_t a[i][t]·b[t][j]
//!   flags must be 0 (other values are reserved and fail the call)
//! ```
//!
//! Limits per call: `k <= MAX_K`, `m·k·n <= MAX_MACS`, `m·n·4 <= MAX_OUTPUT_BYTES`.
//! The output is mapped (and must be writable VM memory) before any work is done,
//! and results are written straight into it.
//!
//! Three more run whole pieces of the Neuron LLM natively, by calling the same
//! `neuron-llm-core` functions the program's bytecode build runs: `sol_infer_attn_i8`
//! (one attention head), `sol_infer_layer_i8` (one whole transformer layer) and
//! `sol_infer_classify_i8` (a position's final norm, classifier and token pick). Their argument
//! layouts are below.
//!
//! Integer math on the CPU is bit-exact, so every node that re-executes a block
//! gets identical bytes: deterministic by construction. `k` is capped so no
//! accumulator can overflow, so results are exact, not wrapped.
//!
//! On a chain with room for big models (`RollupConfig::big_models`) there is more: a layer's
//! weights can be read in place from one of the transaction's accounts instead of from the
//! program's memory (`LAYER_WEIGHTS_BY_ACCOUNT`), `sol_infer_account_read` lets a program read a
//! few bytes of such an account, and the classifier may be as big as a layer. A layer of a
//! model of a billion parameters or more is bigger than any account Solana's loader will hand
//! a program (10 MiB), and reading it where it is also saves copying it into the VM.

use {
    agave_syscalls::create_program_runtime_environment_v1,
    neuron_llm_core::{
        forward::{attend_head, classify_slices, layer_slices, ClassifyIn, Head, LayerIn, LayerKv, Scratch},
        layout::{Config, Layout, MatView},
        matmul::Reference,
    },
    solana_account::ReadableAccount,
    solana_program_runtime::{execution_budget::SVMTransactionExecutionBudget, invoke_context::InvokeContext},
    solana_pubkey::Pubkey,
    solana_sbpf::{
        declare_builtin_function,
        memory_region::{AccessType, MemoryMapping},
        program::BuiltinProgram,
    },
    solana_svm_feature_set::SVMFeatureSet,
};

pub const SOL_INFER_MATMUL_I8: &str = "sol_infer_matmul_i8";
pub const SOL_INFER_ATTN_I8: &str = "sol_infer_attn_i8";
pub const SOL_INFER_CLASSIFY_I8: &str = "sol_infer_classify_i8";
pub const SOL_INFER_LAYER_I8: &str = "sol_infer_layer_i8";
pub const SOL_INFER_ACCOUNT_READ: &str = "sol_infer_account_read";

/// Fixed cost per call (argument checks, memory translation).
pub const INFER_BASE_CU: u64 = 100;
/// Compute units are charged per this many multiply-adds. Placeholder until
/// calibrated against real CPU benchmarks (see the rollup README).
pub const MACS_PER_CU: u64 = 64;
/// Largest single call: ~67M multiply-adds (about 1.05M CU at the rate above).
pub const MAX_MACS: u64 = 1 << 26;
/// With |a|,|b| <= 128, k <= 131_071 keeps every i32 accumulator exact.
pub const MAX_K: u32 = 131_071;
/// Largest output (m·n·4 bytes): the largest account (10 MiB). The output must be
/// writable VM memory anyway, so this only bounds what a call can ask for.
pub const MAX_OUTPUT_BYTES: u64 = 10 * 1024 * 1024;

/// `sol_infer_layer_i8` flag, on a chain with big models: the weights are read in place from
/// one of the transaction's accounts, which the calling program must own. `w` then points to
/// `LAYER_WEIGHTS_REF_LEN` bytes: the account's address (32) and a u64 offset into its data,
/// where the layer's region starts.
pub const LAYER_WEIGHTS_BY_ACCOUNT: u32 = 1;
pub const LAYER_WEIGHTS_REF_LEN: u64 = 40;
/// On a chain with big models, the classifier's largest dim·vocab: what a layer may ask for.
pub const MAX_CLASSIFY_MACS_BIG: u64 = 1 << 28;
/// Most bytes one `sol_infer_account_read` copies (it is for headers, not for weights).
pub const MAX_ACCOUNT_READ: u64 = 1024;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum InferError {
    #[error("sol_infer: the account {0} isn't in this transaction")]
    NoSuchAccount(String),
    #[error("sol_infer: the account {0} isn't owned by the calling program")]
    NotOwned(String),
    #[error("sol_infer: {len} bytes at offset {offset} are outside the account's {have} bytes")]
    OutOfAccount { offset: u64, len: u64, have: u64 },
    #[error("sol_infer_account_read: {0} bytes exceeds the per-call maximum of {MAX_ACCOUNT_READ}")]
    ReadTooLarge(u64),
    #[error("sol_infer: matmul dimensions must be non-zero")]
    ZeroDimension,
    #[error("sol_infer: inner dimension {0} exceeds {MAX_K}; accumulators could overflow")]
    InnerDimensionTooLarge(u32),
    #[error("sol_infer: {0} multiply-adds exceeds the per-call maximum of {MAX_MACS}")]
    TooLarge(u128),
    #[error("sol_infer: a {0}-byte output exceeds the per-call maximum of {MAX_OUTPUT_BYTES}")]
    OutputTooLarge(u128),
    #[error("sol_infer: unsupported flags {0:#x} (must be 0)")]
    UnsupportedFlags(u64),
    #[error("sol_infer_attn: head size {hs}, {ms} cache positions, {t_len} attended: need 1 <= hs <= 64, 1 <= t_len <= ms <= 4096")]
    BadAttention { hs: u32, ms: u32, t_len: u32 },
    #[error("sol_infer_classify: dim {dim}, vocab {vocab}, min_p {min_p}, flags {flags:#x}: need 1 <= dim <= 4096, 2 <= vocab <= 65535, dim·vocab <= {MAX_MACS} ({MAX_CLASSIFY_MACS_BIG} on a chain with big models), min_p <= 65536, flags 0")]
    BadClassify { dim: u32, vocab: u32, min_p: u32, flags: u64 },
    #[error("sol_infer_layer: dim {dim}, hidden {hidden}, heads {heads}/{kv_heads}, position {pos} of {max_seq} (context {seq_len}): not a layer the Neuron LLM can run, or flags set")]
    BadLayer { dim: u32, hidden: u32, heads: u32, kv_heads: u32, seq_len: u32, pos: u32, max_seq: u32 },
}

/// Validate dims; returns the number of multiply-adds. Exact for any u32 inputs
/// (u128 math: three u32 factors can't overflow it).
pub fn check_dims(m: u32, k: u32, n: u32) -> Result<u64, InferError> {
    if m == 0 || k == 0 || n == 0 {
        return Err(InferError::ZeroDimension);
    }
    if k > MAX_K {
        return Err(InferError::InnerDimensionTooLarge(k));
    }
    let macs = m as u128 * k as u128 * n as u128;
    if macs > MAX_MACS as u128 {
        return Err(InferError::TooLarge(macs));
    }
    let out_bytes = m as u128 * n as u128 * 4;
    if out_bytes > MAX_OUTPUT_BYTES as u128 {
        return Err(InferError::OutputTooLarge(out_bytes));
    }
    Ok(macs as u64)
}

/// Only flags = 0 is defined; anything else is reserved for future variants.
pub fn check_flags(flags: u64) -> Result<(), InferError> {
    if flags != 0 {
        return Err(InferError::UnsupportedFlags(flags));
    }
    Ok(())
}

pub fn matmul_cost(macs: u64) -> u64 {
    INFER_BASE_CU + macs.div_ceil(MACS_PER_CU)
}

/// Reference implementation.
pub fn matmul_i8(a: &[i8], b: &[i8], m: usize, k: usize, n: usize) -> Vec<i32> {
    let mut out = vec![0u8; m * n * 4];
    matmul_i8_into(a, b, m, k, n, &mut out);
    out.chunks(4).map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

/// What the syscall runs: writes m×n little-endian i32 into `out` (m·n·4 bytes),
/// one row at a time, so it needs only one row of scratch space.
pub fn matmul_i8_into(a: &[i8], b: &[i8], m: usize, k: usize, n: usize, out: &mut [u8]) {
    assert_eq!(a.len(), m * k, "a must be m*k");
    assert_eq!(b.len(), k * n, "b must be k*n");
    assert_eq!(out.len(), m * n * 4, "out must be m*n*4 bytes");
    let mut acc = vec![0i32; n];
    for (i, dst) in out.chunks_exact_mut(n * 4).enumerate() {
        acc.fill(0);
        let row = &a[i * k..(i + 1) * k];
        // i-t-j loop order: streams b row by row (cache friendly).
        for (t, &av) in row.iter().enumerate() {
            let av = av as i32;
            let brow = &b[t * n..(t + 1) * n];
            for (d, &bv) in acc.iter_mut().zip(brow) {
                *d += av * bv as i32;
            }
        }
        for (bytes, v) in dst.chunks_exact_mut(4).zip(&acc) {
            bytes.copy_from_slice(&v.to_le_bytes());
        }
    }
}

// ---- sol_infer_attn_i8 -------------------------------------------------------------
//
// One attention head of the Neuron LLM (`neuron_llm_core::forward::attend_head`), run
// natively. The program's bytecode build runs the same function in the VM, so both give
// identical results. Arguments are a 72-byte struct in VM memory (all little-endian):
//
//   q, keys_t, kam, vals, vscale, out   six u64 VM addresses
//   aq                                  i64, the query's scale (Q16)
//   hs, ms, t_len, flags                u32: head size, cache positions, attended positions, 0
//
//   q      hs int8                  keys_t  hs rows of ms int8 (only the first t_len read)
//   kam    t_len i32                vals    t_len × hs int8         vscale  t_len i32
//   out    hs i32 (written, Q16)

pub const ATTN_ARGS_LEN: u64 = 72;
/// Per attended position: 2·hs multiply-adds (scores and values) plus the equivalent of 16
/// for the exponent and normalization, charged at `MACS_PER_CU`.
pub const ATTN_EXP_MACS: u64 = 16;
pub const MAX_ATTN_HEAD: u32 = 64;
pub const MAX_ATTN_POSITIONS: u32 = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttnArgs {
    pub q: u64,
    pub keys_t: u64,
    pub kam: u64,
    pub vals: u64,
    pub vscale: u64,
    pub out: u64,
    pub aq: i64,
    pub hs: u32,
    pub ms: u32,
    pub t_len: u32,
    pub flags: u32,
}

impl AttnArgs {
    pub fn parse(b: &[u8]) -> AttnArgs {
        let u64_at = |i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
        let u32_at = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
        AttnArgs {
            q: u64_at(0),
            keys_t: u64_at(8),
            kam: u64_at(16),
            vals: u64_at(24),
            vscale: u64_at(32),
            out: u64_at(40),
            aq: u64_at(48) as i64,
            hs: u32_at(56),
            ms: u32_at(60),
            t_len: u32_at(64),
            flags: u32_at(68),
        }
    }

    pub fn check(&self) -> Result<(), InferError> {
        check_flags(self.flags as u64)?;
        let ok = (1..=MAX_ATTN_HEAD).contains(&self.hs) && (1..=MAX_ATTN_POSITIONS).contains(&self.ms) && (1..=self.ms).contains(&self.t_len);
        if ok {
            Ok(())
        } else {
            Err(InferError::BadAttention { hs: self.hs, ms: self.ms, t_len: self.t_len })
        }
    }
}

pub fn attn_cost(hs: u32, t_len: u32) -> u64 {
    INFER_BASE_CU + (t_len as u64 * (2 * hs as u64 + ATTN_EXP_MACS)).div_ceil(MACS_PER_CU)
}

type SyscallError = Box<dyn std::error::Error>;

/// Copy `len` bytes out of VM memory.
fn read_vm(memory_mapping: &MemoryMapping, vm_addr: u64, len: u64) -> Result<Vec<u8>, SyscallError> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let host = Result::<u64, _>::from(memory_mapping.map(AccessType::Load, vm_addr, len))?;
    // SAFETY: `map` checked that [vm_addr, vm_addr+len) is a readable VM region and
    // returned its host address; we copy immediately.
    Ok(unsafe { std::slice::from_raw_parts(host as *const u8, len as usize) }.to_vec())
}

declare_builtin_function!(
    /// out[m×n] (i32) = a[m×k] (i8) · b[k×n] (i8); dims = [m, k, n] (u32 LE); flags = 0.
    SyscallInferMatmulI8,
    fn rust(
        invoke_context: &mut InvokeContext,
        a_addr: u64,
        b_addr: u64,
        out_addr: u64,
        dims_addr: u64,
        flags: u64,
        memory_mapping: &mut MemoryMapping,
    ) -> Result<u64, SyscallError> {
        check_flags(flags)?;
        let dims = read_vm(memory_mapping, dims_addr, 12)?;
        let dim = |i: usize| u32::from_le_bytes([dims[i], dims[i + 1], dims[i + 2], dims[i + 3]]);
        let (m, k, n) = (dim(0), dim(4), dim(8));
        let macs = check_dims(m, k, n)?;
        // Charge before doing the work.
        invoke_context.consume_checked(matmul_cost(macs))?;

        let (m, k, n) = (m as usize, k as usize, n as usize);
        // Map the output before allocating anything: a call whose output isn't
        // writable VM memory fails here, having cost only the copy of `dims`.
        let out_len = (m * n * 4) as u64;
        let out_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Store, out_addr, out_len))?;
        // Inputs are copied out (they are VM memory already, so bounded by it), which
        // keeps overlapping input and output buffers well defined.
        let a: Vec<i8> = read_vm(memory_mapping, a_addr, (m * k) as u64)?.into_iter().map(|x| x as i8).collect();
        let b: Vec<i8> = read_vm(memory_mapping, b_addr, (k * n) as u64)?.into_iter().map(|x| x as i8).collect();
        // SAFETY: `map` checked that [out_addr, out_addr+out_len) is a writable VM
        // region and returned its host address; nothing else accesses VM memory
        // while the syscall runs, and the inputs were copied above.
        let out = unsafe { std::slice::from_raw_parts_mut(out_host as *mut u8, out_len as usize) };
        matmul_i8_into(&a, &b, m, k, n, out);
        Ok(0)
    }
);

fn vm_add(base: u64, off: u64) -> Result<u64, SyscallError> {
    base.checked_add(off).ok_or_else(|| "sol_infer_attn: address overflow".into())
}

declare_builtin_function!(
    /// One attention head of the Neuron LLM; see the argument layout above.
    SyscallInferAttnI8,
    fn rust(
        invoke_context: &mut InvokeContext,
        args_addr: u64,
        _arg2: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
        memory_mapping: &mut MemoryMapping,
    ) -> Result<u64, SyscallError> {
        let a = AttnArgs::parse(&read_vm(memory_mapping, args_addr, ATTN_ARGS_LEN)?);
        a.check()?;
        // Charge before doing the work.
        invoke_context.consume_checked(attn_cost(a.hs, a.t_len))?;

        let (hs, ms, t) = (a.hs as u64, a.ms as u64, a.t_len as u64);
        // Map the output first: a call whose output isn't writable VM memory fails here.
        let out_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Store, a.out, hs * 4))?;
        // Inputs are copied out, so overlapping buffers stay well defined. Of the keys, only
        // the first t_len positions of each row are read (a compact hs × t_len copy).
        let q: Vec<i8> = read_vm(memory_mapping, a.q, hs)?.into_iter().map(|x| x as i8).collect();
        let mut keys = Vec::with_capacity((hs * t) as usize);
        for d in 0..hs {
            keys.extend(read_vm(memory_mapping, vm_add(a.keys_t, d * ms)?, t)?.into_iter().map(|x| x as i8));
        }
        let kam = read_vm(memory_mapping, a.kam, t * 4)?;
        let vals = read_vm(memory_mapping, a.vals, t * hs)?;
        let vscale = read_vm(memory_mapping, a.vscale, t * 4)?;

        let head = Head { q: &q, aq: a.aq, keys_t: &keys, ksums: &[], kam: &kam, vals: &vals, vscale: &vscale, hs: hs as usize, ms: t as usize, t_len: t as usize };
        let (mut dots, mut att) = (vec![0i32; t as usize], vec![0i32; t as usize]);
        let mut out = [0i32; MAX_ATTN_HEAD as usize];
        attend_head(&mut Reference, &head, &mut dots, &mut att, &mut out[..hs as usize]);
        // SAFETY: `map` checked that [out, out + hs·4) is a writable VM region; nothing else
        // touches VM memory while the syscall runs, and the inputs were copied above.
        let dst = unsafe { std::slice::from_raw_parts_mut(out_host as *mut u8, (hs * 4) as usize) };
        for (d, v) in dst.chunks_exact_mut(4).zip(&out) {
            d.copy_from_slice(&v.to_le_bytes());
        }
        Ok(0)
    }
);

// ---- sol_infer_classify_i8 ---------------------------------------------------------
//
// A position's final unit of the Neuron LLM (`neuron_llm_core::forward::classify_slices`):
// final norm, classifier and token pick, run natively. The program's bytecode build runs the
// same function in the VM, so both pick the same token and leave the same generator state.
// With a 32,000-token vocabulary the per-token loops alone are more than a transaction's
// compute in bytecode. Arguments are a 72-byte struct in VM memory (all little-endian):
//
//   x, rms, w, m, rng, out                six u64 VM addresses
//   dim, vocab, temp_q16, min_p_q16       u32
//   flags, n_blocks                       u32: flags 0; n_blocks 0 for one block
//
//   x    dim i32 (Q16)     rms  dim i32 (Q16)     w  dim × vocab int8     m  vocab i32
//   With n_blocks > 0, the classifier is in blocks of columns (a big vocabulary spans several
//   accounts): w points to n_blocks entries of (weights u64, multipliers u64, columns u32,
//   0 u32), whose columns add up to vocab, and m is unused.
//   rng  u64, the session's xorshift64* state (read, and written back advanced if it sampled)
//   out  u32 (written: the token)

pub const CLASSIFY_ARGS_LEN: u64 = 72;
/// With flag bit 0 (a repetition penalty), the struct goes on: `recent` (u64 VM address of u16
/// token ids), `n_recent` (u32, at most `MAX_REPEAT_WINDOW`), `repeat_q16` (u32).
pub const CLASSIFY_ARGS_LEN_REPEAT: u64 = 88;
pub const CLASSIFY_REPEAT: u32 = 1;
/// Per vocabulary entry, the equivalent of this many multiply-adds for the rescale, the
/// exponent and the draw, charged at `MACS_PER_CU` with the classifier's dim·vocab.
pub const CLASSIFY_TOKEN_MACS: u64 = 16;
pub const MAX_CLASSIFY_DIM: u32 = 4096;
pub const MAX_CLASSIFY_VOCAB: u32 = 65535;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClassifyArgs {
    pub x: u64,
    pub rms: u64,
    pub w: u64,
    pub m: u64,
    pub rng: u64,
    pub out: u64,
    pub dim: u32,
    pub vocab: u32,
    pub temp_q16: u32,
    pub min_p_q16: u32,
    pub flags: u32,
    /// Classifier blocks listed at `w` (0: `w` and `m` are the one block).
    pub reserved: u32,
    /// The repetition penalty (flag bit 0): recent token ids and its strength.
    pub recent: u64,
    pub n_recent: u32,
    pub repeat_q16: u32,
}

impl ClassifyArgs {
    pub fn parse(b: &[u8]) -> ClassifyArgs {
        let u64_at = |i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
        let u32_at = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
        ClassifyArgs {
            x: u64_at(0),
            rms: u64_at(8),
            w: u64_at(16),
            m: u64_at(24),
            rng: u64_at(32),
            out: u64_at(40),
            dim: u32_at(48),
            vocab: u32_at(52),
            temp_q16: u32_at(56),
            min_p_q16: u32_at(60),
            flags: u32_at(64),
            reserved: u32_at(68),
            recent: if b.len() >= 88 { u64_at(72) } else { 0 },
            n_recent: if b.len() >= 88 { u32_at(80) } else { 0 },
            repeat_q16: if b.len() >= 88 { u32_at(84) } else { 0 },
        }
    }

    /// min_p above 1.0 could leave no token with any weight (the pick divides by the total),
    /// so it's refused, as StartSession refuses it.
    pub fn check(&self) -> Result<(), InferError> {
        self.check_within(MAX_MACS)
    }

    /// [`ClassifyArgs::check`] with the classifier's largest dim·vocab given.
    pub fn check_within(&self, max_macs: u64) -> Result<(), InferError> {
        let ok = self.flags & !CLASSIFY_REPEAT == 0
            && self.n_recent as usize <= neuron_llm_core::forward::MAX_REPEAT_WINDOW
            && self.reserved as usize <= neuron_llm_core::layout::MAX_EMB_BLOCKS
            && (1..=MAX_CLASSIFY_DIM).contains(&self.dim)
            && (2..=MAX_CLASSIFY_VOCAB).contains(&self.vocab)
            && self.dim as u64 * self.vocab as u64 <= max_macs
            && self.min_p_q16 <= 1 << 16;
        if ok {
            Ok(())
        } else {
            Err(InferError::BadClassify { dim: self.dim, vocab: self.vocab, min_p: self.min_p_q16, flags: ((self.reserved as u64) << 32) | self.flags as u64 })
        }
    }
}

pub fn classify_cost(dim: u32, vocab: u32) -> u64 {
    INFER_BASE_CU + (dim as u64 * vocab as u64 + vocab as u64 * CLASSIFY_TOKEN_MACS).div_ceil(MACS_PER_CU)
}

/// The repetition penalty's extra work: a pass over the recent tokens, and another over the
/// vocabulary for the new top token.
pub fn repeat_cost(vocab: u32, n_recent: u32) -> u64 {
    if n_recent == 0 {
        0
    } else {
        (n_recent as u64 * n_recent as u64 + vocab as u64).div_ceil(MACS_PER_CU)
    }
}

declare_builtin_function!(
    /// A position's final norm, classifier and token pick; see the argument layout above.
    SyscallInferClassifyI8,
    fn rust(
        invoke_context: &mut InvokeContext,
        args_addr: u64,
        _arg2: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
        memory_mapping: &mut MemoryMapping,
    ) -> Result<u64, SyscallError> {
        infer_classify(invoke_context, args_addr, memory_mapping, MAX_MACS)
    }
);

declare_builtin_function!(
    /// [`SyscallInferClassifyI8`] on a chain with big models: the classifier may be as big as
    /// a layer.
    SyscallInferClassifyI8Big,
    fn rust(
        invoke_context: &mut InvokeContext,
        args_addr: u64,
        _arg2: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
        memory_mapping: &mut MemoryMapping,
    ) -> Result<u64, SyscallError> {
        infer_classify(invoke_context, args_addr, memory_mapping, MAX_CLASSIFY_MACS_BIG)
    }
);

fn infer_classify(invoke_context: &mut InvokeContext, args_addr: u64, memory_mapping: &mut MemoryMapping, max_macs: u64) -> Result<u64, SyscallError> {
    {
        let mut a = ClassifyArgs::parse(&read_vm(memory_mapping, args_addr, CLASSIFY_ARGS_LEN)?);
        if a.flags & CLASSIFY_REPEAT != 0 {
            a = ClassifyArgs::parse(&read_vm(memory_mapping, args_addr, CLASSIFY_ARGS_LEN_REPEAT)?);
        }
        a.check_within(max_macs)?;
        // Charge before doing the work.
        invoke_context.consume_checked(classify_cost(a.dim, a.vocab) + repeat_cost(a.vocab, a.n_recent))?;

        let (dim, vocab) = (a.dim as u64, a.vocab as u64);
        // Map both outputs first: a call whose outputs aren't writable VM memory fails here.
        let out_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Store, a.out, 4))?;
        let rng_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Store, a.rng, 8))?;
        // The small inputs are copied out. The classifier (up to 64 MiB) is read in place:
        // nothing is written until the pick is done, so overlapping buffers can't change it.
        let x: Vec<i32> = read_vm(memory_mapping, a.x, dim * 4)?.chunks_exact(4).map(|c| i32::from_le_bytes(c.try_into().unwrap())).collect();
        let rms = read_vm(memory_mapping, a.rms, dim * 4)?;
        let mut rng = u64::from_le_bytes(read_vm(memory_mapping, a.rng, 8)?.try_into().unwrap());
        // The blocks: one (w, m), or a table of them at w.
        let blocks: Vec<(u64, u64, u64)> = if a.reserved == 0 {
            vec![(a.w, a.m, vocab)]
        } else {
            let t = read_vm(memory_mapping, a.w, a.reserved as u64 * 24)?;
            t.chunks_exact(24).map(|e| (u64::from_le_bytes(e[0..8].try_into().unwrap()), u64::from_le_bytes(e[8..16].try_into().unwrap()), u32::from_le_bytes(e[16..20].try_into().unwrap()) as u64)).collect()
        };
        if blocks.iter().map(|b| b.2).sum::<u64>() != vocab || blocks.iter().any(|b| b.2 == 0) {
            return Err(InferError::BadClassify { dim: a.dim, vocab: a.vocab, min_p: a.min_p_q16, flags: a.reserved as u64 }.into());
        }
        let mut views = Vec::with_capacity(blocks.len());
        for &(w_a, m_a, cols) in &blocks {
            let w_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Load, w_a, dim * cols))?;
            let m_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Load, m_a, cols * 4))?;
            // SAFETY: `map` checked that both ranges are readable VM regions and returned their
            // host addresses; the VM doesn't run while the syscall does, and nothing below
            // writes VM memory until these borrows end.
            let (w, m) = unsafe { (std::slice::from_raw_parts(w_host as *const i8, (dim * cols) as usize), std::slice::from_raw_parts(m_host as *const u8, (cols * 4) as usize)) };
            views.push(MatView { w, m, s: &[], k: dim as usize, n: cols as usize });
        }

        let recent: Vec<u16> = if a.n_recent == 0 { vec![] } else { read_vm(memory_mapping, a.recent, a.n_recent as u64 * 2)?.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect() };
        let (d, v) = (dim as usize, vocab as usize);
        let input = ClassifyIn { x: &x, rms: &rms, emb: &views, temp_q16: a.temp_q16, min_p_q16: a.min_p_q16, recent: &recent, repeat_q16: a.repeat_q16 };
        let (mut xb, mut qa, mut acc) = (vec![0i32; d], vec![0i8; d], vec![0i32; v]);
        let token = classify_slices(&mut Reference, &input, &mut rng, &mut xb, &mut qa, &mut acc);
        // SAFETY: `map` checked that [out, out+4) and [rng, rng+8) are writable VM regions;
        // the borrows of VM memory above have ended.
        unsafe {
            std::slice::from_raw_parts_mut(out_host as *mut u8, 4).copy_from_slice(&token.to_le_bytes());
            std::slice::from_raw_parts_mut(rng_host as *mut u8, 8).copy_from_slice(&rng.to_le_bytes());
        }
        Ok(0)
    }
}

// ---- sol_infer_layer_i8 ------------------------------------------------------------
//
// One transformer layer of the Neuron LLM (`neuron_llm_core::forward::layer_slices`), run
// natively: norms, matmuls, RoPE, the key/value cache append, attention, the feed-forward. The
// program's bytecode build runs the same function in the VM, so the residual and the cache come
// out identical; natively, all of the per-element work between the matmuls costs no bytecode.
// Arguments are a 104-byte struct in VM memory (all little-endian):
//
//   x, w, rope, kt, vc, ks, kam, va             eight u64 VM addresses
//   dim, hidden, n_heads, n_kv_heads, seq_len   u32
//   attn_mult                                   i32
//   pos, max_seq, flags, reserved               u32 (reserved 0; flags 0, or on a chain with
//                                               big models LAYER_WEIGHTS_BY_ACCOUNT)
//
//   x     dim i32, the residual (read, and written back)
//   w     the layer's region of the model blob (Layout::layer_stride bytes); with
//         LAYER_WEIGHTS_BY_ACCOUNT, 40 bytes instead: the address of one of the transaction's
//         accounts (owned by the calling program) and a u64 offset into its data, where the
//         region is read in place
//   rope  seq_len × head_size/2 (cos, sin) i32 pairs
//   kt, vc   n_kv_heads × max_seq × head_size int8 (keys transposed per slot, values by row)
//   ks, kam, va   n_kv_heads × max_seq i32
// Of the cache, only position `pos`'s entries are written.

pub const LAYER_ARGS_LEN: u64 = 104;
/// Per element of the residual and the feed-forward, the equivalent of this many multiply-adds
/// for the norms, quantizing, RoPE and SiLU, charged at `MACS_PER_CU` with the matmuls.
pub const LAYER_ELEMENT_MACS: u64 = 64;
/// Most multiply-adds one layer call may ask for (a 1B-class layer is ~30M).
pub const MAX_LAYER_MACS: u64 = 1 << 28;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerArgs {
    pub ptr: [u64; 8],
    pub dim: u32,
    pub hidden: u32,
    pub n_heads: u32,
    pub n_kv_heads: u32,
    pub seq_len: u32,
    pub attn_mult: i32,
    pub pos: u32,
    pub max_seq: u32,
    pub flags: u32,
    pub reserved: u32,
}

impl LayerArgs {
    pub fn parse(b: &[u8]) -> LayerArgs {
        let u64_at = |i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
        let u32_at = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
        let mut ptr = [0u64; 8];
        for (i, p) in ptr.iter_mut().enumerate() {
            *p = u64_at(i * 8);
        }
        LayerArgs {
            ptr,
            dim: u32_at(64),
            hidden: u32_at(68),
            n_heads: u32_at(72),
            n_kv_heads: u32_at(76),
            seq_len: u32_at(80),
            attn_mult: u32_at(84) as i32,
            pos: u32_at(88),
            max_seq: u32_at(92),
            flags: u32_at(96),
            reserved: u32_at(100),
        }
    }

    /// The layer's config (the fields a layer reads), if it's one the core can run.
    pub fn config(&self) -> Result<Config, InferError> {
        self.config_on(false)
    }

    /// [`LayerArgs::config`] on a chain with or without big models: with them, the weights
    /// may be read from an account (`LAYER_WEIGHTS_BY_ACCOUNT`).
    pub fn config_on(&self, big_models: bool) -> Result<Config, InferError> {
        let cfg = Config {
            dim: self.dim as usize,
            hidden: self.hidden as usize,
            n_layers: 1,
            n_heads: self.n_heads as usize,
            n_kv_heads: self.n_kv_heads as usize,
            vocab: 3,
            seq_len: self.seq_len as usize,
            attn_mult: self.attn_mult,
            bos: 0,
            eos: 0,
            emb_block_cols: 0,
        };
        let ok = (self.flags == 0 || (big_models && self.flags == LAYER_WEIGHTS_BY_ACCOUNT))
            && self.reserved == 0
            && cfg.validate().is_ok()
            && self.max_seq >= 1
            && self.max_seq <= self.seq_len
            && self.pos < self.max_seq
            && layer_macs(&cfg) <= MAX_LAYER_MACS;
        if ok {
            Ok(cfg)
        } else {
            Err(InferError::BadLayer { dim: self.dim, hidden: self.hidden, heads: self.n_heads, kv_heads: self.n_kv_heads, seq_len: self.seq_len, pos: self.pos, max_seq: self.max_seq })
        }
    }
}

fn layer_macs(c: &Config) -> u64 {
    (c.dim * (2 * c.dim + 2 * c.kv_dim()) + 3 * c.dim * c.hidden) as u64
}

pub fn layer_cost(c: &Config, pos: u32) -> u64 {
    let attention = c.n_heads as u64 * (pos as u64 + 1) * (2 * c.head_size() as u64 + ATTN_EXP_MACS);
    INFER_BASE_CU + (layer_macs(c) + attention + (c.dim + c.hidden) as u64 * LAYER_ELEMENT_MACS).div_ceil(MACS_PER_CU)
}

declare_builtin_function!(
    /// One transformer layer of the Neuron LLM; see the argument layout above.
    SyscallInferLayerI8,
    fn rust(
        invoke_context: &mut InvokeContext,
        args_addr: u64,
        _arg2: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
        memory_mapping: &mut MemoryMapping,
    ) -> Result<u64, SyscallError> {
        infer_layer(invoke_context, args_addr, memory_mapping, false)
    }
);

declare_builtin_function!(
    /// [`SyscallInferLayerI8`] on a chain with big models: the weights may be read in place
    /// from one of the transaction's accounts.
    SyscallInferLayerI8Big,
    fn rust(
        invoke_context: &mut InvokeContext,
        args_addr: u64,
        _arg2: u64,
        _arg3: u64,
        _arg4: u64,
        _arg5: u64,
        memory_mapping: &mut MemoryMapping,
    ) -> Result<u64, SyscallError> {
        infer_layer(invoke_context, args_addr, memory_mapping, true)
    }
);

/// The calling program's address.
fn caller(invoke_context: &InvokeContext) -> Result<Pubkey, SyscallError> {
    Ok(*invoke_context.transaction_context.get_current_instruction_context()?.get_program_key()?)
}

fn infer_layer(invoke_context: &mut InvokeContext, args_addr: u64, memory_mapping: &mut MemoryMapping, big_models: bool) -> Result<u64, SyscallError> {
    {
        let a = LayerArgs::parse(&read_vm(memory_mapping, args_addr, LAYER_ARGS_LEN)?);
        let cfg = a.config_on(big_models)?;
        // Charge before doing the work.
        invoke_context.consume_checked(layer_cost(&cfg, a.pos))?;

        let (dim, hs, ms, kvh) = (cfg.dim as u64, cfg.head_size() as u64, a.max_seq as u64, cfg.n_kv_heads as u64);
        let stride = Layout::new(&cfg).layer_stride as u64;
        let rope_len = cfg.seq_len as u64 * (hs / 2) * 8;
        let [x_a, w_a, rope_a, kt_a, vc_a, ks_a, kam_a, va_a] = a.ptr;
        let (kvb, kvs) = (kvh * ms * hs, kvh * ms * 4);
        // Map everything written first: a call whose outputs aren't writable fails here.
        let x_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Store, x_a, dim * 4))?;
        let w_host = |addr: u64, len: u64| Result::<u64, _>::from(memory_mapping.map(AccessType::Store, addr, len));
        let (kt_h, vc_h, ks_h, kam_h, va_h) = (w_host(kt_a, kvb)?, w_host(vc_a, kvb)?, w_host(ks_a, kvs)?, w_host(kam_a, kvs)?, w_host(va_a, kvs)?);
        // The cache and the residual are copied in (the layer reads earlier positions and
        // rewrites this one); the weights and the RoPE table are read in place.
        // SAFETY: each `map` above checked its range is writable VM memory and returned its host
        // address; the VM doesn't run during the syscall, and these copies end before any write.
        let copy = |h: u64, len: u64| unsafe { std::slice::from_raw_parts(h as *const u8, len as usize) }.to_vec();
        let (mut kt, mut vc, mut ks, mut kam, mut va) = (copy(kt_h, kvb), copy(vc_h, kvb), copy(ks_h, kvs), copy(kam_h, kvs), copy(va_h, kvs));
        let x: Vec<i32> = copy(x_host, dim * 4).chunks_exact(4).map(|c| i32::from_le_bytes(c.try_into().unwrap())).collect();
        let rl = Result::<u64, _>::from(memory_mapping.map(AccessType::Load, rope_a, rope_len))?;
        // SAFETY: as above, for a readable range; nothing writes VM memory while it lives.
        let rope = unsafe { std::slice::from_raw_parts(rl as *const u8, rope_len as usize) };
        // The weights: in VM memory, or in one of the transaction's accounts, where they are
        // read in place. The account stays borrowed until the layer is done; a program's own
        // accounts aren't borrowed while it runs (it works on copies in VM memory), and
        // nothing here writes an account.
        let accounts = std::rc::Rc::clone(invoke_context.transaction_context.accounts());
        let held;
        let w: &[u8] = if a.flags & LAYER_WEIGHTS_BY_ACCOUNT != 0 {
            let r = read_vm(memory_mapping, w_a, LAYER_WEIGHTS_REF_LEN)?;
            let key = Pubkey::new_from_array(r[..32].try_into().expect("32 bytes"));
            let offset = u64::from_le_bytes(r[32..40].try_into().expect("8 bytes"));
            let program = caller(invoke_context)?;
            let index = invoke_context.transaction_context.find_index_of_account(&key).ok_or_else(|| InferError::NoSuchAccount(key.to_string()))?;
            held = accounts.try_borrow(index)?;
            if held.owner() != &program {
                return Err(InferError::NotOwned(key.to_string()).into());
            }
            let data = held.data();
            let end = offset.checked_add(stride).filter(|&e| e <= data.len() as u64).ok_or(InferError::OutOfAccount { offset, len: stride, have: data.len() as u64 })?;
            &data[offset as usize..end as usize]
        } else {
            let wl = Result::<u64, _>::from(memory_mapping.map(AccessType::Load, w_a, stride))?;
            // SAFETY: as above, for a readable range; nothing writes VM memory while it lives.
            unsafe { std::slice::from_raw_parts(wl as *const u8, stride as usize) }
        };

        let (ni, nb) = Scratch::sizes(&cfg, a.max_seq as usize);
        let (mut i32s, mut i8s) = (vec![0i32; ni], vec![0i8; nb]);
        let mut s = Scratch::new(&cfg, a.max_seq as usize, &mut i32s, &mut i8s);
        s.x.copy_from_slice(&x);
        let li = LayerIn { cfg, w, remote: None, rope, pos: a.pos as usize, max_seq: a.max_seq as usize };
        let mut kv = LayerKv { kt: &mut kt, vc: &mut vc, ks: &mut ks, kam: &mut kam, va: &mut va };
        layer_slices(&mut Reference, &li, &mut kv, &mut s, &mut ());

        // Write back the residual and this position's cache entries only.
        let pos = a.pos as usize;
        let (hs, ms) = (hs as usize, ms as usize);
        // SAFETY: the host ranges were checked writable above; the borrows of VM memory (w,
        // rope) end here, and each write stays inside its mapped range.
        unsafe {
            let out = |h: u64, off: usize, src: &[u8]| std::ptr::copy_nonoverlapping(src.as_ptr(), (h as *mut u8).add(off), src.len());
            let xb: Vec<u8> = s.x.iter().flat_map(|v| v.to_le_bytes()).collect();
            out(x_host, 0, &xb);
            for k in 0..cfg.n_kv_heads {
                let base = k * ms;
                for d in 0..hs {
                    let o = base * hs + d * ms + pos;
                    out(kt_h, o, &kt[o..o + 1]);
                }
                let o = (base + pos) * hs;
                out(vc_h, o, &vc[o..o + hs]);
                let o = (base + pos) * 4;
                out(ks_h, o, &ks[o..o + 4]);
                out(kam_h, o, &kam[o..o + 4]);
                out(va_h, o, &va[o..o + 4]);
            }
        }
        Ok(0)
    }
}

// ---- sol_infer_account_read --------------------------------------------------------
//
// On a chain with big models. A program's own accounts reach it as copies in VM memory, and
// Solana's loader refuses to hand it one over 10 MiB, so a big model's layers are in the
// transaction without being the program's instruction accounts. This lets the program read a
// few bytes of such an account (its header, to see which part of which model it is) before it
// asks `sol_infer_layer_i8` to run a layer from it.
//
//   sol_infer_account_read(key, offset, dst, len) -> 0, or 1 if the account isn't in the
//   transaction (nothing is written)
//     key     32 bytes in VM memory: the account's address
//     offset  where in the account's data to read
//     dst     `len` writable bytes in VM memory (at most MAX_ACCOUNT_READ)
//
// The account must be owned by the calling program: it reads its own state, nothing else's.

pub fn account_read_cost(len: u64) -> u64 {
    INFER_BASE_CU + len.div_ceil(MACS_PER_CU)
}

declare_builtin_function!(
    /// Reads bytes of one of the transaction's accounts; see the layout above.
    SyscallInferAccountRead,
    fn rust(
        invoke_context: &mut InvokeContext,
        key_addr: u64,
        offset: u64,
        dst_addr: u64,
        len: u64,
        _arg5: u64,
        memory_mapping: &mut MemoryMapping,
    ) -> Result<u64, SyscallError> {
        if len > MAX_ACCOUNT_READ {
            return Err(InferError::ReadTooLarge(len).into());
        }
        // Charge before doing the work.
        invoke_context.consume_checked(account_read_cost(len))?;
        let key = Pubkey::new_from_array(read_vm(memory_mapping, key_addr, 32)?.try_into().expect("32 bytes"));
        // Map the output first: a call whose output isn't writable VM memory fails here.
        let dst_host = if len == 0 { 0 } else { Result::<u64, _>::from(memory_mapping.map(AccessType::Store, dst_addr, len))? };
        let program = caller(invoke_context)?;
        let Some(index) = invoke_context.transaction_context.find_index_of_account(&key) else {
            return Ok(1);
        };
        let accounts = std::rc::Rc::clone(invoke_context.transaction_context.accounts());
        let account = accounts.try_borrow(index)?;
        if account.owner() != &program {
            return Err(InferError::NotOwned(key.to_string()).into());
        }
        let data = account.data();
        let end = offset.checked_add(len).filter(|&e| e <= data.len() as u64).ok_or(InferError::OutOfAccount { offset, len, have: data.len() as u64 })?;
        if len > 0 {
            // SAFETY: `map` checked that [dst, dst+len) is writable VM memory and returned its
            // host address; the source is the account's own buffer, which can't be VM memory.
            unsafe { std::ptr::copy_nonoverlapping(data[offset as usize..end as usize].as_ptr(), dst_host as *mut u8, len as usize) };
        }
        Ok(0)
    }
);

/// The standard Solana syscall set for this feature set, plus Neuron's `sol_infer` syscalls:
/// with `big_models`, the ones a chain with room for big models has (see the module docs).
pub fn runtime_environment(feature_set: &SVMFeatureSet, big_models: bool) -> BuiltinProgram<InvokeContext<'static>> {
    let budget = SVMTransactionExecutionBudget::new_with_defaults(feature_set.raise_cpi_nesting_limit_to_8);
    let mut env = create_program_runtime_environment_v1(feature_set, &budget, false, false)
        .expect("standard syscalls register");
    env.register_function(SOL_INFER_MATMUL_I8, SyscallInferMatmulI8::vm)
        .expect("sol_infer_matmul_i8 registers");
    env.register_function(SOL_INFER_ATTN_I8, SyscallInferAttnI8::vm)
        .expect("sol_infer_attn_i8 registers");
    if big_models {
        env.register_function(SOL_INFER_CLASSIFY_I8, SyscallInferClassifyI8Big::vm)
            .expect("sol_infer_classify_i8 registers");
        env.register_function(SOL_INFER_LAYER_I8, SyscallInferLayerI8Big::vm)
            .expect("sol_infer_layer_i8 registers");
        env.register_function(SOL_INFER_ACCOUNT_READ, SyscallInferAccountRead::vm)
            .expect("sol_infer_account_read registers");
    } else {
        env.register_function(SOL_INFER_CLASSIFY_I8, SyscallInferClassifyI8::vm)
            .expect("sol_infer_classify_i8 registers");
        env.register_function(SOL_INFER_LAYER_I8, SyscallInferLayerI8::vm)
            .expect("sol_infer_layer_i8 registers");
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matmul_matches_naive() {
        let (m, k, n) = (3, 4, 2);
        let a: Vec<i8> = vec![1, -2, 3, -4, 5, 6, -7, 8, -128, 127, 0, 1];
        let b: Vec<i8> = vec![1, 2, -3, 4, 5, -6, 7, 8];
        let out = matmul_i8(&a, &b, m, k, n);
        for i in 0..m {
            for j in 0..n {
                let want: i32 = (0..k).map(|t| a[i * k + t] as i32 * b[t * n + j] as i32).sum();
                assert_eq!(out[i * n + j], want);
            }
        }
    }

    #[test]
    fn extreme_values_stay_exact_at_max_k() {
        // Worst case: every product is (-128)·(-128) = 16384.
        let k = MAX_K as usize;
        let out = matmul_i8(&vec![-128i8; k], &vec![-128i8; k], 1, k, 1);
        assert_eq!(out[0] as i64, 16384 * k as i64);
    }

    #[test]
    fn dims_are_checked() {
        assert_eq!(check_dims(0, 1, 1), Err(InferError::ZeroDimension));
        assert_eq!(check_dims(1, MAX_K + 1, 1), Err(InferError::InnerDimensionTooLarge(MAX_K + 1)));
        assert_eq!(check_dims(4096, 4096, 8), Err(InferError::TooLarge(4096 * 4096 * 8)));
        assert_eq!(check_dims(64, 256, 64), Ok(64 * 256 * 64));
    }

    #[test]
    fn huge_dims_do_not_overflow() {
        // m·k·n overflows u64 (a debug-build panic, in a block) before the fix.
        let max = u32::MAX as u128;
        assert_eq!(check_dims(u32::MAX, MAX_K, u32::MAX), Err(InferError::TooLarge(max * MAX_K as u128 * max)));
        assert_eq!(check_dims(u32::MAX, 1, u32::MAX), Err(InferError::TooLarge(max * max)));
    }

    #[test]
    fn output_size_is_bounded() {
        // 2^26 multiply-adds with k = 1 would be a 256 MiB output.
        assert_eq!(check_dims(1 << 13, 1, 1 << 13), Err(InferError::OutputTooLarge(4 << 26)));
        assert_eq!(check_dims(1024, 1, 2560), Ok(1024 * 2560), "exactly 10 MiB of output");
    }

    #[test]
    fn only_zero_flags_are_accepted() {
        assert_eq!(check_flags(0), Ok(()));
        assert_eq!(check_flags(1), Err(InferError::UnsupportedFlags(1)));
        assert_eq!(check_flags(u64::MAX), Err(InferError::UnsupportedFlags(u64::MAX)));
    }

    #[test]
    fn attention_args_are_checked() {
        let ok = AttnArgs { q: 0, keys_t: 0, kam: 0, vals: 0, vscale: 0, out: 0, aq: 1, hs: 8, ms: 256, t_len: 1, flags: 0 };
        assert_eq!(ok.check(), Ok(()));
        assert_eq!(AttnArgs { t_len: 256, ..ok }.check(), Ok(()));
        for bad in [AttnArgs { hs: 0, ..ok }, AttnArgs { hs: 65, ..ok }, AttnArgs { ms: 0, t_len: 0, ..ok }, AttnArgs { ms: 4097, ..ok }, AttnArgs { t_len: 0, ..ok }, AttnArgs { t_len: 257, ..ok }] {
            assert!(matches!(bad.check(), Err(InferError::BadAttention { .. })), "{bad:?}");
        }
        assert_eq!(AttnArgs { flags: 1, ..ok }.check(), Err(InferError::UnsupportedFlags(1)));
        // Round trip through the byte layout.
        let mut b = vec![];
        for v in [1u64, 2, 3, 4, 5, 6, (-7i64) as u64] {
            b.extend_from_slice(&v.to_le_bytes());
        }
        for v in [8u32, 256, 9, 0] {
            b.extend_from_slice(&v.to_le_bytes());
        }
        assert_eq!(b.len() as u64, ATTN_ARGS_LEN);
        assert_eq!(AttnArgs::parse(&b), AttnArgs { q: 1, keys_t: 2, kam: 3, vals: 4, vscale: 5, out: 6, aq: -7, hs: 8, ms: 256, t_len: 9, flags: 0 });
    }

    #[test]
    fn classify_args_are_checked() {
        let ok = ClassifyArgs { x: 0, rms: 0, w: 0, m: 0, rng: 0, out: 0, dim: 288, vocab: 32000, temp_q16: 52429, min_p_q16: 6554, flags: 0, reserved: 0, recent: 0, n_recent: 0, repeat_q16: 0 };
        assert!(ok.check().is_ok());
        assert!(ClassifyArgs { min_p_q16: 1 << 16, ..ok }.check().is_ok());
        // A repetition penalty (flag bit 0) over up to 256 recent tokens.
        assert!(ClassifyArgs { flags: 1, n_recent: 256, repeat_q16: 72090, ..ok }.check().is_ok());
        for bad in [
            ClassifyArgs { dim: 0, ..ok },
            ClassifyArgs { dim: 4097, ..ok },
            ClassifyArgs { vocab: 1, ..ok },
            ClassifyArgs { vocab: 65536, ..ok },
            ClassifyArgs { dim: 4096, vocab: 65535, ..ok },
            // Above 1.0, no token could keep any weight: the pick would divide by zero.
            ClassifyArgs { min_p_q16: (1 << 16) + 1, ..ok },
            ClassifyArgs { flags: 2, ..ok },
            ClassifyArgs { flags: 1, n_recent: 257, ..ok },
            ClassifyArgs { reserved: 65, ..ok },
        ] {
            assert!(bad.check().is_err(), "{bad:?}");
        }
        let bytes: Vec<u8> = [1u64, 2, 3, 4, 5, 6].iter().flat_map(|v| v.to_le_bytes()).chain([288u32, 32000, 7, 8, 0, 0].iter().flat_map(|v| v.to_le_bytes())).collect();
        let p = ClassifyArgs::parse(&bytes);
        assert_eq!((p.x, p.out, p.dim, p.vocab, p.temp_q16, p.min_p_q16), (1, 6, 288, 32000, 7, 8));
    }

    #[test]
    fn layer_args_are_checked() {
        let ok = LayerArgs { ptr: [0; 8], dim: 960, hidden: 2560, n_heads: 15, n_kv_heads: 5, seq_len: 2048, attn_mult: 33_000, pos: 10, max_seq: 1024, flags: 0, reserved: 0 };
        assert!(ok.config().is_ok());
        for bad in [
            LayerArgs { pos: 1024, ..ok },
            LayerArgs { max_seq: 4096, seq_len: 2048, ..ok },
            LayerArgs { n_heads: 7, ..ok },
            LayerArgs { dim: 0, ..ok },
            LayerArgs { flags: 1, ..ok },
            LayerArgs { reserved: 1, ..ok },
            LayerArgs { hidden: 0, ..ok },
            LayerArgs { n_kv_heads: 4, ..ok },
        ] {
            assert!(bad.config().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn layer_cost_grows_with_position() {
        let cfg = LayerArgs { ptr: [0; 8], dim: 960, hidden: 2560, n_heads: 15, n_kv_heads: 5, seq_len: 2048, attn_mult: 33_000, pos: 0, max_seq: 1024, flags: 0, reserved: 0 }.config().unwrap();
        // SmolLM2-360M: ~9.8M multiply-adds a layer, about 155K CU, plus attention per position.
        assert!((150_000..170_000).contains(&layer_cost(&cfg, 0)));
        assert!(layer_cost(&cfg, 1000) > layer_cost(&cfg, 0) + 30_000);
    }

    #[test]
    fn classify_cost_covers_the_classifier() {
        // stories15M: 288 × 32,000 multiply-adds plus 16 per token, at 64 per CU.
        assert_eq!(classify_cost(288, 32000), INFER_BASE_CU + (288 * 32000 + 32000 * 16u64).div_ceil(64));
        assert!(classify_cost(288, 32000) < 200_000);
    }

    #[test]
    fn attention_cost_scales_with_positions() {
        assert_eq!(attn_cost(8, 1), INFER_BASE_CU + 1);
        assert_eq!(attn_cost(8, 200), INFER_BASE_CU + 100);
        assert_eq!(attn_cost(64, 4096), INFER_BASE_CU + 4096 * 144 / 64);
    }

    #[test]
    fn cost_scales_with_work() {
        assert_eq!(matmul_cost(1), INFER_BASE_CU + 1);
        assert_eq!(matmul_cost(64 * 256 * 64), INFER_BASE_CU + 16_384);
    }
}
