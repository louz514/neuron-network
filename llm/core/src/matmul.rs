//! int8 × int8 → int32 matrix multiply: `out[i·n + j] = Σ_t a[i·k + t] · b[t·n + j]`.
//!
//! Three implementations give bit-identical results:
//! - [`Reference`]: the loop the rollup's `sol_infer_matmul_i8` runs (host tests).
//! - [`Packed`]: for Solana bytecode, where every instruction costs a compute unit.
//! - the syscall itself (`rollup/programs/neuron_llm`, feature `sol-infer`).

pub trait MatMul {
    /// `col_sums`, when given, holds `Σ_t b[t·n + j]` for each column `j` (LE i32). Kernels
    /// may use it; the result must not depend on whether it's passed.
    fn matmul(&mut self, a: &[i8], b: &[i8], m: usize, k: usize, n: usize, out: &mut [i32], col_sums: Option<&[u8]>);

    /// The first `cols` columns of `a (1×k) · b (k×stride)` into `out[..cols]`. Kernels may
    /// also write `out[cols..stride]` (so `out` must hold `stride` values); only the first
    /// `cols` are defined. The default computes every column, which is right for the
    /// syscall: its cost per column is tiny.
    fn matmul_cols(&mut self, a: &[i8], b: &[i8], k: usize, stride: usize, cols: usize, out: &mut [i32], col_sums: Option<&[u8]>) {
        let _ = cols;
        self.matmul(a, b, 1, k, stride, out, col_sums);
    }

    /// One attention head (see [`crate::forward::attend_head`]). The default runs the core
    /// code with this kernel's matmuls; a kernel may run it natively instead (the rollup's
    /// `sol_infer_attn_i8`), as long as the result is identical.
    fn attend(&mut self, head: &crate::forward::Head, dots: &mut [i32], att: &mut [i32], out: &mut [i32])
    where
        Self: Sized,
    {
        crate::forward::attend_head(self, head, dots, att, out)
    }

    /// One transformer layer (see [`crate::forward::layer_slices`]). The default runs the core
    /// code with this kernel's matmuls; a kernel may run it natively instead (the rollup's
    /// `sol_infer_layer_i8`), as long as `s.x` and the cache come out identical.
    fn layer<P: crate::forward::Probe>(&mut self, li: &crate::forward::LayerIn, kv: &mut crate::forward::LayerKv, s: &mut crate::forward::Scratch, p: &mut P)
    where
        Self: Sized,
    {
        crate::forward::layer_slices(self, li, kv, s, p)
    }

    /// A position's final unit: norm, classifier and pick (see
    /// [`crate::forward::classify_slices`]). The default runs the core code with this
    /// kernel's matmuls; a kernel may run it natively instead (the rollup's
    /// `sol_infer_classify_i8`), as long as it picks the same token and leaves `rng` the same.
    fn classify(&mut self, c: &crate::forward::ClassifyIn, rng: &mut u64, xb: &mut [i32], qa: &mut [i8], acc: &mut [i32]) -> u32
    where
        Self: Sized,
    {
        crate::forward::classify_slices(self, c, rng, xb, qa, acc)
    }
}

/// Plain i-t-j loop, identical to `rollup/sequencer/src/infer.rs`.
pub struct Reference;

impl MatMul for Reference {
    fn matmul(&mut self, a: &[i8], b: &[i8], m: usize, k: usize, n: usize, out: &mut [i32], _: Option<&[u8]>) {
        scalar(a, b, m, k, n, out);
    }
    fn matmul_cols(&mut self, a: &[i8], b: &[i8], k: usize, stride: usize, cols: usize, out: &mut [i32], _: Option<&[u8]>) {
        strided_cols(a, b, k, stride, 0, cols, out);
    }
}

/// Columns `from..to` of `a (1×k) · b (k×stride)`, one at a time.
fn strided_cols(a: &[i8], b: &[i8], k: usize, stride: usize, from: usize, to: usize, out: &mut [i32]) {
    assert!(a.len() >= k && to <= stride && b.len() >= (k - 1) * stride + to && out.len() >= to);
    for j in from..to {
        let mut acc: i32 = 0;
        for t in 0..k {
            acc = acc.wrapping_add(a[t] as i32 * b[t * stride + j] as i32);
        }
        out[j] = acc;
    }
}

