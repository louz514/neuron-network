//! Float32 reference forward pass, a line-by-line port of llama2.c's `run.c`, used to
//! validate the loader and tokenizer and to measure how close the integer path stays.

use super::llama2c::Checkpoint;
use std::vec::Vec;

pub struct FloatModel<'a> {
    ck: &'a Checkpoint,
    /// Positions the cache holds.
    positions: usize,
    key_cache: Vec<f32>,
    value_cache: Vec<f32>,
}

fn rmsnorm(o: &mut [f32], x: &[f32], w: &[f32]) {
    let mut ss = 0.0f32;
    for &v in x {
        ss += v * v;
    }
    ss /= x.len() as f32;
    ss += 1e-5;
    ss = 1.0 / ss.sqrt();
    for j in 0..x.len() {
        o[j] = w[j] * (ss * x[j]);
    }
}

fn softmax(x: &mut [f32]) {
    let max = x.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
    let mut sum = 0.0f32;
    for v in x.iter_mut() {
        *v = (*v - max).exp();
        sum += *v;
    }
    for v in x.iter_mut() {
        *v /= sum;
    }
}

/// xout (d) = W (d, n) · x (n)
fn matmul(xout: &mut [f32], x: &[f32], w: &[f32], n: usize, d: usize) {
    for i in 0..d {
        let mut val = 0.0f32;
        for j in 0..n {
            val += w[i * n + j] * x[j];
        }
        xout[i] = val;
    }
}

impl<'a> FloatModel<'a> {
    pub fn new(ck: &'a Checkpoint) -> Self {
        Self::with_positions(ck, ck.shape.seq_len)
    }

    /// A model that will be fed at most `positions` positions (at most its context): the
    /// cache is sized for them, so a short text on a big model doesn't take the memory of a
    /// full context. The results are the same.
    pub fn with_positions(ck: &'a Checkpoint, positions: usize) -> Self {
        let s = ck.shape;
        let positions = positions.min(s.seq_len);
        let n = s.n_layers * positions * s.kv_dim();
        FloatModel { ck, positions, key_cache: std::vec![0.0; n], value_cache: std::vec![0.0; n] }
    }

    /// Logits for `token` at `pos` (positions must be fed in order from 0).
    pub fn forward(&mut self, token: u32, pos: usize) -> Vec<f32> {
        self.forward_seeing(token, pos, &mut |_, _, _| {})
    }

