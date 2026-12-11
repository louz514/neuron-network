//! Byte layouts shared by the converter, the host reference and the on-chain program:
//!
//! - **Model blob** (`NLM1`): config header, then int8 weights with per-column scales,
//!   RoPE tables and the vocabulary. This is exactly what gets uploaded to a model account.
//! - **Session** (`NSS1`): one generation in progress: position, tokens, the residual
//!   vector between layers, and the int8 key/value cache.
//!
//! Every matrix is stored `k × n` row-major (inputs × outputs), the layout
//! `sol_infer_matmul_i8` takes, with per-output-column int8 scales:
//! `m[j] = round(amax_j / 127² · 2³²)` and column sums `s[j] = Σ_t w[t][j]`.

use crate::fixed::{rd_i32, rd_u32, wr_u32};
use alloc::vec::Vec;

pub const MODEL_MAGIC: [u8; 4] = *b"NLM1";
pub const SESSION_MAGIC: [u8; 4] = *b"NSS1";
pub const MODEL_HEADER: usize = 64;
/// Attention keeps one i64 accumulator per head dimension on the stack.
pub const MAX_HEAD_SIZE: usize = 64;
pub const SESSION_HEADER: usize = 96;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    BadMagic,
    BadConfig,
    TooShort,
    BadSession,
    BadPrompt,
    /// No parts, more than [`MAX_PARTS`], or a region split across two parts.
    BadParts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Config {
    pub dim: usize,
    pub hidden: usize,
    pub n_layers: usize,
    pub n_heads: usize,
    pub n_kv_heads: usize,
    pub vocab: usize,
    pub seq_len: usize,
    /// round(2³² / (127² · √head_size)): turns an int8 q·k dot product into a Q16 score.
    pub attn_mult: i32,
    pub bos: u32,
    /// A second token that ends a text (an instruction-tuned model's end of turn), or 0 for
    /// none: the start token alone ends it. Blobs written before this field have 0 here.
    pub eos: u32,
    /// The classifier (the token embedding) stored in blocks of this many columns, each its own
    /// region, so a big vocabulary can span several accounts; 0 for one block (and in blobs
    /// written before this field).
    pub emb_block_cols: u32,
}

/// The most blocks a classifier can be stored in.
pub const MAX_EMB_BLOCKS: usize = 64;

impl Config {
    /// Whether `tok` ends a text: the start token, or the end token if the model has one.
    pub fn ends(&self, tok: u32) -> bool {
        tok == self.bos || (self.eos != 0 && tok == self.eos)
    }

    pub fn head_size(&self) -> usize {
        self.dim / self.n_heads
    }
    /// Columns per classifier block (the whole vocabulary for one block).
    pub fn emb_cols(&self) -> usize {
        if self.emb_block_cols == 0 { self.vocab } else { self.emb_block_cols as usize }
    }
    pub fn emb_blocks(&self) -> usize {
        self.vocab.div_ceil(self.emb_cols())
    }
    pub fn kv_dim(&self) -> usize {
        self.n_kv_heads * self.head_size()
    }
    pub fn kv_mul(&self) -> usize {
        self.n_heads / self.n_kv_heads
    }

    /// Bounds keep every size computation far from overflow and every token in a u16.
    pub fn validate(&self) -> Result<(), Error> {
        let ok = self.dim > 0
            && self.dim <= 4096
            && self.hidden > 0
            && self.hidden <= 16384
            && self.n_layers > 0
            && self.n_layers <= 64
            && self.n_heads > 0
            && self.n_kv_heads > 0
            && self.dim % self.n_heads == 0
            && self.n_heads % self.n_kv_heads == 0
            && self.head_size() % 2 == 0
            && self.head_size() <= MAX_HEAD_SIZE
            && self.vocab > 2
            && self.vocab <= 65535
            && self.seq_len > 0
            && self.seq_len <= 4096
            && (self.bos as usize) < self.vocab
            && (self.eos as usize) < self.vocab
            && (self.emb_block_cols == 0
                || (self.emb_block_cols % 8 == 0 && (self.emb_block_cols as usize) < self.vocab && self.vocab.div_ceil(self.emb_block_cols as usize) <= MAX_EMB_BLOCKS))
            && self.attn_mult > 0;
        if ok {
            Ok(())
        } else {
            Err(Error::BadConfig)
        }
    }

