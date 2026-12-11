//! Integer-only Llama forward pass (llama2.c architecture: RMSNorm, RoPE, grouped-query
//! attention, SwiGLU), one *unit* at a time so a token can span several transactions:
//! a unit is one layer, or the final classifier for a position.

use crate::{
    fixed::{as_i8, as_i8_mut, div0, exp2_neg_q16, exp_q16, mul_div_q16, quantize, rd_i32, rescale, rmsnorm, sat32, silu, wr_i32, LOG2E_Q16},
    layout::{xorshift_star, MatView, Model, Session, DONE_EOS, DONE_FULL, DONE_LIMIT, MAX_HEAD_SIZE},
    matmul::MatMul,
};

/// Working memory for one unit. Nothing in it survives between units: everything that
/// must (the residual vector, the KV cache) lives in the session.
pub struct Scratch<'a> {
    pub x: &'a mut [i32],
    pub xb: &'a mut [i32],
    pub xb2: &'a mut [i32],
    pub q: &'a mut [i32],
    pub k: &'a mut [i32],
    pub v: &'a mut [i32],
    pub hb: &'a mut [i32],
    pub hb2: &'a mut [i32],
    pub att: &'a mut [i32],
    pub acc: &'a mut [i32],
    pub qa: &'a mut [i8],
}

impl<'a> Scratch<'a> {
    /// (i32 elements, i8 elements) needed for `cfg` and sessions up to `max_seq`.
    pub fn sizes(cfg: &crate::layout::Config, max_seq: usize) -> (usize, usize) {
        let acc = cfg.vocab.max(cfg.hidden).max(cfg.dim).max(max_seq);
        let i32s = 4 * cfg.dim + 2 * cfg.kv_dim() + 2 * cfg.hidden + max_seq + acc;
        let i8s = cfg.dim.max(cfg.hidden).max(max_seq);
        (i32s, i8s)
    }

    /// A scratch that holds only the residual (`cfg.dim` values in `i32s`): for a kernel that
    /// runs every layer and the classifier somewhere else and keeps its own working memory
    /// there (the rollup's syscalls). Nothing else may run on it.
    pub fn residual_only(cfg: &crate::layout::Config, i32s: &'a mut [i32], i8s: &'a mut [i8]) -> Scratch<'a> {
        let (x, r) = i32s.split_at_mut(cfg.dim);
        let (xb, r) = r.split_at_mut(0);
        let (xb2, r) = r.split_at_mut(0);
        let (q, r) = r.split_at_mut(0);
        let (k, r) = r.split_at_mut(0);
        let (v, r) = r.split_at_mut(0);
        let (hb, r) = r.split_at_mut(0);
        let (hb2, r) = r.split_at_mut(0);
        let (att, acc) = r.split_at_mut(0);
        Scratch { x, xb, xb2, q, k, v, hb, hb2, att, acc, qa: &mut i8s[..0] }
    }

    pub fn new(cfg: &crate::layout::Config, max_seq: usize, i32s: &'a mut [i32], i8s: &'a mut [i8]) -> Scratch<'a> {
        let (d, kv, hd) = (cfg.dim, cfg.kv_dim(), cfg.hidden);
        let (x, r) = i32s.split_at_mut(d);
        let (xb, r) = r.split_at_mut(d);
        let (xb2, r) = r.split_at_mut(d);
        let (q, r) = r.split_at_mut(d);
        let (k, r) = r.split_at_mut(kv);
        let (v, r) = r.split_at_mut(kv);
        let (hb, r) = r.split_at_mut(hd);
        let (hb2, r) = r.split_at_mut(hd);
        let (att, acc) = r.split_at_mut(max_seq);
        Scratch { x, xb, xb2, q, k, v, hb, hb2, att, acc, qa: i8s }
    }
}

/// Profiling hook: `mark(label)` is called after each stage of a unit, so an implementation
/// can attribute the cost since the previous mark to `label`. `()` does nothing and
/// compiles away; the program's `profile` build reads the compute meter.
pub trait Probe {
    #[inline(always)]
    fn mark(&mut self, _label: &'static str) {}
}

impl Probe for () {}

/// What one call to [`step`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Ran one transformer layer.
    Layer,
    /// Finished a prompt position (its next token is already known).
    Prompt,
    /// Generated a token.
    Token(u32),
    /// The session is finished (end of story, or the session is full).
    Done,
}

