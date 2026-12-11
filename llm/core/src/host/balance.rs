//! Balancing: rescaling a checkpoint before it is converted, so that rounding a layer's
//! input to 8 bits loses less. The model it describes stays the same.
//!
//! The program rounds every vector that goes into a matrix to 8 bits, scaled by the vector's
//! largest entry. A layer reads the running state twice, each time after a norm: before
//! attention and before the feed-forward step. In a big model a few dimensions of that
//! normalized vector are far larger than the rest, so the rest is left with a handful of
//! levels, and the loss adds up layer after layer. SmolLM2-1.7B scored 1.482 bits per byte on
//! general English that way, behind the 360M model's 1.092, and 1.005 balanced.
//!
//! A norm multiplies each dimension by a gain of its own, and each matrix that reads the
//! vector has one column per dimension. Dividing dimension i's gain by s and multiplying
//! column i of those matrices by s leaves every product as it was. With s a power of two
//! nothing is even rounded differently: the float model gives the same bits. Balancing picks
//! s for each dimension so that the vector's entries end up closer in size:
//!
//! ```text
//! s[i] = (the largest dimension i gets)^α / (the largest weight that reads it)^(1−α)
//! ```
//!
//! relative to the median dimension, rounded to a power of two and kept within 2^±[`MAX_EXP`].
//! The first factor evens out the vector, the second keeps a dimension's weights from growing
//! so large that the rest of each row loses its own precision. A gain is stored with 16
//! fractional bits, so one is never scaled down to fewer than [`MIN_GAIN_UNITS`] of them.
//! Nothing changes in the program or in the model's format, and a Step costs what it did.
//!
//! The exponents are measured once on text ([`observe`], [`Balance::from_observed`]) and kept
//! in a file, so that everyone converts the model with the same ones: measured again on
//! another machine, a borderline exponent could round the other way and give other bytes.

use super::{float_ref::FloatModel, llama2c::Checkpoint};
use std::{string::String, vec::Vec};

const MAGIC: &[u8; 4] = b"NBAL";
const VERSION: u32 = 1;
const HEADER: usize = 16;
/// The most a dimension is scaled either way: 2^6.
pub const MAX_EXP: i8 = 6;
/// The α that measured best for SmolLM2-1.7B (on texts the scorecard doesn't use).
pub const DEFAULT_ALPHA: f64 = 0.75;
/// A gain scaled down still keeps this many steps of its 16 fractional bits (rounding it is
/// then off by under half a percent). A gain that is smaller already is not scaled down.
pub const MIN_GAIN_UNITS: f64 = 128.0;

/// The power of two each dimension of a layer's two inputs is divided by: `exps[(layer · 2 +
/// site) · dim + i]`, site 0 before attention, 1 before the feed-forward step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Balance {
    pub n_layers: usize,
    pub dim: usize,
    pub exps: Vec<i8>,
}

/// One text's measurements: for each layer and site, the largest absolute value each dimension
/// took, laid out as `Balance::exps`. `tokens` starts with BOS and must fit the context.
pub fn observe(ck: &Checkpoint, tokens: &[u16]) -> Vec<f32> {
    let (n, dim) = (ck.shape.n_layers, ck.shape.dim);
    let mut seen = std::vec![0.0f32; n * 2 * dim];
    let mut m = FloatModel::with_positions(ck, tokens.len());
    for (pos, &t) in tokens.iter().enumerate() {
        m.forward_seeing(t as u32, pos, &mut |layer, site, v| {
            let at = (layer * 2 + site) * dim;
            for (s, x) in seen[at..at + dim].iter_mut().zip(v) {
                *s = s.max(x.abs());
            }
        });
    }
    seen
}

/// Folds another text's measurements into `into`.
pub fn merge(into: &mut [f32], other: &[f32]) {
    assert_eq!(into.len(), other.len());
    for (a, b) in into.iter_mut().zip(other) {
        *a = a.max(*b);
    }
}

/// The largest absolute weight in each input column of `w` (rows of `n_in`), folded into `max`.
fn column_max(max: &mut [f32], w: &[f32], n_in: usize) {
    for row in w.chunks_exact(n_in) {
        for (m, v) in max.iter_mut().zip(row) {
            *m = m.max(v.abs());
        }
    }
}

fn scale_columns(w: &mut [f32], n_in: usize, factor: &[f32]) {
    for row in w.chunks_exact_mut(n_in) {
        for (v, f) in row.iter_mut().zip(factor) {
            *v *= f;
        }
    }
}

