//! Fixed-point helpers. Every function here is integer-only, so the host and the
//! on-chain program compute bit-identical results.
//!
//! Conventions: activations are Q16 (`i32`, 16 fractional bits). Intermediate math is
//! `i64`, and values are saturated back to `i32` where they are stored.

/// Q16 fixed point: 1.0.
pub const ONE: i64 = 1 << 16;
/// round(log2(e) * 2^16).
pub const LOG2E_Q16: i64 = 94548;
/// round(1e-5 * 2^32): the RMSNorm epsilon in Q32.
pub const EPS_Q32: u64 = 42950;
/// 127 * 127: the product of two int8 scales.
pub const Q8_SQ: i64 = 16129;

/// round(2^(-i/256) * 2^30) for i in 0..=256.
pub const EXP2_NEG_Q30: [i64; 257] = [
    1073741824, 1070838486, 1067942999, 1065055341, 1062175491, 1059303428, 1056439131, 1053582579,
    1050733751, 1047892626, 1045059183, 1042233401, 1039415261, 1036604740, 1033801819, 1031006477,
    1028218693, 1025438448, 1022665720, 1019900489, 1017142735, 1014392438, 1011649578, 1008914134,
    1006186087, 1003465416, 1000752102, 998046124, 995347464, 992656100, 989972014, 987295185,
    984625594, 981963222, 979308048, 976660054, 974019220, 971385527, 968758955, 966139485,
    963527098, 960921775, 958323496, 955732243, 953147997, 950570738, 948000448, 945437108,
    942880699, 940331203, 937788600, 935252872, 932724001, 930201967, 927686753, 925178340,
    922676710, 920181844, 917693724, 915212331, 912737649, 910269657, 907808339, 905353676,
    902905651, 900464244, 898029440, 895601218, 893179563, 890764456, 888355878, 885953814,
    883558244, 881169153, 878786521, 876410331, 874040567, 871677210, 869320244, 866969651,
    864625413, 862287515, 859955938, 857630665, 855311680, 852998965, 850692504, 848392279,
    846098274, 843810471, 841528855, 839253408, 836984114, 834720956, 832463917, 830212982,
    827968132, 825729353, 823496627, 821269938, 819049271, 816834607, 814625932, 812423229,
    810226483, 808035676, 805850792, 803671817, 801498734, 799331526, 797170178, 795014675,
    792865000, 790721137, 788583072, 786450787, 784324269, 782203500, 780088465, 777979150,
    775875538, 773777614, 771685363, 769598769, 767517817, 765442492, 763372778, 761308661,
    759250125, 757197155, 755149737, 753107854, 751071493, 749040637, 747015274, 744995386,
    742980960, 740971982, 738968435, 736970306, 734977579, 732990241, 731008277, 729031671,
    727060411, 725094480, 723133865, 721178552, 719228525, 717283772, 715344277, 713410026,
    711481005, 709557200, 707638598, 705725183, 703816941, 701913860, 700015924, 698123120,
    696235434, 694352853, 692475362, 690602947, 688735596, 686873293, 685016026, 683163781,
    681316545, 679474303, 677637043, 675804750, 673977412, 672155015, 670337545, 668524990,
    666717336, 664914570, 663116678, 661323648, 659535466, 657752119, 655973594, 654199878,
    652430958, 650666822, 648907455, 647152846, 645402981, 643657847, 641917433, 640181724,
    638450708, 636724373, 635002706, 633285695, 631573326, 629865587, 628162466, 626463950,
    624770026, 623080683, 621395908, 619715688, 618040012, 616368866, 614702239, 613040119,
    611382493, 609729349, 608080675, 606436459, 604796689, 603161352, 601530438, 599903933,
    598281827, 596664106, 595050760, 593441776, 591837143, 590236848, 588640881, 587049229,
    585461881, 583878825, 582300049, 580725543, 579155293, 577589290, 576027521, 574469975,
    572916640, 571367506, 569822560, 568281792, 566745190, 565212742, 563684439, 562160268,
    560640218, 559124278, 557612438, 556104685, 554601009, 553101399, 551605844, 550114332,
    548626854, 547143398, 545663953, 544188508, 542717053, 541249576, 539786068, 538326517,
    536870912,
];