    pub fn read(b: &[u8]) -> Result<Config, Error> {
        if b.len() < MODEL_HEADER {
            return Err(Error::TooShort);
        }
        if b[0..4] != MODEL_MAGIC {
            return Err(Error::BadMagic);
        }
        let u = |o| rd_u32(b, o) as usize;
        let cfg = Config {
            dim: u(4),
            hidden: u(8),
            n_layers: u(12),
            n_heads: u(16),
            n_kv_heads: u(20),
            vocab: u(24),
            seq_len: u(28),
            attn_mult: rd_u32(b, 32) as i32,
            bos: rd_u32(b, 36),
            eos: rd_u32(b, 40),
            emb_block_cols: rd_u32(b, 44),
        };
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn write(&self, b: &mut [u8]) {
        b[0..4].copy_from_slice(&MODEL_MAGIC);
        for (o, v) in [
            (4, self.dim),
            (8, self.hidden),
            (12, self.n_layers),
            (16, self.n_heads),
            (20, self.n_kv_heads),
            (24, self.vocab),
            (28, self.seq_len),
        ] {
            wr_u32(b, o, v as u32);
        }
        wr_u32(b, 32, self.attn_mult as u32);
        wr_u32(b, 36, self.bos);
        wr_u32(b, 40, self.eos);
        wr_u32(b, 44, self.emb_block_cols);
    }
}

/// A `k × n` int8 matrix with its per-column multipliers and sums (byte offsets).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mat {
    pub w: usize,
    pub m: usize,
    pub s: usize,
    pub k: usize,
    pub n: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerLayout {
    pub rms_att: usize,
    pub wq: Mat,
    pub wk: Mat,
    pub wv: Mat,
    pub wo: Mat,
    pub rms_ffn: usize,
    pub w1: Mat,
    pub w3: Mat,
    pub w2: Mat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Layout {
    pub layers_at: usize,
    pub layer_stride: usize,
    /// Offsets relative to the start of a layer.
    pub layer: LayerLayout,
    pub rms_final: usize,
    /// The classifier's first block (the whole classifier when it's one block); see
    /// [`Layout::emb_block`].
    pub emb: Mat,
    /// Bytes from one classifier block's start to the next, columns per block, how many.
    pub emb_stride: usize,
    pub emb_cols: usize,
    pub n_emb: usize,
    pub vocab: usize,
    /// seq_len × head_size/2 pairs of (cos, sin), Q30.
    pub rope: usize,
    /// (vocab + 1) u32 offsets into the piece bytes, which follow.
    pub vocab_off: usize,
    pub vocab_bytes: usize,
}

const fn align8(x: usize) -> usize {
    (x + 7) & !7
}

struct Cursor(usize);
impl Cursor {
    fn take(&mut self, bytes: usize) -> usize {
        let o = self.0;
        self.0 = align8(o + bytes);
        o
    }
    fn mat(&mut self, k: usize, n: usize) -> Mat {
        Mat { w: self.take(k * n), m: self.take(n * 4), s: self.take(n * 4), k, n }
    }
}

impl Layout {
    /// Requires a validated config (sizes then can't overflow).
    pub fn new(c: &Config) -> Layout {
        let kv = c.kv_dim();
        let mut l = Cursor(0);
        let layer = LayerLayout {
            rms_att: l.take(c.dim * 4),
            wq: l.mat(c.dim, c.dim),
            wk: l.mat(c.dim, kv),
            wv: l.mat(c.dim, kv),
            wo: l.mat(c.dim, c.dim),
            rms_ffn: l.take(c.dim * 4),
            w1: l.mat(c.dim, c.hidden),
            w3: l.mat(c.dim, c.hidden),
            w2: l.mat(c.hidden, c.dim),
        };
        let layer_stride = l.0;
        let mut g = Cursor(MODEL_HEADER);
        let layers_at = g.take(layer_stride * c.n_layers);
        let rms_final = g.take(c.dim * 4);
        let (emb_cols, n_emb) = (c.emb_cols(), c.emb_blocks());
        let emb = g.mat(c.dim, emb_cols.min(c.vocab));
        let emb_stride = g.0 - emb.w;
        for b in 1..n_emb {
            g.mat(c.dim, (c.vocab - b * emb_cols).min(emb_cols));
        }
        let rope = g.take(c.seq_len * (c.head_size() / 2) * 8);
        let vocab_off = g.take((c.vocab + 1) * 4);
        Layout { layers_at, layer_stride, layer, rms_final, emb, emb_stride, emb_cols, n_emb, vocab: c.vocab, rope, vocab_off, vocab_bytes: g.0 }
    }

    /// Classifier block `b`: columns `b·emb_cols ..` (the last block may be narrower).
    pub fn emb_block(&self, b: usize) -> Mat {
        if b == 0 {
            return self.emb;
        }
        let (k, n) = (self.emb.k, (self.vocab - b * self.emb_cols).min(self.emb_cols));
        let w = self.emb.w + b * self.emb_stride;
        let m = align8(w + k * n);
        Mat { w, m, s: align8(m + n * 4), k, n }
    }

    pub fn layer_base(&self, l: usize) -> usize {
        self.layers_at + l * self.layer_stride
    }

    /// The regions a session's next unit reads, so a transaction can bring just the parts
    /// that hold them. Layer `layer` (below `n_layers`) needs the layer and the RoPE table,
    /// and a position's first layer also the classifier block that embeds its token `tok`.
    /// The unit after the last layer, when `generating` (the position's next token isn't
    /// given), needs the final norm, every classifier block and the vocabulary; for a prompt
    /// position it reads nothing.
    pub fn unit_regions(&self, c: &Config, layer: usize, generating: bool, tok: u32) -> Vec<(usize, usize)> {
        let mut r = Vec::new();
        self.each_unit_region(c, layer, generating, tok, |at, len| {
            r.push((at, len));
            true
        });
        r
    }

    /// [`Layout::unit_regions`] without allocating (a program's heap is never freed): calls
    /// `f(at, len)` for each region until it returns false. Returns whether it never did.
    pub fn each_unit_region(&self, c: &Config, layer: usize, generating: bool, tok: u32, mut f: impl FnMut(usize, usize) -> bool) -> bool {
        if layer < c.n_layers {
            let first = |f: &mut dyn FnMut(usize, usize) -> bool| {
                let b = tok as usize / self.emb_cols;
                b < self.n_emb && {
                    let e = self.emb_block(b);
                    f(e.w, e.k * e.n) && f(e.m, e.n * 4)
                }
            };
            f(self.layer_base(layer), self.layer_stride) && f(self.rope, c.seq_len * (c.head_size() / 2) * 8) && (layer != 0 || first(&mut f))
        } else if generating {
            f(self.rms_final, c.dim * 4)
                && (0..self.n_emb).all(|b| {
                    let e = self.emb_block(b);
                    f(e.w, e.k * e.n) && f(e.m, e.n * 4) && f(e.s, e.n * 4)
                })
                && f(self.vocab_off, (c.vocab + 1) * 4)
                && f(self.vocab_bytes, 0)
        } else {
            true
        }
    }
}

/// A borrowed `k × n` matrix: weights, multipliers (LE i32), column sums (LE i32).
pub struct MatView<'a> {
    pub w: &'a [i8],
    pub m: &'a [u8],
    pub s: &'a [u8],
    pub k: usize,
    pub n: usize,
}

/// The most parts a model can be stored in. A Solana account holds at most 10 MiB, so a
/// model bigger than that is split across several accounts.
pub const MAX_PARTS: usize = 64;

/// The blob's regions as (offset, length): the header, each whole layer, the final norm, each
/// classifier block's weights, multipliers and sums, the RoPE table, the vocabulary offsets and
/// the piece bytes. Every read of a model stays inside one region, so a blob may be split into
/// parts at any region's start (see `host::convert::part_lens`) and [`Model`] never reads
/// across parts. `total` is the blob's full length.
pub fn regions(c: &Config, lay: &Layout, total: usize) -> impl Iterator<Item = (usize, usize)> {
    let (c, lay) = (*c, *lay);
    let tail = [
        (lay.rope, c.seq_len * (c.head_size() / 2) * 8),
        (lay.vocab_off, (c.vocab + 1) * 4),
        (lay.vocab_bytes, total.saturating_sub(lay.vocab_bytes)),
    ];
    let layers = (0..c.n_layers).map(move |l| (lay.layer_base(l), lay.layer_stride));
    let blocks = (0..lay.n_emb).flat_map(move |b| {
        let m = lay.emb_block(b);
        [(m.w, m.k * m.n), (m.m, m.n * 4), (m.s, m.n * 4)]
    });
    core::iter::once((0, MODEL_HEADER)).chain(layers).chain(core::iter::once((lay.rms_final, c.dim * 4))).chain(blocks).chain(tail)
}

/// A part of the blob that the caller can reach but doesn't hold as bytes: on the Neuron
/// rollup, a part whose account is in the transaction without being handed to the program,
/// which the layer syscall reads in place. Only whole layers are read this way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemotePart {
    /// Where the part starts in the whole blob, and its length.
    pub start: usize,
    pub len: usize,
    /// What names it to whoever reads it (on the rollup, the account's address).
    pub handle: [u8; 32],
    /// Bytes before the part's first byte there (on the rollup, the account's header).
    pub skip: usize,
}

