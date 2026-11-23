//! Hugging Face Llama checkpoints (`config.json` + `model.safetensors`), such as SmolLM2,
//! loaded into the same [`Checkpoint`] as llama2.c files.
//!
//! Hugging Face's attention rotates the two halves of each head (`rotate_half`); llama2.c, and
//! this crate, rotate interleaved pairs. So the query and key rows of each head are reordered
//! the way llama2.c's `export.py` does: row `2i` takes row `i`, row `2i + 1` takes row
//! `i + head_size/2`. The model computes the same function.

use super::llama2c::{Checkpoint, Shape};
use serde_json::Value;
use std::{format, path::Path, string::String, vec::Vec};

/// A loaded Hugging Face model: the checkpoint, and what its config says beyond it.
pub struct HfModel {
    pub ck: Checkpoint,
    /// The longest context the model was trained for.
    pub max_positions: usize,
    pub eos: u32,
}

fn num(cfg: &Value, key: &str) -> Result<usize, String> {
    cfg.get(key).and_then(Value::as_u64).map(|v| v as usize).ok_or_else(|| format!("config.json: no {key}"))
}

/// Loads `dir/config.json` and `dir/model.safetensors` with a context of `context` positions
/// (at most the model's own).
pub fn load(dir: &Path, context: usize) -> Result<HfModel, String> {
    let cfg: Value = serde_json::from_slice(&std::fs::read(dir.join("config.json")).map_err(|e| format!("config.json: {e}"))?).map_err(|e| format!("config.json: {e}"))?;
    if cfg.get("model_type").and_then(Value::as_str) != Some("llama") {
        return Err("only Llama-architecture models are supported".into());
    }
    if cfg.get("attention_bias").and_then(Value::as_bool).unwrap_or(false) || cfg.get("mlp_bias").and_then(Value::as_bool).unwrap_or(false) {
        return Err("models with bias terms aren't supported".into());
    }
    if !cfg.get("rope_scaling").map_or(true, Value::is_null) {
        return Err("RoPE scaling isn't supported".into());
    }
    if cfg.get("tie_word_embeddings").and_then(Value::as_bool) != Some(true) {
        return Err("only models whose classifier shares the token embedding are supported".into());
    }
    if cfg.get("hidden_act").and_then(Value::as_str) != Some("silu") {
        return Err("only SiLU (SwiGLU) feed-forwards are supported".into());
    }
    let (dim, hidden, n_layers, n_heads) = (num(&cfg, "hidden_size")?, num(&cfg, "intermediate_size")?, num(&cfg, "num_hidden_layers")?, num(&cfg, "num_attention_heads")?);
    let n_kv_heads = num(&cfg, "num_key_value_heads").unwrap_or(n_heads);
    let vocab = num(&cfg, "vocab_size")?;
    let max_positions = num(&cfg, "max_position_embeddings")?;
    if let Some(hd) = cfg.get("head_dim").and_then(Value::as_u64) {
        if hd as usize != dim / n_heads {
            return Err(format!("head_dim {hd} isn't hidden_size / num_attention_heads"));
        }
    }
    let eps = cfg.get("rms_norm_eps").and_then(Value::as_f64).unwrap_or(1e-5);
    if (eps - 1e-5).abs() > 1e-9 {
        return Err(format!("rms_norm_eps {eps}: the integer path uses 1e-5"));
    }
    let shape = Shape { dim, hidden, n_layers, n_heads, n_kv_heads, vocab, seq_len: context.min(max_positions) };
    let (hs, kv) = (shape.head_size(), shape.kv_dim());

    let st = std::fs::read(dir.join("model.safetensors")).map_err(|e| format!("model.safetensors: {e}"))?;
    let n = u64::from_le_bytes(st.get(..8).ok_or("model.safetensors: too short")?.try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(st.get(8..8 + n).ok_or("model.safetensors: bad header")?).map_err(|e| format!("model.safetensors header: {e}"))?;
    let data = &st[8 + n..];
    let tensor = |name: &str, want: &[usize]| -> Result<Vec<f32>, String> {
        let t = header.get(name).ok_or_else(|| format!("model.safetensors: no {name}"))?;
        let shape: Vec<usize> = t["shape"].as_array().ok_or("bad shape")?.iter().map(|v| v.as_u64().unwrap_or(0) as usize).collect();
        if shape != want {
            return Err(format!("{name}: shape {shape:?}, expected {want:?}"));
        }
        let off = t["data_offsets"].as_array().ok_or("bad offsets")?;
        let (a, b) = (off[0].as_u64().unwrap_or(0) as usize, off[1].as_u64().unwrap_or(0) as usize);
        let raw = data.get(a..b).ok_or_else(|| format!("{name}: data out of range"))?;
        let count: usize = want.iter().product();
        let v: Vec<f32> = match t["dtype"].as_str() {
            // bfloat16 is the top half of a float32.
            Some("BF16") => raw.chunks_exact(2).map(|c| f32::from_bits((u16::from_le_bytes([c[0], c[1]]) as u32) << 16)).collect(),
            Some("F32") => raw.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect(),
            other => return Err(format!("{name}: dtype {other:?} isn't supported")),
        };
        if v.len() != count {
            return Err(format!("{name}: {} values, expected {count}", v.len()));
        }
        Ok(v)
    };
    // Rows of each head from rotate_half order to interleaved pairs (see the module docs).
    let interleave = |w: Vec<f32>, heads: usize| -> Vec<f32> {
        let mut out = std::vec![0.0f32; w.len()];
        for h in 0..heads {
            for i in 0..hs / 2 {
                for (j, src) in [i, i + hs / 2].into_iter().enumerate() {
                    let (to, from) = ((h * hs + 2 * i + j) * dim, (h * hs + src) * dim);
                    out[to..to + dim].copy_from_slice(&w[from..from + dim]);
                }
            }
        }
        out
    };
    let layer = |l: usize, part: &str| format!("model.layers.{l}.{part}");
    let (mut rms_att, mut wq, mut wk, mut wv, mut wo, mut rms_ffn, mut w1, mut w2, mut w3) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for l in 0..n_layers {
        rms_att.extend(tensor(&layer(l, "input_layernorm.weight"), &[dim])?);
        wq.extend(interleave(tensor(&layer(l, "self_attn.q_proj.weight"), &[dim, dim])?, n_heads));
        wk.extend(interleave(tensor(&layer(l, "self_attn.k_proj.weight"), &[kv, dim])?, n_kv_heads));
        wv.extend(tensor(&layer(l, "self_attn.v_proj.weight"), &[kv, dim])?);
        wo.extend(tensor(&layer(l, "self_attn.o_proj.weight"), &[dim, dim])?);
        rms_ffn.extend(tensor(&layer(l, "post_attention_layernorm.weight"), &[dim])?);
        w1.extend(tensor(&layer(l, "mlp.gate_proj.weight"), &[hidden, dim])?);
        w2.extend(tensor(&layer(l, "mlp.down_proj.weight"), &[dim, hidden])?);
        w3.extend(tensor(&layer(l, "mlp.up_proj.weight"), &[hidden, dim])?);
    }
    let token_embedding = tensor("model.embed_tokens.weight", &[vocab, dim])?;
    let rms_final = tensor("model.norm.weight", &[dim])?;
    let bos = num(&cfg, "bos_token_id").unwrap_or(0) as u32;
    let eos = num(&cfg, "eos_token_id").unwrap_or(bos as usize) as u32;
    let rope_theta = cfg.get("rope_theta").and_then(Value::as_f64).unwrap_or(10000.0);
    let wcls = token_embedding.clone();
    Ok(HfModel {
        ck: Checkpoint { shape, token_embedding, rms_att, wq, wk, wv, wo, rms_ffn, w1, w2, w3, rms_final, wcls, rope_theta, bos, eos },
        max_positions,
        eos,
    })
}
