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
//! Integer math on the CPU is bit-exact, so every node that re-executes a block
//! gets identical bytes: deterministic by construction. `k` is capped so no
//! accumulator can overflow, so results are exact, not wrapped.

use {
    agave_syscalls::create_program_runtime_environment_v1,
    solana_program_runtime::{execution_budget::SVMTransactionExecutionBudget, invoke_context::InvokeContext},
    solana_sbpf::{
        declare_builtin_function,
        memory_region::{AccessType, MemoryMapping},
        program::BuiltinProgram,
    },
    solana_svm_feature_set::SVMFeatureSet,
};

pub const SOL_INFER_MATMUL_I8: &str = "sol_infer_matmul_i8";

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

/// The standard Solana syscall set for this feature set, plus Neuron's `sol_infer` syscalls.
pub fn runtime_environment(feature_set: &SVMFeatureSet) -> BuiltinProgram<InvokeContext<'static>> {
    let budget = SVMTransactionExecutionBudget::new_with_defaults(feature_set.raise_cpi_nesting_limit_to_8);
    let mut env = create_program_runtime_environment_v1(feature_set, &budget, false, false)
        .expect("standard syscalls register");
    env.register_function(SOL_INFER_MATMUL_I8, SyscallInferMatmulI8::vm)
        .expect("sol_infer_matmul_i8 registers");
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
    fn cost_scales_with_work() {
        assert_eq!(matmul_cost(1), INFER_BASE_CU + 1);
        assert_eq!(matmul_cost(64 * 256 * 64), INFER_BASE_CU + 16_384);
    }
}