/// Runs the next unit of work for the session.
pub fn step<M: MatMul>(model: &Model, ss: &mut Session, s: &mut Scratch, mm: &mut M) -> Step {
    step_probed(model, ss, s, mm, &mut ())
}

/// [`step`], reporting the cost of each stage to `p`.
pub fn step_probed<M: MatMul, P: Probe>(model: &Model, ss: &mut Session, s: &mut Scratch, mm: &mut M, p: &mut P) -> Step {
    let cfg = model.cfg;
    if ss.done() != 0 {
        return Step::Done;
    }
    let pos = ss.pos();
    let layer = ss.layer();
    if layer < cfg.n_layers {
        if layer == 0 {
            embed(model, ss.token(pos), s.x);
        } else {
            ss.load_x(s.x);
        }
        p.mark("load x");
        run_layer(model, ss, layer, pos, s, mm, p);
        ss.store_x(s.x);
        p.mark("store x");
        ss.set_layer(layer + 1);
        return Step::Layer;
    }

    let result = if pos + 1 < ss.n_prompt() {
        // Prompt position: the next token is given, so the classifier is skipped.
        Step::Prompt
    } else {
        ss.load_x(s.x);
        p.mark("load x");
        let next = classify(model, ss, s, mm, p);
        if cfg.ends(next) {
            // BOS marks the end of a story.
            ss.set_done(DONE_EOS);
            return Step::Done;
        }
        if pos + 1 >= ss.max_seq() {
            ss.set_done(DONE_FULL);
            return Step::Done;
        }
        ss.set_token(pos + 1, next);
        ss.set_n_tokens(pos + 2);
        if ss.stop_at() != 0 && pos + 2 >= ss.stop_at() {
            ss.set_done(DONE_LIMIT);
        }
        Step::Token(next)
    };
    ss.set_pos(pos + 1);
    ss.set_layer(0);
    result
}

/// x = embedding row of `tok` (a column of its classifier block), dequantized to Q16.
fn embed(model: &Model, tok: u32, x: &mut [i32]) {
    let b = tok as usize / model.lay.emb_cols;
    let e = model.mat(0, model.lay.emb_block(b));
    let t = tok as usize - b * model.lay.emb_cols;
    let m = rd_i32(e.m, t) as i64;
    for (i, xi) in x.iter_mut().enumerate() {
        *xi = sat32((e.w[i * e.n + t] as i64 * m * 127) >> 16);
    }
}

/// out = W · x, for x already quantized to int8 with scale `amax`.
fn matvec<M: MatMul>(mm: &mut M, xq: &[i8], amax: i32, w: &MatView, out: &mut [i32], acc: &mut [i32]) {
    mm.matmul(&xq[..w.k], w.w, 1, w.k, w.n, &mut acc[..w.n], Some(w.s));
    for j in 0..w.n {
        out[j] = rescale(acc[j], rd_i32(w.m, j), amax);
    }
}

/// One layer for the session's current position: its slice of the blob, the RoPE table and
/// its part of the key/value cache, handed to the kernel (`MatMul::layer`), which runs
/// [`layer_slices`] in bytecode or natively.
fn run_layer<M: MatMul, P: Probe>(model: &Model, ss: &mut Session, l: usize, pos: usize, s: &mut Scratch, mm: &mut M, p: &mut P) {
    let c = model.cfg;
    // The layer's weights as bytes, or where a kernel that reads them in place finds them.
    let remote = if model.has(model.lay.layer_base(l), model.lay.layer_stride) { None } else { model.remote_layer(l) };
    let li = LayerIn {
        cfg: c,
        w: if remote.is_some() { &[] } else { model.span(model.lay.layer_base(l), model.lay.layer_stride) },
        remote,
        rope: model.span(model.lay.rope, c.seq_len * (c.head_size() / 2) * 8),
        pos,
        max_seq: ss.lay.max_seq,
    };
    let mut kv = ss.layer_kv(l);
    mm.layer(&li, &mut kv, s, p);
}