fn scalar(a: &[i8], b: &[i8], m: usize, k: usize, n: usize, out: &mut [i32]) {
    assert!(a.len() >= m * k && b.len() >= k * n && out.len() >= m * n);
    for i in 0..m {
        let acc = &mut out[i * n..(i + 1) * n];
        acc.fill(0);
        let row = &a[i * k..(i + 1) * k];
        for (t, &av) in row.iter().enumerate() {
            let av = av as i32;
            let brow = &b[t * n..(t + 1) * n];
            for (d, &bv) in acc.iter_mut().zip(brow) {
                *d = d.wrapping_add(av * bv as i32);
            }
        }
    }
}

/// Packed kernel for SBF bytecode (no SIMD, 64-bit registers, 1 CU per instruction).
///
/// Values are biased to unsigned (`x + 128`, an XOR of the sign bit), so each 64-bit
/// register holds two 32-bit lanes and one multiply does two multiply-adds. With
/// `a' = a + 128` and `b' = b + 128`:
///
/// `Σ a·b = Σ a'·b' − 128·Σa − 128·Σb − 128²·k`
///
/// Each lane sums products ≤ 255² = 65025, so `k ≤ MAX_PACKED_K` keeps lanes below 2³²
/// (exact, no carries). Needs `m = 1`, the column sums of `b`, and handles columns in
/// blocks of 8; anything else falls back to the scalar loop.
pub struct Packed;

/// floor((2³² − 1) / 65025).
pub const MAX_PACKED_K: usize = 66051;
const LANES: u64 = 0x0000_00FF_0000_00FF;
const SIGNS: u64 = 0x8080_8080_8080_8080;

impl MatMul for Packed {
    fn matmul(&mut self, a: &[i8], b: &[i8], m: usize, k: usize, n: usize, out: &mut [i32], col_sums: Option<&[u8]>) {
        if n == 1 {
            return dot_rows(a, b, m, k, out);
        }
        if m == 1 && n >= 8 && k <= MAX_PACKED_K {
            return packed(a, b, k, n, out, col_sums);
        }
        scalar(a, b, m, k, n, out)
    }

    fn matmul_cols(&mut self, a: &[i8], b: &[i8], k: usize, stride: usize, cols: usize, out: &mut [i32], col_sums: Option<&[u8]>) {
        // Whole blocks of 8 columns while they fit in a row; the rest one at a time.
        assert!(k <= 512 && cols <= stride && a.len() >= k && b.len() >= k * stride && out.len() >= stride);
        if let Some(cs) = col_sums {
            assert!(cs.len() >= stride * 4);
        }
        let (au, sa) = biased(&a[..k]);
        let mut part = [0i32; 8];
        let mut j = 0;
        while j < cols && j + 8 <= stride {
            packed_block(&au[..k], sa, b, stride, j, &mut part, col_sums);
            out[j..j + 8].copy_from_slice(&part);
            j += 8;
        }
        if j < cols {
            strided_cols(a, b, k, stride, j, cols, out);
        }
    }
}

/// `n = 1`: each output is the dot product of a row of `a` with `b` (attention scores).
fn dot_rows(a: &[i8], b: &[i8], m: usize, k: usize, out: &mut [i32]) {
    assert!(a.len() >= m * k && b.len() >= k && out.len() >= m);
    let b = &b[..k];
    for (o, row) in out[..m].iter_mut().zip(a.chunks_exact(k)) {
        let mut acc: i32 = 0;
        for (&x, &y) in row.iter().zip(b) {
            acc = acc.wrapping_add(x as i32 * y as i32);
        }
        *o = acc;
    }
}