/// One site's exponents from what its dimensions were seen to reach, their largest weights
/// and their gains.
fn exponents(seen: &[f32], weight: &[f32], gain: &[f32], alpha: f64) -> Vec<i8> {
    // A dimension that never moved, or that nothing reads, has no size to go by.
    let log2 = |v: f32| (v as f64).max(1e-12).log2();
    let e: Vec<f64> = seen.iter().zip(weight).map(|(&a, &w)| alpha * log2(a) - (1.0 - alpha) * log2(w)).collect();
    let mut sorted = e.clone();
    sorted.sort_by(f64::total_cmp);
    let median = sorted[sorted.len() / 2];
    e.iter()
        .zip(gain)
        .map(|(v, &g)| {
            // The furthest down this gain can go and keep MIN_GAIN_UNITS of its fraction.
            let room = ((g.abs() as f64) * 65536.0 / MIN_GAIN_UNITS).max(1e-12).log2().floor().max(0.0);
            (v - median).round().clamp(-(MAX_EXP as f64), (MAX_EXP as f64).min(room)) as i8
        })
        .collect()
}

impl Balance {
    /// The exponents for `ck` from measurements of it (`observe`, merged over the texts).
    /// `ck` must be the checkpoint as it was measured: not balanced already.
    pub fn from_observed(ck: &Checkpoint, seen: &[f32], alpha: f64) -> Balance {
        let s = ck.shape;
        let (n, d, h, kv) = (s.n_layers, s.dim, s.hidden, s.kv_dim());
        assert_eq!(seen.len(), n * 2 * d);
        let mut exps = Vec::with_capacity(seen.len());
        for l in 0..n {
            let mut w = std::vec![0.0f32; d];
            column_max(&mut w, &ck.wq[l * d * d..(l + 1) * d * d], d);
            column_max(&mut w, &ck.wk[l * d * kv..(l + 1) * d * kv], d);
            column_max(&mut w, &ck.wv[l * d * kv..(l + 1) * d * kv], d);
            exps.extend(exponents(&seen[l * 2 * d..(l * 2 + 1) * d], &w, &ck.rms_att[l * d..(l + 1) * d], alpha));
            let mut w = std::vec![0.0f32; d];
            column_max(&mut w, &ck.w1[l * d * h..(l + 1) * d * h], d);
            column_max(&mut w, &ck.w3[l * d * h..(l + 1) * d * h], d);
            exps.extend(exponents(&seen[(l * 2 + 1) * d..(l * 2 + 2) * d], &w, &ck.rms_ffn[l * d..(l + 1) * d], alpha));
        }
        Balance { n_layers: n, dim: d, exps }
    }