/// What one layer reads, as plain slices, so the Neuron rollup's `sol_infer_layer_i8` can run
/// exactly [`layer_slices`] natively.
pub struct LayerIn<'a> {
    pub cfg: crate::layout::Config,
    /// The layer's region of the blob (`Layout::layer_stride` bytes, laid out as `Layout::layer`).
    /// Empty when the weights are `remote`.
    pub w: &'a [u8],
    /// The weights aren't at hand: the kernel reads them in place where this says (the
    /// rollup's `sol_infer_layer_i8` does). [`layer_slices`] can't run such a layer itself.
    pub remote: Option<crate::layout::RemoteWeights>,
    /// The whole RoPE table: `seq_len × head_size/2` (cos, sin) pairs, Q30.
    pub rope: &'a [u8],
    pub pos: usize,
    /// The session's positions (its cache is `max_seq` positions per key/value head).
    pub max_seq: usize,
}

/// One layer's part of the session's key/value cache: `n_kv_heads` slots of `max_seq`
/// positions each (see [`crate::layout::SessionLayout`]).
pub struct LayerKv<'a> {
    pub kt: &'a mut [u8],
    pub vc: &'a mut [u8],
    pub ks: &'a mut [u8],
    pub kam: &'a mut [u8],
    pub va: &'a mut [u8],
}

/// One transformer layer on `s.x` (the residual for position `li.pos`, read and written),
/// appending this position's keys and values to `kv`. The single definition of a layer: the
/// bytecode build runs it in the program, and the rollup's `sol_infer_layer_i8` runs it natively.
pub fn layer_slices<M: MatMul, P: Probe>(mm: &mut M, li: &LayerIn, kv: &mut LayerKv, s: &mut Scratch, p: &mut P) {
    assert!(li.remote.is_none(), "this layer's weights aren't at hand: only a kernel that reads them in place can run it");
    let c = li.cfg;
    let (dim, hs, kv_dim) = (c.dim, c.head_size(), c.kv_dim());
    let ll = crate::layout::Layout::new(&c).layer;
    let pos = li.pos;
    let mat = |m: crate::layout::Mat| MatView {
        w: as_i8(&li.w[m.w..m.w + m.k * m.n]),
        m: &li.w[m.m..m.m + m.n * 4],
        s: &li.w[m.s..m.s + m.n * 4],
        k: m.k,
        n: m.n,
    };
    let rope = |f: usize| {
        let i = (pos * (hs / 2) + f) * 2;
        (rd_i32(li.rope, i), rd_i32(li.rope, i + 1))
    };

    // Attention: q, k, v from the normalized input.
    rmsnorm(s.xb, s.x, &li.w[ll.rms_att..ll.rms_att + dim * 4]);
    let amax = quantize(s.xb, &mut s.qa[..dim]);
    p.mark("norm + quantize");
    matvec(mm, s.qa, amax, &mat(ll.wq), s.q, s.acc);
    matvec(mm, s.qa, amax, &mat(ll.wk), s.k, s.acc);
    matvec(mm, s.qa, amax, &mat(ll.wv), s.v, s.acc);
    p.mark("q k v matmuls");

    // RoPE: rotate pairs of q (all heads) and k (kv heads) by position.
    for i in (0..dim).step_by(2) {
        let (cs, sn) = rope((i % hs) / 2);
        let (cs, sn) = (cs as i64, sn as i64);
        let (q0, q1) = (s.q[i] as i64, s.q[i + 1] as i64);
        s.q[i] = sat32((q0 * cs - q1 * sn) >> 30);
        s.q[i + 1] = sat32((q0 * sn + q1 * cs) >> 30);
        if i < kv_dim {
            let (k0, k1) = (s.k[i] as i64, s.k[i + 1] as i64);
            s.k[i] = sat32((k0 * cs - k1 * sn) >> 30);
            s.k[i + 1] = sat32((k0 * sn + k1 * cs) >> 30);
        }
    }
    p.mark("rope");

    // Append this position's k and v to the cache (int8, one scale per head vector). Keys go
    // in transposed, with their sum and their scale pre-multiplied by the attention scale and
    // log2(e), so scoring a position below is one multiply.
    let attn2 = (c.attn_mult as i64 * LOG2E_Q16) >> 16;
    let ms = li.max_seq;
    for kvh in 0..c.n_kv_heads {
        let base = kvh * ms;
        let ka = quantize(&s.k[kvh * hs..(kvh + 1) * hs], &mut s.qa[..hs]);
        let mut ksum: i32 = 0;
        for d in 0..hs {
            kv.kt[base * hs + d * ms + pos] = s.qa[d] as u8;
            ksum += s.qa[d] as i32;
        }
        wr_i32(kv.ks, base + pos, ksum);
        wr_i32(kv.kam, base + pos, sat32((ka as i64 * attn2) >> 16));
        let va = quantize(&s.v[kvh * hs..(kvh + 1) * hs], as_i8_mut(&mut kv.vc[(base + pos) * hs..(base + pos + 1) * hs]));
        wr_i32(kv.va, base + pos, va);
    }
    p.mark("kv cache write");

    // Attention over positions 0..=pos, one head at a time (see `attend_head`).
    let t_len = pos + 1;
    for h in 0..c.n_heads {
        let base = (h / c.kv_mul()) * ms;
        let aq = quantize(&s.q[h * hs..(h + 1) * hs], &mut s.qa[..hs]) as i64;
        let head = Head {
            q: &s.qa[..hs],
            aq,
            keys_t: as_i8(&kv.kt[base * hs..(base + ms) * hs]),
            ksums: &kv.ks[base * 4..(base + ms) * 4],
            kam: &kv.kam[base * 4..(base + t_len) * 4],
            vals: &kv.vc[base * hs..(base + t_len) * hs],
            vscale: &kv.va[base * 4..(base + t_len) * 4],
            hs,
            ms,
            t_len,
        };
        mm.attend(&head, s.acc, s.att, &mut s.xb[h * hs..(h + 1) * hs]);
        p.mark("attention");
    }

    // Output projection and residual.
    let amax = quantize(s.xb, &mut s.qa[..dim]);
    matvec(mm, s.qa, amax, &mat(ll.wo), s.xb2, s.acc);
    for i in 0..dim {
        s.x[i] = sat32(s.x[i] as i64 + s.xb2[i] as i64);
    }
    p.mark("wo matmul");

    // Feed-forward (SwiGLU) and residual.
    rmsnorm(s.xb, s.x, &li.w[ll.rms_ffn..ll.rms_ffn + dim * 4]);
    let amax = quantize(s.xb, &mut s.qa[..dim]);
    p.mark("norm + quantize");
    matvec(mm, s.qa, amax, &mat(ll.w1), s.hb, s.acc);
    matvec(mm, s.qa, amax, &mat(ll.w3), s.hb2, s.acc);
    p.mark("w1 w3 matmuls");
    for i in 0..c.hidden {
        s.hb[i] = sat32((silu(s.hb[i]) as i64 * s.hb2[i] as i64) >> 16);
    }
    let amax = quantize(s.hb, &mut s.qa[..c.hidden]);
    p.mark("silu + quantize");
    matvec(mm, s.qa, amax, &mat(ll.w2), s.xb, s.acc);
    for i in 0..dim {
        s.x[i] = sat32(s.x[i] as i64 + s.xb[i] as i64);
    }
    p.mark("w2 matmul");
}