/// `m = 1`, `n >= 8`. With biased values `a' = a + 128`, `b' = b + 128`:
/// `Σ a·b = Σ a'·b' − 128·Σa − 128·Σb − 128²·k`. Without stored column sums, the kernel
/// sums `b'` in extra lanes as it goes, and `Σb = Σb' − 128·k` turns that into
/// `Σ a·b = Σ a'·b' − 128·Σa − 128·Σb'`.
fn packed(a: &[i8], b: &[i8], k: usize, n: usize, out: &mut [i32], col_sums: Option<&[u8]>) {
    assert!(a.len() >= k && b.len() >= k * n && out.len() >= n);
    if let Some(s) = col_sums {
        assert!(s.len() >= n * 4);
    }
    // Long inputs are split into chunks so the biased copy of `a` fits on the stack.
    const CHUNK: usize = 512;
    if k > CHUNK {
        // Σ over t splits into sums over chunks; column sums only apply once per column, so
        // chunks run without them (each computes its own Σb').
        let mut part = [0i32; 8];
        out[..n].fill(0);
        let mut t0 = 0;
        while t0 < k {
            let kc = CHUNK.min(k - t0);
            for j0 in (0..n).step_by(8) {
                let w = 8.min(n - j0);
                if w == 8 {
                    let (au, sa) = biased(&a[t0..t0 + kc]);
                    packed_block(&au[..kc], sa, &b[t0 * n..], n, j0, &mut part, None);
                    for d in 0..8 {
                        out[j0 + d] = out[j0 + d].wrapping_add(part[d]);
                    }
                } else {
                    for j in j0..n {
                        let mut acc: i32 = 0;
                        for t in t0..t0 + kc {
                            acc = acc.wrapping_add(a[t] as i32 * b[t * n + j] as i32);
                        }
                        out[j] = out[j].wrapping_add(acc);
                    }
                }
            }
            t0 += kc;
        }
        return;
    }
    let blocks = n / 8;
    let mut part = [0i32; 8];
    let (au, sa) = biased(&a[..k]);
    for jb in 0..blocks {
        packed_block(&au[..k], sa, b, n, jb * 8, &mut part, col_sums);
        out[jb * 8..jb * 8 + 8].copy_from_slice(&part);
    }
    // Columns past the last full block.
    for j in blocks * 8..n {
        let mut acc: i32 = 0;
        for (t, &av) in a[..k].iter().enumerate() {
            acc = acc.wrapping_add(av as i32 * b[t * n + j] as i32);
        }
        out[j] = acc;
    }
}

/// `a + 128` as bytes (an XOR of the sign bit), and `Σa`. `a.len() <= 512`.
#[inline(always)]
fn biased(a: &[i8]) -> ([u8; 512], i64) {
    let mut au = [0u8; 512];
    let mut sa: i64 = 0;
    for (d, &v) in au.iter_mut().zip(a) {
        *d = (v as u8) ^ 0x80;
        sa += v as i64;
    }
    (au, sa)
}

/// Eight columns `j..j+8` of `a (1×k) · b (k×n)`, given `au = a + 128` and `sa = Σa`.
/// Four accumulators of two 32-bit lanes: (j, j+4), (j+1, j+5), (j+2, j+6), (j+3, j+7).
#[inline(always)]
fn packed_block(au: &[u8], sa: i64, b: &[i8], stride: usize, j: usize, out: &mut [i32; 8], col_sums: Option<&[u8]>) {
    let k = au.len();
    let (mut c0, mut c1, mut c2, mut c3) = (0u64, 0u64, 0u64, 0u64);
    let (mut s0, mut s1, mut s2, mut s3) = (0u64, 0u64, 0u64, 0u64);
    // SAFETY: rows t < k and columns j..j+8 <= n are inside b (callers check k·stride <= len).
    let mut p = unsafe { b.as_ptr().add(j) } as *const u8;
    if col_sums.is_some() {
        for &x in au {
            let w = unsafe { core::ptr::read_unaligned(p as *const u64) }.to_le() ^ SIGNS;
            let x = x as u64;
            c0 = c0.wrapping_add((w & LANES).wrapping_mul(x));
            c1 = c1.wrapping_add(((w >> 8) & LANES).wrapping_mul(x));
            c2 = c2.wrapping_add(((w >> 16) & LANES).wrapping_mul(x));
            c3 = c3.wrapping_add(((w >> 24) & LANES).wrapping_mul(x));
            p = unsafe { p.add(stride) };
        }
    } else {
        for &x in au {
            let w = unsafe { core::ptr::read_unaligned(p as *const u64) }.to_le() ^ SIGNS;
            let (w0, w1, w2, w3) = (w & LANES, (w >> 8) & LANES, (w >> 16) & LANES, (w >> 24) & LANES);
            let x = x as u64;
            c0 = c0.wrapping_add(w0.wrapping_mul(x));
            c1 = c1.wrapping_add(w1.wrapping_mul(x));
            c2 = c2.wrapping_add(w2.wrapping_mul(x));
            c3 = c3.wrapping_add(w3.wrapping_mul(x));
            s0 = s0.wrapping_add(w0);
            s1 = s1.wrapping_add(w1);
            s2 = s2.wrapping_add(w2);
            s3 = s3.wrapping_add(w3);
            p = unsafe { p.add(stride) };
        }
    }
    let lanes = [c0, c1, c2, c3];
    let sums = [s0, s1, s2, s3];
    for d in 0..8 {
        let (c, hi) = (d % 4, d >= 4);
        let pick = |v: u64| if hi { (v >> 32) as u32 } else { v as u32 } as i64;
        out[d] = match col_sums {
            Some(cs) => pick(lanes[c]) - 128 * sa - 16384 * k as i64 - 128 * crate::fixed::rd_i32(cs, j + d) as i64,
            None => pick(lanes[c]) - 128 * sa - 128 * pick(sums[c]),
        } as i32;
    }
}

