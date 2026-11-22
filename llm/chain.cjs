// Neuron LLM client library: drive the neuron_llm program from Node.js.
//
//   loadInfo(maxSeq)            converted model + layout + vocabulary (from the neuron-llm CLI)
//   Tokenizer                   llama2.c's BPE encoder, and llama2.c-style decoding
//   startLocalNode(opts)        a throwaway neuron-node with the program at genesis
//   Llm                         upload/finalize a model, start sessions, send Step batches, read state
//
// Works against the local rollup (sol_infer build) and Solana (bytecode build) alike:
// the program's instructions and accounts are the same.

const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const path = require("path");
const web3 = require("@solana/web3.js");
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram, LAMPORTS_PER_SOL } = web3;

const REPO = path.resolve(__dirname, "..");
const ROLLUP = path.join(REPO, "rollup");
const CLI = path.join(REPO, "llm/target/release/neuron-llm");
const NODE_BIN = process.env.NEURON_NODE_BIN || path.join(ROLLUP, "target/release/neuron-node");

const MODEL_HEADER = 96;
const SESSION_PREFIX = 32;
const CHUNK = 960; // keeps every upload transaction under Solana's 1,232-byte packet limit
const STEP_CU = 1_400_000;
// Session header fields (offsets into the session body, after the 32-byte authority).
const H = { pos: 8, layer: 12, nTokens: 16, nPrompt: 20, done: 24 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v);
  return b;
};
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

function loadInfo(maxSeq = 256) {
  if (!fs.existsSync(CLI)) throw new Error(`${CLI} not found: cargo build --release --manifest-path llm/Cargo.toml`);
  return JSON.parse(execFileSync(CLI, ["client-info", "--steps", String(maxSeq), "--prompt", ""], { maxBuffer: 64 << 20 }).toString());
}

/** llama2.c's tokenizer: BPE over UTF-8 code points with byte fallback (run.c `encode`). */
class Tokenizer {
  constructor(info) {
    this.bos = info.bos;
    this.vocab = info.vocab.map((b) => Buffer.from(b)); // decoded bytes, for output
    this.pieces = info.tok_pieces.map((b) => Buffer.from(b)); // raw pieces, for lookup
    this.scores = info.tok_scores;
    this.index = new Map(this.pieces.map((p, i) => [p.toString("latin1"), i]));
  }
  lookup(buf) {
    const id = this.index.get(buf.toString("latin1"));
    return id === undefined ? -1 : id;
  }
  encode(text, bos = true) {
    const tokens = bos ? [this.bos] : [];
    if (text.length) tokens.push(this.lookup(Buffer.from(" ")));
    for (const ch of text) {
      const bytes = Buffer.from(ch, "utf8");
      const id = this.lookup(bytes);
      if (id >= 0) tokens.push(id);
      else for (const b of bytes) tokens.push(b + 3);
    }
    for (;;) {
      let best = -Infinity;
      let bestId = -1;
      let bestAt = -1;
      for (let i = 0; i + 1 < tokens.length; i++) {
        const id = this.lookup(Buffer.concat([this.pieces[tokens[i]], this.pieces[tokens[i + 1]]]));
        if (id >= 0 && this.scores[id] > best) {
          best = this.scores[id];
          bestId = id;
          bestAt = i;
        }
      }
      if (bestAt < 0) break;
      tokens.splice(bestAt, 2, bestId);
    }
    return tokens;
  }
  /** The bytes of `tok` following `prev` (a leading space is dropped right after BOS). */
  piece(prev, tok) {
    const b = this.vocab[tok];
    return prev === this.bos && b[0] === 0x20 ? b.subarray(1) : b;
  }
  /** Text of a token sequence (each token decoded after its predecessor). */
  decode(tokens, prev = this.bos) {
    const parts = [];
    for (const t of tokens) {
      parts.push(this.piece(prev, t));
      prev = t;
    }
    return Buffer.concat(parts).toString("utf8");
  }
}

async function freePortPair() {
  const listen = (port) =>
    new Promise((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(null));
      s.listen(port, "127.0.0.1", () => resolve(s));
    });
  for (let i = 0; i < 50; i++) {
    const a = await listen(0);
    const port = a.address().port;
    const b = await listen(port + 1);
    a.close();
    if (b) {
      b.close();
      return port;
    }
  }
  throw new Error("no free port pair");
}

function writeKeypair(file, kp) {
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return file;
}