/// One attention head over positions `0..t_len`, as stored in a session (see
/// [`crate::layout::SessionLayout`]).
pub struct Head<'a> {
    /// The query, quantized to int8 (`hs` values), and its scale (Q16).
    pub q: &'a [i8],
    pub aq: i64,
    /// Keys, transposed: `hs` rows of `ms` positions.
    pub keys_t: &'a [i8],
    /// Per-position key sums (`ms` LE i32); only the packed kernel reads them.
    pub ksums: &'a [u8],
    /// Per-position key scale × attention scale × log2(e) (`t_len` LE i32).
    pub kam: &'a [u8],
    /// Values, one int8 row of `hs` per position, and their scales (`t_len` LE i32).
    pub vals: &'a [u8],
    pub vscale: &'a [u8],
    pub hs: usize,
    pub ms: usize,
    pub t_len: usize,
}

/// Attention for one head, flash style: scores in the base-2 exponent domain, unnormalized
/// weights 2^(score − max), values summed in 64 bits, one division per output at the end.
/// Writes `out[..hs]` (Q16). `dots` needs room for `ms` values, `att` for `t_len`.
///
/// This is the single definition of attention: the bytecode build runs it in the program,
/// and the Neuron rollup's `sol_infer_attn_i8` syscall runs it natively.
pub fn attend_head<M: MatMul>(mm: &mut M, h: &Head, dots: &mut [i32], att: &mut [i32], out: &mut [i32]) {
    let (hs, t_len) = (h.hs, h.t_len);
    assert!(hs <= MAX_HEAD_SIZE && t_len >= 1 && t_len <= h.ms && out.len() >= hs);
    mm.matmul_cols(h.q, h.keys_t, hs, h.ms, t_len, &mut dots[..h.ms], Some(h.ksums));
    let max = scores(&dots[..t_len], h.aq, h.kam, &mut att[..t_len]);
    let mut acc = [0i64; MAX_HEAD_SIZE];
    let total = if hs == 8 {
        weighted_values_8(&att[..t_len], max, h.vals, h.vscale, &mut acc)
    } else {
        let mut total: i64 = 0;
        for t in 0..t_len {
            let e = exp2_neg_q16(max - att[t] as i64);
            total += e;
            let w = (e * rd_i32(h.vscale, t) as i64) >> 16;
            for (a, &v) in acc[..hs].iter_mut().zip(&h.vals[t * hs..(t + 1) * hs]) {
                *a += w * (v as i8) as i64;
            }
        }
        total
    };
    // total >= 1.0 (the top position contributes 2^0), so the divisor is positive.
    let den = 127 * total as u64;
    for j in 0..hs {
        out[j] = sat32(mul_div_q16(acc[j], den));
    }
}

