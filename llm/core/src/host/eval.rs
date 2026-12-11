//! The scorecard's measurements (host only). Every number comes from the integer path the
//! program runs, using the same `step` and `logits` code, so a score describes the model
//! exactly as it runs on chain. The float reference is measured beside it to show what the
//! integer math costs.
//!
//! - **Held-out text:** how many bits the model needs per byte of stories it never saw in
//!   training (lower is better). Per byte rather than per token, so models with different
//!   vocabularies compare fairly.
//! - **Stories it writes:** from fixed prompts and seeds, how often a story ends on its own
//!   and how much of it repeats.

use super::{float_ref::FloatModel, llama2c::Checkpoint};
use crate::{
    forward::{logits, step, Scratch},
    layout::{Model, Sampling, Session, SessionLayout},
    matmul::MatMul,
};
use std::{collections::BTreeSet, string::String, vec::Vec};

/// −log₂ of the softmax probability of `target`, from logits in any fixed scale.
fn neg_log2_prob(logits: impl Iterator<Item = f64> + Clone, target: f64) -> f64 {
    let max = logits.clone().fold(f64::NEG_INFINITY, f64::max);
    let lse = max + logits.map(|l| (l - max).exp()).sum::<f64>().ln();
    (lse - target) / core::f64::consts::LN_2
}

/// Bits to predict `tokens[1..]` from `tokens[0..i]`, on the integer path. `tokens` starts
/// with BOS and must fit the model's context.
pub fn int_bits<M: MatMul>(blob: &[u8], tokens: &[u16], mm: &mut M) -> f64 {
    let model = Model::parse(blob).expect("valid model blob");
    let cfg = model.cfg;
    let n = tokens.len();
    assert!(n >= 2 && n < cfg.seq_len, "{n} tokens don't fit the context of {}", cfg.seq_len);
    // The whole text goes in as the prompt: each position runs its layers, the scorecard reads
    // the logits the classifier would compute, and the prompt supplies the true next token.
    let max_seq = n + 1;
    let lay = SessionLayout::new(&cfg, max_seq).expect("fits");
    let mut buf = std::vec![0u8; lay.len];
    let mut ss = Session::init(cfg, &mut buf, max_seq, tokens, Sampling::GREEDY, &[0; 32]).expect("valid text");
    let (ni, nb) = Scratch::sizes(&cfg, max_seq);
    let (mut i32s, mut i8s) = (std::vec![0i32; ni], std::vec![0i8; nb]);
    let mut s = Scratch::new(&cfg, max_seq, &mut i32s, &mut i8s);
    let mut bits = 0.0;
    loop {
        let pos = ss.pos();
        if pos + 1 >= n {
            return bits;
        }
        if ss.layer() == cfg.n_layers {
            ss.load_x(s.x);
            logits(&model, &mut s, mm, &mut ());
            // Q16 → real logits.
            let lg = &s.acc[..cfg.vocab];
            let real = |v: i32| v as f64 / 65536.0;
            bits += neg_log2_prob(lg.iter().map(|&v| real(v)), real(lg[tokens[pos + 1] as usize]));
        }
        step(&model, &mut ss, &mut s, mm);
    }
}

/// The same measurement on the float32 reference (llama2.c's run.c).
pub fn float_bits(ck: &Checkpoint, tokens: &[u16]) -> f64 {
    let mut m = FloatModel::with_positions(ck, tokens.len());
    let mut bits = 0.0;
    for pos in 0..tokens.len() - 1 {
        let lg = m.forward(tokens[pos] as u32, pos);
        bits += neg_log2_prob(lg.iter().map(|&v| v as f64), lg[tokens[pos + 1] as usize] as f64);
    }
    bits
}

/// What one generated story looks like.
pub struct StoryStats {
    pub words: usize,
    /// Share of the story's 4-word sequences that already appeared earlier in it.
    pub repeated_4grams: f64,
    /// Ended on its own (the model chose end-of-story) rather than running out of room.
    pub ended: bool,
}

pub fn story_stats(text: &str, ended: bool) -> StoryStats {
    let words: Vec<String> = text
        .split_whitespace()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase())
        .filter(|w| !w.is_empty())
        .collect();
    let grams: Vec<&[String]> = words.windows(4).collect();
    let mut seen = BTreeSet::new();
    let repeats = grams.iter().filter(|g| !seen.insert(**g)).count();
    StoryStats {
        words: words.len(),
        repeated_4grams: if grams.is_empty() { 0.0 } else { repeats as f64 / grams.len() as f64 },
        ended,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeats_are_counted_once_seen() {
        let s = story_stats("the cat sat down. The cat sat down!", true);
        assert_eq!(s.words, 8);
        // 5 four-word windows; "the cat sat down" appears twice, so one repeat.
        assert!((s.repeated_4grams - 0.2).abs() < 1e-9);
        assert_eq!(story_stats("one two three", false).repeated_4grams, 0.0);
    }

    #[test]
    fn a_certain_token_costs_nothing() {
        let bits = neg_log2_prob([0.0, 1000.0, 0.0].into_iter(), 1000.0);
        assert!(bits.abs() < 1e-9);
        let uniform = neg_log2_prob([5.0, 5.0, 5.0, 5.0].into_iter(), 5.0);
        assert!((uniform - 2.0).abs() < 1e-9);
    }
}
