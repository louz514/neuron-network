//! llama2.c checkpoint + tokenizer → the `NLM1` blob that gets uploaded on chain.
//!
//! Each matrix is transposed to `in × out` and quantized per output column:
//! `q[t][j] = round(w[j][t] / amax_j · 127)`, `m[j] = round(amax_j / 127² · 2³²)`,
//! `s[j] = Σ_t q[t][j]`. Norm weights become Q16, RoPE tables Q30.

use super::{llama2c::Checkpoint, tokenizer::TextTokenizer};
use crate::{
    fixed::{wr_i32, wr_u32, Q8_SQ},
    layout::{regions, Config, Layout, Mat, Model, MAX_PARTS, MODEL_HEADER},
};
use std::vec::Vec;

fn q16(v: f32) -> i32 {
    (v as f64 * 65536.0).round() as i32
}

/// Writes W (out × in, row-major f32) as a quantized `in × out` matrix at `base`.
fn put_mat(blob: &mut [u8], base: usize, m: Mat, w: &[f32]) {
    let (k, n) = (m.k, m.n); // k = in, n = out
    assert_eq!(w.len(), k * n);
    for j in 0..n {
        let row = &w[j * k..(j + 1) * k];
        let amax = row.iter().fold(0.0f32, |a, &v| a.max(v.abs()));
        let mut sum: i32 = 0;
        for (t, &v) in row.iter().enumerate() {
            let q = if amax == 0.0 { 0 } else { (v / amax * 127.0).round().clamp(-127.0, 127.0) as i8 };
            blob[base + m.w + t * n + j] = q as u8;
            sum += q as i32;
        }
        let mult = (amax as f64 / Q8_SQ as f64 * 4294967296.0).round();
        assert!(mult < i32::MAX as f64, "column scale too large");
        wr_i32(&mut blob[base + m.m..], j, mult as i32);
        wr_i32(&mut blob[base + m.s..], j, sum);
    }
}

/// The feed-forward width rounded up to a multiple of 8, so the packed kernel never falls
/// back to its one-column-at-a-time tail. The extra units have zero weights in and out
/// (silu(0)·0 = 0), so the model computes exactly the same function.
pub fn padded_hidden(hidden: usize) -> usize {
    (hidden + 7) / 8 * 8
}

/// Columns per classifier block: one block (0) unless the classifier is over 10 MB, when blocks
/// of at most 8 MiB let it span several accounts (a Solana account holds 10 MiB).
pub fn emb_block_cols(dim: usize, vocab: usize) -> u32 {
    if dim * vocab <= 10_000_000 {
        0
    } else {
        ((8 * 1024 * 1024 / dim) / 8 * 8) as u32
    }
}

pub fn config_of(ck: &Checkpoint) -> Config {
    let s = ck.shape;
    let hs = s.head_size() as f64;
    Config {
        dim: s.dim,
        hidden: padded_hidden(s.hidden),
        n_layers: s.n_layers,
        n_heads: s.n_heads,
        n_kv_heads: s.n_kv_heads,
        vocab: s.vocab,
        seq_len: s.seq_len,
        attn_mult: (4294967296.0 / (Q8_SQ as f64 * hs.sqrt())).round() as i32,
        bos: ck.bos,
        // 0 means "the start token ends a text too" (llama2.c's models, SmolLM2's base).
        eos: if ck.eos == ck.bos { 0 } else { ck.eos },
        emb_block_cols: emb_block_cols(s.dim, s.vocab),
    }
}

pub fn convert(ck: &Checkpoint, tok: &dyn TextTokenizer) -> Vec<u8> {
    convert_with(ck, tok, None)
}