/// `att[t] = sat32(((dot[t]·aq >> 16) · kam[t]) >> 16)` (scores in the base-2 exponent
/// domain), returning their maximum. Bounds are checked once, not per position.
#[inline(never)]
fn scores(dot: &[i32], aq: i64, kam: &[u8], att: &mut [i32]) -> i64 {
    let n = dot.len();
    assert!(att.len() >= n && kam.len() >= n * 4);
    let mut max = i64::MIN;
    for t in 0..n {
        // SAFETY: t < n, checked above for all three slices.
        unsafe {
            let k = i32::from_le(core::ptr::read_unaligned(kam.as_ptr().add(t * 4) as *const i32)) as i64;
            let sc = sat32((((*dot.get_unchecked(t) as i64 * aq) >> 16) * k) >> 16) as i64;
            *att.get_unchecked_mut(t) = sc as i32;
            if sc > max {
                max = sc;
            }
        }
    }
    max
}

/// The attention value sum for 8-wide heads: `acc[j] = Σ_t w_t · v[t][j]` with
/// `w_t = 2^(score_t − max) · vscale_t`. Same result as the generic loop, but each value row
/// is one 8-byte load, the eight accumulators stay in registers, and positions whose weight
/// rounds to zero are skipped (they would add exactly zero). Returns `Σ_t 2^(score_t − max)`.
#[inline(never)]
fn weighted_values_8(scores: &[i32], max: i64, vals: &[u8], vscale: &[u8], acc: &mut [i64; MAX_HEAD_SIZE]) -> i64 {
    let n = scores.len();
    assert!(vals.len() >= n * 8 && vscale.len() >= n * 4);
    let (mut a0, mut a1, mut a2, mut a3, mut a4, mut a5, mut a6, mut a7) = (0i64, 0i64, 0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
    let mut total: i64 = 0;
    for (t, &sc) in scores.iter().enumerate() {
        let e = exp2_neg_q16(max - sc as i64);
        if e == 0 {
            continue;
        }
        total += e;
        // SAFETY: t < n, and both slices were checked to hold n entries above.
        let (vs, r) = unsafe {
            (
                i32::from_le(core::ptr::read_unaligned(vscale.as_ptr().add(t * 4) as *const i32)) as i64,
                i64::from_le(core::ptr::read_unaligned(vals.as_ptr().add(t * 8) as *const i64)),
            )
        };
        let w = (e * vs) >> 16;
        // Byte j of the little-endian row, sign-extended: (r << (56 − 8j)) >> 56.
        a0 += w * ((r << 56) >> 56);
        a1 += w * ((r << 48) >> 56);
        a2 += w * ((r << 40) >> 56);
        a3 += w * ((r << 32) >> 56);
        a4 += w * ((r << 24) >> 56);
        a5 += w * ((r << 16) >> 56);
        a6 += w * ((r << 8) >> 56);
        a7 += w * (r >> 56);
    }
    acc[..8].copy_from_slice(&[a0, a1, a2, a3, a4, a5, a6, a7]);
    total
}

/// What the final unit of a position reads: its residual (Q16, `dim` values), the final norm
/// weights, the classifier (the token embedding, `dim × vocab`, in one or more blocks of
/// columns) and how to pick the token.
pub struct ClassifyIn<'a> {
    pub x: &'a [i32],
    pub rms: &'a [u8],
    pub emb: &'a [MatView<'a>],
    pub temp_q16: u32,
    pub min_p_q16: u32,
    /// The repetition penalty: tokens written recently (see [`penalize`]), and its strength in
    /// Q16 (1.1 is 72,090). At most 1.0 means none.
    pub recent: &'a [u16],
    pub repeat_q16: u32,
}

