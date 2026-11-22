// Neuron Explorer: a dependency-free block explorer for Solana devnet, Neuron Network and any
// Solana-compatible RPC. It opens on devnet, on the Neuron LLM's own transactions. Neuron
// accounts, instructions and events are decoded from the program IDLs in ./idl, and the LLM
// program (native, no IDL) by hand. Everything from the RPC is escaped before rendering.
(() => {
  "use strict";

  // ---------------------------------------------------------------- utilities
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const short = (s, n = 6) => (s && s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s ?? "");
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const b64bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const bytesToB64 = (bytes) => btoa(String.fromCharCode(...bytes));
  const sol = (lamports) => {
    const s = (Number(lamports) / 1e9).toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
    return `${s} SOL`;
  };

  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const B58 = Object.fromEntries([...ALPHABET].map((c, i) => [c, i]));
  function b58decode(str) {
    let zeros = 0;
    while (zeros < str.length && str[zeros] === "1") zeros++;
    const b256 = [];
    for (let i = zeros; i < str.length; i++) {
      let carry = B58[str[i]];
      if (carry === undefined) throw new Error("invalid base58");
      for (let j = 0; j < b256.length; j++) {
        carry += b256[j] * 58;
        b256[j] = carry & 0xff;
        carry >>= 8;
      }
      while (carry > 0) { b256.push(carry & 0xff); carry >>= 8; }
    }
    const out = new Uint8Array(zeros + b256.length);
    for (let i = 0; i < b256.length; i++) out[zeros + i] = b256[b256.length - 1 - i];
    return out;
  }
  function b58encode(bytes) {
    let zeros = 0;
    while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
    const b58 = [];
    for (let i = zeros; i < bytes.length; i++) {
      let carry = bytes[i];
      for (let j = 0; j < b58.length; j++) {
        carry += b58[j] * 256;
        b58[j] = carry % 58;
        carry = Math.floor(carry / 58);
      }
      while (carry > 0) { b58.push(carry % 58); carry = Math.floor(carry / 58); }
    }
    return "1".repeat(zeros) + b58.reverse().map((d) => ALPHABET[d]).join("");
  }
  const isBase58 = (s) => /^[1-9A-HJ-NP-Za-km-z]+$/.test(s);

  const ago = (unix) => {
    if (!unix) return "";
    const s = Math.max(0, Math.round(Date.now() / 1000 - unix));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  };
  const when = (unix) => (unix ? `<span title="${esc(new Date(unix * 1000).toISOString())}">${esc(ago(unix))}</span>` : "—");

  const safeStore = (kind) => ({
    get(k) { try { return window[kind].getItem(k); } catch { return null; } },
    set(k, v) { try { v ? window[kind].setItem(k, v) : window[kind].removeItem(k); } catch { /* storage blocked */ } },
  });
  const local = safeStore("localStorage");
  const session = safeStore("sessionStorage");

  // ---------------------------------------------------------------- RPC
  // The explorer opens on Neuron Network, on the chain the terminal's characters write on, so
  // the first screen is the run itself: each line, the prompt that went into it and the blocks
  // that wrote it. Solana devnet, where the Neuron LLM runs on Solana, is one tab away, and the
  // page falls back to it when the live chain can't be reached. Local nodes are in the menu.
  const LOCAL_ROLLUP = "http://127.0.0.1:8999";
  const LOCAL_VALIDATOR = "http://127.0.0.1:8899";
  const DEVNET = "https://api.devnet.solana.com";
  // The chain the terminal's characters write on, through the terminal server's read-only
  // window (llm/terminal.cjs /rpc): proxied at /rpc on the site, or the local driver.
  const ON_LOCALHOST = ["localhost", "127.0.0.1", ""].includes(location.hostname);
  const LIVE = ON_LOCALHOST ? "http://127.0.0.1:4174/rpc" : `${location.origin}/rpc`;
  const DEFAULT_ENDPOINT = LIVE;
  // ?network=live or ?network=devnet picks the network for this visit (the terminal links here).
  const NETWORK_PARAM = { live: LIVE, devnet: DEVNET }[new URLSearchParams(location.search).get("network")];
  const isLocalUrl = (url) => /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url);
  /** URLs that carry credentials (?api-key=…, user:pass@) are kept for this tab only, never in localStorage. */
  const hasCredentials = (url) => {
    try { const u = new URL(url); return Boolean(u.search || u.username || u.password); } catch { return true; }
  };
  const chosenEndpoint = NETWORK_PARAM || session.get("neuron-explorer-endpoint") || local.get("neuron-explorer-endpoint");
  let endpoint = chosenEndpoint || DEFAULT_ENDPOINT;
  // Whether someone picked this network (a link, the menu, a tab), not just the default.
  let picked = Boolean(chosenEndpoint);
  // Set when the default (the live chain) couldn't be reached and the page fell back to devnet.
  let fellBack = false;
  let token = session.get("neuron-explorer-token") || "";
  let nextId = 1;

  class RpcError extends Error {
    constructor(message, code) { super(message); this.code = code; }
  }
  class Unreachable extends Error {}

  /** Batched JSON-RPC (chunks of 50); returns [{result}|{error}] in call order. */
  async function rpcBatch(calls) {
    const out = [];
    for (let i = 0; i < calls.length; i += 50) {
      const chunk = calls.slice(i, i + 50).map(([method, params]) => ({ jsonrpc: "2.0", id: nextId++, method, params }));
      const headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      let res;
      try {
        res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(chunk.length === 1 ? chunk[0] : chunk) });
      } catch {
        throw new Unreachable();
      }
      if (res.status === 401) throw new RpcError("The RPC requires an access token (401). Add it under the endpoint menu.", 401);
      if (!res.ok) throw new RpcError(`The RPC answered HTTP ${res.status}.`, res.status);
      const json = await res.json();
      const byId = new Map((Array.isArray(json) ? json : [json]).map((r) => [r.id, r]));
      for (const req of chunk) {
        const r = byId.get(req.id);
        out.push(!r ? { error: new RpcError("No response", -1) } : r.error ? { error: new RpcError(r.error.message, r.error.code) } : { result: r.result });
      }
    }
    return out;
  }
  async function rpc(method, params = []) {
    const [r] = await rpcBatch([[method, params]]);
    if (r.error) throw r.error;
    return r.result;
  }
  // Highest transaction version this page can show: legacy, 0 (lookup tables) and 1.
  const MAX_TX_VERSION = 1;
  const methodMissing = (e) => e instanceof RpcError && (e.code === -32601 || /not found|unsupported|unknown method/i.test(e.message));

  // ---------------------------------------------------------------- IDLs + labels
  const EVENT_IX_TAG = "e445a52e51cb9a1d"; // Anchor emit_cpi! tag, little-endian
  const programs = new Map(); // programId -> { name, label, idl, types, ix, acc, ev }
  const LABELS = {
    "11111111111111111111111111111111": "System Program",
    TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "Token Program",
    TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022",
    ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Associated Token",
    ComputeBudget111111111111111111111111111111: "Compute Budget",
    AddressLookupTab1e1111111111111111111111111: "Address Lookup Table",
    ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW: "Solana Privacy Program",
    regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ: "Privacy Ring registry",
    BPFLoaderUpgradeab1e11111111111111111111111: "BPF Loader (upgradeable)",
    BPFLoader2111111111111111111111111111111111: "BPF Loader",
    NativeLoader1111111111111111111111111111111: "Native Loader",
    SysvarC1ock11111111111111111111111111111111: "Clock sysvar",
    SysvarRent111111111111111111111111111111111: "Rent sysvar",
    Sysvar1nstructions1111111111111111111111111: "Instructions sysvar",
    SysvarEpochSchedu1e111111111111111111111111: "Epoch Schedule sysvar",
  };
  const NICE = { neuron_allowance: "Neuron Allowance", neuron_bridge: "Neuron Bridge", neuron_receipts: "Neuron Receipts", neuron_settlement: "Neuron Settlement" };

  async function loadIdls() {
    await Promise.all(Object.keys(NICE).map(async (name) => {
      try {
        const idl = await (await fetch(`idl/${name}.json`)).json();
        const types = new Map((idl.types || []).map((t) => [t.name, t]));
        const byDisc = (list) => new Map((list || []).map((x) => [hex(x.discriminator), x]));
        programs.set(idl.address, { name, label: NICE[name], idl, types, ix: byDisc(idl.instructions), acc: byDisc(idl.accounts), ev: byDisc(idl.events) });
        LABELS[idl.address] = NICE[name];
      } catch { /* explorer still works without decoding */ }
    }));
  }
  // ---------------------------------------------------------------- the Neuron LLM program
  // A native program with no IDL, decoded here. Its devnet address is fixed. On a Neuron Network
  // chain it's set at genesis, so the explorer also recognizes it by what it does: the summary
  // line every Step logs, the model it describes when it's locked, or an account it owns.
  const LLM_DEVNET = "BfH35VV5cSVsxqU16YJLJQSvSKQjygY5X12Hn8Me5yMt";
  const LLM_DEVNET_MODEL = "CutfHeMxCDB9ytiA9XrVRBepzjTmH42HPXtrpWrQJs7S";
  const LLM_DEVNET_STORY = "4pRrT19FnT8yGGDVRpTkXcGfkfT37HYLuWFYAgEjUSK1";
  const llm = new Set([LLM_DEVNET]);
  Object.assign(LABELS, { [LLM_DEVNET]: "Neuron LLM", [LLM_DEVNET_MODEL]: "Neuron LLM model", [LLM_DEVNET_STORY]: "First story on devnet" });
  const learnLlm = (id) => {
    if (!id) return;
    llm.add(id);
    LABELS[id] ||= "Neuron LLM";
  };
  // Instruction = first byte (rollup/programs/neuron_llm/src/lib.rs).
  const LLM_IX = {
    0: ["InitModel", "Create the model account", ["model", "authority"]],
    1: ["WriteModel", "Upload part of the model", ["model", "authority"]],
    2: ["FinalizeModel", "Check the model and lock it for good", ["model", "authority"]],
    3: ["StartSession", "Start a story", ["session", "model", "authority"]],
    4: ["Step", "Write the next words", ["session", "model"]],
  };
  const LLM_SUMMARY = /^units (\d+) tokens (\d+) pos (\d+) done (\d+)$/;
  const LLM_NOT_TEXT = /^(sha256 [0-9a-f]{64}|Neuron LLM model: .*|prof\|.*)$/;

  /** What the LLM program logged in one transaction: the word pieces it wrote, in order, and
   *  its Step summary. Learns the program's address from the summary line on the way. */
  function llmSaid(logs) {
    const frames = (fn) => {
      const stack = [];
      for (const line of logs || []) {
        let m;
        if ((m = /^Program (\w+) invoke \[\d+\]/.exec(line))) stack.push(m[1]);
        else if (/^Program \w+ (success|failed)/.test(line)) stack.pop();
        else if (line.startsWith("Program log: ")) fn(stack[stack.length - 1], line.slice(13));
      }
    };
    frames((id, msg) => { if (LLM_SUMMARY.test(msg) || /^Neuron LLM model: /.test(msg)) learnLlm(id); });
    let text = "", tokens = 0, done = 0, step = false;
    frames((id, msg) => {
      if (!llm.has(id)) return;
      const m = LLM_SUMMARY.exec(msg);
      if (m) { step = true; tokens += Number(m[2]); done = Number(m[4]); }
      else if (!LLM_NOT_TEXT.test(msg)) text += msg;
    });
    return step || text ? { text, tokens, done } : null;
  }

  function decodeLlmIx(out, data, accountKeys) {
    out.neuron = true;
    const def = LLM_IX[data[0]];
    if (!def) { out.name = `instruction ${data[0] ?? "?"}`; return out; }
    [out.name, out.plain] = def;
    out.accounts = accountKeys.map((key, i) => ({ key, name: def[2][i] }));
    try {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (data[0] === 0) out.args = { size: `${dv.getUint32(1, true).toLocaleString()} bytes` };
      if (data[0] === 1) out.args = { offset: dv.getUint32(1, true), length: data.length - 5 };
      if (data[0] === 3) {
        const temp = dv.getUint32(3, true);
        out.prompt = Array.from({ length: Math.floor((data.length - 19) / 2) }, (_, i) => dv.getUint16(19 + i * 2, true));
        out.args = {
          max_length: dv.getUint16(1, true),
          sampling: temp === 0 ? "greedy (always the likeliest next word)" : `temperature ${(temp / 65536).toFixed(2)}, min-p ${(dv.getUint32(7, true) / 65536).toFixed(2)}, seed ${dv.getBigUint64(11, true)}`,
          prompt_tokens: (data.length - 19) / 2,
        };
      }
      if (data[0] === 4) out.args = { max_units: dv.getUint16(1, true), budget: dv.getUint32(3, true) };
    } catch { /* short data */ }
    return out;
  }

  /** The LLM's model and session accounts, recognized by their magic bytes. */
  function decodeLlmAccount(owner, data) {
    const ascii = (a, b) => String.fromCharCode(...data.slice(a, b));
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data.length >= 96 && ascii(0, 4) === "NMDL") {
      learnLlm(owner);
      const locked = dv.getUint32(4, true) === 1;
      return { kind: "model", title: "Neuron LLM · Model", locked, size: dv.getUint32(8, true), fields: {
        status: locked ? "Locked: nobody can change it" : "Uploading",
        size: `${dv.getUint32(8, true).toLocaleString()} bytes`,
        authority: { pubkey: b58encode(data.slice(16, 48)) },
        sha256: locked ? hex(data.slice(48, 80)) : "—",
      } };
    }
    if (data.length >= 128 && ascii(32, 36) === "NSS1") {
      learnLlm(owner);
      const u32 = (o) => dv.getUint32(32 + o, true);
      const temp = u32(28), done = u32(24), written = u32(16) - u32(20);
      return { kind: "session", title: "Neuron LLM · Story session", written, done, fields: {
        status: done === 1 ? "Finished: the model ended the story" : done === 2 ? "Finished: it reached its length limit" : "Writing",
        written: `${written.toLocaleString()} word pieces (tokens)`,
        model: { pubkey: b58encode(data.slice(96, 128)) },
        authority: { pubkey: b58encode(data.slice(0, 32)) },
        max_length: u32(4),
        sampling: temp === 0 ? "greedy (always the likeliest next word)" : `temperature ${(temp / 65536).toFixed(2)}, seeded`,
      } };
    }
    return null;
  }

  /** Transactions -> what each one did, cached by signature so refreshes only fetch new ones.
   *  Old devnet transactions can be slow to fetch; a failure leaves the rows undecoded. */
  const txSummaries = new Map();
  async function summarize(sigs) {
    const missing = sigs.filter((s) => !txSummaries.has(s));
    // On devnet's public RPC, five at a time with a pause between (it limits each method
    // separately); our own chains take them in one go.
    const size = endpoint === DEVNET ? 5 : 25;
    for (let i = 0; i < missing.length; i += size) {
      const chunk = missing.slice(i, i + size);
      if (i) await new Promise((r) => setTimeout(r, 1200));
      try {
        const got = await rpcBatch(chunk.map((s) => ["getTransaction", [s, { encoding: "json", maxSupportedTransactionVersion: MAX_TX_VERSION }]]));
        got.forEach((r, j) => {
          const t = r.result;
          if (!t) return; // not fetched this time; tried again on the next refresh
          const said = llmSaid(t.meta?.logMessages);
          const { keys } = txKeys(t);
          const ix = t.transaction.message.instructions.map((x) => decodeIx(x, keys)).find((d) => llm.has(d.programId));
          txSummaries.set(chunk[j], { ix, said, err: t.meta?.err, time: t.blockTime });
        });
      } catch { break; /* shown without summaries */ }
    }
    return sigs.map((s) => txSummaries.get(s));
  }
  const quote = (text, max = 90) => {
    const t = text.replace(/\s+/g, " ").trim();
    return t ? `<span class="said">“${esc(t.length > max ? `${t.slice(0, max)}…` : t)}”</span>` : "";
  };
  // A token takes six units of work (five layers, then the classifier), and on Solana a Step
  // fits about two, so most Steps write nothing yet: they say so instead of "0 words".
  function whatItDid(sum) {
    if (!sum) return '<span class="muted">Not loaded yet (the public RPC is busy); it fills in on the next refresh</span>';
    if (!sum.ix) return '<span class="muted">—</span>';
    const { ix, said } = sum;
    if (ix.name === "StartSession") {
      const text = promptText(ix);
      const tail = text ? text.replace(/\s+/g, " ").slice(-70) : "";
      return `Sent the story so far to the model (${esc(ix.prompt.length)} tokens)${tail ? ` <span class="said">“…${esc(tail)}”</span>` : ""}`;
    }
    if (ix.name === "Step" && said) {
      if (said.tokens > 0) return `Wrote ${said.text.trim() ? quote(said.text) : `${esc(said.tokens)} word piece${said.tokens === 1 ? "" : "s"}`}`;
      if (said.done) return '<span class="muted">Nothing left to write: this session had finished</span>';
      return endpoint === DEVNET
        ? '<span class="muted">Worked on the next word piece (each takes about three steps on Solana)</span>'
        : '<span class="muted">Ran the model on the prompt; no new word in this step</span>';
    }
    return esc(ix.plain || ix.name);
  }

  /** Table rows for a list of transactions, newest first. Consecutive rows that say the same
   *  thing (a run of Steps on one turn) fold into one, with a count. */
  function txRows(sigs, sums, cols) {
    const groups = [];
    sigs.forEach((x, i) => {
      const cells = cols.map((col) => col(x, sums[i]));
      const key = cells.slice(1).join("|"); // everything but the time
      const g = groups[groups.length - 1];
      if (g && g.key === key) g.n += 1;
      else groups.push({ key, cells, sig: x.signature, n: 1 });
    });
    return groups.map((g) => `<tr>${g.cells.map((c) => `<td>${c}</td>`).join("")}<td>${txLink(g.sig)}${g.n > 1 ? `<div class="muted">and ${g.n - 1} more like it</div>` : ""}</td></tr>`).join("");
  }

  const label = (key) => LABELS[key];
  const addrLink = (key, opts = {}) => {
    if (!key) return "—";
    const l = label(key);
    const text = opts.full ? key : l || short(key, 6);
    return `<a class="mono" href="#/address/${encodeURIComponent(key)}" title="${esc(key)}">${esc(text)}</a>${l && opts.full ? ` <span class="pill pill--muted">${esc(l)}</span>` : ""}`;
  };
  const txLink = (sig, n = 8) => `<a class="mono" href="#/tx/${encodeURIComponent(sig)}" title="${esc(sig)}">${esc(short(sig, n))}</a>`;
  const blockLink = (slot) => `<a class="mono" href="#/block/${encodeURIComponent(slot)}">${esc(Number(slot).toLocaleString())}</a>`;

  // ---------------------------------------------------------------- Borsh (IDL-driven)
  class Reader {
    constructor(bytes) { this.b = bytes; this.o = 0; this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
    need(n) { if (this.o + n > this.b.length) throw new Error("data too short"); }
    u8() { this.need(1); return this.b[this.o++]; }
    u16() { this.need(2); const v = this.dv.getUint16(this.o, true); this.o += 2; return v; }
    u32() { this.need(4); const v = this.dv.getUint32(this.o, true); this.o += 4; return v; }
    i32() { this.need(4); const v = this.dv.getInt32(this.o, true); this.o += 4; return v; }
    u64() { this.need(8); const v = this.dv.getBigUint64(this.o, true); this.o += 8; return v; }
    i64() { this.need(8); const v = this.dv.getBigInt64(this.o, true); this.o += 8; return v; }
    bytes(n) { this.need(n); const v = this.b.slice(this.o, this.o + n); this.o += n; return v; }
  }
  function decodeType(r, t, types) {
    if (typeof t === "string") {
      switch (t) {
        case "bool": return r.u8() !== 0;
        case "u8": return r.u8();
        case "i8": { const v = r.u8(); return v > 127 ? v - 256 : v; }
        case "u16": return r.u16();
        case "u32": return r.u32();
        case "i32": return r.i32();
        case "u64": return r.u64();
        case "i64": return r.i64();
        case "u128": { const lo = r.u64(), hi = r.u64(); return (hi << 64n) | lo; }
        case "pubkey": return { pubkey: b58encode(r.bytes(32)) };
        case "string": return new TextDecoder().decode(r.bytes(r.u32()));
        case "bytes": return { bytes: r.bytes(r.u32()) };
        default: throw new Error(`type ${t}`);
      }
    }
    if (t.array) {
      const [inner, n] = t.array;
      return inner === "u8" ? { bytes: r.bytes(n) } : Array.from({ length: n }, () => decodeType(r, inner, types));
    }
    if (t.vec) {
      const n = r.u32();
      return t.vec === "u8" ? { bytes: r.bytes(n) } : Array.from({ length: n }, () => decodeType(r, t.vec, types));
    }
    if (t.option) return r.u8() ? decodeType(r, t.option, types) : null;
    if (t.defined) {
      const def = types.get(t.defined.name ?? t.defined);
      if (!def) throw new Error("unknown type");
      if (def.type.kind === "struct") return decodeFields(r, def.type.fields, types);
      if (def.type.kind === "enum") {
        const v = def.type.variants[r.u8()];
        return v ? (v.fields ? { [v.name]: decodeFields(r, v.fields, types) } : v.name) : "?";
      }
    }
    throw new Error("unsupported type");
  }
  const decodeFields = (r, fields, types) => Object.fromEntries((fields || []).map((f) => [f.name, decodeType(r, f.type, types)]));

  /** Render a decoded value. `ctx.decimals` formats money-like fields. */
  function show(value, name = "", ctx = {}) {
    if (value === null || value === undefined) return "—";
    if (value.pubkey) return addrLink(value.pubkey);
    if (value.bytes) {
      const h = hex(value.bytes);
      return value.bytes.every((b) => b === 0) ? '<span class="muted">empty</span>' : `<span class="mono" title="${esc(h)}">${esc(h.length > 24 ? short(h, 10) : h)}</span>`;
    }
    if (typeof value === "boolean") return value ? "yes" : "no";
    if (typeof value === "bigint" || typeof value === "number") {
      const n = BigInt(value);
      if (/(_at|_start|timestamp)$/.test(name) && n > 1_000_000_000n && n < 100_000_000_000n) return when(Number(n));
      if (ctx.decimals !== undefined && /(amount|limit|threshold|spent)/.test(name)) {
        const d = 10n ** BigInt(ctx.decimals);
        const frac = (n % d).toString().padStart(ctx.decimals, "0").replace(/0+$/, "").padEnd(2, "0");
        return `${esc((n / d).toLocaleString())}.${esc(frac)} <span class="muted">(${esc(n.toLocaleString())})</span>`;
      }
      if (/period_seconds|challenge_period/.test(name)) return `${esc(n.toLocaleString())} s${n === 604800n ? ' <span class="muted">(1 week)</span>' : n === 86400n ? ' <span class="muted">(1 day)</span>' : ""}`;
      return esc(n.toLocaleString());
    }
    if (Array.isArray(value)) {
      const used = value.filter((v) => !(v && typeof v === "object" && Object.values(v).every((x) => x === 0 || x === 0n || x === false || (x && x.bytes && x.bytes.every((b) => b === 0)))));
      if (!used.length) return '<span class="muted">empty</span>';
      return `<span class="muted">${used.length} of ${value.length} in use</span>`;
    }
    if (typeof value === "object") {
      return `<dl class="args">${Object.entries(value).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${show(v, k, ctx)}</dd>`).join("")}</dl>`;
    }
    return esc(value);
  }
  const fieldList = (obj, ctx) => `<dl class="kvs">${Object.entries(obj).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${show(v, k, ctx)}</dd>`).join("")}</dl>`;

  // ---------------------------------------------------------------- decoding
  function decodeNeuronAccount(owner, data) {
    const p = programs.get(owner);
    if (!p || data.length < 8) return null;
    const acc = p.acc.get(hex(data.slice(0, 8)));
    if (!acc) return null;
    try {
      const def = p.types.get(acc.name);
      return { program: p, name: acc.name, fields: decodeFields(new Reader(data.slice(8)), def.type.fields, p.types) };
    } catch { return null; }
  }
  function decodeTokenAccount(owner, data) {
    if (owner !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" && owner !== "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") return null;
    const r = new Reader(data);
    if (data.length === 82) {
      const hasAuth = r.u32(); const auth = r.bytes(32);
      const supply = r.u64(); const decimals = r.u8();
      return { kind: "Token mint", fields: { mint_authority: hasAuth ? { pubkey: b58encode(auth) } : null, supply, decimals } };
    }
    if (data.length >= 165) {
      const mint = r.bytes(32), owner2 = r.bytes(32), amount = r.u64();
      return { kind: "Token account", mint: b58encode(mint), fields: { mint: { pubkey: b58encode(mint) }, owner: { pubkey: b58encode(owner2) }, amount } };
    }
    return null;
  }
  async function mintDecimals(mint) {
    try {
      const info = await rpc("getAccountInfo", [mint, { encoding: "base64" }]);
      const data = b64bytes(info.value.data[0]);
      return data.length === 82 ? data[44] : undefined;
    } catch { return undefined; }
  }

  const SYSTEM_IX = { 0: "createAccount", 1: "assign", 2: "transfer", 3: "createAccountWithSeed", 8: "allocate" };
  const TOKEN_IX = { 0: "initializeMint", 1: "initializeAccount", 3: "transfer", 4: "approve", 5: "revoke", 6: "setAuthority", 7: "mintTo", 8: "burn", 9: "closeAccount", 12: "transferChecked", 14: "mintToChecked", 17: "syncNative", 18: "initializeAccount3", 20: "initializeMint2", 21: "getAccountDataSize", 22: "initializeImmutableOwner" };

  /** One instruction -> { programId, label, name, neuron, args, accounts, event } */
  function decodeIx(ix, keys) {
    const programId = keys[ix.programIdIndex];
    const accountKeys = (ix.accounts || []).map((i) => keys[i]);
    let data;
    try { data = b58decode(ix.data || ""); } catch { data = new Uint8Array(); }
    const out = { programId, label: label(programId) || short(programId, 6), name: "unknown", accounts: accountKeys.map((key) => ({ key })) };
    if (llm.has(programId)) return decodeLlmIx(out, data, accountKeys);
    const p = programs.get(programId);
    if (p) {
      out.neuron = true;
      if (data.length >= 16 && hex(data.slice(0, 8)) === EVENT_IX_TAG) {
        const ev = p.ev.get(hex(data.slice(8, 16)));
        if (ev) {
          try { out.event = { name: ev.name, fields: decodeFields(new Reader(data.slice(16)), p.types.get(ev.name).type.fields, p.types) }; } catch { /* undecodable */ }
        }
        out.name = "event";
        return out;
      }
      const def = data.length >= 8 && p.ix.get(hex(data.slice(0, 8)));
      if (def) {
        out.name = def.name;
        try { out.args = decodeFields(new Reader(data.slice(8)), def.args, p.types); } catch { /* bad data */ }
        out.accounts = accountKeys.map((key, i) => ({ key, name: def.accounts[i]?.name }));
      }
      return out;
    }
    if (programId === "11111111111111111111111111111111" && data.length >= 4) {
      const tag = new DataView(data.buffer).getUint32(0, true);
      out.name = SYSTEM_IX[tag] || `instruction ${tag}`;
      if (tag === 2 && data.length >= 12) out.args = { lamports: new Reader(data.slice(4)).u64() };
      if (tag === 0 && data.length >= 20) { const r = new Reader(data.slice(4)); out.args = { lamports: r.u64(), space: r.u64() }; }
    } else if (programId === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" || programId === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") {
      out.name = TOKEN_IX[data[0]] || `instruction ${data[0]}`;
      if ([3, 7, 8, 12, 14].includes(data[0]) && data.length >= 9) out.args = { amount: new Reader(data.slice(1)).u64() };
    } else if (programId === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL") {
      out.name = data.length === 0 || data[0] === 0 ? "create" : data[0] === 1 ? "createIdempotent" : "recoverNested";
    } else if (programId === "ComputeBudget111111111111111111111111111111" && data.length) {
      const r = new Reader(data.slice(1));
      if (data[0] === 2) { out.name = "setComputeUnitLimit"; out.args = { units: r.u32() }; }
      else if (data[0] === 3) { out.name = "setComputeUnitPrice"; out.args = { microLamports: r.u64() }; }
      else out.name = `instruction ${data[0]}`;
    }
    return out;
  }

  /** Anchor `emit!` events in logs, attributed to the program that logged them. */
  function logEvents(logs) {
    const stack = [];
    const events = [];
    for (const line of logs || []) {
      let m;
      if ((m = /^Program (\w+) invoke \[\d+\]/.exec(line))) stack.push(m[1]);
      else if ((m = /^Program (\w+) (success|failed)/.exec(line))) stack.pop();
      else if ((m = /^Program data: (.+)$/.exec(line))) {
        const p = programs.get(stack[stack.length - 1]);
        if (!p) continue;
        try {
          const data = b64bytes(m[1]);
          const ev = p.ev.get(hex(data.slice(0, 8)));
          if (ev) events.push({ program: p, name: ev.name, fields: decodeFields(new Reader(data.slice(8)), p.types.get(ev.name).type.fields, p.types) });
        } catch { /* not an Anchor event */ }
      }
    }
    return events;
  }

  // ---------------------------------------------------------------- rendering helpers
  const view = $("[data-view]");
  const render = (html) => { view.innerHTML = html; };
  const panel = (title, body, extra = "") => `<section class="panel"><div class="panel__head"><h2>${title}</h2>${extra}</div><div class="panel__body">${body}</div></section>`;
  const status = (err) => (err ? `<span class="pill pill--bad" title="${esc(JSON.stringify(err))}">Failed</span>` : '<span class="pill pill--ok">Success</span>');
  const notice = (html) => `<div class="notice">${html}</div>`;

  // Every failure says what happened in plain words and offers a way on: try again, or read
  // Solana devnet, which always has the LLM program. Developer detail comes last, smaller.
  function failure(e) {
    const button = (attr, label, primary) => `<button type="button" class="btn btn--small ${primary ? "btn--primary" : "btn--secondary"}" ${attr}>${label}</button>`;
    const actions = (...b) => `<p class="notice__actions">${b.filter(Boolean).join("")}</p>`;
    const onDevnet = endpoint === DEVNET;
    const toDevnet = (primary) => (onDevnet ? "" : button("data-use-devnet", "Read Solana devnet instead", primary));
    const nodeHelp = `<p class="notice__tech">To start a <code>neuron-node</code>: <code>npm run rollup:node</code>. If one is running, check that this page's origin, <span class="mono">${esc(location.origin)}</span>, is listed in its <code>rpc_cors_origins</code>.</p>`;
    if (e instanceof Unreachable) {
      if (endpoint === LOCAL_ROLLUP) {
        return notice(`<p><strong>Neuron Network isn't running on this computer.</strong></p>${actions(toDevnet(true), button("data-retry", "Try again"))}${nodeHelp}`);
      }
      if (endpoint === LIVE) {
        return notice(`<p><strong>The live characters can't be reached right now.</strong> The server may be restarting. Try again in a minute.</p>${actions(button("data-retry", "Try again", true), toDevnet())}`);
      }
      if (onDevnet) {
        return notice(`<p><strong>Can't reach Solana's devnet right now.</strong> It may be busy. Try again in a few seconds.</p>${actions(button("data-retry", "Try again", true))}`);
      }
      return notice(`<p><strong>Can't reach <span class="mono">${esc(labelFor(endpoint))}</span>.</strong></p>${actions(button("data-retry", "Try again", true), toDevnet())}${isLocalUrl(endpoint) ? nodeHelp : ""}`);
    }
    if (e instanceof RpcError && (e.code === 429 || e.code >= 500)) {
      const who = onDevnet ? "Solana's devnet is busy." : `<span class="mono">${esc(labelFor(endpoint))}</span> is busy.`;
      return notice(`<p><strong>${who}</strong> Try again in a few seconds.</p>${actions(button("data-retry", "Try again", true), toDevnet())}<p class="notice__tech">The server answered HTTP ${esc(e.code)}.</p>`);
    }
    if (e instanceof RpcError) {
      return notice(`<p><strong>${esc(e.message || String(e))}</strong></p>${actions(button("data-retry", "Try again", true))}`);
    }
    return notice(`<p><strong>${esc(e.message || String(e))}</strong></p>`);
  }
  view.addEventListener("click", (e) => {
    if (e.target.closest("[data-retry]")) go();
    else if (e.target.closest("[data-use-devnet]")) useEndpoint(DEVNET, "");
  });

  // ---------------------------------------------------------------- views
  let refreshTimer = null;

  async function viewHome() {
    const [slotR, heightR, countR, healthR, versionR, genesisR, llmAccR, llmSigsR] = await rpcBatch([
      ["getSlot", [{ commitment: "confirmed" }]],
      ["getBlockHeight", []],
      ["getTransactionCount", []],
      ["getHealth", []],
      ["getVersion", []],
      ["getGenesisHash", []],
      // One call for the three accounts: devnet's public RPC refuses a batch that repeats getAccountInfo.
      ["getMultipleAccounts", [[LLM_DEVNET, LLM_DEVNET_MODEL, LLM_DEVNET_STORY], HEAD]],
      ["getSignaturesForAddress", [LLM_DEVNET, { limit: 10 }]],
    ]);
    if (slotR.error) throw slotR.error;
    const slot = slotR.result;
    const stat = (k, v, small) => `<div class="stat"><dt>${k}</dt><dd${small ? ' class="small"' : ""}>${v}</dd></div>`;
    const health = healthR.error ? `<span class="pill pill--bad">${esc(healthR.error.message)}</span>` : '<span class="pill pill--ok">Healthy</span>';

    // Where the Neuron LLM is deployed (Solana devnet, or a validator loaded with the same
    // program), the first screen is its own activity: the model, the first story, and the
    // program's latest transactions with the words each one wrote. The network's numbers follow.
    const [programAcc, modelAcc, storyAcc] = llmAccR.result?.value || [];
    if (programAcc) {
      const modelHead = modelAcc && b64bytes(modelAcc.data[0]), storyHead = storyAcc && b64bytes(storyAcc.data[0]);
      const model = modelHead && decodeLlmAccount(LLM_DEVNET, modelHead), story = storyHead && decodeLlmAccount(LLM_DEVNET, storyHead);
      const card = (href, k, v, addr) => `<a class="ex-card" href="${href}"><span class="ex-card__k">${k}</span><strong>${v}</strong><span class="mono">${esc(short(addr, 6))}</span></a>`;
      const sigs = llmSigsR.result || [];
      const sums = await summarize(sigs.map((x) => x.signature));
      let opening = null;
      if (story) {
        try { opening = await storyText(LLM_DEVNET_STORY, LLM_DEVNET_MODEL, { session: storyHead, model: modelHead }); } catch { /* card without the quote */ }
      }
      const clip = (t, max) => (t.length > max ? `${t.slice(0, max).replace(/\s+\S*$/, "")}…` : t);
      const rows = txRows(sigs, sums, [(x) => when(x.blockTime), (x, sum) => whatItDid(sum), (x) => status(x.err)]);
      const onDevnet = endpoint === DEVNET;
      render(`${tabs()}<div class="ex-title"><h1>${onDevnet ? "Neuron on Solana devnet" : "Neuron LLM on this network"}</h1><span class="mono">${esc(labelFor(endpoint))}</span></div>
        <p class="ex-lead">${onDevnet ? "Solana devnet is Solana's public test network. " : ""}The Neuron LLM runs here: its model is stored in one account, and every word of its stories is written by the transactions below. Open any of them to see what it wrote.</p>
        <div class="ex-cards">
          ${card(`#/address/${LLM_DEVNET_MODEL}`, "The model", model ? (model.locked ? `Locked · ${esc(model.size.toLocaleString())} bytes` : "Uploading") : "Not found here", LLM_DEVNET_MODEL)}
          ${card(`#/address/${LLM_DEVNET}`, "The program", "Neuron LLM", LLM_DEVNET)}
          ${card(`#/address/${LLM_DEVNET_STORY}`, "The first story", story ? `${esc(story.written.toLocaleString())} word pieces · ${story.done ? "finished" : "writing"}` : "Not found here", LLM_DEVNET_STORY)}
        </div>
        ${opening?.text ? `<blockquote class="ex-quote"><p>${opening.prompt ? `<span class="muted">${esc(opening.prompt)}</span>` : ""}${esc(clip(opening.text, 220))}</p><footer>The first story the model wrote on devnet${opening.prompt ? ", from the prompt in grey" : ""}. <a href="#/address/${LLM_DEVNET_STORY}">Read all of it</a></footer></blockquote>` : ""}
        ${panel("Neuron LLM transactions", rows
          ? `<div class="ex-scroll"><table class="ex-table"><thead><tr><th>Time</th><th>What it did</th><th>Result</th><th>Signature</th></tr></thead><tbody>${rows}</tbody></table></div>`
          : '<p class="empty">No transactions yet.</p>', `<a class="refresh" href="#/address/${LLM_DEVNET}">All transactions</a>`)}
        <h2 class="ex-sub">${esc(labelFor(endpoint))} right now</h2>
        <dl class="stats-grid">
          ${stat("Slot", esc(slot.toLocaleString()))}
          ${stat("Block height", heightR.error ? "—" : esc(heightR.result.toLocaleString()))}
          ${stat("Transactions", countR.error ? "—" : esc(countR.result.toLocaleString()))}
          ${stat("Status", health, true)}
        </dl>`);
      scheduleRefresh();
      return;
    }

    let html = `${tabs()}<div class="ex-title"><h1>Overview</h1><span class="mono">${esc(labelFor(endpoint))}</span></div>
      <dl class="stats-grid">
        ${stat("Slot", esc(slot.toLocaleString()))}
        ${stat("Block height", heightR.error ? "—" : esc(heightR.result.toLocaleString()))}
        ${stat("Transactions", countR.error ? "—" : esc(countR.result.toLocaleString()))}
        ${stat("Status", health, true)}
        ${stat("Version", versionR.error ? "—" : esc(versionR.result["solana-core"] || ""), true)}
        ${stat("Genesis", genesisR.error ? "—" : `<span title="${esc(genesisR.result)}">${esc(short(genesisR.result, 8))}</span>`, true)}
      </dl>`;

    let blocksHtml;
    try {
      const slots = (await rpc("getBlocks", [Math.max(0, slot - 24), slot])).slice(-15).reverse();
      const blocks = await rpcBatch(slots.map((s) => ["getBlock", [s, { transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: MAX_TX_VERSION }]]));
      const rows = slots.map((s, i) => {
        const b = blocks[i].result;
        if (!b) return "";
        return `<tr><td>${blockLink(s)}</td><td>${when(b.blockTime)}</td><td>${esc((b.signatures || []).length)}</td><td><span class="mono" title="${esc(b.blockhash)}">${esc(short(b.blockhash, 8))}</span></td></tr>`;
      }).join("");
      blocksHtml = rows
        ? `<div class="ex-scroll"><table class="ex-table"><thead><tr><th>Slot</th><th>Time</th><th>Transactions</th><th>Blockhash</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : '<p class="empty">No blocks yet.</p>';
    } catch (e) {
      if (!methodMissing(e)) throw e;
      blocksHtml = `<p class="empty">This RPC doesn't support <code>getBlocks</code> yet, so recent blocks can't be listed. Search for a transaction or address instead.</p>`;
    }
    const auto = `<label class="refresh"><input type="checkbox" data-auto ${refreshTimer !== false ? "checked" : ""}> Auto-refresh</label>`;
    render(html + panel("Recent blocks", blocksHtml, auto));
    const box = $("[data-auto]");
    box?.addEventListener("change", () => {
      refreshTimer = box.checked ? null : false;
      scheduleRefresh();
    });
    scheduleRefresh();
  }

  function scheduleRefresh() {
    if (typeof refreshTimer === "number") clearTimeout(refreshTimer);
    if (refreshTimer === false) return;
    if (route().name !== "home") { refreshTimer = null; return; }
    // Every 3 s against a local node; every 30 s against a remote RPC, well inside public rate
    // limits (devnet's public RPC limits each method separately).
    const every = isLocalUrl(endpoint) ? 3000 : endpoint === LIVE ? 5000 : 30000;
    const refresh = () => (endpoint === LIVE ? loadLive().then(viewLive) : viewHome());
    refreshTimer = setTimeout(() => { refreshTimer = null; if (route().name === "home" && !document.hidden) refresh().catch(() => {}); else scheduleRefresh(); }, every);
  }

  async function viewBlock(slotText) {
    const slot = Number(slotText);
    if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("That isn't a valid slot number.");
    let b;
    try {
      b = await rpc("getBlock", [slot, { encoding: "json", transactionDetails: "full", rewards: false, maxSupportedTransactionVersion: MAX_TX_VERSION }]);
    } catch (e) {
      if (methodMissing(e)) throw new Error("This RPC doesn't support getBlock yet.");
      throw e;
    }
    if (!b) throw new Error(`No block at slot ${slot}.`);
    const txs = b.transactions || [];
    txs.forEach((t) => llmSaid(t.meta?.logMessages)); // recognize the LLM program on a Neuron chain
    const rows = txs.map((t) => {
      const { keys } = txKeys(t);
      const progs = [...new Set(t.transaction.message.instructions.map((ix) => keys[ix.programIdIndex]))]
        .map((k) => (programs.has(k) ? `<span class="pill pill--neuron">${esc(label(k))}</span>` : esc(label(k) || short(k, 4)))).join(" ");
      return `<tr><td>${txLink(t.transaction.signatures[0])}</td><td>${status(t.meta?.err)}</td><td>${esc(sol(t.meta?.fee ?? 0))}</td><td>${esc((t.meta?.computeUnitsConsumed ?? 0).toLocaleString())}</td><td>${progs}</td></tr>`;
    }).join("");
    const neuron = b.neuron
      ? `<dt>State root</dt><dd class="mono">${esc(b.neuron.stateRoot)}</dd><dt>Transactions root</dt><dd class="mono">${esc(b.neuron.txRoot)}</dd>`
      : "";
    render(`<div class="ex-title"><h1>Block ${esc(slot.toLocaleString())}</h1>${slot > 0 ? `<a href="#/block/${slot - 1}">← ${esc((slot - 1).toLocaleString())}</a>` : ""} <a href="#/block/${slot + 1}">${esc((slot + 1).toLocaleString())} →</a></div>
      ${panel("Overview", `<dl class="kvs">
        <dt>Time</dt><dd>${b.blockTime ? `${when(b.blockTime)} <span class="muted">${esc(new Date(b.blockTime * 1000).toLocaleString())}</span>` : "—"}</dd>
        <dt>Blockhash</dt><dd class="mono">${esc(b.blockhash)}</dd>
        <dt>Parent</dt><dd>${blockLink(b.parentSlot)} <span class="mono muted">${esc(short(b.previousBlockhash, 8))}</span></dd>
        <dt>Block height</dt><dd>${esc(b.blockHeight ?? "—")}</dd>
        ${neuron}
        <dt>Transactions</dt><dd>${esc(txs.length)}</dd></dl>`)}
      ${panel("Transactions", rows ? `<div class="ex-scroll"><table class="ex-table"><thead><tr><th>Signature</th><th>Result</th><th>Fee</th><th>Compute</th><th>Programs</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="empty">No transactions in this block.</p>')}`);
  }

  function renderIx(d, inner = []) {
    const head = `<div class="ix__head"><strong>${esc(d.name)}</strong> ${d.neuron ? `<span class="pill pill--neuron">${esc(d.label)}</span>` : `<span class="pill pill--muted">${esc(d.label)}</span>`}${d.plain ? ` <span class="muted">${esc(d.plain)}</span>` : ""}</div>`;
    const args = d.args && Object.keys(d.args).length ? `<dl class="args">${Object.entries(d.args).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${show(v, k)}</dd>`).join("")}</dl>` : "";
    const ev = d.event ? `<dl class="args"><dt>event</dt><dd><strong>${esc(d.event.name)}</strong></dd>${Object.entries(d.event.fields).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${show(v, k)}</dd>`).join("")}</dl>` : "";
    const accts = d.accounts.length && !d.event ? `<dl class="args">${d.accounts.map((a, i) => `<dt>${esc(a.name || `account ${i}`)}</dt><dd>${addrLink(a.key)}</dd>`).join("")}</dl>` : "";
    const innerHtml = inner.length ? `<div class="ix__inner">${inner.map((x) => renderIx(x)).join("")}</div>` : "";
    return `<div class="ix">${head}${args}${ev}${accts}${innerHtml}</div>`;
  }

  // Every account a transaction uses, in index order: the message's own keys, then
  // (version 0) the addresses loaded from lookup tables, writable ones first.
  function txKeys(t) {
    const msg = t.transaction.message;
    const own = msg.accountKeys;
    const loadedW = t.meta?.loadedAddresses?.writable || [];
    const loadedR = t.meta?.loadedAddresses?.readonly || [];
    const h = msg.header;
    const writable = (i) => {
      if (i < h.numRequiredSignatures) return i < h.numRequiredSignatures - h.numReadonlySignedAccounts;
      if (i < own.length) return i < own.length - h.numReadonlyUnsignedAccounts;
      return i < own.length + loadedW.length;
    };
    return { keys: [...own, ...loadedW, ...loadedR], ownCount: own.length, writable };
  }

  // Version 1 messages carry compute settings in the message instead of Compute Budget instructions.
  const TX_CONFIG_LABELS = {
    computeUnitLimit: ["Compute unit limit", (v) => v.toLocaleString()],
    priorityFee: ["Priority fee", (v) => v.toLocaleString()],
    loadedAccountsDataSizeLimit: ["Loaded data limit", (v) => `${(v / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 })} MiB`],
    heapSize: ["Heap size", (v) => `${(v / 1024).toLocaleString()} KiB`],
  };
  function txVersionRows(t) {
    const msg = t.transaction.message;
    const version = t.version === undefined || t.version === "legacy" ? "legacy" : `v${t.version}`;
    let rows = `<dt>Version</dt><dd>${esc(version)}</dd>`;
    if (msg.addressTableLookups?.length) {
      rows += `<dt>Lookup tables</dt><dd>${msg.addressTableLookups.map((l) => addrLink(l.accountKey)).join(", ")}</dd>`;
    }
    for (const [k, v] of Object.entries(msg.transactionConfig || {})) {
      if (v === null || v === undefined) continue;
      const [name, fmt] = TX_CONFIG_LABELS[k] || [k, (x) => String(x)];
      rows += `<dt>${esc(name)}</dt><dd>${esc(typeof v === "number" ? fmt(v) : JSON.stringify(v))}</dd>`;
    }
    return rows;
  }

  async function viewTx(sig) {
    if (!isBase58(sig)) throw new Error("That isn't a valid transaction signature.");
    const t = await rpc("getTransaction", [sig, { encoding: "json", maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: "confirmed" }]);
    if (!t) throw new Error("Transaction not found (it may be too old, or not landed yet).");
    const said = llmSaid(t.meta?.logMessages); // also learns the LLM's address on a Neuron chain
    const msg = t.transaction.message;
    const { keys, ownCount, writable } = txKeys(t);
    const nSigners = msg.header.numRequiredSignatures;
    const innerBy = new Map((t.meta?.innerInstructions || []).map((g) => [g.index, g.instructions.map((ix) => decodeIx(ix, keys))]));
    const top = msg.instructions.map((ix, i) => ({ d: decodeIx(ix, keys), inner: innerBy.get(i) || [] }));

    // A StartSession carries the prompt: what the character sent the model this turn.
    const start = top.map((x) => x.d).find((d) => d.name === "StartSession" && d.prompt?.length);
    let sentHtml = "";
    if (start) {
      let text = null;
      try { text = tokensText(start.prompt, await llmVocab(start.accounts[1].key)); } catch { /* shown as a count */ }
      const speaker = live?.bySession.get(start.accounts[0]?.key);
      sentHtml = panel("What was sent to the model", `<div class="panel__body--pad">${text !== null ? `<p class="story">${esc(text)}</p>` : ""}<p class="fine">${speaker ? `${esc(speaker.name)}'s turn: ` : ""}${esc(start.prompt.length)} tokens of prompt, stored in this transaction. The Step transactions that follow run the model on it and write the answer into ${speaker ? `${esc(speaker.name)}'s` : "the"} session account.</p></div>`);
    }
    const cpiEvents = top.flatMap((x) => x.inner.filter((d) => d.event).map((d) => ({ program: programs.get(d.programId), name: d.event.name, fields: d.event.fields })));
    const events = [...cpiEvents, ...logEvents(t.meta?.logMessages)];
    const eventsHtml = events.length
      ? events.map((e) => `<div class="ix"><div class="ix__head"><strong>${esc(e.name)}</strong> <span class="pill pill--neuron">${esc(e.program?.label || "")}</span></div>${show(e.fields)}</div>`).join("")
      : "";

    const accRows = keys.map((k, i) => {
      const pre = t.meta?.preBalances?.[i], post = t.meta?.postBalances?.[i];
      const delta = pre !== undefined && post !== undefined ? post - pre : 0;
      const change = delta ? `<span class="${delta > 0 ? "pill pill--ok" : "pill pill--bad"}">${delta > 0 ? "+" : "−"}${esc(sol(Math.abs(delta)))}</span>` : "";
      const flags = [i < nSigners && "signer", writable(i) && "writable", i >= ownCount && "lookup table"].filter(Boolean).map((f) => `<span class="pill pill--muted">${f}</span>`).join(" ");
      return `<tr><td>${i}</td><td>${addrLink(k)}</td><td>${flags}</td><td>${change}</td></tr>`;
    }).join("");

    render(`<div class="ex-title"><h1>Transaction</h1><span class="mono">${esc(sig)}</span></div>
      ${panel("Overview", `<dl class="kvs">
        <dt>Result</dt><dd>${status(t.meta?.err)}${t.meta?.err ? ` <span class="mono muted">${esc(JSON.stringify(t.meta.err))}</span>` : ""}</dd>
        <dt>Block</dt><dd>${blockLink(t.slot)}</dd>
        <dt>Time</dt><dd>${t.blockTime ? `${when(t.blockTime)} <span class="muted">${esc(new Date(t.blockTime * 1000).toLocaleString())}</span>` : "—"}</dd>
        <dt>Fee</dt><dd>${esc(sol(t.meta?.fee ?? 0))}</dd>
        <dt>Compute units</dt><dd>${esc((t.meta?.computeUnitsConsumed ?? 0).toLocaleString())}</dd>
        ${txVersionRows(t)}
        <dt>Signed by</dt><dd>${keys.slice(0, nSigners).map((k) => addrLink(k)).join(", ")}</dd>
        <dt>Recent blockhash</dt><dd class="mono">${esc(msg.recentBlockhash)}</dd></dl>`)}
      ${sentHtml}
      ${said ? panel("What the model wrote", `<div class="panel__body--pad"><p class="story">${said.text ? esc(said.text) : '<span class="muted">No new words in this transaction (it ran the model’s inner layers).</span>'}</p><p class="fine">${esc(said.tokens)} word piece${said.tokens === 1 ? "" : "s"} (tokens) in this transaction.${said.done === 1 ? " The model ended the story here." : said.done === 2 ? " The story reached its length limit here." : ""}</p></div>`) : ""}
      ${eventsHtml ? panel("Neuron events", eventsHtml) : ""}
      ${panel("Instructions", top.map((x) => renderIx(x.d, x.inner)).join(""))}
      ${panel("Accounts", `<div class="ex-scroll"><table class="ex-table"><thead><tr><th>#</th><th>Address</th><th>Role</th><th>SOL change</th></tr></thead><tbody>${accRows}</tbody></table></div>`)}
      <details class="panel"><summary>Program logs (${esc((t.meta?.logMessages || []).length)})</summary><pre class="logs">${esc((t.meta?.logMessages || []).join("\n"))}</pre></details>`);
  }

  async function viewAddress(addr) {
    let valid = false;
    try { valid = b58decode(addr).length === 32; } catch { /* invalid */ }
    if (!valid) throw new Error("That isn't a valid address.");
    const [infoR, sigsR] = await rpcBatch([
      ["getAccountInfo", [addr, { encoding: "base64", commitment: "confirmed" }]],
      ["getSignaturesForAddress", [addr, { limit: 25 }]],
    ]);
    if (infoR.error) throw infoR.error;
    const info = infoR.result?.value;
    let html = `<div class="ex-title"><h1>${esc(label(addr) || "Account")}</h1><span class="mono">${esc(addr)}</span></div>`;

    if (!info) {
      html += panel("Overview", '<p class="empty">This account doesn’t exist (no lamports).</p>');
    } else {
      const data = b64bytes(info.data[0]);
      html += panel("Overview", `<dl class="kvs">
        <dt>Balance</dt><dd>${esc(sol(info.lamports))}</dd>
        <dt>Owner</dt><dd>${addrLink(info.owner, { full: true })}</dd>
        <dt>Executable</dt><dd>${info.executable ? "yes (program)" : "no"}</dd>
        <dt>Data</dt><dd>${esc(data.length.toLocaleString())} bytes</dd></dl>`);
      const neuron = decodeNeuronAccount(info.owner, data);
      const llmAcc = !neuron && decodeLlmAccount(info.owner, data);
      if (llmAcc) {
        html += panel(esc(llmAcc.title), fieldList(llmAcc.fields));
        if (llmAcc.kind === "session") html += await storyPanel(addr, llmAcc.fields.model.pubkey);
      } else if (neuron) {
        const ctx = {};
        if (neuron.fields.mint?.pubkey) ctx.decimals = await mintDecimals(neuron.fields.mint.pubkey);
        html += panel(`${esc(neuron.program.label)} · ${esc(neuron.name)}`, fieldList(neuron.fields, ctx));
      } else {
        const tok = decodeTokenAccount(info.owner, data);
        if (tok) {
          const ctx = tok.mint ? { decimals: await mintDecimals(tok.mint) } : { decimals: tok.fields.decimals };
          html += panel(tok.kind, fieldList(tok.fields, ctx));
        }
      }
    }

    if (sigsR.error) {
      html += panel("Transactions", methodMissing(sigsR.error)
        ? '<p class="empty">This RPC doesn’t support <code>getSignaturesForAddress</code> yet.</p>'
        : `<p class="empty">${esc(sigsR.error.message)}</p>`);
    } else {
      const rows = (sigsR.result || []).map((s) => `<tr><td>${txLink(s.signature)}</td><td>${blockLink(s.slot)}</td><td>${when(s.blockTime)}</td><td>${status(s.err)}</td></tr>`).join("");
      html += panel("Transactions", rows ? `<div class="ex-scroll"><table class="ex-table"><thead><tr><th>Signature</th><th>Block</th><th>Time</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="empty">No transactions yet.</p>');
    }
    render(html);
  }

  // A story's text comes straight from its accounts, in three small reads: the session holds
  // every token, and the model's vocabulary (the last part of the model account) turns tokens
  // into text. Offsets follow llm/core/src/layout.rs. Cheaper on a public RPC than fetching
  // dozens of transactions, and exactly what the program wrote.
  const align8 = (x) => (x + 7) & ~7;
  const vocabs = new Map();
  const HEAD = { encoding: "base64", dataSlice: { offset: 0, length: 160 } }; // model header + config, session header
  async function llmVocab(model, head) {
    if (vocabs.has(model)) return vocabs.get(model);
    head ||= b64bytes((await rpc("getAccountInfo", [model, HEAD])).value.data[0]);
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const blobLen = dv.getUint32(8, true);
    const u = (o) => dv.getUint32(96 + o, true);
    const c = { dim: u(4), hidden: u(8), layers: u(12), heads: u(16), kvHeads: u(20), vocab: u(24), seq: u(28), bos: u(36) };
    const hs = c.dim / c.heads, kv = c.kvHeads * hs;
    let cur = 0;
    const take = (n) => { const o = cur; cur = align8(o + n); return o; };
    const mat = (k, n) => { take(k * n); take(n * 4); take(n * 4); };
    take(c.dim * 4); mat(c.dim, c.dim); mat(c.dim, kv); mat(c.dim, kv); mat(c.dim, c.dim);
    take(c.dim * 4); mat(c.dim, c.hidden); mat(c.dim, c.hidden); mat(c.hidden, c.dim);
    const stride = cur;
    cur = 64; // model blob header
    take(stride * c.layers); take(c.dim * 4); mat(c.dim, c.vocab); take(c.seq * (hs / 2) * 8);
    const vocabOff = take((c.vocab + 1) * 4), piecesAt = cur - vocabOff;
    const tail = b64bytes((await rpc("getAccountInfo", [model, { encoding: "base64", dataSlice: { offset: 96 + vocabOff, length: blobLen - vocabOff } }])).value.data[0]);
    const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    const pieces = Array.from({ length: c.vocab }, (_, i) => tail.slice(piecesAt + tv.getUint32(i * 4, true), piecesAt + tv.getUint32(i * 4 + 4, true)));
    const v = { cfg: c, pieces };
    vocabs.set(model, v);
    return v;
  }
  /** Tokens -> text, as the program logs it (no space right after the start token). */
  function tokensText(tokens, { cfg, pieces }) {
    const bytes = [];
    let prev = null;
    for (const tok of tokens) {
      if (tok !== cfg.bos && tok < pieces.length) {
        let piece = pieces[tok];
        if (prev === cfg.bos && piece[0] === 32) piece = piece.slice(1);
        bytes.push(...piece);
      }
      prev = tok;
    }
    return new TextDecoder().decode(Uint8Array.from(bytes));
  }
  /** The prompt a StartSession sent, as text, when the model's vocabulary is already loaded. */
  const promptText = (ix) => {
    const v = ix?.prompt && vocabs.get(ix.accounts?.[1]?.key);
    return v ? tokensText(ix.prompt, v) : null;
  };

  /** { prompt, text } of a story session, as the program logs it (no space after the start token). */
  async function storyText(session, model, heads) {
    if (!heads) {
      const [s, m] = (await rpc("getMultipleAccounts", [[session, model], HEAD])).value;
      heads = { session: b64bytes(s.data[0]), model: b64bytes(m.data[0]) };
    }
    const { cfg, pieces } = await llmVocab(model, heads.model);
    const hv = new DataView(heads.session.buffer, heads.session.byteOffset + 32, 32);
    const n = hv.getUint32(16, true), nPrompt = hv.getUint32(20, true);
    const toks = b64bytes((await rpc("getAccountInfo", [session, { encoding: "base64", dataSlice: { offset: 32 + align8(96 + cfg.dim * 4), length: n * 2 } }])).value.data[0]);
    const tv = new DataView(toks.buffer, toks.byteOffset, toks.byteLength);
    const parts = [[], []];
    let prev = null;
    for (let i = 0; i < n; i++) {
      const tok = tv.getUint16(i * 2, true);
      if (tok !== cfg.bos && tok < pieces.length) {
        let piece = pieces[tok];
        if (prev === cfg.bos && piece[0] === 32) piece = piece.slice(1);
        parts[i < nPrompt ? 0 : 1].push(...piece);
      }
      prev = tok;
    }
    const dec = (b) => new TextDecoder().decode(Uint8Array.from(b));
    return { prompt: dec(parts[0]), text: dec(parts[1]) };
  }
  async function storyPanel(session, model) {
    try {
      const { prompt, text } = await storyText(session, model);
      if (!prompt && !text) return "";
      return panel("What this session holds", `<div class="panel__body--pad"><p class="story">${prompt ? `<span class="muted">${esc(prompt)}</span>` : ""}${esc(text)}</p><p class="fine">${prompt ? "Grey: the prompt sent to the model. White: what the model wrote. " : ""}${live?.bySession.has(session) ? "The terminal shows the line up to its closing quote; the model can write a few words past it before the Steps stop. " : ""}Read from this account's tokens and the model's vocabulary, exactly as the program stored them.</p></div>`);
    } catch { return ""; }
  }

  // ---------------------------------------------------------------- the live characters
  // Names for the chain the terminal's characters write on: its program, model and each
  // character's session, from the terminal server. Loaded before any view on that network.
  let live = null;
  async function loadLive() {
    const info = await (await fetch(`${LIVE}/info`, { cache: "no-store" })).json();
    if (live?.chain !== info.chain) txSummaries.clear(); // a fresh chain: new addresses
    live = info;
    learnLlm(info.program);
    LABELS[info.model] = "Neuron LLM model";
    live.bySession = new Map(info.cast.map((c) => [c.session, c]));
    for (const c of info.cast) LABELS[c.session] = `${c.name}'s session`;
    return info;
  }
  const who = (sum) => {
    const c = live?.bySession.get(sum?.ix?.accounts?.[0]?.key);
    return c ? esc(c.name) : '<span class="muted">—</span>';
  };

  async function viewLive() {
    const info = live || (await loadLive());
    const [slotR, sigsR] = await rpcBatch([
      ["getSlot", [{ commitment: "confirmed" }]],
      ["getSignaturesForAddress", [info.program, { limit: 15 }]],
    ]);
    if (slotR.error) throw slotR.error;
    try { await llmVocab(info.model); } catch { /* prompts shown as token counts */ }
    const sigs = sigsR.result || [];
    const sums = await summarize(sigs.map((x) => x.signature));
    const cards = info.cast.map((c) => `<a class="ex-card" href="#/address/${encodeURIComponent(c.session)}"><span class="ex-card__k">${esc(c.name)}</span><strong>${esc(c.lines.toLocaleString())} line${c.lines === 1 ? "" : "s"} on this chain</strong><span class="mono">session ${esc(short(c.session, 4))}</span></a>`).join("");
    const lines = info.turns.slice(0, 6).map((t) => {
      const [a, b] = t.slots || [];
      const blocks = a === undefined ? "—" : a === b ? `block ${blockLink(a)}` : `blocks ${blockLink(a)} to ${blockLink(b)}`;
      const said = t.who === "narrator" ? `<span class="said">${esc(t.line.length > 140 ? `${t.line.slice(0, 140)}…` : t.line)}</span>` : quote(t.line, 140); // narration isn't speech
      return `<tr><td>${esc(t.name)}</td><td>${said}</td><td>${t.promptTx ? `${txLink(t.promptTx, 6)}<div class="muted">the story so far, sent to the model</div>` : "—"}</td><td>${blocks}<div class="muted">${esc(t.stepTxs)} Step transactions</div></td></tr>`;
    }).join("");
    const rows = txRows(sigs, sums, [(x) => when(x.blockTime), (x, sum) => who(sum), (x, sum) => whatItDid(sum)]);
    render(`${tabs()}
      <div class="ex-title"><h1>The characters, live on Neuron Network</h1><span class="mono">chain #${esc(info.chain)} · slot ${esc(slotR.result.toLocaleString())}</span></div>
      <p class="ex-lead">Lily, Ben, Max and a narrator write a story together on Neuron Network, our own chain, and each one has its own session account. On every turn, the speaker sends the story so far to the model in one transaction. Step transactions then run the model until the line is written. Everything below is read from the chain as it happens.</p>
      <div class="ex-cards ex-cards--4">${cards}</div>
      ${panel("Latest lines: the prompt each character sent, and the blocks that wrote the answer", lines
        ? `<div class="ex-scroll"><table class="ex-table ex-lines"><thead><tr><th>Who</th><th>Line</th><th>Prompt</th><th>Written in</th></tr></thead><tbody>${lines}</tbody></table></div>`
        : '<p class="empty">The first line on this chain is being written.</p>')}
      ${panel("Latest transactions", rows
        ? `<div class="ex-scroll"><table class="ex-table"><thead><tr><th>Time</th><th>Who</th><th>What it did</th><th>Signature</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : '<p class="empty">No transactions yet.</p>', `<a class="refresh" href="#/address/${encodeURIComponent(info.program)}">All transactions</a>`)}
      <p class="fine">Neuron Network runs on our own server for now and isn't public: you can read it here, but you can't send to it. A fresh chain starts every few thousand turns, and the story carries on.</p>`);
    scheduleRefresh();
  }

  /** Two places to look: the live characters on Neuron Network, or Solana devnet. */
  const tabs = () => `<div class="ex-tabs" role="group" aria-label="Network">
      <button type="button" data-net="live" aria-pressed="${endpoint === LIVE}">Neuron Network, live</button>
      <button type="button" data-net="devnet" aria-pressed="${endpoint === DEVNET}">Solana devnet</button>
    </div>${fellBack && endpoint === DEVNET ? `<p class="fine ex-fallback">The live characters can't be reached right now, so this is Solana devnet. <button type="button" class="linklike" data-net="live">Try the live chain again</button></p>` : ""}`;
  view.addEventListener("click", (e) => {
    const b = e.target.closest("[data-net]");
    if (b && b.getAttribute("aria-pressed") !== "true") { fellBack = false; useEndpoint(b.dataset.net === "live" ? LIVE : DEVNET, ""); }
  });

  // ---------------------------------------------------------------- router
  function route() {
    const [, name = "", arg = ""] = (location.hash.replace(/^#/, "") || "/").split("/");
    if (name === "block") return { name: "block", arg: decodeURIComponent(arg) };
    if (name === "tx") return { name: "tx", arg: decodeURIComponent(arg) };
    if (name === "address") return { name: "address", arg: decodeURIComponent(arg) };
    return { name: "home" };
  }

  async function go() {
    const r = route();
    if (r.name !== "home" || !view.innerHTML.trim()) render('<p class="loading">Loading…</p>');
    try {
      if (endpoint === LIVE) {
        try {
          await loadLive();
        } catch {
          // Nobody picked the live chain, it was just the default: show devnet instead of an error.
          if (picked) throw new Unreachable();
          fellBack = true;
          endpoint = DEVNET;
          syncEndpointUi();
        }
      }
      if (r.name === "block") await viewBlock(r.arg);
      else if (r.name === "tx") await viewTx(r.arg);
      else if (r.name === "address") await viewAddress(r.arg);
      else if (endpoint === LIVE) await viewLive();
      else await viewHome();
      setDot(true);
    } catch (e) {
      if (e instanceof Unreachable) setDot(false);
      render(failure(e));
    }
  }

  // ---------------------------------------------------------------- search + endpoint
  // Postel's law: accept what people actually paste (a Solana Explorer or Solscan link, a slot
  // written with separators, stray spaces or quotes) and reduce it to a slot, signature or
  // address before deciding what it is.
  function normalizeQuery(raw) {
    let q = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
    const link = q.match(/\/(tx|address|account|block)\/([^/?#\s]+)/i);
    if (link) q = decodeURIComponent(link[2]);
    q = q.replace(/\s+/g, "");
    if (/^#?[\d,_]+$/.test(q) && /\d/.test(q)) q = q.replace(/[#,_]/g, "");
    return q;
  }

  $("[data-search]").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = normalizeQuery(e.target.elements.namedItem("q").value);
    if (!q) return;
    if (/^\d+$/.test(q)) location.hash = `#/block/${q}`;
    else if (isBase58(q) && q.length >= 80) location.hash = `#/tx/${q}`;
    else if (isBase58(q) && q.length >= 32) location.hash = `#/address/${q}`;
    else render(notice("<p>Enter a slot number, a transaction signature or an address.</p>"));
  });

  const toggle = $("[data-endpoint-toggle]");
  const panelEl = $("#endpoint-panel");
  const form = $("[data-endpoint-form]");
  const preset = $("[data-endpoint-preset]");
  const customRow = $("[data-custom-url]");
  const fld = (name) => form.elements.namedItem(name);
  const ENDPOINT_LABELS = { [LOCAL_ROLLUP]: "Neuron Network on this computer", [LOCAL_VALIDATOR]: "Validator on this computer", [DEVNET]: "Solana devnet", [LIVE]: "Neuron Network, live" };
  preset.insertBefore(new Option("Neuron Network, live: the chain the characters write on", LIVE), preset.options[0]);
  const labelFor = (url) => ENDPOINT_LABELS[url] || url.replace(/^https?:\/\//, "").replace(/[?#].*$/, "");
  function setDot(ok) {
    const dot = $("[data-endpoint-dot]");
    dot.className = `endpoint__dot ${ok ? "is-ok" : "is-bad"}`;
  }
  function syncEndpointUi() {
    $("[data-endpoint-label]").textContent = labelFor(endpoint);
    const isPreset = [...preset.options].some((o) => o.value === endpoint);
    preset.value = isPreset ? endpoint : "custom";
    customRow.hidden = isPreset;
    fld("url").value = isPreset ? "" : endpoint;
    fld("token").value = token;
  }
  toggle.addEventListener("click", () => {
    panelEl.hidden = !panelEl.hidden;
    toggle.setAttribute("aria-expanded", String(!panelEl.hidden));
  });
  preset.addEventListener("change", () => { customRow.hidden = preset.value !== "custom"; });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const url = preset.value === "custom" ? fld("url").value.trim() : preset.value;
    try { new URL(url); } catch { fld("url").focus(); return; }
    useEndpoint(url, fld("token").value.trim());
  });

  /** Switch the RPC this page reads, remember it, and reload the view. */
  function useEndpoint(url, tok) {
    endpoint = url;
    picked = true;
    token = tok;
    if (hasCredentials(endpoint)) {
      session.set("neuron-explorer-endpoint", endpoint);
      local.set("neuron-explorer-endpoint", "");
    } else {
      local.set("neuron-explorer-endpoint", endpoint);
      session.set("neuron-explorer-endpoint", "");
    }
    session.set("neuron-explorer-token", token);
    syncEndpointUi();
    panelEl.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    go();
  }

  window.addEventListener("hashchange", () => { window.scrollTo(0, 0); go(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && route().name === "home") scheduleRefresh(); });

  syncEndpointUi();
  loadIdls().then(go);
})();
