//! The Neuron LLM program: a language model whose weights are stored in a Solana account
//! and whose every token is computed by this program, with integer-only math
//! (`neuron-llm-core`), so every validator gets the same answer.
//!
//! Built two ways from the same code:
//! - default: matmuls in plain bytecode (the packed kernel). Runs on Solana.
//! - `sol-infer`: matmuls via the Neuron rollup's `sol_infer_matmul_i8` syscall.
//!
//! ## Accounts
//! - **Model** (owned by this program): `[header 96 bytes][part table][NLM1 blob, or its first
//!   part]`. Header: magic `NMDL`, state (0 loading, 1 final, 2 sealing), blob length, number
//!   of parts (0 or 1: one part), authority, fingerprint, sealing progress. The part table is
//!   the addresses of parts 1.. (32 bytes each), empty for a one-part model.
//! - **Part** (owned by this program), for a model bigger than one account (10 MiB):
//!   `[header 48 bytes][bytes]`. Header: magic `NMPT`, index, start in the blob, length, the
//!   model's address. Parts are consecutive pieces of the one blob, cut only between regions
//!   (`neuron_llm_core::layout::regions`), so no matrix is ever split.
//! - **Session** (owned by this program): `[authority 32 bytes][NSS1 session]`. The
//!   session's tag holds the model's address. A long session keeps its key/value cache in
//!   parts, and its own account holds only the head (header, residual, tokens).
//! - **Cache part** of a session (owned by this program): `[header 48 bytes][layers' cache]`.
//!   Header: magic `NSKV`, index, the session's address (at 16). Part `j` is at the address
//!   `create_with_seed(session, "kv{j}", this program)`, so only the session's own key can make
//!   it and no other account can stand in for it.
//!
//! ## Instructions (first byte)
//! - `0` InitModel `[blob_len u32]`, or `[blob_len u32][n_parts u8]`: accounts
//!   `[model w, authority s, part 1 w, …]`. Each part's length is its account's size minus
//!   its header; together they must make `blob_len`.
//! - `1` WriteModel `[offset u32][bytes]` (offset in the whole blob): accounts
//!   `[model w, authority s]`, or `[model, authority s, part w]` for bytes in that part.
//!   Loading only; a write never crosses a part.
//! - `2` FinalizeModel: accounts `[model w, authority s, part 1, …]`. One part: checks the
//!   blob, stores its SHA-256 and locks it for good. Several parts: after SealModel has
//!   finished, checks that no region crosses a part and locks the model and every part.
//! - `7` SealModel `[max_units u16]`: accounts `[model w, authority s, part 1, …]`. Several
//!   parts only. The first call stops all writes; each call then does up to `max_units` of
//!   the work that's too big for one transaction: hashing the blob 1 MiB at a time
//!   (fingerprint `h = SHA-256(h ‖ chunk)` from 32 zero bytes, chunk by chunk), then checking
//!   the vocabulary offsets, 8,192 at a time.
//! - `3` StartSession `[max_seq u16][temp_q16 u32][min_p_q16 u32][seed u64][prompt u16…]`:
//!   accounts `[session w, model, authority s]`. A new session, or a restart by its authority.
//!   An account that already holds anything else (a model, a part, a cache part) is refused.
//! - `4` Step `[max_units u16][budget u32]`: accounts `[session w, model, part 1, …]`, the
//!   model's parts and the session's cache parts (writable) that its next units read, in any
//!   order. A model
//!   with a 32,000-token vocabulary needs a bigger heap: request 256 KB with ComputeBudget
//!   RequestHeapFrame (see `heap`). Anyone may call
//!   it: it runs layers until the session is done, `max_units` ran, or the next unit wouldn't
//!   fit. The plain-bytecode build budgets each unit with a conservative estimate (`budget` =
//!   compute available for units, 0 for 1.35M); the rollup build reads the compute meter
//!   (`budget` = minimum compute to keep in reserve). Each generated token is logged.
//! - `9` StartSessionWith `[max_seq u16][part_layers u16][max_new u16][temp_q16 u32]
//!   [min_p_q16 u32][seed u64][repeat_q16 u32][repeat_window u16][prompt u16…]`: accounts
//!   `[session w, model, authority s, cache part 0 w, …]`. StartSession with the cache in parts
//!   of `part_layers` layers (0: in the session's account, no parts), a limit of `max_new` new
//!   tokens a turn (0: none), and a repetition penalty (`repeat_q16` over 65,536, 0 for none,
//!   on the tokens of the last `repeat_window` positions, at most 256). Every part comes, in
//!   order, each sized for its layers, and each is a new account or already this session's.
//! - `8` Append `[max_new u16][tokens u16…]`: accounts `[session w, model, authority s]`. The
//!   session's authority adds a turn to a session whose last turn ended (on its end-of-turn
//!   token, or at its limit), and the model writes again, up to `max_new` new tokens (0: no
//!   limit). The cache stays: only the new tokens are computed. A turn that ended on its
//!   end-of-turn token doesn't keep that token, so a chat format's turn starts with it.
//! - `10` Rewind `[n_tokens u32]`: accounts `[session w, model, authority s]`. The session's
//!   authority takes a session whose turn is over back to its first `n_tokens` tokens, keeping
//!   their cache, so the next Append continues from there (a turn written again, or a new
//!   chapter after a prompt that stays). The cache needs no change.
//! - `11` StepInPlace `[max_units u16][budget u32][n u8][part index u8 × n]`: Step on a Neuron
//!   rollup chain with room for big models (the rollup build only), where one layer can be
//!   bigger than any account a program is handed (10 MiB). The `n` listed parts of the model
//!   are in the transaction without being among this instruction's accounts. The program
//!   reads each one's header (`sol_infer_account_read`) to check it against the model's part
//!   table, and the layer syscall reads its weights where they are, so they are never copied.
//!   Accounts as for Step, without the listed parts.
//! - `5` CloseModel: accounts `[model w, authority s, recipient w, part 1 w, …]`. Loading or
//!   sealing only: returns the deposits of an upload that won't be finished (every part too).
//!   A finalized model stays locked for good.
//! - `6` CloseSession: accounts `[session w, authority s, recipient w, cache part 0 w, …]`. The session's
//!   authority takes its deposit back, at any point. The story stays in the transaction logs.
//!
//! Closing moves every lamport to `recipient` (which can't be the closed account), empties the
//! account and hands it back to the System Program, so the runtime deletes it.

use {
    neuron_llm_core::{
        fixed::{rd_u32, wr_u32},
        forward::{step_probed, Probe, Scratch, Step},
        layout::{Config, Model, Sampling, Session, SessionLayout, SessionShape, MAX_PARTS},
    },
    solana_account_info::AccountInfo,
    solana_msg::msg,
    solana_program_entrypoint::{entrypoint, ProgramResult},
    solana_program_error::ProgramError,
    solana_pubkey::Pubkey,
};

entrypoint!(process_instruction);

/// The program's allocator. The default one assumes a 32 KB heap and hands out memory from
/// its top, so a transaction that requests a bigger heap frame can't use the extra room. This
/// one bumps upward from the start of the heap, up to the 256 KB maximum frame: a model whose
/// scratch fits in 32 KB (stories260K) needs no heap request, and a bigger one (a 32,000-token
/// vocabulary needs ~140 KB) asks for a larger frame with ComputeBudget RequestHeapFrame.
/// Memory is never freed: each transaction starts with a fresh, zeroed heap.
#[cfg(target_os = "solana")]
mod heap {
    use core::alloc::{GlobalAlloc, Layout};

    const START: usize = solana_program_entrypoint::HEAP_START_ADDRESS as usize;
    const MAX: usize = 256 * 1024;

    struct UpwardBump;

