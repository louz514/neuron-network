//! Host-only tools (feature `host`): load a llama2.c checkpoint and tokenizer, run the
//! float reference, convert to the on-chain int8 format, and run the integer path.

pub mod balance;
pub mod bpe;
pub mod convert;
pub mod eval;
pub mod float_ref;
pub mod hf;
pub mod llama2c;
pub mod tokenizer;

use crate::{
    forward::{step, Scratch, Step},
    layout::{Model, Sampling, Session, SessionLayout},
    matmul::MatMul,
};
use std::vec::Vec;

/// Result of an integer generation run on the host.
pub struct IntRun {
    /// Generated tokens (not including the prompt).
    pub tokens: Vec<u32>,
    /// Units run (layers + classifier passes).
    pub units: usize,
    /// Why it stopped (`DONE_EOS` or `DONE_FULL`).
    pub done: u32,
}

/// Runs the exact unit loop the on-chain program runs, with the given matmul kernel.
pub fn generate_int<M: MatMul>(blob: &[u8], prompt: &[u16], max_seq: usize, sampling: Sampling, mm: &mut M) -> IntRun {
    generate_int_parts(&[blob], prompt, max_seq, sampling, mm)
}

/// [`generate_int`] for a blob stored in parts (see `convert::part_lens`).
pub fn generate_int_parts<M: MatMul>(parts: &[&[u8]], prompt: &[u16], max_seq: usize, sampling: Sampling, mm: &mut M) -> IntRun {
    let model = Model::parse_parts(parts).expect("valid model parts");
    let lay = SessionLayout::new(&model.cfg, max_seq).expect("max_seq fits the model");
    let mut buf = std::vec![0u8; lay.len];
    let mut ss = Session::init(model.cfg, &mut buf, max_seq, prompt, sampling, &[0; 32]).expect("valid prompt");
    let (ni, nb) = Scratch::sizes(&model.cfg, max_seq);
    let (mut i32s, mut i8s) = (std::vec![0i32; ni], std::vec![0i8; nb]);
    let mut s = Scratch::new(&model.cfg, max_seq, &mut i32s, &mut i8s);
    let mut tokens = Vec::new();
    let mut units = 0;
    loop {
        match step(&model, &mut ss, &mut s, mm) {
            Step::Done => break,
            Step::Token(t) => tokens.push(t),
            Step::Layer | Step::Prompt => {}
        }
        units += 1;
    }
    IntRun { tokens, units, done: ss.done() }
}

/// Text of generated tokens, following llama2.c's decode rules (a leading space is
/// dropped right after BOS).
pub fn decode(model: &Model, prev: u32, tokens: &[u32]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut prev = prev;
    for &t in tokens {
        let p = model.piece(t);
        let p = if prev == model.cfg.bos && p.first() == Some(&b' ') { &p[1..] } else { p };
        out.extend_from_slice(p);
        prev = t;
    }
    out
}