/// Where a layer's weights are: bytes at hand, or `offset` bytes into what `handle` names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoteWeights {
    pub handle: [u8; 32],
    pub offset: usize,
}

/// A parsed, length-checked model blob, in one part or several: all of them, or only the
/// ones a transaction brought (see [`Model::parse_present`]). Offsets are always into the whole
/// blob; [`Model::span`] finds the part that holds them.
pub struct Model<'a> {
    pub cfg: Config,
    pub lay: Layout,
    /// (where it starts in the whole blob, its bytes), in order of start.
    parts: Vec<(usize, &'a [u8])>,
    /// Parts reachable without their bytes ([`Model::add_remote`]).
    remote: Vec<RemotePart>,
    total: usize,
}

impl<'a> Model<'a> {
    /// Consecutive parts making up the whole blob, checking only the header and total length.
    fn assemble(parts: &[&'a [u8]]) -> Result<Model<'a>, Error> {
        if parts.is_empty() || parts.len() > MAX_PARTS {
            return Err(Error::BadParts);
        }
        let mut at = 0;
        let mut list = Vec::with_capacity(parts.len());
        for p in parts {
            list.push((at, *p));
            at += p.len();
        }
        Self::from_list(list, at)
    }

    fn from_list(parts: Vec<(usize, &'a [u8])>, total: usize) -> Result<Model<'a>, Error> {
        // The config header is the first region, so it's in the part that starts at 0.
        let head = parts.first().filter(|p| p.0 == 0).ok_or(Error::BadParts)?.1;
        let cfg = Config::read(head)?;
        let lay = Layout::new(&cfg);
        if total < lay.vocab_bytes {
            return Err(Error::TooShort);
        }
        Ok(Model { cfg, lay, parts, remote: Vec::new(), total })
    }

    /// Adds a part that can be reached without its bytes. Refused if it runs past the blob or
    /// overlaps a part already here.
    pub fn add_remote(&mut self, part: RemotePart) -> Result<(), Error> {
        let end = part.start.checked_add(part.len).ok_or(Error::BadParts)?;
        let overlaps = |start: usize, len: usize| part.start < start + len && start < end;
        if part.len == 0 || end > self.total || self.parts.iter().any(|&(s, p)| overlaps(s, p.len())) || self.remote.iter().any(|r| overlaps(r.start, r.len)) {
            return Err(Error::BadParts);
        }
        self.remote.push(part);
        Ok(())
    }

    /// Layer `l`'s weights when its region lies in a remote part.
    pub fn remote_layer(&self, l: usize) -> Option<RemoteWeights> {
        let (at, len) = (self.lay.layer_base(l), self.lay.layer_stride);
        self.remote.iter().find(|r| at >= r.start && at + len <= r.start + r.len).map(|r| RemoteWeights { handle: r.handle, offset: r.skip + (at - r.start) })
    }

    pub fn parse(blob: &'a [u8]) -> Result<Model<'a>, Error> {
        Self::parse_parts(&[blob])
    }

    /// Checks everything: no region crosses a part, and every vocabulary offset is in order
    /// and inside the blob.
    pub fn parse_parts(parts: &[&'a [u8]]) -> Result<Model<'a>, Error> {
        let m = Self::assemble(parts)?;
        m.check_regions()?;
        m.check_vocab(0, m.cfg.vocab + 1)?;
        Ok(m)
    }

    /// For a blob already checked by [`Model::parse`] and immutable since (a finalized model
    /// account): skips re-validating every vocabulary offset.
    pub fn parse_final(blob: &'a [u8]) -> Result<Model<'a>, Error> {
        Self::assemble(&[blob])
    }

    /// [`Model::parse_final`] for a model in several parts, checked when it was finalized.
    pub fn parse_final_parts(parts: &[&'a [u8]]) -> Result<Model<'a>, Error> {
        Self::assemble(parts)
    }

    /// Some of a finalized model's parts, each with where it starts in the whole blob (the
    /// part holding the header, at 0, is required). Reads outside them panic, so check
    /// [`Model::has`] (or [`Model::has_unit`]) first.
    pub fn parse_present(mut parts: Vec<(usize, &'a [u8])>, total: usize) -> Result<Model<'a>, Error> {
        if parts.len() > MAX_PARTS {
            return Err(Error::BadParts);
        }
        parts.sort_unstable_by_key(|p| p.0);
        for w in parts.windows(2) {
            if w[0].0 + w[0].1.len() > w[1].0 {
                return Err(Error::BadParts);
            }
        }
        Self::from_list(parts, total)
    }

    /// The whole blob's length (all parts).
    pub fn total_len(&self) -> usize {
        self.total
    }

    /// Whether `len` bytes at `at` are in one of the parts present.
    pub fn has(&self, at: usize, len: usize) -> bool {
        self.parts.iter().any(|&(start, p)| at >= start && at + len <= start + p.len())
    }

    /// Whether the next unit can run with the parts that are present (see
    /// [`Layout::unit_regions`]). A layer's own region may be in a remote part instead; every
    /// other region is read as bytes, so it has to be here.
    pub fn has_unit(&self, layer: usize, generating: bool, tok: u32) -> bool {
        let remote = layer < self.cfg.n_layers && self.remote_layer(layer).is_some();
        let (layer_at, stride) = (self.lay.layer_base(layer.min(self.cfg.n_layers.saturating_sub(1))), self.lay.layer_stride);
        self.lay.each_unit_region(&self.cfg, layer, generating, tok, |at, len| self.has(at, len) || (remote && at == layer_at && len == stride))
    }

    /// Whether `len` bytes at `at` lie inside one part.
    fn in_one_part(&self, at: usize, len: usize) -> bool {
        self.parts.iter().any(|&(start, p)| at >= start && (at < start + p.len() || len == 0) && at + len <= start + p.len())
    }

    /// Every region inside one part (always true for a single part of the right length).
    pub fn check_regions(&self) -> Result<(), Error> {
        let total = self.total_len();
        for (at, len) in regions(&self.cfg, &self.lay, total) {
            if !self.in_one_part(at, len) {
                return Err(Error::BadParts);
            }
        }
        Ok(())
    }

    /// Vocabulary offsets `from..to` (of `vocab + 1`) are non-decreasing and inside the blob.
    /// Checkable in pieces: a range starts from the offset just before it.
    pub fn check_vocab(&self, from: usize, to: usize) -> Result<(), Error> {
        let (total, n) = (self.total_len(), self.cfg.vocab + 1);
        if !self.in_one_part(self.lay.vocab_off, n * 4) {
            return Err(Error::BadParts);
        }
        let t = self.span(self.lay.vocab_off, n * 4);
        // rd_u32 takes a byte offset.
        let mut prev = if from == 0 { 0 } else { rd_u32(t, (from - 1) * 4) as usize };
        for i in from..to.min(n) {
            let o = rd_u32(t, i * 4) as usize;
            if o < prev || self.lay.vocab_bytes + o > total {
                return Err(Error::TooShort);
            }
            prev = o;
        }
        Ok(())
    }

    /// The `len` bytes at offset `at` of the whole blob. Panics if they cross a part or run
    /// past the end, which a checked model never does (every read stays in one region).
    #[inline]
    pub fn span(&self, at: usize, len: usize) -> &'a [u8] {
        if self.parts.len() == 1 {
            return &self.parts[0].1[at..at + len];
        }
        for &(start, p) in &self.parts {
            if at >= start && at < start + p.len().max(1) {
                return &p[at - start..at - start + len];
            }
        }
        panic!("a region of the model isn't in this transaction's accounts");
    }

    /// Total blob length declared by the header and vocabulary.
    pub fn len(&self) -> usize {
        self.lay.vocab_bytes + rd_u32(self.span(self.lay.vocab_off + self.cfg.vocab * 4, 4), 0) as usize
    }

    pub fn mat(&self, base: usize, m: Mat) -> MatView<'a> {
        MatView {
            w: crate::fixed::as_i8(self.span(base + m.w, m.k * m.n)),
            m: self.span(base + m.m, m.n * 4),
            s: self.span(base + m.s, m.n * 4),
            k: m.k,
            n: m.n,
        }
    }

    pub fn bytes(&self, at: usize, len: usize) -> &'a [u8] {
        self.span(at, len)
    }

    /// (cos, sin) in Q30 for position `pos` and frequency index `f`.
    pub fn rope(&self, pos: usize, f: usize) -> (i32, i32) {
        let i = (pos * (self.cfg.head_size() / 2) + f) * 2;
        let t = self.span(self.lay.rope + i * 4, 8);
        (rd_i32(t, 0), rd_i32(t, 1))
    }

    /// The text of a token (raw bytes; byte-fallback tokens are already decoded).
    pub fn piece(&self, tok: u32) -> &'a [u8] {
        let t = self.span(self.lay.vocab_off + tok as usize * 4, 8);
        let (a, b) = (rd_u32(t, 0) as usize, rd_u32(t, 4) as usize);
        self.span(self.lay.vocab_bytes + a, b - a)
    }
}

/// A session's bytes: the header, the residual vector `x`, the tokens, then the key/value
/// cache **layer by layer**, so any run of layers is one contiguous range and a long session
/// can keep its cache in several accounts (see [`Session::open_parts`]).
///
/// Each layer's block holds, per kv head, a cache slot of `max_seq` positions:
/// - `kt`: keys, int8, **transposed** (`head_size` rows of `max_seq`), so scoring every
///   position is one `1 × hs` by `hs × max_seq` matmul;
/// - `vc`: values, an int8 row per position;
/// - `ks`: per-position key sums (the packed kernel's column sums);
/// - `kam`: per-position key scale times the attention scale and log2(e), so a score
///   lands in the base-2 exponent domain with one multiply;
/// - `va`: per-position value scales.
///
/// in that order: `kt` and `vc` take `n_kv_heads · max_seq · head_size` bytes each, the
/// other three `n_kv_heads · max_seq · 4`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionLayout {
    pub max_seq: usize,
    pub x: usize,
    pub tokens: usize,
    /// Where layer 0's block starts, and each block's size.
    pub kv: usize,
    pub kv_stride: usize,
    pub len: usize,
}

impl SessionLayout {
    pub fn new(c: &Config, max_seq: usize) -> Result<SessionLayout, Error> {
        if max_seq == 0 || max_seq > c.seq_len {
            return Err(Error::BadSession);
        }
        let slots = c.n_kv_heads * max_seq;
        let mut g = Cursor(SESSION_HEADER);
        let x = g.take(c.dim * 4);
        let tokens = g.take(max_seq * 2);
        let kv = g.0;
        let kv_stride = align8(slots * (2 * c.head_size() + 12));
        Ok(SessionLayout { max_seq, x, tokens, kv, kv_stride, len: kv + c.n_layers * kv_stride })
    }

    /// Layer `l`'s block of the cache (offset in the whole session).
    pub fn kv_block(&self, l: usize) -> usize {
        self.kv + l * self.kv_stride
    }

    /// The first account's size: everything, or with the cache in parts of `part_layers`
    /// layers each, the header, `x` and the tokens.
    pub fn head_len(&self, part_layers: usize) -> usize {
        if part_layers == 0 { self.len } else { self.kv }
    }

    /// How many cache parts a session with `part_layers` layers per part has (0: none).
    pub fn n_kv_parts(&self, c: &Config, part_layers: usize) -> usize {
        if part_layers == 0 { 0 } else { c.n_layers.div_ceil(part_layers) }
    }

    /// Cache part `j`'s (offset in the whole session, length): layers
    /// `j·part_layers ..` (the last part may hold fewer).
    pub fn kv_part(&self, c: &Config, part_layers: usize, j: usize) -> (usize, usize) {
        let first = j * part_layers;
        let n = part_layers.min(c.n_layers.saturating_sub(first));
        (self.kv_block(first), n * self.kv_stride)
    }
}

/// Header fields (byte offsets).
mod h {
    pub const MAX_SEQ: usize = 4;
    pub const POS: usize = 8;
    pub const LAYER: usize = 12;
    pub const N_TOKENS: usize = 16;
    pub const N_PROMPT: usize = 20;
    pub const DONE: usize = 24;
    pub const TEMP: usize = 28;
    pub const MIN_P: usize = 32;
    /// The session stops once it holds this many tokens (0: only at the end of a turn or a
    /// full context). Set by `init_with` and `append`.
    pub const STOP_AT: usize = 36;
    pub const RNG: usize = 40;
    /// Layers per cache part (0: the whole cache is in the first account).
    pub const PART_LAYERS: usize = 48;
    /// The repetition penalty: its strength (Q16; at most 1.0 is none) and how many recent
    /// positions it looks at.
    pub const REPEAT: usize = 52;
    pub const REPEAT_WINDOW: usize = 56;
    /// 64..96: free for the caller (the program stores the model's address here).
    pub const TAG: usize = 64;
}

/// How the next token is chosen. `temp_q16 = 0` is greedy (argmax). Otherwise tokens are
/// drawn from softmax(logits / temp), ignoring any whose probability is below `min_p`
/// times the top token's, with a xorshift64* generator seeded by `seed` (stored in the
/// session, so anyone can replay the draw).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sampling {
    pub temp_q16: u32,
    pub min_p_q16: u32,
    pub seed: u64,
}

impl Sampling {
    pub const GREEDY: Sampling = Sampling { temp_q16: 0, min_p_q16: 0, seed: 0 };
}

/// The sampling generator, xorshift64*: advances `state` and returns the next value.
pub fn xorshift_star(state: &mut u64) -> u64 {
    let mut x = *state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *state = x;
    x.wrapping_mul(0x2545_F491_4F6C_DD1D)
}

/// Why a session stopped.
pub const DONE_NO: u32 = 0;
pub const DONE_EOS: u32 = 1;
pub const DONE_FULL: u32 = 2;
/// It reached its token limit (`STOP_AT`). The last token is picked but not yet run through
/// the layers; `append` continues from it.
pub const DONE_LIMIT: u32 = 3;

pub struct Session<'a> {
    pub cfg: Config,
    pub lay: SessionLayout,
    /// The first account: the whole session, or with the cache in parts, its head.
    pub buf: &'a mut [u8],
    /// The cache parts this transaction brought: (part index, bytes).
    kv_parts: Vec<(usize, &'a mut [u8])>,
}

/// A new session's shape: its context, how its cache is stored, and a token limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionShape {
    pub max_seq: usize,
    /// Layers per cache part, 0 for a session in one account.
    pub part_layers: usize,
    /// Stop after this many new tokens (0: no limit).
    pub max_new: usize,
    /// The repetition penalty (see `forward::penalize`): strength in Q16, 0 for none, and how
    /// many recent positions it covers (at most `forward::MAX_REPEAT_WINDOW`).
    pub repeat_q16: u32,
    pub repeat_window: usize,
}

impl<'a> Session<'a> {
    /// Starts a generation in one account: `prompt` must begin with BOS and fit, with room for
    /// one more token.
    pub fn init(cfg: Config, buf: &'a mut [u8], max_seq: usize, prompt: &[u16], sampling: Sampling, tag: &[u8; 32]) -> Result<Session<'a>, Error> {
        Self::init_with(cfg, buf, SessionShape { max_seq, part_layers: 0, max_new: 0, repeat_q16: 0, repeat_window: 0 }, prompt, sampling, tag)
    }

    /// [`Session::init`] with a shape: `buf` is the head (`SessionLayout::head_len`), and the
    /// cache parts are opened with [`Session::open_parts`]. They need no clearing: a position's
    /// cache entries are always written before they are read.
    pub fn init_with(cfg: Config, buf: &'a mut [u8], shape: SessionShape, prompt: &[u16], sampling: Sampling, tag: &[u8; 32]) -> Result<Session<'a>, Error> {
        let max_seq = shape.max_seq;
        let lay = SessionLayout::new(&cfg, max_seq)?;
        if shape.part_layers > cfg.n_layers || buf.len() != lay.head_len(shape.part_layers) || shape.repeat_window > crate::forward::MAX_REPEAT_WINDOW {
            return Err(Error::BadSession);
        }
        if sampling.min_p_q16 > 1 << 16 {
            return Err(Error::BadSession);
        }
        if prompt.is_empty() || prompt.len() >= max_seq || prompt[0] as u32 != cfg.bos || prompt.iter().any(|&t| t as usize >= cfg.vocab) {
            return Err(Error::BadPrompt);
        }
        buf.fill(0);
        buf[0..4].copy_from_slice(&SESSION_MAGIC);
        wr_u32(buf, h::MAX_SEQ, max_seq as u32);
        wr_u32(buf, h::N_TOKENS, prompt.len() as u32);
        wr_u32(buf, h::N_PROMPT, prompt.len() as u32);
        wr_u32(buf, h::TEMP, sampling.temp_q16);
        wr_u32(buf, h::MIN_P, sampling.min_p_q16);
        wr_u32(buf, h::STOP_AT, if shape.max_new == 0 { 0 } else { (prompt.len() + shape.max_new) as u32 });
        wr_u32(buf, h::PART_LAYERS, shape.part_layers as u32);
        wr_u32(buf, h::REPEAT, shape.repeat_q16);
        wr_u32(buf, h::REPEAT_WINDOW, shape.repeat_window as u32);
        // xorshift needs a non-zero state.
        let seed = if sampling.seed == 0 { 0x9E37_79B9_7F4A_7C15 } else { sampling.seed };
        buf[h::RNG..h::RNG + 8].copy_from_slice(&seed.to_le_bytes());
        buf[h::TAG..h::TAG + 32].copy_from_slice(tag);
        for (i, &t) in prompt.iter().enumerate() {
            buf[lay.tokens + i * 2..lay.tokens + i * 2 + 2].copy_from_slice(&t.to_le_bytes());
        }
        Ok(Session { cfg, lay, buf, kv_parts: Vec::new() })
    }

    /// A session in one account.
    pub fn open(cfg: Config, buf: &'a mut [u8]) -> Result<Session<'a>, Error> {
        Self::open_parts(cfg, buf, Vec::new())
    }

    /// A session whose cache is in parts: the head, and the parts this transaction brought
    /// (`(index, bytes)`, any subset, each the size `SessionLayout::kv_part` gives). A layer
    /// whose part is missing can't run ([`Session::has_kv`]).
    pub fn open_parts(cfg: Config, buf: &'a mut [u8], kv_parts: Vec<(usize, &'a mut [u8])>) -> Result<Session<'a>, Error> {
        if buf.len() < SESSION_HEADER || buf[0..4] != SESSION_MAGIC {
            return Err(Error::BadSession);
        }
        let lay = SessionLayout::new(&cfg, rd_u32(buf, h::MAX_SEQ) as usize)?;
        let pl = rd_u32(buf, h::PART_LAYERS) as usize;
        if pl > cfg.n_layers || buf.len() != lay.head_len(pl) {
            return Err(Error::BadSession);
        }
        for (i, (j, p)) in kv_parts.iter().enumerate() {
            if *j >= lay.n_kv_parts(&cfg, pl) || p.len() != lay.kv_part(&cfg, pl, *j).1 || kv_parts[..i].iter().any(|(k, _)| k == j) {
                return Err(Error::BadParts);
            }
        }
        Ok(Session { cfg, lay, buf, kv_parts })
    }

    /// The repetition penalty's strength (Q16) and window.
    pub fn repeat(&self) -> (u32, usize) {
        (rd_u32(self.buf, h::REPEAT), (rd_u32(self.buf, h::REPEAT_WINDOW) as usize).min(crate::forward::MAX_REPEAT_WINDOW))
    }

    /// Layers per cache part (0: the cache is in the first account).
    pub fn part_layers(&self) -> usize {
        self.get(h::PART_LAYERS)
    }

    /// Whether layer `l`'s cache is here.
    pub fn has_kv(&self, l: usize) -> bool {
        match self.part_layers() {
            0 => true,
            pl => self.kv_parts.iter().any(|(j, _)| *j == l / pl),
        }
    }

    /// Continues a finished turn: `tokens` follow what the session holds (a turn that ended
    /// on its end-of-turn token doesn't keep that token: begin with it if the format needs
    /// it), then the model writes again, up to `max_new` new tokens (0: no limit). Only after
    /// a turn ended ([`DONE_EOS`]) or hit its limit ([`DONE_LIMIT`]), with room left.
    pub fn append(&mut self, tokens: &[u16], max_new: usize) -> Result<(), Error> {
        let done = self.done();
        if done != DONE_EOS && done != DONE_LIMIT {
            return Err(Error::BadSession);
        }
        let n = self.n_tokens();
        if tokens.is_empty() || n + tokens.len() >= self.max_seq() || tokens.iter().any(|&t| t as usize >= self.cfg.vocab) {
            return Err(Error::BadPrompt);
        }
        for (i, &t) in tokens.iter().enumerate() {
            self.set_token(n + i, t as u32);
        }
        let n = n + tokens.len();
        self.set_n_tokens(n);
        self.set(h::N_PROMPT, n);
        self.set(h::STOP_AT, if max_new == 0 { 0 } else { n + max_new });
        self.set_done(DONE_NO);
        Ok(())
    }

    /// Takes a finished session back to its first `n` tokens, as if its turn had ended right
    /// after them, so [`Session::append`] continues from there: a turn written again, or a
    /// new chapter after a prompt that stays. The cache needs no change (a position's entries
    /// are written before they are read), so `n` can be any count whose last token has been
    /// through the layers. The sampling generator keeps its state: a rewritten turn draws
    /// differently.
    pub fn rewind(&mut self, n: usize) -> Result<(), Error> {
        if self.done() == DONE_NO {
            return Err(Error::BadSession);
        }
        // Positions whose cache entries are written.
        let (pos, layer) = (self.pos(), self.layer());
        let cached = if layer >= self.cfg.n_layers { pos + 1 } else { pos };
        if n == 0 || n > cached {
            return Err(Error::BadPrompt);
        }
        self.set_n_tokens(n);
        self.set(h::N_PROMPT, n);
        self.set_pos(n - 1);
        self.set_layer(self.cfg.n_layers);
        self.set(h::STOP_AT, 0);
        self.set_done(DONE_EOS);
        Ok(())
    }

    /// The token count at which the session stops (0: none).
    pub fn stop_at(&self) -> usize {
        self.get(h::STOP_AT)
    }

    pub fn tag(buf: &[u8]) -> Option<&[u8]> {
        if buf.len() < SESSION_HEADER || buf[0..4] != SESSION_MAGIC {
            return None;
        }
        Some(&buf[h::TAG..h::TAG + 32])
    }

    fn get(&self, o: usize) -> usize {
        rd_u32(self.buf, o) as usize
    }
    fn set(&mut self, o: usize, v: usize) {
        wr_u32(self.buf, o, v as u32)
    }
    pub fn max_seq(&self) -> usize {
        self.lay.max_seq
    }
    pub fn pos(&self) -> usize {
        self.get(h::POS)
    }
    pub fn set_pos(&mut self, v: usize) {
        self.set(h::POS, v)
    }
    pub fn layer(&self) -> usize {
        self.get(h::LAYER)
    }
    pub fn set_layer(&mut self, v: usize) {
        self.set(h::LAYER, v)
    }
    pub fn n_tokens(&self) -> usize {
        self.get(h::N_TOKENS)
    }
    pub fn set_n_tokens(&mut self, v: usize) {
        self.set(h::N_TOKENS, v)
    }
    pub fn n_prompt(&self) -> usize {
        self.get(h::N_PROMPT)
    }
    pub fn sampling(&self) -> (u32, u32) {
        (rd_u32(self.buf, h::TEMP), rd_u32(self.buf, h::MIN_P))
    }
    /// Next xorshift64* value; advances the state stored in the session.
    pub fn next_random(&mut self) -> u64 {
        let mut x = self.rng();
        let r = xorshift_star(&mut x);
        self.set_rng(x);
        r
    }
    /// The sampling generator's state.
    pub fn rng(&self) -> u64 {
        u64::from_le_bytes(self.buf[h::RNG..h::RNG + 8].try_into().unwrap())
    }
    pub fn set_rng(&mut self, x: u64) {
        self.buf[h::RNG..h::RNG + 8].copy_from_slice(&x.to_le_bytes());
    }
    pub fn done(&self) -> u32 {
        rd_u32(self.buf, h::DONE)
    }
    pub fn set_done(&mut self, v: u32) {
        wr_u32(self.buf, h::DONE, v)
    }
    pub fn token(&self, i: usize) -> u32 {
        let o = self.lay.tokens + i * 2;
        u16::from_le_bytes([self.buf[o], self.buf[o + 1]]) as u32
    }
    pub fn set_token(&mut self, i: usize, t: u32) {
        let o = self.lay.tokens + i * 2;
        self.buf[o..o + 2].copy_from_slice(&(t as u16).to_le_bytes());
    }
    pub fn load_x(&self, x: &mut [i32]) {
        for (i, v) in x.iter_mut().enumerate() {
            *v = rd_i32(&self.buf[self.lay.x..], i);
        }
    }
    pub fn store_x(&mut self, x: &[i32]) {
        let o = self.lay.x;
        for (i, v) in x.iter().enumerate() {
            self.buf[o + i * 4..o + i * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
    }
    /// Layer `l`'s part of the key/value cache: its `n_kv_heads` slots in each of the five
    /// arrays (keys, values, key sums, key scales, value scales), from its block in the first
    /// account or in its cache part. Panics if the part isn't here ([`Session::has_kv`]).
    pub fn layer_kv(&mut self, l: usize) -> crate::forward::LayerKv<'_> {
        let (lay, hs) = (self.lay, self.cfg.head_size());
        let slots = self.cfg.n_kv_heads * lay.max_seq;
        let block: &mut [u8] = match self.get(h::PART_LAYERS) {
            0 => &mut self.buf[lay.kv_block(l)..lay.kv_block(l) + lay.kv_stride],
            pl => {
                let (_, p) = self.kv_parts.iter_mut().find(|(j, _)| *j == l / pl).expect("layer's cache part is here");
                let at = (l % pl) * lay.kv_stride;
                &mut p[at..at + lay.kv_stride]
            }
        };
        let (kt, rest) = block.split_at_mut(slots * hs);
        let (vc, rest) = rest.split_at_mut(slots * hs);
        let (ks, rest) = rest.split_at_mut(slots * 4);
        let (kam, rest) = rest.split_at_mut(slots * 4);
        let (va, _) = rest.split_at_mut(slots * 4);
        crate::forward::LayerKv { kt, vc, ks, kam, va }
    }
}