    unsafe impl GlobalAlloc for UpwardBump {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            // The first word of the heap holds the next free address (0 before the first call).
            let next = START as *mut usize;
            let free = if *next == 0 { START + core::mem::size_of::<usize>() } else { *next };
            let at = (free + layout.align() - 1) & !(layout.align() - 1);
            match at.checked_add(layout.size()) {
                Some(end) if end <= START + MAX => {
                    *next = end;
                    at as *mut u8
                }
                _ => core::ptr::null_mut(),
            }
        }
        unsafe fn dealloc(&self, _: *mut u8, _: Layout) {}
    }

    #[global_allocator]
    static ALLOCATOR: UpwardBump = UpwardBump;
}

pub const MODEL_ACCOUNT_HEADER: usize = 96;
pub const MODEL_MAGIC: [u8; 4] = *b"NMDL";
const STATE_LOADING: u32 = 0;
const STATE_FINAL: u32 = 1;
/// Several parts: writes have stopped and SealModel is hashing and checking the blob.
const STATE_SEALING: u32 = 2;
pub const SESSION_PREFIX: usize = 32;
/// The System Program's address is 32 zero bytes.
const SYSTEM_PROGRAM: Pubkey = Pubkey::new_from_array([0; 32]);

pub const PART_MAGIC: [u8; 4] = *b"NMPT";
pub const PART_HEADER: usize = 48;
/// SealModel hashes the blob in chunks of this size (~0.5 CU per byte: two fit in a transaction).
pub const SEAL_HASH_CHUNK: usize = 1 << 20;
pub const KV_PART_MAGIC: [u8; 4] = *b"NSKV";
pub const KV_PART_HEADER: usize = 48;
/// Longest prompt or appended turn, in tokens.
pub const MAX_PROMPT: usize = 4096;
/// ...and checks this many vocabulary offsets per unit.
pub const SEAL_VOCAB_BATCH: usize = 8192;

mod mh {
    pub const STATE: usize = 4;
    pub const BLOB_LEN: usize = 8;
    /// 0 or 1: one part (accounts made before parts existed have 0 here).
    pub const N_PARTS: usize = 12;
    pub const AUTHORITY: usize = 16;
    /// SHA-256 of the blob (one part), or the chunk-chained fingerprint (several), which is
    /// the running hash while sealing.
    pub const HASH: usize = 48;
    /// SealModel units done so far.
    pub const SEALED: usize = 80;
}

/// Cache part header fields.
mod kh {
    pub const INDEX: usize = 4;
    pub const SESSION: usize = 16;
}

mod ph {
    pub const INDEX: usize = 4;
    pub const START: usize = 8;
    pub const LEN: usize = 12;
    pub const MODEL: usize = 16;
}

#[repr(u32)]
pub enum LlmError {
    NotWritable = 0x4c00,
    NotSigner,
    WrongOwner,
    WrongAuthority,
    BadLength,
    AlreadyInitialized,
    NotLoading,
    NotFinal,
    BadModel,
    BadSession,
    WrongModel,
    // New codes go at the end, so existing ones never change.
    BadRecipient,
    /// A part account is missing, isn't the one the model lists, or doesn't belong to it.
    WrongPart,
    /// FinalizeModel before SealModel finished, or SealModel on a one-part model.
    NotSealed,
    /// A cache part isn't at its address, or doesn't belong to the session (when a session
    /// starts: holds something other than this session's cache).
    WrongKvPart,
    /// Append to a session whose turn isn't over, or with no room left.
    NotAppendable,
}