/// n / d rounded toward zero, for d > 0, with the same result as `n / d`.
///
/// The SBF VM has a native *unsigned* divide but no signed one, so a signed `/` compiles to
/// a slow software routine. Dividing magnitudes and restoring the sign is exact and cheap.
#[inline]
pub fn div0(n: i64, d: i64) -> i64 {
    let q = (n.unsigned_abs() / d as u64) as i64;
    if n < 0 {
        -q
    } else {
        q
    }
}

/// trunc(n · 2¹⁶ / d) for d > 0, exact, with no 64-bit overflow while the result fits:
/// splits n / d into quotient and remainder (two native unsigned divides).
#[inline]
pub fn mul_div_q16(n: i64, d: u64) -> i64 {
    let a = n.unsigned_abs();
    let (q, r) = (a / d, a % d);
    let v = ((q << 16) + ((r << 16) / d)) as i64;
    if n < 0 {
        -v
    } else {
        v
    }
}

#[inline]
pub fn sat32(v: i64) -> i32 {
    if v > i32::MAX as i64 {
        i32::MAX
    } else if v < i32::MIN as i64 {
        i32::MIN
    } else {
        v as i32
    }
}

/// floor(sqrt(n)).
pub fn isqrt(n: u64) -> u64 {
    if n < 2 {
        return n;
    }
    // Start above the root, then Newton's method decreases monotonically to it.
    let bits = 64 - n.leading_zeros();
    let mut x = 1u64 << bits.div_ceil(2);
    loop {
        let y = (x + n / x) >> 1;
        if y >= x {
            return x;
        }
        x = y;
    }
}

/// e^x for x <= 0, Q16 in and out (x > 0 returns 1.0).
#[inline]
pub fn exp_q16(x: i64) -> i64 {
    if x >= 0 {
        return ONE;
    }
    // e^x = 2^(x * log2 e)
    exp2_neg_q16(((-x) * LOG2E_Q16) >> 16)
}

/// 2^-y for y >= 0, Q16 in and out: table lookup with linear interpolation.
#[inline]
pub fn exp2_neg_q16(y: i64) -> i64 {
    let n = y >> 16;
    if n >= 31 {
        return 0;
    }
    let f = y & 0xFFFF;
    let i = (f >> 8) as usize;
    let r = f & 0xFF;
    // SAFETY: f < 2^16, so i <= 255 and i + 1 <= 256 are inside the 257-entry table.
    let (v0, v1) = unsafe { (*EXP2_NEG_Q30.get_unchecked(i), *EXP2_NEG_Q30.get_unchecked(i + 1)) };
    let v = v0 - (((v0 - v1) * r) >> 8);
    (v >> 14) >> n
}

/// Symmetric int8 quantization: q[i] = round(x[i] * 127 / amax). Returns amax (Q16).
pub fn quantize(x: &[i32], q: &mut [i8]) -> i32 {
    let mut amax: i64 = 0;
    for &v in x {
        let a = (v as i64).abs();
        if a > amax {
            amax = a;
        }
    }
    if amax == 0 {
        q[..x.len()].fill(0);
        return 0;
    }
    let (half, den) = ((amax / 2) as u64, amax as u64);
    for (d, &v) in q.iter_mut().zip(x) {
        // round half away from zero: sign(n) * ((|n| + amax/2) / amax)
        let n = v as i64 * 127;
        let r = ((n.unsigned_abs() + half) / den) as i64;
        *d = if n < 0 { -r } else { r } as i8;
    }
    sat32(amax)
}

/// Turns an int8 matmul accumulator back into Q16: acc * amax_x * m / 2^32, where the
/// weight column's multiplier is m = round(amax_w / 127^2 * 2^32).
#[inline]
pub fn rescale(acc: i32, m: i32, amax: i32) -> i32 {
    sat32(((((acc as i64) * (m as i64)) >> 16) * (amax as i64)) >> 16)
}

