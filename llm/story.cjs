// A story session for a chat model on the Neuron rollup: one session that grows turn by turn.
//
//   chatInfo(name)            what `neuron-llm chat-info` says about a converted model
//   Encoder                   the model's tokenizer (`neuron-llm encode`, a child process)
//   ChatModel.at(info, ...)   a model placed at genesis: its part accounts and which parts each
//                             unit of work reads
//   StorySession              start, append a turn, rewind, run Steps until the turn is over
//
// The model is too big for one transaction (a transaction loads at most 64 MiB of accounts),
// so every Step brings only the parts its next units read: a few layers and the RoPE table, the
// classifier block that embeds the token, or the whole classifier to pick the next token. The
// session keeps its key/value cache in parts too, a few layers each, so it can hold 2,048
// positions. The program checks that each Step brought what it needs and stops where it
// didn't, so a plan that runs ahead of the chain only wastes a transaction.
//
// A model with a layer too big for one account (over 10 MiB) needs a chain with big models.
// There a Step is a StepInPlace: the layer's account is in the transaction but isn't handed to
// the program, which names it and has the chain read the weights where they are. Such a Step
// may use 3,000,000 compute units and load 256 MiB, and says how many units it runs.
//
// Steps go out without waiting for each other: a window of them is always in flight, planned
// from where the ones before will leave the session. A position's first layer reads its
// token's embedding, which for a token still being picked isn't known yet; the embedding is
// the classifier, so that Step brings all of it and works whatever the token turns out to be.

const { spawn, execFileSync } = require("child_process");
const readline = require("readline");
const { PublicKey, Keypair, SystemProgram, ComputeBudgetProgram } = require("@solana/web3.js");
const { CLI, SESSION_PREFIX, sleep } = require("./chain.cjs");

const MODEL_HEADER = 96;
const PART_HEADER = 48;
const KV_PART_HEADER = 48;
const STEP_CU = 1_400_000;
// What a Step may load, kept under the 64 MiB a transaction allows (the program and the fee
// payer take the rest). A first layer with the whole classifier is 61.3 MiB for SmolLM2-360M.
const MAX_LOAD = 63 << 20;
const UNITS_PER_TX = 8;
// On a chain with big models (neuron_sequencer::rollup): what a Step may ask for and load.
const BIG_STEP_CU = 3_000_000;
const BIG_MAX_LOAD = 250 << 20;
// Compute a big model's Step keeps back for everything the chain doesn't charge as a layer or
// the classifier (reading the accounts, the session's bookkeeping, the embedding, logs).
// Measured for SmolLM2-1.7B: 97,000 in a Step of two layers, 113,000 when the first of them is
// a position's first layer with every embedding block, 45,000 in a classifier's Step.
const BIG_STEP_SPARE = 150_000;
// Steps in flight: two blocks' worth (a block takes 48M compute units: 34 Steps), so a full
// block is always queued while one runs. A turn that ends early leaves the rest to land and
// do nothing, which costs well under a millisecond each.
const WINDOW = 68;
const BLOCK_CU = 48_000_000;
// How often a running turn reads the session.
const POLL_MS = 10;
// Session header fields (offsets into the session body, after the 32-byte authority).
const H = { maxSeq: 4, pos: 8, layer: 12, nTokens: 16, nPrompt: 20, done: 24, stopAt: 36 };
const DONE = { running: 0, ended: 1, full: 2, limit: 3 };

const u16 = (v) => Buffer.from(Uint16Array.of(v).buffer);
const u32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0);
  return b;
};
const u64 = (v) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v));
  return b;
};

/** `neuron-llm chat-info` for the converted model `<name>.nllm` beside the CLI's weights (it
 *  reports the path, which the node's genesis then reads). */
function chatInfo(name, { maxSeq = null, partLayers = 4 } = {}) {
  const args = ["chat-info", "--hf", name, "--part-layers", String(partLayers)];
  if (maxSeq) args.push("--max-seq", String(maxSeq));
  try {
    return JSON.parse(execFileSync(CLI, args, { maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "pipe"] }).toString());
  } catch (e) {
    throw new Error(`${name}: ${String(e.stderr || e.message).trim().split("\n").pop()} (convert it first: neuron-llm convert --hf ${name} --ctx 2048)`);
  }
}