/// The longest stretch of recent tokens the repetition penalty looks at.
pub const MAX_REPEAT_WINDOW: usize = 256;

/// The repetition penalty, as llama.cpp applies it: the logit of each token in `recent` is
/// divided by the penalty when positive and multiplied by it when negative, once however often
/// the token appears. So a small model is pushed off the words it just used and out of loops.
pub fn penalize(acc: &mut [i32], recent: &[u16], repeat_q16: u32) {
    if repeat_q16 <= 1 << 16 {
        return;
    }
    let p = repeat_q16 as i64;
    for (i, &t) in recent.iter().enumerate() {
        let t = t as usize;
        if t >= acc.len() || recent[..i].iter().any(|&u| u as usize == t) {
            continue;
        }
        let l = acc[t] as i64;
        let v = if l > 0 { (l << 16) / p } else { l * p >> 16 };
        acc[t] = v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
    }
}

/// Final norm and classifier on plain slices: the logits, in Q16, land in `acc[..vocab]`.
/// Returns the top token and its logit (the first maximum wins ties, as in llama2.c).
/// Scratch: `xb` and `qa` hold `dim` values, `acc` holds `vocab`.
#[inline(always)]
pub fn logits_slices<M: MatMul>(mm: &mut M, x: &[i32], rms: &[u8], blocks: &[MatView], xb: &mut [i32], qa: &mut [i8], acc: &mut [i32]) -> (usize, i32) {
    let dim = blocks[0].k;
    rmsnorm(&mut xb[..dim], &x[..dim], rms);
    let amax = quantize(&xb[..dim], &mut qa[..dim]);
    let mut best = 0;
    let mut best_v = i32::MIN;
    let mut off = 0;
    for e in blocks {
        mm.matmul(&qa[..dim], e.w, 1, e.k, e.n, &mut acc[off..off + e.n], Some(e.s));
        for j in 0..e.n {
            let v = rescale(acc[off + j], rd_i32(e.m, j), amax);
            acc[off + j] = v;
            if v > best_v {
                best_v = v;
                best = off + j;
            }
        }
        off += e.n;
    }
    (best, best_v)
}

/// Picks the next token from logits `acc` (see [`crate::layout::Sampling`]): the top token
/// when `temp` is 0, otherwise a draw that advances `rng`. Overwrites `acc` with weights.
#[inline(always)]
pub fn pick(acc: &mut [i32], best: usize, best_v: i32, temp: u32, min_p: u32, rng: &mut u64) -> u32 {
    if temp == 0 {
        return best as u32;
    }
    // Weights exp((l - max) / temp) in Q16 (the top token gets 1.0); drop those below min_p.
    let mut total: u64 = 0;
    for a in acc.iter_mut() {
        let z = div0((*a as i64 - best_v as i64) << 16, temp as i64);
        let w = exp_q16(z);
        let w = if w < min_p as i64 { 0 } else { w };
        *a = w as i32;
        total += w as u64;
    }
    // total >= 1.0 (the top token), so this is well defined.
    let mut r = xorshift_star(rng) % total;
    for (j, &a) in acc.iter().enumerate() {
        let w = a as u64;
        if r < w {
            return j as u32;
        }
        r -= w;
    }
    best as u32
}

/// The whole final unit on plain slices: logits, then the pick. This is the single
/// definition: the bytecode build runs it in the program, and the Neuron rollup's
/// `sol_infer_classify_i8` syscall runs it natively, so both pick the same token.
pub fn classify_slices<M: MatMul>(mm: &mut M, c: &ClassifyIn, rng: &mut u64, xb: &mut [i32], qa: &mut [i8], acc: &mut [i32]) -> u32 {
    let (mut best, mut best_v) = logits_slices(mm, c.x, c.rms, c.emb, xb, qa, acc);
    let n: usize = c.emb.iter().map(|e| e.n).sum();
    if c.repeat_q16 > 1 << 16 && !c.recent.is_empty() {
        penalize(&mut acc[..n], c.recent, c.repeat_q16);
        // The top token again (the first maximum wins ties, as in logits_slices).
        (best, best_v) = (0, i32::MIN);
        for (j, &v) in acc[..n].iter().enumerate() {
            if v > best_v {
                (best, best_v) = (j, v);
            }
        }
    }
    pick(&mut acc[..n], best, best_v, c.temp_q16, c.min_p_q16, rng)
}