    /// [`forward`](Self::forward), showing `see` the two vectors each layer reads from the
    /// running state, right after their norms: `see(layer, 0, v)` before attention and
    /// `see(layer, 1, v)` before the feed-forward step (`balance` measures them).
    pub fn forward_seeing(&mut self, token: u32, pos: usize, see: &mut dyn FnMut(usize, usize, &[f32])) -> Vec<f32> {
        let w = self.ck;
        let p = w.shape;
        let (dim, hidden, hs, kv_dim) = (p.dim, p.hidden, p.head_size(), p.kv_dim());
        let kv_mul = p.n_heads / p.n_kv_heads;
        let mut x = w.token_embedding[token as usize * dim..(token as usize + 1) * dim].to_vec();
        let (mut xb, mut xb2) = (std::vec![0.0f32; dim], std::vec![0.0f32; dim]);
        let (mut hb, mut hb2) = (std::vec![0.0f32; hidden], std::vec![0.0f32; hidden]);
        let mut q = std::vec![0.0f32; dim];
        assert!(pos < self.positions, "position {pos} is past the {} this model was made for", self.positions);
        let mut att = std::vec![0.0f32; self.positions];

        for l in 0..p.n_layers {
            rmsnorm(&mut xb, &x, &w.rms_att[l * dim..(l + 1) * dim]);
            see(l, 0, &xb);
            let loff = l * self.positions * kv_dim;
            let kpos = loff + pos * kv_dim;
            matmul(&mut q, &xb, &w.wq[l * dim * dim..], dim, dim);
            {
                let (k, v) = (&mut self.key_cache[kpos..kpos + kv_dim], &mut self.value_cache[kpos..kpos + kv_dim]);
                matmul(k, &xb, &w.wk[l * dim * kv_dim..], dim, kv_dim);
                matmul(v, &xb, &w.wv[l * dim * kv_dim..], dim, kv_dim);
            }
            let mut i = 0;
            while i < dim {
                let head_dim = i % hs;
                let freq = 1.0f32 / (w.rope_theta as f32).powf(head_dim as f32 / hs as f32);
                let val = pos as f32 * freq;
                let (fcr, fci) = (val.cos(), val.sin());
                let rotn = if i < kv_dim { 2 } else { 1 };
                for vsel in 0..rotn {
                    let vec: &mut [f32] = if vsel == 0 { &mut q } else { &mut self.key_cache[kpos..kpos + kv_dim] };
                    let (v0, v1) = (vec[i], vec[i + 1]);
                    vec[i] = v0 * fcr - v1 * fci;
                    vec[i + 1] = v0 * fci + v1 * fcr;
                }
                i += 2;
            }
            for h in 0..p.n_heads {
                let qh = &q[h * hs..(h + 1) * hs];
                for t in 0..=pos {
                    let k = &self.key_cache[loff + t * kv_dim + (h / kv_mul) * hs..][..hs];
                    let mut score = 0.0f32;
                    for i in 0..hs {
                        score += qh[i] * k[i];
                    }
                    att[t] = score / (hs as f32).sqrt();
                }
                softmax(&mut att[..=pos]);
                let xbh = &mut xb[h * hs..(h + 1) * hs];
                xbh.fill(0.0);
                for t in 0..=pos {
                    let v = &self.value_cache[loff + t * kv_dim + (h / kv_mul) * hs..][..hs];
                    let a = att[t];
                    for i in 0..hs {
                        xbh[i] += a * v[i];
                    }
                }
            }
            matmul(&mut xb2, &xb, &w.wo[l * dim * dim..], dim, dim);
            for i in 0..dim {
                x[i] += xb2[i];
            }
            rmsnorm(&mut xb, &x, &w.rms_ffn[l * dim..(l + 1) * dim]);
            see(l, 1, &xb);
            matmul(&mut hb, &xb, &w.w1[l * dim * hidden..], dim, hidden);
            matmul(&mut hb2, &xb, &w.w3[l * dim * hidden..], dim, hidden);
            for i in 0..hidden {
                let mut val = hb[i];
                val *= 1.0 / (1.0 + (-val).exp());
                val *= hb2[i];
                hb[i] = val;
            }
            matmul(&mut xb, &hb, &w.w2[l * dim * hidden..], hidden, dim);
            for i in 0..dim {
                x[i] += xb[i];
            }
        }
        let xc = x.clone();
        rmsnorm(&mut x, &xc, &w.rms_final);
        let mut logits = std::vec![0.0f32; p.vocab];
        matmul(&mut logits, &x, &w.wcls, dim, p.vocab);
        logits
    }
}

pub fn argmax(v: &[f32]) -> u32 {
    let mut best = 0;
    for i in 1..v.len() {
        if v[i] > v[best] {
            best = i;
        }
    }
    best as u32
}

/// Greedy generation like `run -t 0.0 -n steps`: returns generated tokens (stops at BOS).
pub fn generate(ck: &Checkpoint, prompt: &[u32], steps: usize) -> Vec<u32> {
    let mut m = FloatModel::new(ck);
    let mut out = Vec::new();
    let mut token = prompt[0];
    let mut pos = 0;
    while pos < steps {
        let logits = m.forward(token, pos);
        let next = if pos < prompt.len() - 1 { prompt[pos + 1] } else { argmax(&logits) };
        pos += 1;
        if next == ck.bos || next == ck.eos {
            break;
        }
        if pos >= prompt.len() {
            out.push(next);
        }
        token = next;
    }
    out
}