impl From<LlmError> for ProgramError {
    fn from(e: LlmError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ---- matmul backends -------------------------------------------------------------

#[cfg(feature = "sol-infer")]
use neuron_llm_core::{
    forward::{ClassifyIn, Head, LayerIn, LayerKv},
    matmul::MatMul,
};

#[cfg(feature = "sol-infer")]
struct Kernel;

#[cfg(feature = "sol-infer")]
impl MatMul for Kernel {
    fn matmul(&mut self, a: &[i8], b: &[i8], m: usize, k: usize, n: usize, out: &mut [i32], _: Option<&[u8]>) {
        assert!(a.len() >= m * k && b.len() >= k * n && out.len() >= m * n);
        let dims = [m as u32, k as u32, n as u32];
        #[cfg(target_os = "solana")]
        {
            extern "C" {
                fn sol_infer_matmul_i8(a: *const i8, b: *const i8, out: *mut u8, dims: *const u32, flags: u64) -> u64;
            }
            // SAFETY: the syscall re-derives every length from `dims` and checks it against
            // the VM memory map; `out` holds m·n i32 values (little-endian on SBF).
            let rc = unsafe { sol_infer_matmul_i8(a.as_ptr(), b.as_ptr(), out.as_mut_ptr() as *mut u8, dims.as_ptr(), 0) };
            assert!(rc == 0);
        }
        #[cfg(not(target_os = "solana"))]
        {
            let _ = dims;
            neuron_llm_core::matmul::Reference.matmul(a, b, m, k, n, out, None);
        }
    }

    /// One attention head via `sol_infer_attn_i8`, which runs the same core function natively.
    fn attend(&mut self, h: &Head, dots: &mut [i32], att: &mut [i32], out: &mut [i32]) {
        assert!(out.len() >= h.hs && h.keys_t.len() >= h.hs * h.ms && h.kam.len() >= h.t_len * 4);
        assert!(h.vals.len() >= h.t_len * h.hs && h.vscale.len() >= h.t_len * 4 && h.q.len() >= h.hs);
        #[cfg(target_os = "solana")]
        {
            extern "C" {
                fn sol_infer_attn_i8(args: *const u8) -> u64;
            }
            let _ = (dots, att);
            let mut args = [0u8; 72];
            let ptrs = [h.q.as_ptr() as u64, h.keys_t.as_ptr() as u64, h.kam.as_ptr() as u64, h.vals.as_ptr() as u64, h.vscale.as_ptr() as u64, out.as_mut_ptr() as u64];
            for (i, v) in ptrs.iter().enumerate() {
                args[i * 8..i * 8 + 8].copy_from_slice(&v.to_le_bytes());
            }
            args[48..56].copy_from_slice(&h.aq.to_le_bytes());
            for (i, v) in [h.hs as u32, h.ms as u32, h.t_len as u32, 0].iter().enumerate() {
                args[56 + i * 4..60 + i * 4].copy_from_slice(&v.to_le_bytes());
            }
            // SAFETY: every pointer is a live slice of the length the syscall derives from
            // hs, ms and t_len (asserted above); the syscall checks each against the VM memory map.
            let rc = unsafe { sol_infer_attn_i8(args.as_ptr()) };
            assert!(rc == 0);
        }
        #[cfg(not(target_os = "solana"))]
        {
            neuron_llm_core::forward::attend_head(self, h, dots, att, out)
        }
    }

    /// A whole transformer layer via `sol_infer_layer_i8`, which runs the same core function
    /// (`layer_slices`) natively, so none of the per-element work between the matmuls runs as
    /// bytecode.
    fn layer<P: Probe>(&mut self, li: &LayerIn, kv: &mut LayerKv, s: &mut Scratch, p: &mut P) {
        let c = li.cfg;
        let slots = c.n_kv_heads * li.max_seq;
        assert!(s.x.len() >= c.dim && (li.remote.is_some() || li.w.len() >= neuron_llm_core::layout::Layout::new(&c).layer_stride) && li.rope.len() >= c.seq_len * (c.head_size() / 2) * 8);
        assert!(kv.kt.len() >= slots * c.head_size() && kv.vc.len() >= slots * c.head_size() && kv.ks.len() >= slots * 4 && kv.kam.len() >= slots * 4 && kv.va.len() >= slots * 4);
        #[cfg(target_os = "solana")]
        {
            extern "C" {
                fn sol_infer_layer_i8(args: *const u8) -> u64;
            }
            let _ = p;
            let mut args = [0u8; 104];
            // The weights: this program's memory, or (flag 1) one of the transaction's accounts
            // and an offset into it, where the syscall reads them in place.
            let mut by_account = [0u8; 40];
            let (w, flags) = match &li.remote {
                Some(r) => {
                    by_account[..32].copy_from_slice(&r.handle);
                    by_account[32..].copy_from_slice(&(r.offset as u64).to_le_bytes());
                    (by_account.as_ptr() as u64, 1u32)
                }
                None => (li.w.as_ptr() as u64, 0),
            };
            let ptrs = [
                s.x.as_mut_ptr() as u64,
                w,
                li.rope.as_ptr() as u64,
                kv.kt.as_mut_ptr() as u64,
                kv.vc.as_mut_ptr() as u64,
                kv.ks.as_mut_ptr() as u64,
                kv.kam.as_mut_ptr() as u64,
                kv.va.as_mut_ptr() as u64,
            ];
            for (i, v) in ptrs.iter().enumerate() {
                args[i * 8..i * 8 + 8].copy_from_slice(&v.to_le_bytes());
            }
            let words = [c.dim as u32, c.hidden as u32, c.n_heads as u32, c.n_kv_heads as u32, c.seq_len as u32, c.attn_mult as u32, li.pos as u32, li.max_seq as u32, flags, 0];
            for (i, v) in words.iter().enumerate() {
                args[64 + i * 4..68 + i * 4].copy_from_slice(&v.to_le_bytes());
            }
            // SAFETY: every pointer is a live slice of at least the length the syscall derives
            // from the config (asserted above; for weights in an account, the 40 bytes that
            // name it), and the written ones are mutable borrows; the syscall checks each
            // against the VM memory map, and an account's range against its data.
            let rc = unsafe { sol_infer_layer_i8(args.as_ptr()) };
            assert!(rc == 0);
        }
        #[cfg(not(target_os = "solana"))]
        {
            neuron_llm_core::forward::layer_slices(self, li, kv, s, p)
        }
    }

    /// A position's final unit via `sol_infer_classify_i8`, which runs the same core function
    /// (`classify_slices`) natively: with a 32,000-token vocabulary, the per-token loops alone
    /// are more than a transaction's compute in bytecode.
    fn classify(&mut self, c: &ClassifyIn, rng: &mut u64, xb: &mut [i32], qa: &mut [i8], acc: &mut [i32]) -> u32 {
        let k = c.emb[0].k;
        let n: usize = c.emb.iter().map(|e| e.n).sum();
        assert!(c.x.len() >= k && c.rms.len() >= k * 4);
        for e in c.emb {
            assert!(e.k == k && e.w.len() >= k * e.n && e.m.len() >= e.n * 4);
        }
        #[cfg(target_os = "solana")]
        {
            extern "C" {
                fn sol_infer_classify_i8(args: *const u8) -> u64;
            }
            let _ = (xb, qa, acc);
            let mut token: u32 = 0;
            // The classifier's blocks as a table: (weights, multipliers, columns) each.
            let mut table: Vec<u8> = Vec::with_capacity(c.emb.len() * 24);
            for e in c.emb {
                table.extend_from_slice(&(e.w.as_ptr() as u64).to_le_bytes());
                table.extend_from_slice(&(e.m.as_ptr() as u64).to_le_bytes());
                table.extend_from_slice(&(e.n as u32).to_le_bytes());
                table.extend_from_slice(&0u32.to_le_bytes());
            }
            let mut args = [0u8; 88];
            let ptrs = [c.x.as_ptr() as u64, c.rms.as_ptr() as u64, table.as_ptr() as u64, 0, rng as *mut u64 as u64, &mut token as *mut u32 as u64];
            for (i, v) in ptrs.iter().enumerate() {
                args[i * 8..i * 8 + 8].copy_from_slice(&v.to_le_bytes());
            }
            // With a repetition penalty, flag bit 0 and the recent tokens after the 72-byte base.
            let repeat = c.repeat_q16 > 1 << 16 && !c.recent.is_empty();
            for (i, v) in [k as u32, n as u32, c.temp_q16, c.min_p_q16, repeat as u32, c.emb.len() as u32].iter().enumerate() {
                args[48 + i * 4..52 + i * 4].copy_from_slice(&v.to_le_bytes());
            }
            if repeat {
                args[72..80].copy_from_slice(&(c.recent.as_ptr() as u64).to_le_bytes());
                args[80..84].copy_from_slice(&(c.recent.len() as u32).to_le_bytes());
                args[84..88].copy_from_slice(&c.repeat_q16.to_le_bytes());
            }
            // SAFETY: the table lists live block slices of the lengths the syscall derives from
            // k and each block's columns (asserted above); every other pointer is a live slice of
            // the length the syscall derives from k and
            // n (asserted above), and `rng`/`token` are writable; the syscall checks each
            // against the VM memory map.
            let rc = unsafe { sol_infer_classify_i8(args.as_ptr()) };
            assert!(rc == 0);
            token
        }
        #[cfg(not(target_os = "solana"))]
        {
            neuron_llm_core::forward::classify_slices(self, c, rng, xb, qa, acc)
        }
    }
}

#[cfg(not(feature = "sol-infer"))]
type Kernel = neuron_llm_core::matmul::Packed;

#[cfg(not(feature = "sol-infer"))]
#[allow(non_upper_case_globals)]
const Kernel: Kernel = neuron_llm_core::matmul::Packed;

#[cfg(any(feature = "sol-infer", feature = "profile"))]
fn remaining_cu() -> u64 {
    #[cfg(target_os = "solana")]
    {
        // SAFETY: a syscall with no arguments.
        unsafe { solana_define_syscall::definitions::sol_remaining_compute_units() }
    }
    #[cfg(not(target_os = "solana"))]
    {
        u64::MAX
    }
}

// ---- how many units fit in a transaction -----------------------------------------
//
// The rollup build asks the runtime how much compute is left (sol_remaining_compute_units,
// which the Neuron rollup enables). Solana keeps that syscall behind a feature gate
// that is inactive on devnet and mainnet, so the plain-bytecode build never references it
// and instead charges each unit a conservative, deterministic estimate.

trait Budget {
    /// Whether the next unit (at `pos`, `layer`) still fits in this transaction.
    fn fits(&mut self, pos: usize, layer: usize) -> bool;
    /// Records that the unit ran.
    fn charge(&mut self, pos: usize, layer: usize);
}

/// Rollup: the compute meter, with room for the costliest unit seen so far plus 25%.
#[cfg(feature = "sol-infer")]
struct MeteredBudget {
    min_reserve: u64,
    max_cost: u64,
    before: u64,
}

#[cfg(feature = "sol-infer")]
impl Budget for MeteredBudget {
    fn fits(&mut self, _pos: usize, _layer: usize) -> bool {
        self.before = remaining_cu();
        self.before >= self.min_reserve.max(self.max_cost + self.max_cost / 4)
    }
    fn charge(&mut self, _pos: usize, _layer: usize) {
        self.max_cost = self.max_cost.max(self.before.saturating_sub(remaining_cu()));
    }
}

/// Solana: an upper bound on each unit's cost, scaled by the model's shape. Calibrated
/// on the packed kernel (`llm_bytecode_unit_costs` in rollup/sequencer/tests/llm.rs): a
/// layer measured 296K CU at position 0 and at most 650K at position 254, the classifier at
/// most 210K, each including per-transaction overhead. The estimate is 6 CU per weight
/// multiply-add + 50K per layer + 25 CU per head dimension per attended position (340K +
/// 1.6K·pos for v0), and 6 CU per classifier multiply-add + 40K (237K for v0).
#[cfg(not(feature = "sol-infer"))]
struct EstimatedBudget {
    budget: u64,
    spent: u64,
    layer_base: u64,
    per_pos: u64,
    classifier: u64,
    n_layers: usize,
}

#[cfg(not(feature = "sol-infer"))]
impl EstimatedBudget {
    /// Compute available for units when the caller doesn't say (1.4M minus room for the
    /// compute-budget instruction, account loading and logs).
    const DEFAULT: u64 = 1_350_000;

    fn new(c: &neuron_llm_core::layout::Config, budget: u64) -> Self {
        let layer_macs = (c.dim * (2 * c.dim + 2 * c.kv_dim()) + 3 * c.dim * c.hidden) as u64;
        EstimatedBudget {
            budget: if budget == 0 { Self::DEFAULT } else { budget },
            spent: 0,
            layer_base: 6 * layer_macs + 50_000,
            per_pos: 25 * (c.n_heads * c.head_size()) as u64,
            classifier: 6 * (c.dim * c.vocab) as u64 + 40_000,
            n_layers: c.n_layers,
        }
    }
    fn cost(&self, pos: usize, layer: usize) -> u64 {
        if layer < self.n_layers {
            self.layer_base + self.per_pos * (pos as u64 + 1)
        } else {
            self.classifier
        }
    }
}

#[cfg(not(feature = "sol-infer"))]
impl Budget for EstimatedBudget {
    fn fits(&mut self, pos: usize, layer: usize) -> bool {
        self.spent + self.cost(pos, layer) <= self.budget
    }
    fn charge(&mut self, pos: usize, layer: usize) {
        self.spent += self.cost(pos, layer);
    }
}

// ---- profiling -------------------------------------------------------------------

/// Adds the compute spent since the previous mark to the named stage. Each mark costs one
/// syscall (~100 CU), which lands in the next stage's total; `marks` lets a reader subtract it.
#[cfg(feature = "profile")]
struct CuProbe {
    last: u64,
    stages: [(&'static str, u64, u32); 24],
    n: usize,
}

#[cfg(feature = "profile")]
impl CuProbe {
    fn new() -> Self {
        CuProbe { last: remaining_cu(), stages: [("", 0, 0); 24], n: 0 }
    }
    fn report(&self) {
        for &(label, cu, marks) in &self.stages[..self.n] {
            msg!("prof|{}|{}|{}", label, cu, marks);
        }
    }
}

#[cfg(feature = "profile")]
impl Probe for CuProbe {
    fn mark(&mut self, label: &'static str) {
        let now = remaining_cu();
        let spent = self.last.saturating_sub(now);
        self.last = now;
        let cap = self.stages.len();
        match self.stages[..self.n].iter().position(|s| s.0 == label) {
            Some(i) => {
                self.stages[i].1 += spent;
                self.stages[i].2 += 1;
            }
            None if self.n < cap => {
                self.stages[self.n] = (label, spent, 1);
                self.n += 1;
            }
            None => {}
        }
    }
}

#[cfg(not(feature = "profile"))]
struct CuProbe;

#[cfg(not(feature = "profile"))]
impl CuProbe {
    fn new() -> Self {
        CuProbe
    }
    fn report(&self) {}
}

#[cfg(not(feature = "profile"))]
impl Probe for CuProbe {}

// ---- helpers ---------------------------------------------------------------------

fn writable_owned(a: &AccountInfo, program_id: &Pubkey) -> Result<(), ProgramError> {
    if !a.is_writable {
        return Err(LlmError::NotWritable.into());
    }
    if a.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    Ok(())
}

fn signer(a: &AccountInfo) -> Result<(), ProgramError> {
    if a.is_signer {
        Ok(())
    } else {
        Err(LlmError::NotSigner.into())
    }
}

fn u16_at(d: &[u8], o: usize) -> Result<u16, ProgramError> {
    d.get(o..o + 2).map(|b| u16::from_le_bytes([b[0], b[1]])).ok_or(ProgramError::InvalidInstructionData)
}

fn u32_at(d: &[u8], o: usize) -> Result<u32, ProgramError> {
    d.get(o..o + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok_or(ProgramError::InvalidInstructionData)
}

fn u64_at(d: &[u8], o: usize) -> Result<u64, ProgramError> {
    d.get(o..o + 8)
        .map(|b| u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
        .ok_or(ProgramError::InvalidInstructionData)
}

/// A model account's (state, blob length, number of parts).
fn model_header(data: &[u8]) -> Result<(u32, usize, usize), ProgramError> {
    if data.len() < MODEL_ACCOUNT_HEADER || data[0..4] != MODEL_MAGIC {
        return Err(LlmError::BadModel.into());
    }
    // Accounts made before parts existed have 0 here: one part.
    let n = (rd_u32(data, mh::N_PARTS) as usize).max(1);
    if n > MAX_PARTS || data.len() < data_start(n) {
        return Err(LlmError::BadModel.into());
    }
    Ok((rd_u32(data, mh::STATE), rd_u32(data, mh::BLOB_LEN) as usize, n))
}

/// Where the blob (or its first part) starts in a model account: after the header and the
/// addresses of parts 1.. .
fn data_start(n_parts: usize) -> usize {
    MODEL_ACCOUNT_HEADER + 32 * (n_parts - 1)
}

/// The address of part `i` (1..) in the model's part table.
fn table_key(data: &[u8], i: usize) -> &[u8] {
    &data[MODEL_ACCOUNT_HEADER + 32 * (i - 1)..MODEL_ACCOUNT_HEADER + 32 * i]
}

/// The bytes of the model's first part in its own account.
fn first_part(data: &[u8], blob_len: usize, n: usize) -> Result<&[u8], ProgramError> {
    let ds = data_start(n);
    // One part: exactly the blob. Several: the rest of the account.
    let end = if n == 1 { ds + blob_len } else { data.len() };
    data.get(ds..end).ok_or(LlmError::BadModel.into())
}

/// Borrows parts 1.. from `accounts`, in order, each checked against the model's part table
/// and its own header.
fn borrow_parts<'b>(program_id: &Pubkey, model: &Pubkey, model_data: &[u8], n: usize, accounts: &'b [AccountInfo<'_>]) -> Result<Vec<core::cell::Ref<'b, &'b mut [u8]>>, ProgramError> {
    if accounts.len() < n - 1 {
        return Err(LlmError::WrongPart.into());
    }
    let mut out = Vec::with_capacity(n - 1);
    for i in 1..n {
        let a = &accounts[i - 1];
        if a.key.as_ref() != table_key(model_data, i) || a.owner != program_id {
            return Err(LlmError::WrongPart.into());
        }
        let d = a.try_borrow_data()?;
        let ok = d.len() >= PART_HEADER
            && d[0..4] == PART_MAGIC
            && rd_u32(&d, ph::INDEX) as usize == i
            && &d[ph::MODEL..ph::MODEL + 32] == model.as_ref()
            && d.len() == PART_HEADER + rd_u32(&d, ph::LEN) as usize;
        if !ok {
            return Err(LlmError::WrongPart.into());
        }
        out.push(d);
    }
    Ok(out)
}

/// The blob's parts as slices: the model account's, then each part account's. (A Vec: with up
/// to 64 parts, an array would crowd the program's 4 KB stack frames.)
fn part_slices<'x>(first: &'x [u8], parts: &'x [core::cell::Ref<'_, &mut [u8]>]) -> (Vec<&'x [u8]>, usize) {
    let mut slices = Vec::with_capacity(parts.len() + 1);
    slices.push(first);
    for p in parts {
        slices.push(&p[PART_HEADER..]);
    }
    let n = slices.len();
    (slices, n)
}

/// The parts a Step brought, with where each starts in the blob: any of the model's parts, in
/// any order, each checked against the model's part table and its own header. A Step brings
/// only what its next units need: a big model doesn't fit one transaction (64 MiB of accounts).
fn borrow_present_parts<'b>(program_id: &Pubkey, model: &Pubkey, model_data: &[u8], n: usize, accounts: &[&'b AccountInfo<'_>]) -> Result<Vec<(usize, core::cell::Ref<'b, &'b mut [u8]>)>, ProgramError> {
    let mut out = Vec::with_capacity(accounts.len());
    for a in accounts {
        if a.owner != program_id {
            return Err(LlmError::WrongPart.into());
        }
        let d = a.try_borrow_data()?;
        let ok = d.len() >= PART_HEADER && d[0..4] == PART_MAGIC && &d[ph::MODEL..ph::MODEL + 32] == model.as_ref();
        let i = if ok { rd_u32(&d, ph::INDEX) as usize } else { 0 };
        if !ok || i == 0 || i >= n || table_key(model_data, i) != a.key.as_ref() || d.len() != PART_HEADER + rd_u32(&d, ph::LEN) as usize {
            return Err(LlmError::WrongPart.into());
        }
        out.push((rd_u32(&d, ph::START) as usize, d));
    }
    Ok(out)
}

/// Cache part `j`'s address: `create_with_seed(session, "kv{j}", program)`.
fn kv_part_key(program_id: &Pubkey, session: &Pubkey, j: usize) -> [u8; 32] {
    let digits = [b'0' + (j / 10) as u8, b'0' + (j % 10) as u8];
    let seed: &[u8] = if j < 10 { &digits[1..] } else { &digits };
    solana_sha256_hasher::hashv(&[session.as_ref(), b"kv", seed, program_id.as_ref()]).to_bytes()
}

/// Borrows the cache parts a Step brought, each checked against its address and header.
fn borrow_kv_parts<'b, 'c>(program_id: &Pubkey, session: &Pubkey, accounts: &[&'b AccountInfo<'c>]) -> Result<Vec<(usize, core::cell::RefMut<'b, &'c mut [u8]>)>, ProgramError> {
    let mut out = Vec::with_capacity(accounts.len());
    for a in accounts {
        writable_owned(a, program_id)?;
        let d = a.try_borrow_mut_data()?;
        let j = if d.len() >= KV_PART_HEADER { rd_u32(&d, kh::INDEX) as usize } else { usize::MAX };
        if d.len() < KV_PART_HEADER || d[0..4] != KV_PART_MAGIC || j >= 100 || &d[kh::SESSION..kh::SESSION + 32] != session.as_ref() || a.key.to_bytes() != kv_part_key(program_id, session, j) {
            return Err(LlmError::WrongKvPart.into());
        }
        out.push((j, d));
    }
    Ok(out)
}

/// Reads a run of u16 tokens (at most [`MAX_PROMPT`]).
fn tokens_of(d: &[u8]) -> Result<Vec<u16>, ProgramError> {
    if d.len() % 2 != 0 || d.len() / 2 > MAX_PROMPT {
        return Err(ProgramError::InvalidInstructionData);
    }
    Ok(d.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
}

/// Whether the next unit's regions are in the parts this transaction brought: the layer, the
/// RoPE table and the layer's cache part (and, for a position's first layer, its token's
/// classifier block), or for a generating position the whole classifier and the vocabulary.
fn unit_ready(m: &Model, ss: &Session, pos: usize, layer: usize) -> bool {
    if ss.done() != 0 {
        return true;
    }
    m.has_unit(layer, pos + 1 >= ss.n_prompt(), ss.token(pos)) && (layer >= m.cfg.n_layers || ss.has_kv(layer))
}

/// The config of a finalized model (its header is at the start of the first part).
fn final_cfg(data: &[u8]) -> Result<Config, ProgramError> {
    let (state, blob_len, n) = model_header(data)?;
    if state != STATE_FINAL {
        return Err(LlmError::NotFinal.into());
    }
    Config::read(first_part(data, blob_len, n)?).map_err(|_| LlmError::BadModel.into())
}

/// SealModel's work: the hash chunks, then the vocabulary batches.
fn seal_units(blob_len: usize, cfg: &Config) -> usize {
    blob_len.div_ceil(SEAL_HASH_CHUNK) + (cfg.vocab + 1).div_ceil(SEAL_VOCAB_BATCH)
}

/// `units U tokens T pos P done D`, formatted by hand: `msg!`'s formatting machinery costs
/// ~6,800 CU per call, this ~300.
fn log_summary(units: usize, tokens: usize, pos: usize, done: usize) {
    let mut buf = [0u8; 80];
    let mut n = 0;
    for (label, v) in [("units ", units), (" tokens ", tokens), (" pos ", pos), (" done ", done)] {
        buf[n..n + label.len()].copy_from_slice(label.as_bytes());
        n += label.len();
        let mut digits = [0u8; 20];
        let (mut d, mut v) = (0, v);
        loop {
            digits[d] = b'0' + (v % 10) as u8;
            d += 1;
            v /= 10;
            if v == 0 {
                break;
            }
        }
        for i in (0..d).rev() {
            buf[n] = digits[i];
            n += 1;
        }
    }
    // SAFETY: only ASCII was written.
    solana_msg::sol_log(unsafe { core::str::from_utf8_unchecked(&buf[..n]) });
}

fn log_bytes(b: &[u8]) {
    match core::str::from_utf8(b) {
        Ok(s) => solana_msg::sol_log(s),
        // A token can be part of a multi-byte character; log those as hex.
        Err(_) => {
            for &x in b {
                msg!("<0x{:02X}>", x);
            }
        }
    }
}

// ---- instructions ----------------------------------------------------------------

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&tag, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => init_model(program_id, accounts, rest),
        1 => write_model(program_id, accounts, rest),
        2 => finalize_model(program_id, accounts),
        3 => start_session(program_id, accounts, rest),
        4 => run_steps(program_id, accounts, rest, false),
        11 => run_steps(program_id, accounts, rest, true),
        5 => close_model(program_id, accounts),
        6 => close_session(program_id, accounts),
        7 => seal_model(program_id, accounts, rest),
        8 => append(program_id, accounts, rest),
        9 => start_session_with(program_id, accounts, rest),
        10 => rewind(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn init_model(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [model, authority, parts @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    signer(authority)?;
    let blob_len = u32_at(d, 0)? as usize;
    let n = if d.len() > 4 { d[4] as usize } else { 1 };
    if n == 0 || n > MAX_PARTS {
        return Err(ProgramError::InvalidInstructionData);
    }
    if parts.len() < n - 1 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    // Each part's length is its account's size past its header; together they make the blob.
    let mut total = model.data_len().checked_sub(data_start(n)).ok_or(LlmError::BadLength)?;
    for (i, p) in parts[..n - 1].iter().enumerate() {
        writable_owned(p, program_id)?;
        let mut pd = p.try_borrow_mut_data()?;
        if pd.len() <= PART_HEADER {
            return Err(LlmError::BadLength.into());
        }
        if pd[0..4] != [0; 4] {
            return Err(LlmError::AlreadyInitialized.into());
        }
        let len = pd.len() - PART_HEADER;
        pd[0..4].copy_from_slice(&PART_MAGIC);
        wr_u32(&mut pd, ph::INDEX, (i + 1) as u32);
        wr_u32(&mut pd, ph::START, total as u32);
        wr_u32(&mut pd, ph::LEN, len as u32);
        pd[ph::MODEL..ph::MODEL + 32].copy_from_slice(model.key.as_ref());
        total += len;
    }
    if total != blob_len {
        return Err(LlmError::BadLength.into());
    }
    let mut data = model.try_borrow_mut_data()?;
    if data[0..4] != [0; 4] {
        return Err(LlmError::AlreadyInitialized.into());
    }
    data[0..4].copy_from_slice(&MODEL_MAGIC);
    wr_u32(&mut data, mh::STATE, STATE_LOADING);
    wr_u32(&mut data, mh::BLOB_LEN, blob_len as u32);
    if n > 1 {
        wr_u32(&mut data, mh::N_PARTS, n as u32);
    }
    data[mh::AUTHORITY..mh::AUTHORITY + 32].copy_from_slice(authority.key.as_ref());
    for (i, p) in parts[..n - 1].iter().enumerate() {
        data[MODEL_ACCOUNT_HEADER + 32 * i..MODEL_ACCOUNT_HEADER + 32 * (i + 1)].copy_from_slice(p.key.as_ref());
    }
    Ok(())
}

/// The signer is the model's authority, and the model isn't finalized: loading, or (with
/// `sealing_ok`) sealing.
fn check_unlocked_authority(data: &[u8], authority: &AccountInfo, sealing_ok: bool) -> ProgramResult {
    let (state, _, _) = model_header(data)?;
    if state != STATE_LOADING && !(sealing_ok && state == STATE_SEALING) {
        return Err(LlmError::NotLoading.into());
    }
    signer(authority)?;
    if &data[mh::AUTHORITY..mh::AUTHORITY + 32] != authority.key.as_ref() {
        return Err(LlmError::WrongAuthority.into());
    }
    Ok(())
}

fn check_loading_authority(data: &[u8], authority: &AccountInfo) -> ProgramResult {
    check_unlocked_authority(data, authority, false)
}

fn write_model(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [model, authority, rest @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    if model.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    let offset = u32_at(d, 0)? as usize;
    let bytes = &d[4..];
    let end = offset.checked_add(bytes.len()).ok_or(LlmError::BadLength)?;
    let (n, len0) = {
        let data = model.try_borrow_data()?;
        check_loading_authority(&data, authority)?;
        let (_, blob_len, n) = model_header(&data)?;
        if end > blob_len {
            return Err(LlmError::BadLength.into());
        }
        (n, first_part(&data, blob_len, n)?.len())
    };
    if end <= len0 {
        // The model account's own part.
        writable_owned(model, program_id)?;
        let mut data = model.try_borrow_mut_data()?;
        let ds = data_start(n);
        data[ds + offset..ds + end].copy_from_slice(bytes);
        return Ok(());
    }
    // A later part: the one named in the part table that holds these bytes.
    let part = rest.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    writable_owned(part, program_id)?;
    let data = model.try_borrow_data()?;
    let mut pd = part.try_borrow_mut_data()?;
    if pd.len() < PART_HEADER || pd[0..4] != PART_MAGIC || &pd[ph::MODEL..ph::MODEL + 32] != model.key.as_ref() {
        return Err(LlmError::WrongPart.into());
    }
    let i = rd_u32(&pd, ph::INDEX) as usize;
    if i == 0 || i >= n || table_key(&data, i) != part.key.as_ref() {
        return Err(LlmError::WrongPart.into());
    }
    let (start, len) = (rd_u32(&pd, ph::START) as usize, rd_u32(&pd, ph::LEN) as usize);
    if offset < start || end > start + len {
        return Err(LlmError::BadLength.into());
    }
    pd[PART_HEADER + offset - start..PART_HEADER + end - start].copy_from_slice(bytes);
    Ok(())
}

fn log_model(c: &Config) {
    msg!(
        "Neuron LLM model: dim {} hidden {} layers {} heads {}/{} vocab {} seq {}",
        c.dim,
        c.hidden,
        c.n_layers,
        c.n_heads,
        c.n_kv_heads,
        c.vocab,
        c.seq_len
    );
}

fn finalize_model(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [model, authority, parts @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    let mut data = model.try_borrow_mut_data()?;
    let (state, blob_len, n) = model_header(&data)?;
    if n == 1 {
        // One part: check and hash the whole blob in this transaction.
        check_loading_authority(&data, authority)?;
        let blob = &data[MODEL_ACCOUNT_HEADER..MODEL_ACCOUNT_HEADER + blob_len];
        let parsed = Model::parse(blob).map_err(|_| LlmError::BadModel)?;
        if parsed.len() != blob_len {
            return Err(LlmError::BadLength.into());
        }
        let hash = solana_sha256_hasher::hashv(&[blob]).to_bytes();
        log_model(&parsed.cfg);
        data[mh::HASH..mh::HASH + 32].copy_from_slice(&hash);
        wr_u32(&mut data, mh::STATE, STATE_FINAL);
        msg!("sha256 {}", HexFmt(&hash));
        return Ok(());
    }
    // Several parts: SealModel did the hashing and the vocabulary; check the rest and lock.
    check_unlocked_authority(&data, authority, true)?;
    if state != STATE_SEALING {
        return Err(LlmError::NotSealed.into());
    }
    let cfg = {
        let refs = borrow_parts(program_id, model.key, &data, n, parts)?;
        let (slices, n) = part_slices(first_part(&data, blob_len, n)?, &refs);
        let m = Model::parse_final_parts(&slices[..n]).map_err(|_| LlmError::BadModel)?;
        if rd_u32(&data, mh::SEALED) as usize != seal_units(blob_len, &m.cfg) {
            return Err(LlmError::NotSealed.into());
        }
        m.check_regions().map_err(|_| LlmError::BadModel)?;
        if m.total_len() != blob_len || m.len() != blob_len {
            return Err(LlmError::BadLength.into());
        }
        m.cfg
    };
    log_model(&cfg);
    wr_u32(&mut data, mh::STATE, STATE_FINAL);
    msg!("fingerprint {} ({} parts, SHA-256 chained over 1 MiB chunks)", HexFmt(&data[mh::HASH..mh::HASH + 32]), n);
    Ok(())
}

fn seal_model(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let [model, authority, parts @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    let max_units = u16_at(d, 0)? as usize;
    let mut data = model.try_borrow_mut_data()?;
    check_unlocked_authority(&data, authority, true)?;
    let (state, blob_len, n) = model_header(&data)?;
    if n == 1 {
        return Err(LlmError::NotSealed.into());
    }
    if state == STATE_LOADING {
        // Writes stop here, so what gets hashed can't change afterwards.
        wr_u32(&mut data, mh::STATE, STATE_SEALING);
        data[mh::HASH..mh::HASH + 32].fill(0);
        wr_u32(&mut data, mh::SEALED, 0);
    }
    let mut h = [0u8; 32];
    h.copy_from_slice(&data[mh::HASH..mh::HASH + 32]);
    let mut done = rd_u32(&data, mh::SEALED) as usize;
    {
        let refs = borrow_parts(program_id, model.key, &data, n, parts)?;
        let (slices, n) = part_slices(first_part(&data, blob_len, n)?, &refs);
        let m = Model::parse_final_parts(&slices[..n]).map_err(|_| LlmError::BadModel)?;
        let n_chunks = blob_len.div_ceil(SEAL_HASH_CHUNK);
        let total = seal_units(blob_len, &m.cfg);
        let mut units = 0;
        while units < max_units && done < total {
            if done < n_chunks {
                // h = SHA-256(h ‖ chunk), the chunk gathered from whichever parts hold it.
                let (a, b) = (done * SEAL_HASH_CHUNK, ((done + 1) * SEAL_HASH_CHUNK).min(blob_len));
                let mut pieces: Vec<&[u8]> = Vec::with_capacity(4);
                pieces.push(&h);
                let mut start = 0;
                for sl in &slices[..n] {
                    let end = start + sl.len();
                    let (lo, hi) = (a.max(start), b.min(end));
                    if lo < hi {
                        pieces.push(&sl[lo - start..hi - start]);
                    }
                    start = end;
                }
                h = solana_sha256_hasher::hashv(&pieces).to_bytes();
            } else {
                let j = done - n_chunks;
                m.check_vocab(j * SEAL_VOCAB_BATCH, (j + 1) * SEAL_VOCAB_BATCH).map_err(|_| LlmError::BadModel)?;
            }
            done += 1;
            units += 1;
        }
    }
    data[mh::HASH..mh::HASH + 32].copy_from_slice(&h);
    wr_u32(&mut data, mh::SEALED, done as u32);
    Ok(())
}

struct HexFmt<'a>(&'a [u8]);
impl core::fmt::Display for HexFmt<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        for b in self.0 {
            write!(f, "{:02x}", b)?;
        }
        Ok(())
    }
}

fn start_session(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let max_seq = u16_at(d, 0)? as usize;
    let sampling = Sampling { temp_q16: u32_at(d, 2)?, min_p_q16: u32_at(d, 6)?, seed: u64_at(d, 10)? };
    let prompt = tokens_of(&d[18..])?;
    begin_session(program_id, accounts, SessionShape { max_seq, part_layers: 0, max_new: 0, repeat_q16: 0, repeat_window: 0 }, sampling, &prompt)
}

fn start_session_with(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let shape = SessionShape {
        max_seq: u16_at(d, 0)? as usize,
        part_layers: u16_at(d, 2)? as usize,
        max_new: u16_at(d, 4)? as usize,
        repeat_q16: u32_at(d, 22)?,
        repeat_window: u16_at(d, 26)? as usize,
    };
    let sampling = Sampling { temp_q16: u32_at(d, 6)?, min_p_q16: u32_at(d, 10)?, seed: u64_at(d, 14)? };
    let prompt = tokens_of(d.get(28..).ok_or(ProgramError::InvalidInstructionData)?)?;
    begin_session(program_id, accounts, shape, sampling, &prompt)
}

/// StartSession and StartSessionWith: a new session, or a restart by its authority, with every
/// cache part claimed for it.
fn begin_session(program_id: &Pubkey, accounts: &[AccountInfo], shape: SessionShape, sampling: Sampling, prompt: &[u16]) -> ProgramResult {
    let [session, model, authority, kv @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(session, program_id)?;
    if model.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    signer(authority)?;
    let model_data = model.try_borrow_data()?;
    let cfg = final_cfg(&model_data)?;
    let lay = SessionLayout::new(&cfg, shape.max_seq).map_err(|_| LlmError::BadSession)?;
    if shape.part_layers > cfg.n_layers {
        return Err(LlmError::BadSession.into());
    }
    let n_kv = lay.n_kv_parts(&cfg, shape.part_layers);
    if kv.len() < n_kv {
        return Err(LlmError::WrongKvPart.into());
    }
    for (j, a) in kv[..n_kv].iter().enumerate() {
        writable_owned(a, program_id)?;
        if a.key.to_bytes() != kv_part_key(program_id, session.key, j) {
            return Err(LlmError::WrongKvPart.into());
        }
        let mut d = a.try_borrow_mut_data()?;
        if d.len() != KV_PART_HEADER + lay.kv_part(&cfg, shape.part_layers, j).1 {
            return Err(LlmError::BadLength.into());
        }
        // A new account, or already this session's cache part. Never a model or a model's
        // part, even one its creator placed at this address.
        let fresh = d[..KV_PART_HEADER].iter().all(|&b| b == 0);
        let own = d[0..4] == KV_PART_MAGIC && &d[kh::SESSION..kh::SESSION + 32] == session.key.as_ref();
        if !fresh && !own {
            return Err(LlmError::WrongKvPart.into());
        }
        d[..KV_PART_HEADER].fill(0);
        d[0..4].copy_from_slice(&KV_PART_MAGIC);
        wr_u32(&mut d, kh::INDEX, j as u32);
        d[kh::SESSION..kh::SESSION + 32].copy_from_slice(session.key.as_ref());
    }

    let mut data = session.try_borrow_mut_data()?;
    if data.len() != SESSION_PREFIX + lay.head_len(shape.part_layers) {
        return Err(LlmError::BadLength.into());
    }
    let (owner, body) = data.split_at_mut(SESSION_PREFIX);
    // A new account, or a restart by the session's authority. Every account this program
    // writes starts with a nonzero magic (model, part, cache part) or with its session's
    // authority, so an account whose first 32 bytes are zero has never been used, and
    // anything else must be a session that the signer owns.
    if owner.iter().any(|&b| b != 0) {
        if Session::tag(body).is_none() {
            return Err(LlmError::AlreadyInitialized.into());
        }
        if &*owner != authority.key.as_ref() {
            return Err(LlmError::WrongAuthority.into());
        }
    }
    owner.copy_from_slice(authority.key.as_ref());
    let model_key: [u8; 32] = model.key.to_bytes();
    Session::init_with(cfg, body, shape, prompt, sampling, &model_key).map_err(|_| LlmError::BadSession)?;
    Ok(())
}

/// Append and Rewind: `f` on the session's head, for its authority.
fn with_own_session(program_id: &Pubkey, accounts: &[AccountInfo], f: impl FnOnce(&mut Session) -> Result<(), LlmError>) -> ProgramResult {
    let [session, model, authority, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(session, program_id)?;
    if model.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    signer(authority)?;
    let model_data = model.try_borrow_data()?;
    let cfg = final_cfg(&model_data)?;
    let mut data = session.try_borrow_mut_data()?;
    let (owner, body) = data.split_at_mut_checked(SESSION_PREFIX).ok_or(LlmError::BadSession)?;
    if Session::tag(body) != Some(model.key.as_ref()) {
        return Err(LlmError::WrongModel.into());
    }
    if &*owner != authority.key.as_ref() {
        return Err(LlmError::WrongAuthority.into());
    }
    let mut ss = Session::open_parts(cfg, body, Vec::new()).map_err(|_| LlmError::BadSession)?;
    f(&mut ss)?;
    Ok(())
}

fn append(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let max_new = u16_at(d, 0)? as usize;
    let tokens = tokens_of(&d[2..])?;
    with_own_session(program_id, accounts, |ss| ss.append(&tokens, max_new).map_err(|_| LlmError::NotAppendable))
}

fn rewind(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let n = u32_at(d, 0)? as usize;
    with_own_session(program_id, accounts, |ss| ss.rewind(n).map_err(|_| LlmError::NotAppendable))
}

/// The parts a StepInPlace lists (`[n u8][index u8 × n]` at `d`): each is in the transaction
/// without being one of the program's accounts. Its header is read through the rollup and
/// checked the way `borrow_present_parts` checks a part it was handed: the address comes from
/// the model's own part table, and the header has to say it is that part of this model.
#[cfg(all(feature = "sol-infer", target_os = "solana"))]
fn add_parts_in_place(parsed: &mut Model, model: &Pubkey, model_data: &[u8], n: usize, d: &[u8]) -> ProgramResult {
    use neuron_llm_core::layout::RemotePart;
    extern "C" {
        fn sol_infer_account_read(key: *const u8, offset: u64, dst: *mut u8, len: u64) -> u64;
    }
    let listed = *d.first().ok_or(ProgramError::InvalidInstructionData)? as usize;
    let indices = d.get(1..1 + listed).ok_or(ProgramError::InvalidInstructionData)?;
    for &i in indices {
        let i = i as usize;
        if i == 0 || i >= n {
            return Err(LlmError::WrongPart.into());
        }
        let key = table_key(model_data, i);
        let mut header = [0u8; PART_HEADER];
        // SAFETY: `key` is 32 readable bytes and `header` 48 writable ones; the syscall checks
        // both against the VM memory map and copies only from an account this program owns.
        let rc = unsafe { sol_infer_account_read(key.as_ptr(), 0, header.as_mut_ptr(), PART_HEADER as u64) };
        let ok = rc == 0 && header[0..4] == PART_MAGIC && rd_u32(&header, ph::INDEX) as usize == i && &header[ph::MODEL..ph::MODEL + 32] == model.as_ref();
        if !ok {
            return Err(LlmError::WrongPart.into());
        }
        let mut handle = [0u8; 32];
        handle.copy_from_slice(key);
        let part = RemotePart { start: rd_u32(&header, ph::START) as usize, len: rd_u32(&header, ph::LEN) as usize, handle, skip: PART_HEADER };
        parsed.add_remote(part).map_err(|_| LlmError::WrongPart)?;
    }
    Ok(())
}

fn run_steps(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8], in_place: bool) -> ProgramResult {
    let mut probe = CuProbe::new();
    let [session, model, parts @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(session, program_id)?;
    if model.owner != program_id {
        return Err(LlmError::WrongOwner.into());
    }
    let max_units = u16_at(d, 0)? as usize;
    let min_reserve = u32_at(d, 2)? as u64;

    let model_data = model.try_borrow_data()?;
    let (state, blob_len, n) = model_header(&model_data)?;
    if state != STATE_FINAL {
        return Err(LlmError::NotFinal.into());
    }
    // The model's parts and the session's cache parts, told apart by their magic.
    let (mut model_parts, mut kv_parts): (Vec<&AccountInfo>, Vec<&AccountInfo>) = (Vec::new(), Vec::new());
    for a in parts {
        let is_kv = a.try_borrow_data()?.get(0..4) == Some(&KV_PART_MAGIC[..]);
        if is_kv { kv_parts.push(a) } else { model_parts.push(a) }
    }
    let refs = borrow_present_parts(program_id, model.key, &model_data, n, &model_parts)?;
    let mut present: Vec<(usize, &[u8])> = Vec::with_capacity(refs.len() + 1);
    present.push((0, first_part(&model_data, blob_len, n)?));
    for (start, r) in &refs {
        present.push((*start, &r[PART_HEADER..]));
    }
    #[allow(unused_mut)]
    let mut parsed = Model::parse_present(present, blob_len).map_err(|_| LlmError::BadModel)?;
    if in_place {
        // Only the rollup has the syscalls this needs.
        #[cfg(all(feature = "sol-infer", target_os = "solana"))]
        add_parts_in_place(&mut parsed, model.key, &model_data, n, d.get(6..).unwrap_or(&[]))?;
        #[cfg(not(all(feature = "sol-infer", target_os = "solana")))]
        return Err(ProgramError::InvalidInstructionData);
    }
    let mut data = session.try_borrow_mut_data()?;
    let body = data.get_mut(SESSION_PREFIX..).ok_or(LlmError::BadSession)?;
    if Session::tag(body) != Some(model.key.as_ref()) {
        return Err(LlmError::WrongModel.into());
    }
    let mut kv_refs = borrow_kv_parts(program_id, session.key, &kv_parts)?;
    let kv: Vec<(usize, &mut [u8])> = kv_refs.iter_mut().map(|(j, d)| (*j, &mut d[KV_PART_HEADER..])).collect();
    let mut ss = Session::open_parts(parsed.cfg, body, kv).map_err(|_| LlmError::WrongKvPart)?;

    let max_seq = ss.max_seq();
    // On the rollup every layer and the classifier run in syscalls, which keep their own
    // working memory, so the program holds only the residual. (The full scratch of a model of
    // a billion parameters is more than the 256 KB a program's heap can be.)
    #[cfg(all(feature = "sol-infer", target_os = "solana"))]
    let (ni, nb) = (parsed.cfg.dim, 0);
    #[cfg(not(all(feature = "sol-infer", target_os = "solana")))]
    let (ni, nb) = Scratch::sizes(&parsed.cfg, max_seq);
    let (mut i32s, mut i8s) = (vec![0i32; ni], vec![0i8; nb]);
    #[cfg(all(feature = "sol-infer", target_os = "solana"))]
    let mut s = {
        let _ = max_seq;
        Scratch::residual_only(&parsed.cfg, &mut i32s, &mut i8s)
    };
    #[cfg(not(all(feature = "sol-infer", target_os = "solana")))]
    let mut s = Scratch::new(&parsed.cfg, max_seq, &mut i32s, &mut i8s);
    let mut kernel = Kernel;
    probe.mark("tx setup (parse, open, scratch)");

    let mut units = 0;
    let mut tokens = 0;
    // The second Step argument: the minimum compute to keep in reserve (rollup build), or the
    // compute budget for units, 0 for the default (plain-bytecode build).
    #[cfg(feature = "sol-infer")]
    let mut budget = MeteredBudget { min_reserve, max_cost: 0, before: 0 };
    #[cfg(not(feature = "sol-infer"))]
    let mut budget = EstimatedBudget::new(&parsed.cfg, min_reserve);
    while units < max_units {
        let (pos, layer) = (ss.pos(), ss.layer());
        // The first unit always runs: a transaction has to make progress.
        if !budget.fits(pos, layer) && units > 0 {
            break;
        }
        // A unit whose parts this transaction didn't bring waits for the next one.
        if !unit_ready(&parsed, &ss, pos, layer) {
            break;
        }
        match step_probed(&parsed, &mut ss, &mut s, &mut kernel, &mut probe) {
            Step::Done => break,
            Step::Token(t) => {
                let p = ss.pos();
                let prev = ss.token(p - 1);
                let piece = parsed.piece(t);
                let piece = if prev == parsed.cfg.bos && piece.first() == Some(&b' ') { &piece[1..] } else { piece };
                log_bytes(piece);
                tokens += 1;
                probe.mark("token log");
            }
            Step::Layer | Step::Prompt => {}
        }
        units += 1;
        budget.charge(pos, layer);
    }
    probe.mark("loop checks");
    log_summary(units, tokens, ss.pos(), ss.done() as usize);
    probe.mark("summary log");
    probe.report();
    Ok(())
}

/// Moves every lamport to `recipient`, then empties the account and hands it back to the
/// System Program. With no lamports left, the runtime deletes it at the end of the transaction.
fn close_account(account: &AccountInfo, recipient: &AccountInfo) -> ProgramResult {
    if account.key == recipient.key {
        return Err(LlmError::BadRecipient.into());
    }
    if !recipient.is_writable {
        return Err(LlmError::NotWritable.into());
    }
    let lamports = account.lamports();
    let total = recipient.lamports().checked_add(lamports).ok_or(ProgramError::ArithmeticOverflow)?;
    **recipient.try_borrow_mut_lamports()? = total;
    **account.try_borrow_mut_lamports()? = 0;
    account.resize(0)?;
    account.assign(&SYSTEM_PROGRAM);
    Ok(())
}

fn close_model(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [model, authority, recipient, parts @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(model, program_id)?;
    // Loading or sealing only (NotLoading otherwise): a finalized model is locked for good,
    // because sessions and replays depend on it never changing. Every part goes with it.
    let n = {
        let data = model.try_borrow_data()?;
        check_unlocked_authority(&data, authority, true)?;
        let (_, _, n) = model_header(&data)?;
        if parts.len() < n - 1 {
            return Err(LlmError::WrongPart.into());
        }
        for (i, p) in parts[..n - 1].iter().enumerate() {
            writable_owned(p, program_id)?;
            if table_key(&data, i + 1) != p.key.as_ref() {
                return Err(LlmError::WrongPart.into());
            }
        }
        n
    };
    for p in &parts[..n - 1] {
        close_account(p, recipient)?;
    }
    close_account(model, recipient)
}

fn close_session(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [session, authority, recipient, kv @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    writable_owned(session, program_id)?;
    signer(authority)?;
    {
        let data = session.try_borrow_data()?;
        let (owner, body) = data.split_at_checked(SESSION_PREFIX).ok_or(LlmError::BadSession)?;
        // Matching the signer's key rules out model accounts too: a model's first 32 bytes
        // are its magic, state and length, which no key can be ground to match.
        if owner != authority.key.as_ref() {
            return Err(LlmError::WrongAuthority.into());
        }
        if Session::tag(body).is_none() {
            return Err(LlmError::BadSession.into());
        }
    }
    // Its cache parts go with it.
    let refs: Vec<&AccountInfo> = kv.iter().collect();
    drop(borrow_kv_parts(program_id, session.key, &refs)?);
    for a in kv {
        close_account(a, recipient)?;
    }
    close_account(session, recipient)
}