/// out[i] = x[i] / rms(x) * w[i]; `w` is Q16, little-endian i32.
pub fn rmsnorm(out: &mut [i32], x: &[i32], w: &[u8]) {
    let mut ss: i64 = 0;
    for &v in x {
        ss = ss.saturating_add((v as i64) * (v as i64));
    }
    let mean = (ss as u64) / x.len() as u64;
    let r = isqrt(mean.saturating_add(EPS_Q32)) as i64; // Q16, >= 207
    for (i, (o, &v)) in out.iter_mut().zip(x).enumerate() {
        *o = sat32(div0((v as i64) * (rd_i32(w, i) as i64), r));
    }
}

/// In-place softmax over Q16 scores; results are Q16 probabilities.
pub fn softmax(x: &mut [i32]) {
    let mut max = i32::MIN;
    for &v in x.iter() {
        if v > max {
            max = v;
        }
    }
    let mut sum: i64 = 0;
    for v in x.iter_mut() {
        let e = exp_q16(*v as i64 - max as i64);
        *v = e as i32;
        sum += e;
    }
    // sum >= 1.0 (the max term), so no division by zero.
    let sum = sum as u64;
    for v in x.iter_mut() {
        // e >= 0 and sum > 0: an unsigned divide.
        *v = sat32((((*v as u64) << 16) / sum) as i64);
    }
}

/// x * sigmoid(x), Q16.
pub fn silu(x: i32) -> i32 {
    let x = x as i64;
    let e = exp_q16(-x.abs());
    let den = (ONE + e) as u64;
    let sig = if x >= 0 { ((ONE as u64) << 16) / den } else { ((e as u64) << 16) / den } as i64;
    sat32((x * sig) >> 16)
}

/// Little-endian i32 at element index `i`. One bounds check and one (unaligned) load:
/// on SBF a byte-by-byte read costs ~4x more.
#[inline]
pub fn rd_i32(b: &[u8], i: usize) -> i32 {
    let o = i * 4;
    assert!(o + 4 <= b.len());
    // SAFETY: bounds checked above; any 4 bytes are a valid i32.
    i32::from_le(unsafe { core::ptr::read_unaligned(b.as_ptr().add(o) as *const i32) })
}

#[inline]
pub fn wr_i32(b: &mut [u8], i: usize, v: i32) {
    let o = i * 4;
    assert!(o + 4 <= b.len());
    // SAFETY: bounds checked above.
    unsafe { core::ptr::write_unaligned(b.as_mut_ptr().add(o) as *mut i32, v.to_le()) }
}

#[inline]
pub fn rd_u32(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

#[inline]
pub fn wr_u32(b: &mut [u8], o: usize, v: u32) {
    b[o..o + 4].copy_from_slice(&v.to_le_bytes());
}

#[inline]
pub fn as_i8(b: &[u8]) -> &[i8] {
    // SAFETY: i8 and u8 have the same size and alignment, and every bit pattern is valid.
    unsafe { core::slice::from_raw_parts(b.as_ptr() as *const i8, b.len()) }
}

#[inline]
pub fn as_i8_mut(b: &mut [u8]) -> &mut [i8] {
    // SAFETY: as above.
    unsafe { core::slice::from_raw_parts_mut(b.as_mut_ptr() as *mut i8, b.len()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isqrt_is_exact() {
        for n in (0..100_000u64).chain([u64::MAX, u64::MAX - 1, 1 << 62, (1 << 32) - 1]) {
            let r = isqrt(n);
            assert!(r.checked_mul(r).map_or(false, |sq| sq <= n), "{n}");
            assert!((r + 1).checked_mul(r + 1).map_or(true, |sq| sq > n), "{n}");
        }
    }

    #[test]
    fn exp_tracks_float() {
        for i in 0..2000 {
            let x = -(i as i64) * 700; // 0 .. ~-21.4
            let got = exp_q16(x) as f64 / 65536.0;
            let want = (x as f64 / 65536.0).exp();
            assert!((got - want).abs() < 2.0 / 65536.0 + want * 1e-4, "x={x} got={got} want={want}");
        }
    }

    #[test]
    fn quantize_rounds_symmetrically() {
        let x = [65536, -65536, 32768, -32767, 0];
        let mut q = [0i8; 5];
        assert_eq!(quantize(&x, &mut q), 65536);
        assert_eq!(q, [127, -127, 64, -63, 0]);
    }
}