/// [`convert`] with the classifier in blocks of `emb_block_cols` columns (`Some(0)`: one
/// block), instead of the automatic choice ([`emb_block_cols`]).
pub fn convert_with(ck: &Checkpoint, tok: &dyn TextTokenizer, emb_block_cols: Option<u32>) -> Vec<u8> {
    let mut cfg = config_of(ck);
    if let Some(cols) = emb_block_cols {
        cfg.emb_block_cols = cols;
    }
    cfg.validate().expect("checkpoint shape fits the on-chain format");
    assert!(ck.wcls == ck.token_embedding, "only checkpoints whose classifier shares the token embedding are supported");
    let lay = Layout::new(&cfg);
    let pieces: Vec<Vec<u8>> = (0..cfg.vocab as u32).map(|t| tok.decoded_piece(t)).collect();
    let text_len: usize = pieces.iter().map(|p| p.len()).sum();
    let mut blob = std::vec![0u8; lay.vocab_bytes + text_len];
    cfg.write(&mut blob[..MODEL_HEADER]);

    let (d, h, hp, kv) = (cfg.dim, ck.shape.hidden, cfg.hidden, cfg.kv_dim());
    // w1, w3: (hidden, dim) row-major → append zero rows; w2: (dim, hidden) → zero-pad each row.
    let pad_rows = |w: &[f32]| {
        let mut v = w.to_vec();
        v.resize(hp * d, 0.0);
        v
    };
    let pad_cols = |w: &[f32]| {
        let mut v = std::vec![0.0f32; d * hp];
        for r in 0..d {
            v[r * hp..r * hp + h].copy_from_slice(&w[r * h..(r + 1) * h]);
        }
        v
    };
    let ll = lay.layer;
    for l in 0..cfg.n_layers {
        let base = lay.layer_base(l);
        for i in 0..d {
            wr_i32(&mut blob[base + ll.rms_att..], i, q16(ck.rms_att[l * d + i]));
            wr_i32(&mut blob[base + ll.rms_ffn..], i, q16(ck.rms_ffn[l * d + i]));
        }
        put_mat(&mut blob, base, ll.wq, &ck.wq[l * d * d..(l + 1) * d * d]);
        put_mat(&mut blob, base, ll.wk, &ck.wk[l * d * kv..(l + 1) * d * kv]);
        put_mat(&mut blob, base, ll.wv, &ck.wv[l * d * kv..(l + 1) * d * kv]);
        put_mat(&mut blob, base, ll.wo, &ck.wo[l * d * d..(l + 1) * d * d]);
        put_mat(&mut blob, base, ll.w1, &pad_rows(&ck.w1[l * d * h..(l + 1) * d * h]));
        put_mat(&mut blob, base, ll.w3, &pad_rows(&ck.w3[l * d * h..(l + 1) * d * h]));
        put_mat(&mut blob, base, ll.w2, &pad_cols(&ck.w2[l * h * d..(l + 1) * h * d]));
    }
    for i in 0..d {
        wr_i32(&mut blob[lay.rms_final..], i, q16(ck.rms_final[i]));
    }
    // The classifier (the token embedding), one block of columns (tokens) at a time.
    for b in 0..lay.n_emb {
        let m = lay.emb_block(b);
        let first = b * lay.emb_cols;
        put_mat(&mut blob, 0, m, &ck.token_embedding[first * d..(first + m.n) * d]);
    }

    // RoPE (cos, sin) per position and frequency, as run.c computes the angle.
    let hs = cfg.head_size();
    for pos in 0..cfg.seq_len {
        for f in 0..hs / 2 {
            let freq = 1.0f64 / ck.rope_theta.powf((2 * f) as f64 / hs as f64);
            let val = pos as f64 * freq;
            let i = (pos * (hs / 2) + f) * 2;
            wr_i32(&mut blob[lay.rope..], i, (val.cos() * 1073741824.0).round() as i32);
            wr_i32(&mut blob[lay.rope..], i + 1, (val.sin() * 1073741824.0).round() as i32);
        }
    }

    let mut off = 0usize;
    for (t, p) in pieces.iter().enumerate() {
        wr_u32(&mut blob, lay.vocab_off + t * 4, off as u32);
        blob[lay.vocab_bytes + off..lay.vocab_bytes + off + p.len()].copy_from_slice(p);
        off += p.len();
    }
    wr_u32(&mut blob, lay.vocab_off + cfg.vocab * 4, off as u32);
    blob
}

/// How to store `blob` in parts of at most `first` bytes (the first part) and `rest` bytes
/// (each later one), cutting only where a region starts, so no matrix, vector or table is
/// split. Returns each part's length; one part if the blob fits in `first`.
pub fn part_lens(blob: &[u8], first: usize, rest: usize) -> Result<Vec<usize>, std::string::String> {
    let m = Model::parse(blob).map_err(|e| std::format!("bad blob: {e:?}"))?;
    let total = blob.len();
    let mut cuts: Vec<usize> = regions(&m.cfg, &m.lay, total).map(|(at, _)| at).collect();
    cuts.push(total);
    cuts.sort_unstable();
    cuts.dedup();
    let (mut lens, mut start) = (Vec::new(), 0usize);
    while start < total {
        let cap = if lens.is_empty() { first } else { rest };
        let end = cuts
            .iter()
            .copied()
            .filter(|&c| c > start && c - start <= cap)
            .max()
            .ok_or_else(|| std::format!("the region at byte {start} doesn't fit in a part of {cap} bytes"))?;
        lens.push(end - start);
        start = end;
    }
    if lens.len() > MAX_PARTS {
        return Err(std::format!("{} parts; at most {MAX_PARTS}", lens.len()));
    }
    Ok(lens)
}

/// The largest account on Solana, and for every account a program is handed on the rollup.
pub const MAX_ACCOUNT: usize = 10 * 1024 * 1024;
/// The largest account that holds one unit of a big model (`genesis_part_lens_big`).
pub const MAX_BIG_ACCOUNT: usize = 128 * 1024 * 1024;

/// How a model is stored when it's placed at genesis: in the model account if it fits (a
/// 96-byte header, at most 10 MiB in all), otherwise cut between whole units
/// ([`part_lens_by_region`]) into parts of at most 10 MiB with their 48-byte headers.
pub fn genesis_part_lens(blob: &[u8]) -> Result<Vec<usize>, std::string::String> {
    if 96 + blob.len() <= MAX_ACCOUNT {
        return Ok(std::vec![blob.len()]);
    }
    part_lens_by_region(blob, MAX_ACCOUNT - 48)
}

