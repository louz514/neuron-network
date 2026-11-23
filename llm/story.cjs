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

const { spawn, execFileSync } = require("child_process");
const path = require("path");
const readline = require("readline");
const { PublicKey, Keypair, SystemProgram, ComputeBudgetProgram } = require("@solana/web3.js");
const { CLI, REPO, SESSION_PREFIX, sleep } = require("./chain.cjs");

const MODEL_HEADER = 96;
const PART_HEADER = 48;
const KV_PART_HEADER = 48;
const STEP_CU = 1_400_000;
// What a Step may load, kept under the 64 MiB a transaction allows.
const MAX_LOAD = 60 << 20;
// Units per Step, and Steps per block (a block takes 48M compute units: 34 Steps).
const UNITS_PER_TX = 8;
const TXS_PER_BLOCK = 30;
// Session header fields (offsets into the session body, after the 32-byte authority).
const H = { maxSeq: 4, pos: 8, layer: 12, nTokens: 16, nPrompt: 20, done: 24 };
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

/** `neuron-llm chat-info` for the converted model `llm/weights/<name>.nllm`. */
function chatInfo(name, { maxSeq = null, partLayers = 4 } = {}) {
  const blob = path.join(REPO, "llm/weights", `${name}.nllm`);
  const args = ["chat-info", "--hf", name, "--blob", blob, "--part-layers", String(partLayers)];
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
  }
  /** The model parts (1..) a unit reads: layer `layer`, or past the last layer the classifier
   *  when the position's next token is generated; `tok` is the position's token. */
  unitParts(layer, generating, tok) {
    const i = this.info;
    if (layer < i.n_layers) return layer === 0 ? [...i.layer_parts[layer], i.emb_parts[Math.floor(tok / i.emb_cols)]] : i.layer_parts[layer];
    return generating ? i.classifier_parts : [];
  }
}

class StorySession {
  /**
   * Creates a session (its head and cache parts at createWithSeed(session, "kv{j}", program))
   * and starts it with `prompt` (token ids, BOS first); the model then writes up to `maxNew`
   * tokens. `llm` is a chain.cjs Llm (payer, connection, transaction building).
   */
  static async create(llm, model, { prompt, maxNew, sampling }) {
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
    const [sig] = await llm.sendAll([() => [[llm.ix(9, body, keys)]]], "start session", { resendMs: 60_000 });
    s.lastTx = sig;
    return s;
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

  /** Adds `tokens` after a finished turn; the model then writes up to `maxNew` new tokens. */
  async append(tokens, maxNew) {
    const [sig] = await this.llm.sendAll([() => [[this.llm.ix(8, Buffer.concat([u16(maxNew), ...tokens.map(u16)]), this.ownKeys())]]], "append", { resendMs: 30_000 });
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
    return { pos: body.readUInt32LE(H.pos), layer: body.readUInt32LE(H.layer), nPrompt: body.readUInt32LE(H.nPrompt), done: body.readUInt32LE(H.done), tokens };
  }

  /**
   * The Steps that take `st` as far as one block can: each brings the parts its units read
   * (at most 60 MB), and the block ends after a unit that picks a token (the next position's
   * embedding depends on it). Returns each Step's account list.
   */
  plan(st) {
    const m = this.model;
    const { n_layers: nLayers, part_layers: pl, kv_parts: kvLens } = m.info;
    let { pos, layer } = st;
    const headBytes = SESSION_PREFIX + m.info.head_len + m.partBytes[0];
    const txs = [];
    while (txs.length < TXS_PER_BLOCK) {
      const parts = new Set();
      const kv = new Set();
      let bytes = headBytes;
      let units = 0;
      let picks = false;
      while (units < UNITS_PER_TX) {
        const generating = layer >= nLayers && pos + 1 >= st.nPrompt;
        const needParts = m.unitParts(layer, generating, st.tokens[pos]).filter((i) => !parts.has(i));
        const needKv = layer < nLayers && !kv.has(Math.floor(layer / pl)) ? [Math.floor(layer / pl)] : [];
        const more = needParts.reduce((a, i) => a + m.partBytes[i], 0) + needKv.reduce((a, j) => a + KV_PART_HEADER + kvLens[j], 0);
        if (bytes + more > MAX_LOAD) break;
        needParts.forEach((i) => parts.add(i));
        needKv.forEach((j) => kv.add(j));
        bytes += more;
        units += 1;
        if (layer < nLayers) layer += 1;
        else if (pos + 1 < st.nPrompt) {
          pos += 1;
          layer = 0;
        } else {
          picks = true;
          break;
        }
      }
      if (!units) throw new Error("a unit doesn't fit in one transaction");
      txs.push({ parts: [...parts], kv: [...kv] });
      if (picks) break;
    }
    return txs;
  }

  stepTx(t, blockhash) {
    const keys = [
      { pubkey: this.session, isSigner: false, isWritable: true },
      { pubkey: this.model.address, isSigner: false, isWritable: false },
      ...t.parts.map((i) => ({ pubkey: this.model.parts[i - 1], isSigner: false, isWritable: false })),
      ...t.kv.map((j) => ({ pubkey: this.kv[j], isSigner: false, isWritable: true })),
    ];
    this.nonce += 1;
    const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: STEP_CU }), ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }), this.llm.ix(4, Buffer.concat([u16(0xffff), u32(0), u32(this.nonce)]), keys)];
    return this.llm.build(ixs, [], blockhash);
  }

  /**
   * Runs Steps until the turn is over (the model ended it, or it reached its limit), sending
   * one block's worth at a time. `onTokens(tokens)` hears each new token as it lands. Returns
   * the turn's tokens, how many Steps were sent and the blocks they landed in.
   */
  async run({ onTokens, timeoutMs = 900_000 } = {}) {
    const conn = this.llm.connection;
    const t0 = Date.now();
    let st = await this.read();
    const from = st.nPrompt;
    let seen = st.tokens.length;
    let sent = 0;
    const startSlot = await conn.getSlot("processed");
    let stalled = 0;
    while (st.done === DONE.running) {
      if (Date.now() - t0 > timeoutMs) throw new Error("story: the turn timed out");
      const { blockhash } = await conn.getLatestBlockhash("processed");
      const txs = this.plan(st);
      // In order (each continues where the one before stopped), then wait for the last to land
      // before planning again from wherever the chain got to.
      let last = null;
      for (const t of txs) last = await conn.sendRawTransaction(this.stepTx(t, blockhash).serialize(), { skipPreflight: true, maxRetries: 0 }).catch(() => last);
      sent += txs.length;
      for (let i = 0; last && i < 500; i++) {
        const { value } = await conn.getSignatureStatuses([last]);
        if (value[0]) break;
        await sleep(10);
      }
      const before = st;
      st = await this.read();
      if (st.tokens.length > seen) {
        if (onTokens) onTokens(st.tokens.slice(seen));
        seen = st.tokens.length;
      }
      stalled = st.pos === before.pos && st.layer === before.layer && st.done === before.done ? stalled + 1 : 0;
      if (stalled > 20) throw new Error("story: Steps are landing without progress");
    }
    const endSlot = await conn.getSlot("processed");
    return { tokens: st.tokens.slice(from), nTokens: st.tokens.length, done: st.done, sent, slots: [startSlot, endSlot], ms: Date.now() - t0 };
  }

  /** Text of `tokens`. */
  text(tokens) {
    return Buffer.concat(tokens.map((t) => this.model.vocab[t])).toString("utf8");
  }
}

module.exports = { chatInfo, Encoder, ChatModel, StorySession, DONE };