/** A throwaway neuron-node in `work` with `programSo` at genesis and a funded payer. */
let signalsHooked = false;

async function startLocalNode({ work, programSo, blockTimeMs = 400, rpcPort = null, corsOrigins = [], txHistorySlots = null }) {
  for (const [f, how] of [
    [NODE_BIN, "cargo build --release --manifest-path rollup/Cargo.toml -p neuron-node"],
    [programSo, "npm run llm:build-programs"],
  ]) {
    if (!fs.existsSync(f)) throw new Error(`${f} not found: ${how}`);
  }
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const payer = Keypair.generate();
  const faucet = Keypair.generate();
  const program = Keypair.generate().publicKey;
  const port = rpcPort || (await freePortPair());
  const config = {
    data_dir: path.join(work, "data"),
    rpc_addr: `127.0.0.1:${port}`,
    block_time_ms: blockTimeMs,
    rpc_cors_origins: corsOrigins,
    // Long-running drivers keep only recent transactions in memory (the block log keeps all).
    ...(txHistorySlots ? { tx_history_slots: txHistorySlots } : {}),
    genesis: {
      accounts: [
        { keypair: writeKeypair(path.join(work, "payer.json"), payer), lamports: 100_000 * LAMPORTS_PER_SOL },
        { keypair: writeKeypair(path.join(work, "faucet.json"), faucet), lamports: 1000 * LAMPORTS_PER_SOL },
      ],
      programs: [{ program_id: program.toBase58(), path: programSo }],
      faucet_keypair: path.join(work, "faucet.json"),
    },
  };
  const configPath = path.join(work, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const log = fs.openSync(path.join(work, "node.log"), "w");
  const node = spawn(NODE_BIN, ["--config", configPath, "--no-settlement"], { stdio: ["ignore", log, log], env: { ...process.env, RUST_LOG: "info" } });
  let exited = false;
  let markExited;
  const done = new Promise((resolve) => (markExited = resolve));
  const stop = () => {
    if (!exited) node.kill("SIGINT");
  };
  node.on("exit", () => {
    exited = true;
    process.removeListener("exit", stop);
    markExited();
  });
  process.on("exit", stop);
  // Ctrl-C or a kill stops the node too (exit handlers only run on a normal exit). Hooked
  // once per process, so drivers that restart their node don't pile up listeners.
  if (!signalsHooked) {
    signalsHooked = true;
    process.once("SIGINT", () => process.exit(130));
    process.once("SIGTERM", () => process.exit(143));
  }
  const url = `http://127.0.0.1:${port}`;
  const connection = new Connection(url, "confirmed");
  for (let i = 0; ; i++) {
    if (exited) throw new Error(`neuron-node exited; see ${path.join(work, "node.log")}`);
    try {
      if ((await connection.getSlot()) >= 1) break;
    } catch (_) {}
    if (i > 150) throw new Error("neuron-node did not start");
    await sleep(100);
  }
  // `done` resolves once the node process has exited (after `stop()`, or a crash).
  return { url, connection, payer, program, stop, done, isRunning: () => !exited };
}

class Llm {
  /**
   * @param connection web3 Connection
   * @param payer Keypair paying fees and rent (and the session/model authority)
   * @param program PublicKey of the neuron_llm program
   * @param opts.concurrency parallel sends (public RPCs rate-limit; the local node doesn't)
   */
  constructor(connection, payer, program, info, opts = {}) {
    this.connection = connection;
    this.payer = payer;
    this.program = new PublicKey(program);
    this.info = info;
    this.concurrency = opts.concurrency || 64;
    // Public RPCs rate-limit (HTTP 429): cap sends per second and poll statuses gently.
    this.sendsPerSecond = opts.sendsPerSecond || 0;
    this.pollMs = opts.pollMs || 500;
    this.priorityMicroLamports = opts.priorityMicroLamports || 0;
    this.nonce = Math.floor(Math.random() * 1e9);
  }

  ix(tag, body, keys) {
    return new TransactionInstruction({ programId: this.program, keys, data: Buffer.concat([Buffer.from([tag]), body]) });
  }

  build(ixs, signers, blockhash) {
    const tx = new Transaction({ feePayer: this.payer.publicKey, recentBlockhash: blockhash });
    if (this.priorityMicroLamports) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.priorityMicroLamports }));
    tx.add(...ixs);
    tx.sign(this.payer, ...signers);
    return tx;
  }

  /**
   * Sends every transaction (each a function of a blockhash returning [ixs, signers]) and
   * waits until all land. Re-signs with a fresh blockhash and resends anything still missing
   * after `resendMs`, so it survives dropped transactions on public RPCs. Only use for
   * idempotent transactions (model writes are: same bytes at the same offset).
   */
  async sendAll(builders, what, { resendMs = 20_000, timeoutMs = 600_000, onProgress } = {}) {
    const done = new Set();
    const deadline = Date.now() + timeoutMs;
    let sigs = new Map(); // index -> signature
    while (done.size < builders.length) {
      if (Date.now() > deadline) throw new Error(`${what}: ${builders.length - done.size} transactions did not land`);
      const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
      const todo = builders.map((_, i) => i).filter((i) => !done.has(i));
      sigs = new Map();
      for (let i = 0; i < todo.length; i += this.concurrency) {
        const batchStart = Date.now();
        await Promise.all(
          todo.slice(i, i + this.concurrency).map(async (k) => {
            const [ixs, signers] = builders[k](blockhash);
            const tx = this.build(ixs, signers || [], blockhash);
            try {
              sigs.set(k, await this.connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 2 }));
            } catch (e) {
              // Rate limits and transient errors: it's retried on the next round.
            }
          })
        );
        if (this.sendsPerSecond) {
          const want = (Math.min(this.concurrency, todo.length - i) / this.sendsPerSecond) * 1000;
          const wait = want - (Date.now() - batchStart);
          if (wait > 0) await sleep(wait);
        } else if (this.concurrency < 64) await sleep(250);
      }
      const until = Date.now() + resendMs;
      while (Date.now() < until && done.size < builders.length) {
        const entries = [...sigs].filter(([k]) => !done.has(k));
        for (let i = 0; i < entries.length; i += 200) {
          const chunk = entries.slice(i, i + 200);
          let value = [];
          try {
            // searchTransactionHistory: with slow sends, a signature can age out of the
            // recent-status cache (about a minute) before it is polled.
            ({ value } = await this.connection.getSignatureStatuses(chunk.map(([, s]) => s), { searchTransactionHistory: true }));
          } catch (_) {
            continue;
          }
          value.forEach((s, j) => {
            if (!s) return;
            if (s.err) throw new Error(`${what}: ${chunk[j][1]} failed: ${JSON.stringify(s.err)}`);
            if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") done.add(chunk[j][0]);
          });
        }
        if (onProgress) onProgress(done.size, builders.length);
        if (done.size < builders.length) await sleep(this.pollMs);
      }
    }
    return builders.map((_, i) => sigs.get(i));
  }

  modelKeys(model) {
    return [
      { pubkey: model, isSigner: false, isWritable: true },
      { pubkey: this.payer.publicKey, isSigner: true, isWritable: false },
    ];
  }

  /**
   * Creates the model account (reported through `onCreated` before any upload, so a caller can
   * remember it), uploads the blob and finalizes it. Pass `resume` (an existing model account
   * of this payer, still loading) to skip creating one: only chunks that differ from what's
   * already on chain are written, so an interrupted upload picks up where it stopped.
   */
  async uploadModel(blob, { onProgress, onCreated, resume } = {}) {
    let model;
    let lamports = 0;
    let onChain = null;
    if (resume) {
      model = new PublicKey(resume);
      const acct = await this.connection.getAccountInfo(model, "confirmed");
      if (!acct || !acct.owner.equals(this.program)) throw new Error(`${model.toBase58()} is not a model account of this program`);
      const d = acct.data;
      if (d.subarray(0, 4).toString("latin1") !== "NMDL") throw new Error(`${model.toBase58()} is not initialized`);
      if (d.readUInt32LE(8) !== blob.length) throw new Error(`${model.toBase58()} holds a ${d.readUInt32LE(8)}-byte blob, not ${blob.length}`);
      if (!d.subarray(16, 48).equals(this.payer.publicKey.toBuffer())) throw new Error(`${model.toBase58()} belongs to another authority`);
      lamports = acct.lamports;
      if (d.readUInt32LE(4) === 1) {
        const hash = d.subarray(48, 80).toString("hex");
        if (this.info.sha256 && hash !== this.info.sha256) throw new Error(`model hash ${hash} != ${this.info.sha256}`);
        return { model, hash, writes: 0, lamports };
      }
      onChain = d.subarray(MODEL_HEADER);
    } else {
      const kp = Keypair.generate();
      model = kp.publicKey;
      const space = MODEL_HEADER + blob.length;
      lamports = await this.connection.getMinimumBalanceForRentExemption(space);
      const create = SystemProgram.createAccount({ fromPubkey: this.payer.publicKey, newAccountPubkey: model, lamports, space, programId: this.program });
      // Not idempotent (a second create fails), so send once and confirm.
      await this.sendAll([() => [[create, this.ix(0, u32(blob.length), this.modelKeys(model))], [kp]]], "create model", { resendMs: 60_000 });
      if (onCreated) onCreated(model);
    }
    const keys = this.modelKeys(model);
    const writes = await this.writeMissing(model, blob, keys, onProgress);
    await this.sendAll([() => [[this.ix(2, Buffer.alloc(0), keys)]]], "finalize", { resendMs: 60_000 });
    const acct = await this.connection.getAccountInfo(model, "confirmed");
    const hash = acct.data.subarray(48, 80).toString("hex");
    if (this.info.sha256 && hash !== this.info.sha256) throw new Error(`model hash ${hash} != ${this.info.sha256}`);
    return { model, hash, writes: writes + 1, lamports };
  }

  /**
   * Writes the chunks of `blob` that the model account doesn't hold yet, in rounds: read the
   * account, diff, send what's missing (paced, blockhash refreshed every 20 s), wait, repeat.
   * The account itself is the record of progress, so dropped transactions, rate limits and
   * restarts don't matter. Returns how many write transactions were sent.
   */
  async writeMissing(model, blob, keys, onProgress) {
    const total = Math.ceil(blob.length / CHUNK);
    let sent = 0;
    for (let round = 0; round < 60; round++) {
      const acct = await this.connection.getAccountInfo(model, "confirmed");
      const onChain = acct.data.subarray(MODEL_HEADER);
      const missing = [];
      for (let off = 0; off < blob.length; off += CHUNK) {
        const chunk = blob.subarray(off, off + CHUNK);
        if (!onChain.subarray(off, off + chunk.length).equals(chunk)) missing.push(off);
      }
      if (onProgress) onProgress(total - missing.length, total);
      if (!missing.length) return sent;
      let { blockhash } = await this.connection.getLatestBlockhash("confirmed");
      let fetched = Date.now();
      for (let i = 0; i < missing.length; i += this.concurrency) {
        if (Date.now() - fetched > 20_000) {
          try {
            ({ blockhash } = await this.connection.getLatestBlockhash("confirmed"));
            fetched = Date.now();
          } catch (_) {}
        }
        const started = Date.now();
        await Promise.all(
          missing.slice(i, i + this.concurrency).map((off) => {
            const tx = this.build([this.ix(1, Buffer.concat([u32(off), blob.subarray(off, off + CHUNK)]), keys)], [], blockhash);
            sent += 1;
            return this.connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }).catch(() => null);
          })
        );
        if (this.sendsPerSecond) {
          const wait = (Math.min(this.concurrency, missing.length - i) / this.sendsPerSecond) * 1000 - (Date.now() - started);
          if (wait > 0) await sleep(wait);
        }
      }
      await sleep(this.sendsPerSecond ? 10_000 : 1_500); // let the last ones land before diffing again
    }
    throw new Error("upload: chunks still missing after 60 rounds");
  }

  startBody(maxSeq, prompt, sampling) {
    const temp = sampling.greedy ? 0 : Math.round((sampling.temp ?? 0.8) * 65536);
    const minP = sampling.greedy ? 0 : Math.round((sampling.minP ?? 0.1) * 65536);
    return Buffer.concat([u16(maxSeq), u32(temp), u32(minP), u64(sampling.seed ?? 1), ...prompt.map(u16)]);
  }

  startKeys(session, model) {
    return [
      { pubkey: session, isSigner: false, isWritable: true },
      { pubkey: model, isSigner: false, isWritable: false },
      { pubkey: this.payer.publicKey, isSigner: true, isWritable: false },
    ];
  }

  /** Creates a session account and starts it with `prompt` (token ids, BOS first). */
  async createSession(model, maxSeq, sessionLen, prompt, sampling) {
    const session = Keypair.generate();
    const space = SESSION_PREFIX + sessionLen;
    const lamports = await this.connection.getMinimumBalanceForRentExemption(space);
    const create = SystemProgram.createAccount({ fromPubkey: this.payer.publicKey, newAccountPubkey: session.publicKey, lamports, space, programId: this.program });
    await this.sendAll([() => [[create, this.ix(3, this.startBody(maxSeq, prompt, sampling), this.startKeys(session.publicKey, model))], [session]]], "start session", { resendMs: 60_000 });
    return { session: session.publicKey, lamports };
  }

  /** Restarts an existing session (this payer must be its authority) with a new prompt.
   *  Returns the signature of the transaction that carried the prompt. */
  async restart(session, model, maxSeq, prompt, sampling) {
    const [sig] = await this.sendAll([() => [[this.ix(3, this.startBody(maxSeq, prompt, sampling), this.startKeys(session, model))]]], "restart session", { resendMs: 30_000 });
    return sig;
  }

  /** Sends `n` Step transactions (distinct by nonce) without waiting; returns signatures. */
  async stepBatch(session, model, n, blockhash) {
    const keys = [
      { pubkey: session, isSigner: false, isWritable: true },
      { pubkey: model, isSigner: false, isWritable: false },
    ];
    const sends = [];
    for (let i = 0; i < n; i++) {
      this.nonce += 1;
      const body = Buffer.concat([u16(0xffff), u32(0), u32(this.nonce)]);
      const tx = this.build([ComputeBudgetProgram.setComputeUnitLimit({ units: STEP_CU }), this.ix(4, body, keys)], [], blockhash);
      sends.push(this.connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 }).catch(() => null));
    }
    return Promise.all(sends);
  }

  /** Session state; `tokens` holds every token so far (prompt included). */
  async read(session, commitment = "processed") {
    const a = await this.connection.getAccountInfo(session, commitment);
    const body = a.data.subarray(SESSION_PREFIX);
    const n = body.readUInt32LE(H.nTokens);
    const tokens = [];
    for (let i = 0; i < n; i++) tokens.push(body.readUInt16LE(this.info.tokens_offset + 2 * i));
    return { pos: body.readUInt32LE(H.pos), layer: body.readUInt32LE(H.layer), nPrompt: body.readUInt32LE(H.nPrompt), done: body.readUInt32LE(H.done), tokens };
  }
}