    pub fn parse(bytes: &[u8]) -> Result<Balance, String> {
        let word = |i: usize| bytes.get(i * 4..i * 4 + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
        if bytes.get(0..4) != Some(&MAGIC[..]) || word(1) != Some(VERSION) {
            return Err("not a balance file of this version".into());
        }
        let (n_layers, dim) = (word(2).unwrap_or(0) as usize, word(3).unwrap_or(0) as usize);
        let exps: Vec<i8> = bytes[HEADER.min(bytes.len())..].iter().map(|&b| b as i8).collect();
        if n_layers == 0 || dim == 0 || n_layers.checked_mul(2 * dim) != Some(exps.len()) {
            return Err(std::format!("a balance file for {n_layers} layers of {dim} holds {} exponents", exps.len()));
        }
        if let Some(e) = exps.iter().find(|e| e.abs() > MAX_EXP) {
            return Err(std::format!("exponent {e} is outside ±{MAX_EXP}"));
        }
        Ok(Balance { n_layers, dim, exps })
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = MAGIC.to_vec();
        for v in [VERSION, self.n_layers as u32, self.dim as u32] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend(self.exps.iter().map(|&e| e as u8));
        out
    }

    /// Rescales `ck` in place: every gain of a layer's two norms divided by its dimension's
    /// power of two, and that dimension's column of the matrices that read the norm (query,
    /// key and value; the two feed-forward inputs) multiplied by it. Both are exact in float.
    pub fn apply(&self, ck: &mut Checkpoint) -> Result<(), String> {
        let s = ck.shape;
        let (n, d, h, kv) = (s.n_layers, s.dim, s.hidden, s.kv_dim());
        if (self.n_layers, self.dim) != (n, d) {
            return Err(std::format!("the balance is for {} layers of {}, the model has {n} of {d}", self.n_layers, self.dim));
        }
        let pow2 = |e: i8| 2.0f32.powi(e as i32);
        for l in 0..n {
            for site in 0..2 {
                let e = &self.exps[(l * 2 + site) * d..(l * 2 + site + 1) * d];
                let up: Vec<f32> = e.iter().map(|&e| pow2(e)).collect();
                let gains = if site == 0 { &mut ck.rms_att } else { &mut ck.rms_ffn };
                for (g, &e) in gains[l * d..(l + 1) * d].iter_mut().zip(e) {
                    *g *= pow2(-e);
                }
                if site == 0 {
                    scale_columns(&mut ck.wq[l * d * d..(l + 1) * d * d], d, &up);
                    scale_columns(&mut ck.wk[l * d * kv..(l + 1) * d * kv], d, &up);
                    scale_columns(&mut ck.wv[l * d * kv..(l + 1) * d * kv], d, &up);
                } else {
                    scale_columns(&mut ck.w1[l * d * h..(l + 1) * d * h], d, &up);
                    scale_columns(&mut ck.w3[l * d * h..(l + 1) * d * h], d, &up);
                }
            }
        }
        Ok(())
    }

    /// How many dimensions (of `n_layers · 2 · dim`) are scaled at all.
    pub fn changed(&self) -> usize {
        self.exps.iter().filter(|&&e| e != 0).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        host::{
            convert::convert,
            eval::{float_bits, int_bits},
            llama2c::Shape,
            tokenizer::TextTokenizer,
        },
        matmul::Reference,
    };

    /// A small model with made-up weights. `hot` dimensions get a gain 40 times the others' at
    /// both of every layer's norms, the way a big model's few loud dimensions look.
    fn model(hot: &[usize]) -> Checkpoint {
        let shape = Shape { dim: 32, hidden: 64, n_layers: 3, n_heads: 4, n_kv_heads: 2, vocab: 64, seq_len: 32 };
        let mut x: u64 = 11;
        let mut rnd = |n: usize, size: f32| -> Vec<f32> {
            (0..n)
                .map(|_| {
                    x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                    ((x >> 40) as f32 / (1u64 << 24) as f32 - 0.5) * 2.0 * size
                })
                .collect()
        };
        let (d, h, l, v, kv) = (shape.dim, shape.hidden, shape.n_layers, shape.vocab, shape.kv_dim());
        let gains = |rnd: &mut dyn FnMut(usize, f32) -> Vec<f32>| -> Vec<f32> {
            let mut g: Vec<f32> = rnd(l * d, 0.2).iter().map(|v| 1.0 + v).collect();
            for layer in 0..l {
                for &i in hot {
                    g[layer * d + i] *= 40.0;
                }
            }
            g
        };
        let emb = rnd(v * d, 1.0);
        Checkpoint {
            shape,
            token_embedding: emb.clone(),
            rms_att: gains(&mut rnd),
            wq: rnd(l * d * d, 0.3),
            wk: rnd(l * kv * d, 0.3),
            wv: rnd(l * kv * d, 0.3),
            wo: rnd(l * d * d, 0.3),
            rms_ffn: gains(&mut rnd),
            w1: rnd(l * h * d, 0.3),
            w2: rnd(l * d * h, 0.3),
            w3: rnd(l * h * d, 0.3),
            rms_final: std::vec![1.0; d],
            wcls: emb,
            rope_theta: 10000.0,
            bos: 1,
            eos: 2,
        }
    }

    fn texts() -> Vec<Vec<u16>> {
        (0..4u16).map(|t| (0..24u16).map(|i| if i == 0 { 1 } else { (i * 7 + t * 13 + i * i) % 64 }).collect()).collect()
    }

    fn measured(ck: &Checkpoint) -> Balance {
        let mut seen = observe(ck, &texts()[0]);
        for t in &texts()[1..] {
            merge(&mut seen, &observe(ck, t));
        }
        Balance::from_observed(ck, &seen, DEFAULT_ALPHA)
    }

    fn logit_bits(ck: &Checkpoint) -> Vec<u32> {
        let mut m = FloatModel::new(ck);
        let text = &texts()[3];
        text.iter().enumerate().flat_map(|(pos, &t)| m.forward(t as u32, pos)).map(f32::to_bits).collect()
    }

    struct Letters;
    impl TextTokenizer for Letters {
        fn encode(&self, _: &str, _: bool) -> Vec<u32> {
            Vec::new()
        }
        fn decoded_piece(&self, tok: u32) -> Vec<u8> {
            std::vec![b'a' + (tok % 26) as u8]
        }
    }

    #[test]
    fn a_balanced_model_is_the_same_model_in_float() {
        let mut ck = model(&[3, 17, 30]);
        let before = logit_bits(&ck);
        let b = measured(&ck);
        assert!(b.changed() > 0);
        b.apply(&mut ck).unwrap();
        assert_eq!(logit_bits(&ck), before, "every logit, bit for bit");
    }

    #[test]
    fn loud_dimensions_are_turned_down_and_the_usual_one_is_left_alone() {
        let hot = [3, 17, 30];
        let ck = model(&hot);
        let b = measured(&ck);
        let d = ck.shape.dim;
        for site in b.exps.chunks(d) {
            for &i in &hot {
                assert!(site[i] >= 3, "a dimension 40 times the rest is divided by at least 8, got 2^{}", site[i]);
            }
            let untouched = site.iter().filter(|&&e| e == 0).count();
            assert!(untouched >= d / 3, "the median dimension and those near it keep their scale ({untouched} of {d})");
        }
    }

    #[test]
    fn exponents_stay_within_their_limits() {
        // Far louder than 2^6 times the rest: held at the limit.
        let seen = [1.0, 1.0, 1.0e9, 1.0, 1.0e-9];
        let e = exponents(&seen, &[1.0; 5], &[1.0; 5], 1.0);
        assert_eq!(e, [0, 0, MAX_EXP, 0, -MAX_EXP]);
        // A gain of 1/256 is 256 steps of its 16 fractional bits: halving it once leaves the
        // 128 it must keep, and a gain smaller than that is not scaled down at all.
        let e = exponents(&seen, &[1.0; 5], &[1.0, 1.0, 1.0 / 256.0, 1.0, 1.0], 1.0);
        assert_eq!(e[2], 1);
        let e = exponents(&seen, &[1.0; 5], &[1.0, 1.0, 1.0 / 4096.0, 1.0, 1.0], 1.0);
        assert_eq!(e[2], 0);
        // A large weight on a dimension pulls its exponent down: its rows would lose precision.
        let e = exponents(&[4.0, 1.0, 1.0], &[16.0, 1.0, 1.0], &[1.0; 3], 0.5);
        assert_eq!(e, [-1, 0, 0]);
    }

    #[test]
    fn a_file_round_trips_and_a_wrong_one_is_refused() {
        let mut ck = model(&[5]);
        let b = measured(&ck);
        let bytes = b.to_bytes();
        assert_eq!(bytes.len(), HEADER + ck.shape.n_layers * 2 * ck.shape.dim);
        assert_eq!(Balance::parse(&bytes).unwrap(), b);

        assert!(Balance::parse(&bytes[..bytes.len() - 1]).is_err(), "an exponent short");
        assert!(Balance::parse(&bytes[..HEADER]).is_err(), "no exponents");
        assert!(Balance::parse(b"NBAL").is_err());
        let mut other = bytes.clone();
        other[0] = b'X';
        assert!(Balance::parse(&other).is_err(), "not a balance file");
        let mut other = bytes.clone();
        other[4] = 2;
        assert!(Balance::parse(&other).is_err(), "another version");
        let mut other = bytes.clone();
        other[HEADER] = (MAX_EXP + 1) as u8;
        assert!(Balance::parse(&other).is_err(), "an exponent past the limit");

        // Made for another shape: nothing is changed.
        let wrong = Balance { n_layers: b.n_layers, dim: b.dim + 1, exps: std::vec![0; b.n_layers * 2 * (b.dim + 1)] };
        let before = logit_bits(&ck);
        assert!(wrong.apply(&mut ck).is_err());
        assert_eq!(logit_bits(&ck), before);
    }

    #[test]
    fn balancing_brings_the_integer_path_closer_to_float() {
        let mut ck = model(&[3, 17, 30]);
        let gap = |ck: &Checkpoint| -> f64 {
            let blob = convert(ck, &Letters);
            texts().iter().map(|t| (int_bits(&blob, t, &mut Reference) - float_bits(ck, t)).abs()).sum::<f64>()
        };
        let before = gap(&ck);
        measured(&ck).apply(&mut ck).unwrap();
        let after = gap(&ck);
        std::eprintln!("bits off float over the texts: {before:.3} before, {after:.3} after");
        assert!(after * 2.0 < before, "{after} against {before}");
    }
}