/// Column sums of a `k × n` matrix, as stored in the model blob.
pub fn column_sums(b: &[i8], k: usize, n: usize) -> impl Iterator<Item = i32> + '_ {
    (0..n).map(move |j| (0..k).map(|t| b[t * n + j] as i32).sum())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{vec, vec::Vec};

    fn rnd(seed: &mut u64, len: usize) -> Vec<i8> {
        (0..len)
            .map(|_| {
                *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                (*seed >> 56) as i8
            })
            .collect()
    }

    #[test]
    fn packed_matches_reference() {
        let mut seed = 7;
        for &(m, k, n) in &[(1, 64, 64), (1, 172, 64), (1, 64, 172), (1, 64, 512), (1, 3, 8), (1, 64, 13), (5, 8, 1), (1, 300, 8), (2, 16, 16), (40, 8, 1), (1, 255, 8), (1, 1, 8), (1, 513, 8), (1, 1100, 20)] {
            let mut a = rnd(&mut seed, m * k);
            let mut b = rnd(&mut seed, k * n);
            // Include the extremes.
            a[0] = -128;
            b[0] = -128;
            let sums: Vec<u8> = column_sums(&b, k, n).flat_map(|s| s.to_le_bytes()).collect();
            let mut want = vec![0; m * n];
            let mut got = vec![0; m * n];
            Reference.matmul(&a, &b, m, k, n, &mut want, None);
            Packed.matmul(&a, &b, m, k, n, &mut got, Some(&sums));
            assert_eq!(got, want, "{m}x{k}x{n} with column sums");
            let mut got = vec![0; m * n];
            Packed.matmul(&a, &b, m, k, n, &mut got, None);
            assert_eq!(got, want, "{m}x{k}x{n} without column sums");
        }
    }

    #[test]
    fn strided_columns_match_reference() {
        let mut seed = 11;
        for &(k, stride, cols) in &[(8, 256, 1), (8, 256, 7), (8, 256, 8), (8, 256, 9), (8, 256, 200), (8, 256, 256), (8, 13, 13), (8, 12, 10), (64, 40, 33)] {
            let a = rnd(&mut seed, k);
            let b = rnd(&mut seed, k * stride);
            let sums: Vec<u8> = column_sums(&b, k, stride).flat_map(|s| s.to_le_bytes()).collect();
            let mut want = vec![0; stride];
            Reference.matmul(&a, &b, 1, k, stride, &mut want, None);
            for cs in [Some(&sums[..]), None] {
                let mut got = vec![0; stride];
                Packed.matmul_cols(&a, &b, k, stride, cols, &mut got, cs);
                assert_eq!(got[..cols], want[..cols], "k={k} stride={stride} cols={cols}");
                let mut got = vec![0; stride];
                Reference.matmul_cols(&a, &b, k, stride, cols, &mut got, cs);
                assert_eq!(got[..cols], want[..cols]);
            }
        }
    }

    #[test]
    fn packed_is_exact_at_the_lane_limit() {
        // All -128: every biased product is 0; all 127: every biased product is 255².
        for v in [-128i8, 127] {
            let (k, n) = (MAX_PACKED_K, 8);
            let a = vec![v; k];
            let b = vec![v; k * n];
            let sums: Vec<u8> = column_sums(&b, k, n).flat_map(|s| s.to_le_bytes()).collect();
            let want = (v as i64 * v as i64 * k as i64) as i32;
            for sums in [Some(&sums[..]), None] {
                let mut got = vec![0; n];
                Packed.matmul(&a, &b, 1, k, n, &mut got, sums);
                assert!(got.iter().all(|&g| g == want), "{v}: {got:?} vs {want}");
            }
        }
    }
}