/// [`genesis_part_lens`] on a chain with room for big models: a unit that's too big for a
/// 10 MiB account (a layer of a model of a billion parameters or more) gets an account of its
/// own, of at most [`MAX_BIG_ACCOUNT`]. Everything else is cut exactly as before, so a model
/// whose units all fit is stored the same way on either kind of chain.
pub fn genesis_part_lens_big(blob: &[u8]) -> Result<Vec<usize>, std::string::String> {
    if 96 + blob.len() <= MAX_ACCOUNT {
        return Ok(std::vec![blob.len()]);
    }
    part_lens_by_unit(blob, MAX_ACCOUNT - 48, MAX_BIG_ACCOUNT - 48)
}

/// Whether the parts `lens` of `blob` need a chain with room for big models: one of them is
/// more than a 10 MiB account holds.
pub fn needs_big_accounts(lens: &[usize]) -> bool {
    lens.len() > 1 && lens.iter().skip(1).any(|&l| l > MAX_ACCOUNT - 48)
}

/// Parts for a big model whose Steps bring only what they need (a transaction holds at most
/// 64 MiB of accounts). The blob is cut only between units: the header, each layer, the final
/// norm, each classifier block (its weights and both scale tables: embedding a token needs
/// them together), the RoPE table and the vocabulary. The header goes alone in the model
/// account; each big unit (a quarter of `cap` or more) gets its own part; a small unit just before a big one
/// joins it (the final norm with the first classifier block), and the small units after the
/// big ones (the RoPE table and the vocabulary, which every layer reads) go together. At most
/// `cap` bytes each. Returns each part's length.
pub fn part_lens_by_region(blob: &[u8], cap: usize) -> Result<Vec<usize>, std::string::String> {
    part_lens_by_unit(blob, cap, cap)
}

/// [`part_lens_by_region`] where a part that holds a single unit may be up to `big_cap` bytes
/// (at least `cap`): units are grouped exactly as with `cap` alone, and one that's bigger than
/// `cap` is always a part of its own.
pub fn part_lens_by_unit(blob: &[u8], cap: usize, big_cap: usize) -> Result<Vec<usize>, std::string::String> {
    let m = Model::parse(blob).map_err(|e| std::format!("bad blob: {e:?}"))?;
    let (c, lay, total) = (m.cfg, m.lay, blob.len());
    let mut units: Vec<(usize, usize)> = std::vec![(0, MODEL_HEADER)];
    units.extend((0..c.n_layers).map(|l| (lay.layer_base(l), lay.layer_stride)));
    units.push((lay.rms_final, c.dim * 4));
    units.extend((0..lay.n_emb).map(|b| {
        let e = lay.emb_block(b);
        (e.w, e.s + e.n * 4 - e.w)
    }));
    units.push((lay.rope, c.seq_len * (c.head_size() / 2) * 8));
    units.push((lay.vocab_off, (c.vocab + 1) * 4));
    units.push((lay.vocab_bytes, total.saturating_sub(lay.vocab_bytes)));
    units.sort_unstable();
    // Each unit runs to the next one's start (alignment padding included).
    let spans: Vec<(usize, usize, bool)> = units
        .iter()
        .enumerate()
        .map(|(i, &(at, len))| (at, units.get(i + 1).map_or(total, |n| n.0), len * 4 >= cap))
        .collect();
    if units.windows(2).any(|w| w[0].0 + w[0].1 > w[1].0) {
        return Err("units overlap".into());
    }
    let mut lens = std::vec![spans[0].1];
    let (mut cur_start, mut cur_big) = (spans[1].0, spans[1].2);
    // A part of one unit may be up to `big_cap`; units only ever join up to `cap`.
    let fits = |at: usize, cur_start: usize, end: usize| end - cur_start <= if at == cur_start { big_cap.max(cap) } else { cap };
    if !fits(spans[1].0, cur_start, spans[1].1) {
        return Err(std::format!("the unit at byte {} doesn't fit in a part of {} bytes", spans[1].0, big_cap.max(cap)));
    }
    for &(at, end, big) in &spans[2..] {
        // A small unit joins a part of small units, or a big unit right after it.
        if !cur_big && end - cur_start <= cap {
            cur_big = big;
        } else {
            lens.push(at - cur_start);
            (cur_start, cur_big) = (at, big);
        }
        if !fits(at, cur_start, end) {
            return Err(std::format!("the unit at byte {at} doesn't fit in a part of {} bytes", if at == cur_start { big_cap.max(cap) } else { cap }));
        }
    }
    lens.push(total - cur_start);
    if lens.len() > MAX_PARTS {
        return Err(std::format!("{} parts; at most {MAX_PARTS}", lens.len()));
    }
    Ok(lens)
}