/** The model's own tokenizer, exactly as the converter's: `neuron-llm encode` in a child process. */
class Encoder {
  constructor(name) {
    this.proc = spawn(CLI, ["encode", "--hf", name], { stdio: ["pipe", "pipe", "inherit"] });
    this.waiting = [];
    readline.createInterface({ input: this.proc.stdout }).on("line", (line) => {
      const w = this.waiting.shift();
      if (w) w.resolve(JSON.parse(line));
    });
    this.proc.on("exit", (code) => {
      for (const w of this.waiting.splice(0)) w.reject(new Error(`the tokenizer exited (${code})`));
    });
  }
  /** Token ids of `text` (no BOS). */
  encode(text) {
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.proc.stdin.write(JSON.stringify(text) + "\n");
    });
  }
  close() {
    this.proc.stdin.end();
  }
}

class ChatModel {
  /** The model at `address` on `program`, placed at genesis: part i is at
   *  createWithSeed(address, "part{i}", program) (neuron_sequencer::models). */
  static async at(info, program, address) {
    const parts = [];
    for (let i = 1; i < info.parts.length; i++) parts.push(await PublicKey.createWithSeed(address, `part${i}`, program));
    return new ChatModel(info, program, address, parts);
  }
  constructor(info, program, address, parts) {
    this.info = info;
    this.program = program;
    this.address = address;
    this.parts = parts; // parts 1..
    this.vocab = info.vocab.map((b) => Buffer.from(b));
    // Bytes each account adds to a transaction's load.
    this.partBytes = info.parts.map((len, i) => (i === 0 ? MODEL_HEADER + 32 * (info.parts.length - 1) + len : PART_HEADER + len));
    // A model with a unit too big for an ordinary account: its Steps are StepInPlace, on a
    // chain with big models. `inPlace` are the parts no program can be handed.
    this.big = !!info.big_models;
    this.inPlace = new Set(info.in_place_parts || []);
    this.stepCu = this.big ? BIG_STEP_CU : STEP_CU;
    this.maxLoad = this.big ? BIG_MAX_LOAD : MAX_LOAD;
    // Steps in flight: two blocks' worth.
    this.window = this.big ? 2 * Math.floor(BLOCK_CU / BIG_STEP_CU) : WINDOW;
  }
  /** What the chain charges for layer `layer` at position `pos`, or past the last layer for
   *  the classifier (`layer_cost`, `classify_cost` and `repeat_cost` in
   *  rollup/sequencer/src/infer.rs; the repetition penalty is counted over its longest window,
   *  256 tokens). */
  unitCu(pos, layer, generating) {
    const { dim, hidden, n_heads: heads, n_kv_heads: kvHeads, n_layers: nLayers } = this.info;
    const head = dim / heads;
    const vocab = this.vocab.length;
    if (layer < nLayers) {
      const macs = dim * (2 * dim + 2 * kvHeads * head) + 3 * dim * hidden + heads * (pos + 1) * (2 * head + 16) + (dim + hidden) * 64;
      return 100 + Math.ceil(macs / 64);
    }
    if (!generating) return 0;
    return 100 + Math.ceil((dim * vocab + vocab * 16) / 64) + Math.ceil((256 * 256 + vocab) / 64);
  }
  /** The model parts (1..) a unit reads: layer `layer`, or past the last layer the classifier
   *  when the position's next token is generated; `tok` is the position's token, null when
   *  it isn't picked yet (the first layer then brings every block it could be in). */
  unitParts(layer, generating, tok) {
    const i = this.info;
    if (layer >= i.n_layers) return generating ? i.classifier_parts : [];
    if (layer > 0) return i.layer_parts[layer];
    return [...i.layer_parts[0], ...(tok == null ? i.emb_parts : [i.emb_parts[Math.floor(tok / i.emb_cols)]])];
  }
}