/**
 * Drives a started session: on every new block, sends `perBlock` Step transactions (they
 * run back to back, each continuing where the last stopped) and reports new text as it
 * lands. Stops when the story ends, the session fills, or `shouldStop(text)` says so.
 */
async function stream(llm, tok, session, model, { perBlock = 34, onText, shouldStop, pollMs = 40, timeoutMs = 300_000 } = {}) {
  const decoder = new TextDecoder("utf-8");
  let lastSlot = -1;
  let startSlot = null;
  let printed = null;
  let text = "";
  let sent = 0;
  let firstAt = null;
  const t0 = Date.now();
  let state;
  for (;;) {
    const slot = await llm.connection.getSlot("processed");
    if (slot !== lastSlot) {
      lastSlot = slot;
      if (startSlot === null) startSlot = slot;
      const { blockhash } = await llm.connection.getLatestBlockhash("processed");
      await llm.stepBatch(session, model, perBlock, blockhash);
      sent += perBlock;
    }
    state = await llm.read(session);
    if (printed === null) printed = state.nPrompt;
    let piece = "";
    const fresh = [];
    for (; printed < state.tokens.length; printed++) {
      const t = state.tokens[printed];
      fresh.push(t);
      piece += decoder.decode(tok.piece(state.tokens[printed - 1], t), { stream: true });
    }
    if (fresh.length) {
      if (firstAt === null) firstAt = Date.now();
      text += piece;
      if (onText) onText(piece, fresh);
    }
    if (state.done || (shouldStop && shouldStop(text))) break;
    if (Date.now() - t0 > timeoutMs) throw new Error("stream: timed out");
    await sleep(pollMs);
  }
  const tail = decoder.decode();
  if (tail) {
    text += tail;
    if (onText) onText(tail, []);
  }
  const endSlot = await llm.connection.getSlot("processed");
  // From the first token; if everything landed in one poll, from the first batch instead.
  const fromFirst = Date.now() - (firstAt || t0);
  return { text, tokens: printed - state.nPrompt, sent, slots: [startSlot, endSlot], ms: fromFirst > 0 ? fromFirst : Date.now() - t0, done: state.done };
}

function readKeypair(file) {
  const p = file.startsWith("~") ? path.join(require("os").homedir(), file.slice(1)) : file;
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
}

module.exports = { loadInfo, Tokenizer, startLocalNode, Llm, stream, readKeypair, sleep, REPO, ROLLUP, CLI, MODEL_HEADER, SESSION_PREFIX };
