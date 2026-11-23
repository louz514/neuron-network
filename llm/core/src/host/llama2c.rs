//! llama2.c checkpoint format (version 0, as published in karpathy/tinyllamas): seven
//! i32 config fields, then float32 weights. A negative vocab size means the classifier
//! has its own weights; otherwise it shares the token embedding.

use std::{string::String, vec::Vec};

#[derive(Debug, Clone, Copy)]
pub struct Shape {
    pub dim: usize,
    pub hidden: usize,
    pub n_layers: usize,
    pub n_heads: usize,
    pub n_kv_heads: usize,
    pub vocab: usize,
    pub seq_len: usize,
}

impl Shape {
    pub fn head_size(&self) -> usize {
        self.dim / self.n_heads
    }
    pub fn kv_dim(&self) -> usize {
        self.n_kv_heads * self.head_size()
    }
}

/// Weights as in run.c. Matrices are (out, in) row-major: `y[i] = Σ_j w[i·in + j] · x[j]`.
/// Hugging Face checkpoints load into the same struct (`super::hf`).
pub struct Checkpoint {
    pub shape: Shape,
    pub token_embedding: Vec<f32>,
    pub rms_att: Vec<f32>,
    pub wq: Vec<f32>,
    pub wk: Vec<f32>,
    pub wv: Vec<f32>,
    pub wo: Vec<f32>,
    pub rms_ffn: Vec<f32>,
    pub w1: Vec<f32>,
    pub w2: Vec<f32>,
    pub w3: Vec<f32>,
    pub rms_final: Vec<f32>,
    pub wcls: Vec<f32>,
    /// RoPE base: 10,000 in llama2.c's models; Hugging Face configs give their own.
    pub rope_theta: f64,
    /// The token that starts a text and, generated, ends it.
    pub bos: u32,
    /// The token that ends a text: `bos` again, or an instruction-tuned model's end of turn.
    pub eos: u32,
}

impl Checkpoint {
    pub fn parse(bytes: &[u8]) -> Result<Checkpoint, String> {
        if bytes.len() < 28 {
            return Err("checkpoint too short".into());
        }
        let int = |i: usize| i32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap());
        let shared = int(5) > 0;
        let dims: Vec<i32> = (0..7).map(int).collect();
        if dims.iter().enumerate().any(|(i, &v)| if i == 5 { v == 0 } else { v <= 0 }) {
            return Err(std::format!("bad config {dims:?}"));
        }
        let shape = Shape {
            dim: dims[0] as usize,
            hidden: dims[1] as usize,
            n_layers: dims[2] as usize,
            n_heads: dims[3] as usize,
            n_kv_heads: dims[4] as usize,
            vocab: dims[5].unsigned_abs() as usize,
            seq_len: dims[6] as usize,
        };
        if shape.dim % shape.n_heads != 0 || shape.n_heads % shape.n_kv_heads != 0 {
            return Err("heads don't divide dim".into());
        }
        let floats = &bytes[28..];
        if floats.len() % 4 != 0 {
            return Err("trailing bytes".into());
        }
        let all: Vec<f32> = floats.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect();
        let (d, h, l, v, kv) = (shape.dim, shape.hidden, shape.n_layers, shape.vocab, shape.kv_dim());
        let hs = shape.head_size();
        let mut at = 0usize;
        let mut take = |n: usize| -> Result<Vec<f32>, String> {
            let end = at.checked_add(n).filter(|&e| e <= all.len()).ok_or("checkpoint truncated")?;
            let s = all[at..end].to_vec();
            at = end;
            Ok(s)
        };
        let token_embedding = take(v * d)?;
        let rms_att = take(l * d)?;
        let wq = take(l * d * d)?;
        let wk = take(l * d * kv)?;
        let wv = take(l * d * kv)?;
        let wo = take(l * d * d)?;
        let rms_ffn = take(l * d)?;
        let w1 = take(l * d * h)?;
        let w2 = take(l * h * d)?;
        let w3 = take(l * d * h)?;
        let rms_final = take(d)?;
        take(shape.seq_len * hs / 2)?; // freq_cis_real (unused: RoPE is recomputed)
        take(shape.seq_len * hs / 2)?; // freq_cis_imag
        let wcls = if shared { token_embedding.clone() } else { take(v * d)? };
        Ok(Checkpoint { shape, token_embedding, rms_att, wq, wk, wv, wo, rms_ffn, w1, w2, w3, rms_final, wcls, rope_theta: 10000.0, bos: super::tokenizer::BOS, eos: super::tokenizer::BOS })
    }
}