/// Final norm and classifier for the position whose residual is in `s.x`: the logits, in
/// Q16, land in `s.acc[..vocab]`. The host's scorecard reads them, so it sees exactly the
/// numbers the program computes before it picks a token.
pub fn logits<M: MatMul, P: Probe>(model: &Model, s: &mut Scratch, mm: &mut M, p: &mut P) -> (usize, i32) {
    let c = model.cfg;
    let blocks = classifier_blocks(model);
    let r = logits_slices(mm, s.x, model.bytes(model.lay.rms_final, c.dim * 4), &blocks, s.xb, s.qa, s.acc);
    p.mark("classifier");
    r
}

/// The classifier's blocks, in order of their columns.
fn classifier_blocks<'a>(model: &Model<'a>) -> alloc::vec::Vec<MatView<'a>> {
    (0..model.lay.n_emb).map(|b| model.mat(0, model.lay.emb_block(b))).collect()
}

/// Final norm and classifier, then picks the next token (see [`crate::layout::Sampling`]).
/// The kernel may run this natively (`MatMul::classify`), with the same result.
fn classify<M: MatMul, P: Probe>(model: &Model, ss: &mut Session, s: &mut Scratch, mm: &mut M, p: &mut P) -> u32 {
    let c = model.cfg;
    let (temp_q16, min_p_q16) = ss.sampling();
    let blocks = classifier_blocks(model);
    // The tokens the penalty looks at: the session's last `window`, up to this position, less
    // the start and end-of-turn tokens (every turn has those) and tokens that are only
    // punctuation or spaces: penalized, they'd push a small model off quotes and full stops,
    // and its sentences would run on.
    let (repeat_q16, window) = ss.repeat();
    let mut recent = [0u16; MAX_REPEAT_WINDOW];
    let mut n = 0;
    if repeat_q16 > 1 << 16 {
        let pos = ss.pos();
        for i in (pos + 1).saturating_sub(window)..=pos {
            let t = ss.token(i);
            let piece = model.piece(t);
            let mark = !piece.is_empty() && piece.iter().all(|b| b.is_ascii_punctuation() || b.is_ascii_whitespace());
            if t != c.bos && t != c.eos && !mark {
                recent[n] = t as u16;
                n += 1;
            }
        }
    }
    let input = ClassifyIn { x: s.x, rms: model.bytes(model.lay.rms_final, c.dim * 4), emb: &blocks, temp_q16, min_p_q16, recent: &recent[..n], repeat_q16 };
    let mut rng = ss.rng();
    let t = mm.classify(&input, &mut rng, s.xb, s.qa, s.acc);
    ss.set_rng(rng);
    p.mark("classifier");
    t
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    #[test]
    fn weighted_values_8_matches_the_generic_loop() {
        let mut x: u64 = 3;
        let mut rnd = || {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            x >> 33
        };
        for n in [1usize, 2, 7, 64, 255] {
            // Scores spread over ~40 binary orders of magnitude, so many weights round to 0.
            let scores: Vec<i32> = (0..n).map(|_| (rnd() % (40 << 16)) as i32 - (20 << 16)).collect();
            let max = *scores.iter().max().unwrap() as i64;
            let vals: Vec<u8> = (0..n * 8).map(|_| rnd() as u8).collect();
            let vscale: Vec<u8> = (0..n).flat_map(|_| ((rnd() % (1 << 22)) as i32).to_le_bytes()).collect();

            let mut want = [0i64; MAX_HEAD_SIZE];
            let mut want_total = 0;
            for t in 0..n {
                let e = exp2_neg_q16(max - scores[t] as i64);
                want_total += e;
                let w = (e * rd_i32(&vscale, t) as i64) >> 16;
                for j in 0..8 {
                    want[j] += w * (vals[t * 8 + j] as i8) as i64;
                }
            }
            let mut got = [0i64; MAX_HEAD_SIZE];
            let total = weighted_values_8(&scores, max, &vals, &vscale, &mut got);
            assert_eq!((total, &got[..8]), (want_total, &want[..8]), "n={n}");
        }
    }
}