class StorySession {
  /**
   * Creates a session (its head and cache parts at createWithSeed(session, "kv{j}", program))
   * and starts it with `prompt` (token ids, BOS first); the model then writes up to `maxNew`
   * tokens. `llm` is a chain.cjs Llm (payer, connection, transaction building). `cosigners`
   * (Keypairs) sign the transaction that carries the prompt as well: see `append`.
   */
  static async create(llm, model, { prompt, maxNew, sampling, cosigners = [] }) {
    const info = model.info;
    const kp = Keypair.generate();
    const program = model.program;
    const kv = [];
    for (let j = 0; j < info.kv_parts.length; j++) kv.push(await PublicKey.createWithSeed(kp.publicKey, `kv${j}`, program));
    const s = new StorySession(llm, model, kp.publicKey, kv);
    const conn = llm.connection;
    const payer = llm.payer.publicKey;
    const headSpace = SESSION_PREFIX + info.head_len;
    const create = SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: kp.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(headSpace), space: headSpace, programId: program });
    await llm.sendAll([() => [[create], [kp]]], "create session", { resendMs: 60_000 });
    // A transaction may allocate at most 20 MiB of new accounts: two cache parts at a time.
    for (let j = 0; j < kv.length; j += 2) {
      const ixs = [];
      for (const k of [j, j + 1].filter((k) => k < kv.length)) {
        const space = KV_PART_HEADER + info.kv_parts[k];
        ixs.push(SystemProgram.createAccountWithSeed({ fromPubkey: payer, newAccountPubkey: kv[k], basePubkey: kp.publicKey, seed: `kv${k}`, lamports: await conn.getMinimumBalanceForRentExemption(space), space, programId: program }));
      }
      await llm.sendAll([() => [ixs, [kp]]], "create cache parts", { resendMs: 60_000 });
    }
    const temp = Math.round((sampling.temp ?? 1) * 65536);
    const minP = Math.round((sampling.minP ?? 0.1) * 65536);
    // The repetition penalty (1.0 or less: none) and how many recent positions it covers.
    const repeat = sampling.repeat > 1 ? Math.round(sampling.repeat * 65536) : 0;
    const body = Buffer.concat([u16(info.max_seq), u16(info.part_layers), u16(maxNew), u32(temp), u32(minP), u64(sampling.seed ?? 1), u32(repeat), u16(sampling.repeatWindow ?? 64), ...prompt.map(u16)]);
    const keys = [...s.ownKeys(), ...kv.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }))];
    const [sig] = await llm.sendAll([() => [[llm.ix(9, body, keys)], cosigners]], "start session", { resendMs: 60_000 });
    s.lastTx = sig;
    return s;
  }

  /** The session already at `session` (its cache parts follow from its address). */
  static async attach(llm, model, session) {
    const kv = [];
    for (let j = 0; j < model.info.kv_parts.length; j++) kv.push(await PublicKey.createWithSeed(session, `kv${j}`, model.program));
    return new StorySession(llm, model, session, kv);
  }

  constructor(llm, model, session, kv) {
    this.llm = llm;
    this.model = model;
    this.session = session;
    this.kv = kv;
    this.nonce = Math.floor(Math.random() * 1e9);
  }

  ownKeys() {
    return [
      { pubkey: this.session, isSigner: false, isWritable: true },
      { pubkey: this.model.address, isSigner: false, isWritable: false },
      { pubkey: this.llm.payer.publicKey, isSigner: true, isWritable: false },
    ];
  }

  /**
   * Adds `tokens` after a finished turn; the model then writes up to `maxNew` new tokens.
   * `cosigners` (Keypairs) sign the transaction too. The program doesn't ask for them: it is
   * how whoever speaks this turn puts their own signature on it (with a post-quantum key if
   * the Llm knows one for them).
   */
  async append(tokens, maxNew, cosigners = []) {
    const [sig] = await this.llm.sendAll([() => [[this.llm.ix(8, Buffer.concat([u16(maxNew), ...tokens.map(u16)]), this.ownKeys())], cosigners]], "append", { resendMs: 30_000 });
    this.lastTx = sig;
    return sig;
  }

  /** Takes a finished turn back to the session's first `n` tokens (their cache stays). */
  async rewind(n) {
    const [sig] = await this.llm.sendAll([() => [[this.llm.ix(10, u32(n), this.ownKeys())]]], "rewind", { resendMs: 30_000 });
    return sig;
  }

  /** Closes the session and its cache parts; the deposits go back to the payer. */
  async close() {
    const keys = [
      { pubkey: this.session, isSigner: false, isWritable: true },
      { pubkey: this.llm.payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: this.llm.payer.publicKey, isSigner: false, isWritable: true },
      ...this.kv.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    ];
    await this.llm.sendAll([() => [[this.llm.ix(6, Buffer.alloc(0), keys)]]], "close session", { resendMs: 30_000 });
  }

  /** The session's state; `tokens` holds every token so far. */
  async read(commitment = "processed") {
    const a = await this.llm.connection.getAccountInfo(this.session, commitment);
    const body = a.data.subarray(SESSION_PREFIX);
    const n = body.readUInt32LE(H.nTokens);
    const off = this.model.info.tokens_offset;
    const tokens = new Array(n);
    for (let i = 0; i < n; i++) tokens[i] = body.readUInt16LE(off + 2 * i);
    return {
      pos: body.readUInt32LE(H.pos),
      layer: body.readUInt32LE(H.layer),
      nPrompt: body.readUInt32LE(H.nPrompt),
      done: body.readUInt32LE(H.done),
      maxSeq: body.readUInt32LE(H.maxSeq),
      stopAt: body.readUInt32LE(H.stopAt),
      tokens,
    };
  }

  /**
   * The next Step from `at` ({ pos, layer }: where the Steps sent so far leave the session),
   * moving `at` past its units. It brings the parts its units read (at most the model's
   * `maxLoad` bytes in all) and ends after a unit that picks a token. `at.end` is set when the
   * session will be done after it: its token limit, or a full context (an end token can't be
   * foreseen). `st` is the session as last read: its prompt, and the tokens picked so far.
   *
   * A big model's Step is bounded by compute before bytes (one of its layers is over a
   * million units), so its plan counts that too, the way the program will: a unit after the
   * first runs only with a quarter more compute left than the dearest unit so far took. The
   * plan keeps to what surely fits and the Step says how many units it runs, so the chain
   * does exactly what was planned.
   */
  planStep(at, st) {
    const m = this.model;
    const { n_layers: nLayers, part_layers: pl, kv_parts: kvLens } = m.info;
    const parts = new Set();
    const kv = new Set();
    let bytes = SESSION_PREFIX + m.info.head_len + m.partBytes[0];
    let units = 0;
    let cuLeft = m.stepCu - BIG_STEP_SPARE;
    let dearest = 0;
    while (units < UNITS_PER_TX) {
      const { pos, layer } = at;
      const generating = layer >= nLayers && pos + 1 >= st.nPrompt;
      const tok = pos < st.tokens.length ? st.tokens[pos] : null;
      const needParts = m.unitParts(layer, generating, tok).filter((i) => !parts.has(i));
      const needKv = layer < nLayers && !kv.has(Math.floor(layer / pl)) ? [Math.floor(layer / pl)] : [];
      const more = needParts.reduce((a, i) => a + m.partBytes[i], 0) + needKv.reduce((a, j) => a + KV_PART_HEADER + kvLens[j], 0);
      if (bytes + more > m.maxLoad) break;
      if (m.big) {
        const cu = m.unitCu(pos, layer, generating);
        if (units && cuLeft < Math.max(cu, dearest + Math.ceil(dearest / 4))) break;
        cuLeft -= cu;
        dearest = Math.max(dearest, cu);
      }
      needParts.forEach((i) => parts.add(i));
      needKv.forEach((j) => kv.add(j));
      bytes += more;
      units += 1;
      if (layer < nLayers) {
        at.layer += 1;
        continue;
      }
      at.pos += 1;
      at.layer = 0;
      if (generating) {
        // The program stops a Step after a pick when the next unit might not fit its compute.
        if (pos + 1 >= st.maxSeq || (st.stopAt && pos + 2 >= st.stopAt)) at.end = true;
        break;
      }
    }
    if (!units) throw new Error("a unit doesn't fit in one transaction");
    return { parts: [...parts], kv: [...kv], units };
  }

  stepTx(t, blockhash) {
    const m = this.model;
    const readOnly = (i) => ({ pubkey: m.parts[i - 1], isSigner: false, isWritable: false });
    const keys = [
      { pubkey: this.session, isSigner: false, isWritable: true },
      { pubkey: m.address, isSigner: false, isWritable: false },
      ...t.parts.filter((i) => !m.inPlace.has(i)).map(readOnly),
      ...t.kv.map((j) => ({ pubkey: this.kv[j], isSigner: false, isWritable: true })),
    ];
    this.nonce += 1;
    const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: m.stepCu });
    const heap = ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 });
    if (!m.big) return this.llm.build([limit, heap, this.llm.ix(4, Buffer.concat([u16(0xffff), u32(0), u32(this.nonce)]), keys)], [], blockhash, this.llm.stepPayer);
    // StepInPlace. The parts read in place have to be among the transaction's accounts without
    // being the program's: an account over 10 MiB can't be handed to a program at all. An
    // instruction has to name them for them to be in the transaction, and the compute-budget
    // one can: the chain reads its numbers and never runs it with accounts.
    const inPlace = t.parts.filter((i) => m.inPlace.has(i));
    limit.keys.push(...inPlace.map(readOnly));
    const body = Buffer.concat([u16(t.units), u32(0), Buffer.from([inPlace.length, ...inPlace]), u32(this.nonce)]);
    return this.llm.build([limit, heap, this.llm.ix(11, body, keys)], [], blockhash, this.llm.stepPayer);
  }

  /** Sends `txs` in one JSON-RPC batch, in order (the node queues them as they come, and takes
   *  new transactions only between blocks). Returns the signature of the last one it took. */
  async sendBatch(txs) {
    const body = txs.map((tx, id) => ({ jsonrpc: "2.0", id, method: "sendTransaction", params: [tx.serialize().toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 0 }] }));
    const res = await fetch(this.llm.connection.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = await res.json();
    if (!Array.isArray(out)) throw new Error(`story: sending Steps: ${JSON.stringify(out).slice(0, 200)}`);
    const taken = out.filter((r) => typeof r.result === "string").sort((a, b) => a.id - b.id);
    return { last: taken.length ? taken[taken.length - 1].result : null, all: taken.length === txs.length };
  }

  /**
   * Runs Steps until the turn is over (the model ended it, or it reached its limit), keeping
   * a window of them in flight. `onTokens(tokens)` hears each new token as it lands, and
   * `onProgress({ sent, writing })` hears how many Steps have gone out and whether the model has
   * moved on from reading the prompt to writing, each time the session is read. Returns the
   * turn's tokens, how many Steps were sent, how often the plan had to start again from the
   * chain (a Step did less than planned, or wasn't taken), and the blocks they landed in.
   */
  async run({ onTokens, onProgress, timeoutMs = 900_000 } = {}) {
    const conn = this.llm.connection;
    const t0 = Date.now();
    let st = await this.read();
    const from = st.nPrompt;
    let seen = st.tokens.length;
    let sent = 0;
    let replans = 0;
    const startSlot = await conn.getSlot("processed");
    // Where the Steps sent so far leave the session, and where each one in flight ends.
    let at = { pos: st.pos, layer: st.layer, end: false };
    const flight = [];
    let last = null;
    let blockhash = null;
    let blockhashAt = 0;
    const before = (a, b) => a.pos < b.pos || (a.pos === b.pos && a.layer < b.layer);
    // Reads the session, reports new tokens, and drops the Steps it got past.
    const refresh = async () => {
      st = await this.read();
      if (st.tokens.length > seen) {
        if (onTokens) onTokens(st.tokens.slice(seen));
        seen = st.tokens.length;
      }
      while (flight.length && !before(st, flight[0])) flight.shift();
      if (onProgress) onProgress({ sent, writing: st.pos + 1 >= st.nPrompt });
    };
    // Plan again from where the chain is.
    const replan = () => {
      replans += 1;
      if (replans > 100) throw new Error("story: Steps keep landing without the progress planned");
      at = { pos: st.pos, layer: st.layer, end: false };
      flight.length = 0;
    };
    while (st.done === DONE.running) {
      if (Date.now() - t0 > timeoutMs) throw new Error("story: the turn timed out");
      if (flight.length < this.model.window && !at.end) {
        if (Date.now() - blockhashAt > 1000) {
          ({ blockhash } = await conn.getLatestBlockhash("processed"));
          blockhashAt = Date.now();
        }
        const txs = [];
        while (flight.length < this.model.window && !at.end) {
          txs.push(this.stepTx(this.planStep(at, st), blockhash));
          flight.push({ pos: at.pos, layer: at.layer });
        }
        const r = await this.sendBatch(txs).catch(() => ({ last: null }));
        if (r.last) last = r.last;
        sent += txs.length;
      }
      await sleep(POLL_MS);
      const prev = st;
      await refresh();
      if (st.done !== DONE.running) break;
      if (!flight.length) {
        // Everything sent has landed, but the turn isn't over: the plan ended too soon.
        if (at.end) replan();
        continue;
      }
      if (st.pos !== prev.pos || st.layer !== prev.layer) continue;
      // Not moving. Once the newest Step has landed (read again: a block may have just
      // landed), anything still short of the plan means the chain stopped following it: a
      // Step did less than planned, or one wasn't taken.
      if (last && !(await conn.getSignatureStatuses([last])).value[0]) continue;
      await refresh();
      if (st.done !== DONE.running) break;
      if (flight.length) replan();
    }
    const endSlot = await conn.getSlot("processed");
    return { tokens: st.tokens.slice(from), nTokens: st.tokens.length, done: st.done, sent, replans, slots: [startSlot, endSlot], ms: Date.now() - t0 };
  }

  /** Text of `tokens`. */
  text(tokens) {
    return Buffer.concat(tokens.map((t) => this.model.vocab[t])).toString("utf8");
  }
}

module.exports = { chatInfo, Encoder, ChatModel, StorySession, DONE };
