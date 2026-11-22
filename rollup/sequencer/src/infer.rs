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
//! Two more run whole pieces of the Neuron LLM natively, by calling the same
//! `neuron-llm-core` functions the program's bytecode build runs: `sol_infer_attn_i8`
//! (one attention head) and `sol_infer_classify_i8` (a position's final norm, classifier and
//! token pick). Their argument layouts are below.
//!
//! Integer math on the CPU is bit-exact, so every node that re-executes a block
//! gets identical bytes: deterministic by construction. `k` is capped so no
//! accumulator can overflow, so results are exact, not wrapped.

use {
    agave_syscalls::create_program_runtime_environment_v1,
    neuron_llm_core::{
        forward::{attend_head, classify_slices, ClassifyIn, Head},
        layout::MatView,
        matmul::Reference,
    },
    solana_program_runtime::{execution_budget::SVMTransactionExecutionBudget, invoke_context::InvokeContext},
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

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum InferError {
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
    #[error("sol_infer_classify: dim {dim}, vocab {vocab}, min_p {min_p}, flags {flags:#x}: need 1 <= dim <= 4096, 2 <= vocab <= 65535, dim·vocab <= {MAX_MACS}, min_p <= 65536, flags 0")]
    BadClassify { dim: u32, vocab: u32, min_p: u32, flags: u64 },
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
//   flags, reserved                       u32, both 0
//
//   x    dim i32 (Q16)     rms  dim i32 (Q16)     w  dim × vocab int8     m  vocab i32
//   rng  u64, the session's xorshift64* state (read, and written back advanced if it sampled)
//   out  u32 (written: the token)

pub const CLASSIFY_ARGS_LEN: u64 = 72;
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
    pub reserved: u32,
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
        }
    }

    /// min_p above 1.0 could leave no token with any weight (the pick divides by the total),
    /// so it's refused, as StartSession refuses it.
    pub fn check(&self) -> Result<(), InferError> {
        let ok = self.flags == 0
            && self.reserved == 0
            && (1..=MAX_CLASSIFY_DIM).contains(&self.dim)
            && (2..=MAX_CLASSIFY_VOCAB).contains(&self.vocab)
            && self.dim as u64 * self.vocab as u64 <= MAX_MACS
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
        let a = ClassifyArgs::parse(&read_vm(memory_mapping, args_addr, CLASSIFY_ARGS_LEN)?);
        a.check()?;
        // Charge before doing the work.
        invoke_context.consume_checked(classify_cost(a.dim, a.vocab))?;

        let (dim, vocab) = (a.dim as u64, a.vocab as u64);
        // Map both outputs first: a call whose outputs aren't writable VM memory fails here.
        let out_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Store, a.out, 4))?;
        let rng_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Store, a.rng, 8))?;
        // The small inputs are copied out. The classifier (up to 64 MiB) is read in place:
        // nothing is written until the pick is done, so overlapping buffers can't change it.
        let x: Vec<i32> = read_vm(memory_mapping, a.x, dim * 4)?.chunks_exact(4).map(|c| i32::from_le_bytes(c.try_into().unwrap())).collect();
        let rms = read_vm(memory_mapping, a.rms, dim * 4)?;
        let mut rng = u64::from_le_bytes(read_vm(memory_mapping, a.rng, 8)?.try_into().unwrap());
        let w_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Load, a.w, dim * vocab))?;
        let m_host = Result::<u64, _>::from(memory_mapping.map(AccessType::Load, a.m, vocab * 4))?;
        // SAFETY: `map` checked that both ranges are readable VM regions and returned their
        // host addresses; the VM doesn't run while the syscall does, and nothing below writes
        // VM memory until these borrows end.
        let (w, m) = unsafe { (std::slice::from_raw_parts(w_host as *const i8, (dim * vocab) as usize), std::slice::from_raw_parts(m_host as *const u8, (vocab * 4) as usize)) };

        let (d, v) = (dim as usize, vocab as usize);
        let input = ClassifyIn { x: &x, rms: &rms, emb: MatView { w, m, s: &[], k: d, n: v }, temp_q16: a.temp_q16, min_p_q16: a.min_p_q16 };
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
);

/// The standard Solana syscall set for this feature set, plus Neuron's `sol_infer` syscalls.
pub fn runtime_environment(feature_set: &SVMFeatureSet) -> BuiltinProgram<InvokeContext<'static>> {
    let budget = SVMTransactionExecutionBudget::new_with_defaults(feature_set.raise_cpi_nesting_limit_to_8);
    let mut env = create_program_runtime_environment_v1(feature_set, &budget, false, false)
        .expect("standard syscalls register");
    env.register_function(SOL_INFER_MATMUL_I8, SyscallInferMatmulI8::vm)
        .expect("sol_infer_matmul_i8 registers");
    env.register_function(SOL_INFER_ATTN_I8, SyscallInferAttnI8::vm)
        .expect("sol_infer_attn_i8 registers");
    env.register_function(SOL_INFER_CLASSIFY_I8, SyscallInferClassifyI8::vm)
        .expect("sol_infer_classify_i8 registers");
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
        let ok = ClassifyArgs { x: 0, rms: 0, w: 0, m: 0, rng: 0, out: 0, dim: 288, vocab: 32000, temp_q16: 52429, min_p_q16: 6554, flags: 0, reserved: 0 };
        assert!(ok.check().is_ok());
        assert!(ClassifyArgs { min_p_q16: 1 << 16, ..ok }.check().is_ok());
        for bad in [
            ClassifyArgs { dim: 0, ..ok },
            ClassifyArgs { dim: 4097, ..ok },
            ClassifyArgs { vocab: 1, ..ok },
            ClassifyArgs { vocab: 65536, ..ok },
            ClassifyArgs { dim: 4096, vocab: 65535, ..ok },
            // Above 1.0, no token could keep any weight: the pick would divide by zero.
            ClassifyArgs { min_p_q16: (1 << 16) + 1, ..ok },
            ClassifyArgs { flags: 1, ..ok },
            ClassifyArgs { reserved: 1, ..ok },
        ] {
            assert!(bad.check().is_err(), "{bad:?}");
        }
        let bytes: Vec<u8> = [1u64, 2, 3, 4, 5, 6].iter().flat_map(|v| v.to_le_bytes()).chain([288u32, 32000, 7, 8, 0, 0].iter().flat_map(|v| v.to_le_bytes())).collect();
        let p = ClassifyArgs::parse(&bytes);
        assert_eq!((p.x, p.out, p.dim, p.vocab, p.temp_q16, p.min_p_q16), (1, 6, 288, 32000, 7, 8));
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
