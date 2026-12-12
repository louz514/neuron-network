// Neuron Explorer: a dependency-free block explorer for Neuron Network, Solana devnet and any
// Solana-compatible RPC. It opens on Neuron Network, where the characters write their story.
// Every view is a stack of outlined sections that lead with what happened in plain words; the
// technical detail sits underneath, folded. Neuron accounts, instructions and events are
// decoded from the program IDLs in ./idl, and the LLM program (native, no IDL) by hand.
// Everything that comes from an RPC is escaped before it's rendered.
(() => {
  "use strict";

  // ---------------------------------------------------------------- utilities
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const short = (s, n = 6) => (s && s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s ?? "");
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const b64bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const num = (n) => Number(n).toLocaleString();
  const plural = (n, one, many = `${one}s`) => `${num(n)} ${Number(n) === 1 ? one : many}`;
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
  const when = (unix) => (unix ? `<span title="${esc(new Date(unix * 1000).toLocaleString())}">${esc(ago(unix))}</span>` : "—");
  const fullTime = (unix) => (unix ? `${when(unix)} <span class="muted">${esc(new Date(unix * 1000).toLocaleString())}</span>` : "—");

  const safeStore = (kind) => ({
    get(k) { try { return window[kind].getItem(k); } catch { return null; } },
    set(k, v) { try { v ? window[kind].setItem(k, v) : window[kind].removeItem(k); } catch { /* storage blocked */ } },
  });
  const local = safeStore("localStorage");
  const session = safeStore("sessionStorage");

  // ---------------------------------------------------------------- RPC
  // The explorer opens on Neuron Network, on the chain the terminal's characters write on.
  // Solana devnet, where the Neuron LLM runs as a Solana program, is one button away, and the
  // page falls back to it when the live chain can't be reached. Local nodes are under "Other…".
  const LOCAL_ROLLUP = "http://127.0.0.1:8999";
  const LOCAL_VALIDATOR = "http://127.0.0.1:8899";
  const DEVNET = "https://api.devnet.solana.com";
  // The chain the characters write on, through the terminal server's read-only window
  // (llm/terminal.cjs /rpc): proxied at /rpc on the site, or the local driver.
  const ON_LOCALHOST = ["localhost", "127.0.0.1", ""].includes(location.hostname);
  const LIVE = ON_LOCALHOST ? "http://127.0.0.1:4174/rpc" : `${location.origin}/rpc`;
  // ?network=live or ?network=devnet picks the network for this visit (the terminal links here).
  const NETWORK_PARAM = { live: LIVE, devnet: DEVNET }[new URLSearchParams(location.search).get("network")];
  const isLocalUrl = (url) => /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url);
  /** URLs that carry credentials (?api-key=…, user:pass@) are kept for this tab only, never in localStorage. */
  const hasCredentials = (url) => {
    try { const u = new URL(url); return Boolean(u.search || u.username || u.password); } catch { return true; }
  };
  const chosenEndpoint = NETWORK_PARAM || session.get("neuron-explorer-endpoint") || local.get("neuron-explorer-endpoint");
  let endpoint = chosenEndpoint || LIVE;
  // Whether someone picked this network (a link, a button, the menu), not just the default.
  let picked = Boolean(chosenEndpoint);
  // Set when the default (the live chain) couldn't be reached and the page fell back to devnet.
  let fellBack = false;
  let token = session.get("neuron-explorer-token") || "";
  let nextId = 1;

  class RpcError extends Error {
    constructor(message, code) { super(message); this.code = code; }
  }
  class Unreachable extends Error {}
  /** The network answered, but has no such thing to show; `to` is a block worth offering instead. */
  class Missing extends Error {
    constructor(message, to) { super(message); this.to = to; }
  }

  // Every navigation or network switch starts a new generation. A view still loading from an
  // older one (a refresh cut off by a click, or by a network switch) stops before it renders
  // or caches anything, so it can't draw over the page you went to or store another
  // network's answers.
  let gen = 0;
  class Stale extends Error {}
  const guard = (my) => { if (my !== gen) throw new Stale(); };

  /** Batched JSON-RPC, 25 calls per request (the live window's limit); results in call order. */
  async function rpcBatch(calls) {
    const out = [];
    for (let i = 0; i < calls.length; i += 25) {
      const chunk = calls.slice(i, i + 25).map(([method, params]) => ({ jsonrpc: "2.0", id: nextId++, method, params }));
      const headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      let res;
      try {
        res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(chunk.length === 1 ? chunk[0] : chunk) });
      } catch {
        throw new Unreachable();
      }
      if (res.status === 401) throw new RpcError("This network needs an access token (401). Add it under Other….", 401);
      if (!res.ok) throw new RpcError(`The network answered HTTP ${res.status}.`, res.status);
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
    NeuronPostQuantumKeys1111111111111111111111: "Post-Quantum Keys",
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

  // Field names as people read them. Anything not listed is turned from snake_case into words.
  const FIELD = {
    status: "Status", holds: "Holds", written: "This answer so far", model: "Model", authority: "Authority", max_length: "Longest story",
    // The LLM's own accounts say what their authority can do (decodeLlmAccount).
    restart_authority: "Can restart it", upload_authority: "Uploaded and locked by",
    parts: "Stored in", fingerprint: "Fingerprint", part: "Part", starts_at: "Starts at byte",
    sampling: "How it picks words", repetition: "Repeating itself", size: "Size", memory: "Memory", turn_limit: "Longest line", back_to: "Keeps", sha256: "Fingerprint (SHA-256)", prompt_tokens: "Prompt length",
    max_units: "Most units per Step", budget: "Compute budget", offset: "Offset", length: "Length",
    needed: "Needed to sign", key_fingerprint: "Key fingerprint", key_record: "Kept in",
    lamports: "Amount (lamports)", space: "Space (bytes)", units: "Compute units", microLamports: "Priority fee (micro-lamports per unit)",
  };
  const human = (k) => FIELD[k] || String(k).replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

  // ---------------------------------------------------------------- the Neuron LLM program
  // A native program with no IDL, decoded here. Its devnet address is fixed. On a Neuron Network
  // chain it's set at genesis, so the explorer also recognizes it by what it does: the summary
  // line every Step logs, the model it describes when it's locked, or an account it owns.
  const LLM_DEVNET = "BfH35VV5cSVsxqU16YJLJQSvSKQjygY5X12Hn8Me5yMt";
  const LLM_DEVNET_MODEL = "CutfHeMxCDB9ytiA9XrVRBepzjTmH42HPXtrpWrQJs7S";
  const LLM_DEVNET_STORY = "4pRrT19FnT8yGGDVRpTkXcGfkfT37HYLuWFYAgEjUSK1";
  const llm = new Set([LLM_DEVNET]);
  // The deployer is the program's upgrade authority, public on chain.
  Object.assign(LABELS, { [LLM_DEVNET]: "Language model program", [LLM_DEVNET_MODEL]: "Language model", [LLM_DEVNET_STORY]: "First story on devnet", "7fZRpXZvfPGBLoQnAKuMjsrWRY2qVRKk71QkeC4XJ4ot": "Neuron deployer" });
  const learnLlm = (id) => {
    if (!id) return;
    llm.add(id);
    LABELS[id] ||= "Language model program";
  };
  // Instruction = first byte (rollup/programs/neuron_llm/src/lib.rs).
  const LLM_IX = {
    0: ["InitModel", "Create the model account", ["model", "authority"]],
    1: ["WriteModel", "Upload part of the model", ["model", "authority"]],
    2: ["FinalizeModel", "Check the model and lock it for good", ["model", "authority"]],
    3: ["StartSession", "Start a turn: send the story so far to the model", ["session", "model", "authority"]],
    4: ["Step", "Run part of the model and write the next word pieces", ["session", "model"]],
    5: ["CloseModel", "Delete an unfinished model upload and return its deposit", ["model", "authority", "recipient"]],
    6: ["CloseSession", "Close a story session and return its deposit", ["session", "authority", "recipient"]],
    7: ["SealModel", "Hash and check part of a big model before it's locked", ["model", "authority"]],
    8: ["Append", "Ask the model the next question in the story", ["session", "model", "authority"]],
    9: ["StartSessionWith", "Start a story session that keeps its memory in parts", ["session", "model", "authority"]],
    10: ["Rewind", "Take back the words a line didn't use", ["session", "model", "authority"]],
  };
  // Accounts past the named ones: a model's later parts, or a session's memory parts.
  const LLM_EXTRA = { 4: "model or memory part", 6: "memory part", 9: "memory part" };
  const LLM_SUMMARY = /^units (\d+) tokens (\d+) pos (\d+) done (\d+)$/;
  const LLM_NOT_TEXT = /^(sha256 [0-9a-f]{64}|fingerprint [0-9a-f]{64}.*|Neuron LLM model: .*|prof\|.*)$/;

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
    out.accounts = accountKeys.map((key, i) => ({ key, name: def[2][i] ?? LLM_EXTRA[data[0]] ?? "model part" }));
    try {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (data[0] === 0) out.args = { size: `${num(dv.getUint32(1, true))} bytes` };
      if (data[0] === 1) out.args = { offset: num(dv.getUint32(1, true)), length: `${num(data.length - 5)} bytes` };
      if (data[0] === 3) {
        const temp = dv.getUint32(3, true);
        out.prompt = Array.from({ length: Math.floor((data.length - 19) / 2) }, (_, i) => dv.getUint16(19 + i * 2, true));
        out.args = {
          max_length: `${num(dv.getUint16(1, true))} word pieces`,
          sampling: temp === 0 ? "Greedy: always the likeliest next word" : `Temperature ${(temp / 65536).toFixed(2)}, min-p ${(dv.getUint32(7, true) / 65536).toFixed(2)}, seed ${dv.getBigUint64(11, true)}`,
          prompt_tokens: `${num((data.length - 19) / 2)} word pieces`,
        };
      }
      if (data[0] === 8) {
        out.prompt = Array.from({ length: Math.floor((data.length - 3) / 2) }, (_, i) => dv.getUint16(3 + i * 2, true));
        out.args = { turn_limit: `${num(dv.getUint16(1, true))} word pieces`, prompt_tokens: `${num(out.prompt.length)} word pieces` };
      }
      if (data[0] === 9) {
        const temp = dv.getUint32(7, true);
        out.prompt = Array.from({ length: Math.floor((data.length - 29) / 2) }, (_, i) => dv.getUint16(29 + i * 2, true));
        out.args = {
          max_length: `${num(dv.getUint16(1, true))} word pieces`,
          memory: `In parts of ${plural(dv.getUint16(3, true), "layer")}`,
          turn_limit: `${num(dv.getUint16(5, true))} word pieces`,
          sampling: temp === 0 ? "Greedy: always the likeliest next word" : `Temperature ${(temp / 65536).toFixed(2)}, min-p ${(dv.getUint32(11, true) / 65536).toFixed(2)}, seed ${dv.getBigUint64(15, true)}`,
          repetition: dv.getUint32(23, true) > 65536 ? `Recent words count ${(dv.getUint32(23, true) / 65536).toFixed(2)} times less (the last ${num(dv.getUint16(27, true))} word pieces)` : "No penalty",
          prompt_tokens: `${num(out.prompt.length)} word pieces`,
        };
      }
      if (data[0] === 10) out.args = { back_to: `The first ${num(dv.getUint32(1, true))} word pieces` };
      if (data[0] === 4) {
        const budget = dv.getUint32(3, true);
        out.args = { max_units: dv.getUint16(1, true) === 0xffff ? "As many as fit" : num(dv.getUint16(1, true)), budget: budget === 0 ? "Default" : num(budget) };
      }
    } catch { /* short data */ }
    return out;
  }

  /** The LLM's model and session accounts, recognized by their magic bytes. */
  function decodeLlmAccount(owner, data) {
    const ascii = (a, b) => String.fromCharCode(...data.slice(a, b));
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data.length >= 96 && ascii(0, 4) === "NMDL") {
      learnLlm(owner);
      const state = dv.getUint32(4, true), locked = state === 1;
      const n = Math.max(1, dv.getUint32(12, true));
      const fields = {
        status: locked ? "Locked. Nobody can change it." : state === 2 ? "Being checked before it's locked" : "Still uploading",
        size: `${num(dv.getUint32(8, true))} bytes`,
        upload_authority: { pubkey: b58encode(data.slice(16, 48)) },
      };
      // A model bigger than one account (10 MiB) lists the accounts holding its later parts, and
      // its fingerprint is SHA-256 chained over 1 MiB chunks rather than one SHA-256.
      if (n > 1) {
        fields.parts = `${n} accounts: this one and ${plural(n - 1, "part")}`;
        for (let i = 1; i < n && data.length >= 96 + 32 * i; i++) fields[`part ${i + 1}`] = { pubkey: b58encode(data.slice(96 + 32 * (i - 1), 96 + 32 * i)) };
        fields.fingerprint = locked ? `${hex(data.slice(48, 80))} (SHA-256 chained over 1 MiB chunks)` : "—";
      } else {
        fields.sha256 = locked ? hex(data.slice(48, 80)) : "—";
      }
      return { kind: "model", locked, size: dv.getUint32(8, true), parts: n, fields };
    }
    if (data.length >= 48 && ascii(0, 4) === "NMPT") {
      learnLlm(owner);
      const index = dv.getUint32(4, true);
      return { kind: "part", index, fields: {
        part: `Part ${index + 1} of a model's weights`,
        model: { pubkey: b58encode(data.slice(16, 48)) },
        starts_at: num(dv.getUint32(8, true)),
        size: `${num(dv.getUint32(12, true))} bytes`,
      } };
    }
    if (data.length >= 48 && ascii(0, 4) === "NSKV") {
      learnLlm(owner);
      return { kind: "memory", index: dv.getUint32(4, true), fields: {
        part: `Part ${dv.getUint32(4, true) + 1} of a story session's memory (the key/value cache of a few layers)`,
        session: { pubkey: b58encode(data.slice(16, 48)) },
        size: `${num(data.length - 48)} bytes`,
      } };
    }
    if (data.length >= 128 && ascii(32, 36) === "NSS1") {
      learnLlm(owner);
      const u32 = (o) => dv.getUint32(32 + o, true);
      // total: every word piece in the session (the prompt, which on the shared story session
      // holds the whole chapter so far, and the answer); written: the answer after the prompt.
      const temp = u32(28), done = u32(24), total = u32(16), written = total - u32(20), partLayers = u32(48);
      const fields = {
        status: done === 1 ? "Finished. The model ended its line." : done === 2 ? "Finished. It ran out of room." : done === 3 ? "Paused. The line reached its length limit." : "Being written now",
        holds: `${num(total)} word pieces`,
        written: `${num(written)} word pieces`,
        model: { pubkey: b58encode(data.slice(96, 128)) },
        restart_authority: { pubkey: b58encode(data.slice(0, 32)) },
        max_length: `${num(u32(4))} word pieces`,
        sampling: temp === 0 ? "Greedy: always the likeliest next word" : `Temperature ${(temp / 65536).toFixed(2)}, seeded`,
      };
      if (partLayers) fields.memory = `Kept in parts of ${plural(partLayers, "layer")} each, beside this account`;
      return { kind: "session", written, total, done, fields };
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
          // On the live chain, whoever signs the prompts is the terminal that runs the story.
          if (endpoint === LIVE && ix?.name === "StartSession" && ix.accounts[2]) LABELS[ix.accounts[2].key] ||= "The terminal";
          txSummaries.set(chunk[j], { ix, said, err: t.meta?.err, time: t.blockTime, slot: t.slot });
        });
      } catch { break; /* shown without summaries */ }
    }
    return sigs.map((s) => txSummaries.get(s));
  }
  const quote = (text, max = 90) => {
    const t = String(text).replace(/\s+/g, " ").trim();
    return t ? `<span class="said">“${esc(t.length > max ? `${t.slice(0, max)}…` : t)}”</span>` : "";
  };

  /** What one LLM transaction did, as a short kind (for the pill) and a plain sentence. A word
   *  piece takes six units of work and a Step on Solana fits about two, so most Steps there
   *  write nothing yet: they say so instead of "0 words". */
  function describe(sum) {
    if (!sum) return { kind: "Loading", tone: "muted", html: '<span class="muted">Still loading (the network is busy). It fills in on the next refresh.</span>' };
    if (!sum.ix) return { kind: "Other", tone: "muted", html: '<span class="muted">Not a language model transaction</span>' };
    const { ix, said } = sum;
    switch (ix.name) {
      case "StartSession": {
        const text = promptText(ix);
        const tail = text ? text.replace(/\s+/g, " ").slice(-70) : "";
        return { kind: "Prompt", tone: "neuron", html: `Sent the story so far to the model <span class="muted">(${plural(ix.prompt?.length || 0, "word piece")})</span>${tail ? ` <span class="said muted">“…${esc(tail)}”</span>` : ""}` };
      }
      case "Step":
        if (said?.tokens > 0) return { kind: "Wrote", tone: "ok", html: said.text.trim() ? quote(said.text) : plural(said.tokens, "word piece") };
        if (said?.done) return { kind: "Finished", tone: "muted", html: '<span class="muted">Nothing left to write. The line was already finished.</span>' };
        return { kind: "Working", tone: "muted", html: `<span class="muted">${endpoint === DEVNET ? "Ran part of the model. Each word piece takes about three of these on Solana." : live?.shared ? "Ran part of the model's layers. A word takes about eight of these, and only the last one writes it." : "Read the prompt into the model. No new word yet."}</span>` };
      case "Append":
      case "StartSessionWith": {
        const q = chatQuestion(promptText(ix));
        const first = ix.name === "StartSessionWith" ? "Started the story session and asked" : "Asked the model";
        return { kind: "Asked", tone: "neuron", html: q ? `${first} <span class="said">“${esc(q)}”</span>` : `${first} the next question <span class="muted">(${plural(ix.prompt?.length || 0, "word piece")})</span>` };
      }
      case "Rewind": return { kind: "Trimmed", tone: "muted", html: "Took back the words the line didn't use, so the story keeps only what was shown" };
      case "CloseSession": return { kind: "Closed", tone: "muted", html: "Closed a story session and returned its deposit" };
      case "CloseModel": return { kind: "Closed", tone: "muted", html: "Deleted an unfinished model upload and returned its deposit" };
      case "InitModel": return { kind: "Setup", tone: "muted", html: "Created the model account" };
      case "WriteModel": return { kind: "Upload", tone: "muted", html: "Uploaded part of the model" };
      case "FinalizeModel": return { kind: "Locked", tone: "ok", html: "Checked the model and locked it for good" };
      default: return { kind: "Other", tone: "muted", html: esc(ix.plain || ix.name) };
    }
  }
  const kindPill = (d) => `<span class="pill pill--${d.tone} kind">${esc(d.kind)}</span>`;
  const failedPill = '<span class="pill pill--bad">Failed</span>';

  const label = (key) => LABELS[key];
  const addrLink = (key, opts = {}) => {
    if (!key) return "—";
    const l = label(key);
    // A label that opens with "The" reads wrong in the middle of a sentence.
    const text = opts.full ? key : l ? (opts.inSentence ? l.replace(/^The /, "the ") : l) : short(key, 6);
    return `<a class="mono" href="#/address/${encodeURIComponent(key)}" title="${esc(key)}">${esc(text)}</a>${l && opts.full ? ` <span class="pill pill--muted">${esc(l)}</span>` : ""}`;
  };
  const txLink = (sig, n = 6) => `<a class="mono" href="#/tx/${encodeURIComponent(sig)}" title="${esc(sig)}">${esc(short(sig, n))}</a>`;
  const blockLink = (slot) => `<a class="mono" href="#/block/${encodeURIComponent(slot)}">${esc(num(slot))}</a>`;
  const copyBtn = (value) => `<button type="button" class="copy" data-copy="${esc(value)}">Copy</button>`;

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
      return `<dl class="args">${Object.entries(value).map(([k, v]) => `<dt>${esc(human(k))}</dt><dd>${show(v, k, ctx)}</dd>`).join("")}</dl>`;
    }
    return esc(value);
  }
  const fieldList = (obj, ctx) => `<dl class="kvs">${Object.entries(obj).map(([k, v]) => `<dt>${esc(human(k))}</dt><dd>${typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? `<span class="mono">${esc(v)}</span>` : show(v, k, ctx)}</dd>`).join("")}</dl>`;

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
    } else if (programId === PQ_PROGRAM && data.length) {
      decodePqIx(out, data, accountKeys);
    }
    return out;
  }

  // Post-quantum keys on Neuron Network (rollup/sequencer/src/pq.rs). A signer can register a
  // second, post-quantum key; an Attest instruction carries that key's signature over the
  // whole transaction, next to the signer's ordinary (Ed25519) one.
  const PQ_PROGRAM = "NeuronPostQuantumKeys1111111111111111111111";
  const pqScheme = (b) => (b === 1 ? "ML-DSA-44" : `scheme ${b}`);
  /** An address's post-quantum key, from its record on the chain: null if it has none (or
   *  this isn't Neuron Network, or the browser can't hash here). The record sits at the
   *  seeded address the chain derives: sha256(address, "pq", the keys program). */
  async function pqRecord(addr) {
    if (endpoint === DEVNET || (endpoint === LIVE && live?.keysFrom == null) || !globalThis.crypto?.subtle) return null;
    try {
      const seeded = new Uint8Array([...b58decode(addr), ...new TextEncoder().encode("pq"), ...b58decode(PQ_PROGRAM)]);
      const record = b58encode(new Uint8Array(await crypto.subtle.digest("SHA-256", seeded)));
      const info = (await rpc("getAccountInfo", [record, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 74 } }])).value;
      if (!info || info.owner !== PQ_PROGRAM) return null;
      const head = b64bytes(info.data[0]);
      // Version 1, and the record names the address it belongs to.
      if (head.length < 74 || head[0] !== 1 || b58encode(head.slice(8, 40)) !== addr) return null;
      return { record, scheme: pqScheme(head[1]), required: (head[2] & 1) === 1, fingerprint: hex(head.slice(40, 72)) };
    } catch { return null; }
  }
  const pqPanel = (key) => section("Post-quantum key", "A second key for this address, of a kind built to hold up against quantum computers.", panel(fieldList({
    scheme: key.scheme,
    needed: key.required ? "Yes. Nothing this address signs is accepted without this key's signature too." : "Not yet. The key is registered, and an ordinary signature is still enough.",
    key_fingerprint: key.fingerprint,
    key_record: { pubkey: key.record },
  })));
  function decodePqIx(out, data, accountKeys) {
    const owner = accountKeys[1] ? { pubkey: accountKeys[1] } : null;
    if (data[0] === 3 && data.length > 66) {
      const signer = b58encode(data.slice(2, 34));
      out.name = "Attest";
      out.plain = "a post-quantum signature over this transaction";
      out.pq = { signer, scheme: pqScheme(data[1]) };
      out.args = { signer: { pubkey: signer }, scheme: pqScheme(data[1]), key_fingerprint: { bytes: data.slice(34, 66) }, signature: `${num(data.length - 66)} bytes` };
      out.accounts = [];
    } else if (data[0] === 0 && data.length > 2) {
      out.name = "Register";
      out.plain = "adds a post-quantum key to an account";
      out.args = { owner, scheme: pqScheme(data[1]), public_key: `${num(data.length - 2)} bytes` };
      out.accounts = accountKeys.slice(0, 1).map((key) => ({ key, name: "key record" }));
    } else if (data[0] === 1 && data.length === 34) {
      out.name = "SetRequired";
      out.plain = data[1] ? "from the next block, this account's transactions need its post-quantum signature" : "this account's post-quantum signature is optional again";
      out.args = { owner, required: data[1] === 1, key_fingerprint: { bytes: data.slice(2, 34) } };
      out.accounts = accountKeys.slice(0, 1).map((key) => ({ key, name: "key record" }));
    } else if (data[0] === 2 && data.length > 34) {
      out.name = "Rotate";
      out.plain = "replaces an account's post-quantum key";
      out.args = { owner, scheme: pqScheme(data[1]), old_key_fingerprint: { bytes: data.slice(2, 34) }, new_public_key: `${num(data.length - 34)} bytes` };
      out.accounts = accountKeys.slice(0, 1).map((key) => ({ key, name: "key record" }));
    } else out.name = `instruction ${data[0]}`;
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

  // ---------------------------------------------------------------- page pieces
  const view = $("[data-view]");
  const render = (html) => { view.innerHTML = html; };
  // The page area never collapses while a page loads, so the glossary and footer below it
  // don't jump into view and back. It keeps the last page's height until the next one is drawn,
  // and always reaches at least the bottom of the screen.
  const screenFloor = () => Math.max(0, Math.round(innerHeight - (view.getBoundingClientRect().top + scrollY)));
  const holdHeight = () => { view.style.minHeight = `${Math.max(view.offsetHeight, screenFloor())}px`; };
  const releaseHeight = () => { view.style.minHeight = `${screenFloor()}px`; };
  releaseHeight();
  /** An outlined section: a title, one sentence saying what it shows, then the body. */
  let sectionN = 0;
  const section = (title, desc, body, more = "") => {
    const id = `s${++sectionN}`;
    return `<section class="ex-section" aria-labelledby="${id}"><div class="ex-section__head"><div><h2 id="${id}">${title}</h2>${desc ? `<p>${desc}</p>` : ""}</div>${more}</div>${body}</section>`;
  };
  const panel = (body) => `<div class="panel">${body}</div>`;
  const folded = (title, count, body) => `<details class="panel"><summary>${title}${count !== null ? ` <span class="muted">(${esc(count)})</span>` : ""}</summary>${body}</details>`;
  const stat = (k, v, hint = "", small = false) => `<div class="stat"><dt>${k}</dt><dd${small ? ' class="small"' : ""}>${v}${hint ? `<span class="stat__hint">${hint}</span>` : ""}</dd></div>`;
  const status = (err) => (err ? `<span class="pill pill--bad" title="${esc(JSON.stringify(err))}">Failed</span>` : '<span class="pill pill--ok">Success</span>');
  const notice = (html) => `<div class="notice">${html}</div>`;
  const table = (heads, rows, empty) => (rows
    ? `<div class="ex-scroll"><table class="ex-table ex-table--stack"><thead><tr>${heads.map((h) => (typeof h === "string" ? `<th>${h}</th>` : `<th class="${h.cls}">${h.text}</th>`)).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="empty">${empty}</p>`);
  const td = (labelText, html, cls = "") => `<td data-label="${esc(labelText)}"${cls ? ` class="${cls}"` : ""}>${html}</td>`;
  const networkName = () => (endpoint === LIVE ? "Neuron Network" : endpoint === DEVNET ? "Solana devnet" : labelFor(endpoint));
  const crumbs = (here) => `<nav class="crumbs" aria-label="Breadcrumb"><a href="#/">${esc(networkName())}</a><span aria-hidden="true">›</span><span aria-current="page">${esc(here)}</span></nav>`;
  /** The plain sentence a detail page opens with, and a few facts under it. */
  const summary = (text, facts, tone = "") => `<div class="summary${tone ? ` is-${tone}` : endpoint === DEVNET ? " is-solana" : ""}"><p class="summary__text">${text}</p>${facts.length ? `<dl class="summary__facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>` : ""}</div>`;

  // Rows that appear on a refresh flash once, so new activity is easy to spot. Only the keys
  // shown in the last render are kept, so a tab left open doesn't collect them forever.
  const seen = { key: null, prev: new Set(), first: true };
  function freshness(viewKey) {
    if (seen.key !== viewKey) { seen.key = viewKey; seen.prev = new Set(); seen.first = true; }
    const next = new Set();
    const isNew = (k) => {
      next.add(k);
      return !seen.first && !seen.prev.has(k) ? " is-new" : "";
    };
    return { isNew, done: () => { seen.prev = next; seen.first = false; } };
  }

  // Every failure says what happened in plain words and offers a way on: try again, or read
  // Solana devnet, which always has the LLM program. Developer detail comes last, smaller.
  function failure(e) {
    const button = (attr, text, primary) => `<button type="button" class="btn btn--small ${primary ? "btn--primary" : "btn--secondary"}" ${attr}>${text}</button>`;
    const actions = (...b) => `<p class="notice__actions">${b.filter(Boolean).join("")}</p>`;
    const onDevnet = endpoint === DEVNET;
    const toDevnet = (primary) => (onDevnet ? "" : button("data-use-devnet", "Read Solana devnet instead", primary));
    const nodeHelp = `<p class="notice__tech">To start a <code>neuron-node</code>: <code>npm run rollup:node</code>. If one is running, check that this page's origin, <span class="mono">${esc(location.origin)}</span>, is listed in its <code>rpc_cors_origins</code>.</p>`;
    if (e instanceof Unreachable) {
      if (endpoint === LOCAL_ROLLUP) return notice(`<p><strong>Neuron Network isn't running on this computer.</strong></p>${actions(toDevnet(true), button("data-retry", "Try again"))}${nodeHelp}`);
      if (endpoint === LIVE) return notice(`<p><strong>The live characters can't be reached right now.</strong> The server may be restarting. Try again in a minute.</p>${actions(button("data-retry", "Try again", true), toDevnet())}`);
      if (onDevnet) return notice(`<p><strong>Can't reach Solana's devnet right now.</strong> It may be busy. Try again in a few seconds.</p>${actions(button("data-retry", "Try again", true))}`);
      return notice(`<p><strong>Can't reach <span class="mono">${esc(labelFor(endpoint))}</span>.</strong></p>${actions(button("data-retry", "Try again", true), toDevnet())}${isLocalUrl(endpoint) ? nodeHelp : ""}`);
    }
    if (e instanceof RpcError && (e.code === 429 || e.code >= 500)) {
      const who = onDevnet ? "Solana's devnet is busy." : `<span class="mono">${esc(labelFor(endpoint))}</span> is busy.`;
      return notice(`<p><strong>${who}</strong> Try again in a few seconds.</p>${actions(button("data-retry", "Try again", true), toDevnet())}<p class="notice__tech">The server answered HTTP ${esc(e.code)}.</p>`);
    }
    if (e instanceof Missing) return notice(`<p><strong>${esc(e.message)}</strong></p>${actions(e.to ? `<a class="btn btn--small btn--primary" href="#/block/${esc(encodeURIComponent(e.to))}">Go to block ${esc(num(e.to))}</a>` : "", `<a class="btn btn--small btn--secondary" href="#/">Back to ${esc(networkName())}</a>`)}`);
    if (e instanceof RpcError) return notice(`<p><strong>${esc(e.message || String(e))}</strong></p>${actions(button("data-retry", "Try again", true))}`);
    return notice(`<p><strong>${esc(e.message || String(e))}</strong></p>${actions(`<a class="btn btn--small btn--secondary" href="#/">Back to ${esc(networkName())}</a>`)}`);
  }
  view.addEventListener("click", (e) => {
    if (e.target.closest("[data-retry]")) go();
    else if (e.target.closest("[data-use-devnet]")) useEndpoint(DEVNET, "");
  });
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    navigator.clipboard?.writeText(b.dataset.copy).then(() => {
      b.textContent = "Copied";
      setTimeout(() => { b.textContent = "Copy"; }, 1500);
    }).catch(() => {});
  });

  // ---------------------------------------------------------------- the live characters
  // Names for the chain the terminal's characters write on: its program, model and each
  // character's session, from the terminal server. Loaded before any view on that network.
  let live = null;
  async function loadLive() {
    const info = await (await fetch(`${LIVE}/info`, { cache: "no-store" })).json();
    if (live?.chain !== info.chain) { txSummaries.clear(); blockCache.clear(); } // a fresh chain: new addresses
    live = info;
    learnLlm(info.program);
    LABELS[info.model] = "Language model";
    (info.parts || []).forEach((p, i) => { LABELS[p] = `Language model, part ${i + 2}`; });
    // One session per character, or (a chat model) one story session they all share.
    live.shared = Boolean(info.session);
    live.bySession = live.shared ? new Map() : new Map(info.cast.map((c) => [c.session, c]));
    if (live.shared) {
      LABELS[info.session] = "The story session";
      (info.cacheParts || []).forEach((p, i) => { LABELS[p] = `The story's memory, part ${i + 1}`; });
    } else for (const c of info.cast) LABELS[c.session] = `${c.name}'s session`;
    // Where the chain has post-quantum keys, each voice co-signs its turns with a key of its
    // own. `keysFrom` is the first block under them (null: the chain doesn't have them).
    live.keysFrom = info.keys ? info.keys.from ?? 0 : null;
    live.bySigner = new Map(info.cast.filter((c) => c.signer).map((c) => [c.signer, c]));
    for (const c of live.bySigner.values()) LABELS[c.signer] = `${c.name}'s key`;
    if (info.keys?.steps) LABELS[info.keys.steps] = "Pays for the model's Steps";
    // The sessions' authority is the terminal: it signs every prompt and pays every fee.
    if (terminalChain !== info.chain && info.cast[0]) {
      try {
        const head = b64bytes((await rpc("getAccountInfo", [info.cast[0].session, { encoding: "base64", dataSlice: { offset: 0, length: 32 } }])).value.data[0]);
        LABELS[b58encode(head)] = "The terminal";
        terminalChain = info.chain;
      } catch { /* shown as an address */ }
    }
    return info;
  }
  let terminalChain = null;
  const speaker = (key) => (endpoint === LIVE ? live?.bySession.get(key) : null);
  const whoOf = (sum) => speaker(sum?.ix?.accounts?.[0]?.key);
  /** The line a block (or a transaction in it) belonged to. A turn's prompt lands in its first
   *  slot; the terminal reports the slots up to the line's last word, and its remaining Steps
   *  spill into the next block or two. The next turn starts five blocks after the first, so
   *  they never overlap. Callers check for empty blocks (the pause) first. */
  // A chat-model terminal reports a line's blocks through its last transaction, so nothing spills.
  const tail = () => (live?.shared ? 0 : 2);
  const turnAt = (slot) => (endpoint === LIVE && live ? live.turns.find((t) => t.slots && slot >= t.slots[0] && slot <= t.slots[1] + tail()) : null);

  // Recent blocks, cached by slot (a confirmed block never changes), so a refresh only fetches new ones.
  const blockCache = new Map();
  async function recentBlocks(slot, n, my = gen) {
    let slots;
    try { slots = await rpc("getBlocks", [Math.max(0, slot - n + 1), slot]); } catch { return []; }
    const missing = slots.filter((s) => !blockCache.has(s));
    if (missing.length) {
      const got = await rpcBatch(missing.map((s) => ["getBlock", [s, { transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: MAX_TX_VERSION }]]));
      guard(my); // a newer view took over, maybe on another network: cache nothing
      got.forEach((r, i) => { if (r.result) blockCache.set(missing[i], { slot: missing[i], time: r.result.blockTime, n: (r.result.signatures || []).length }); });
    }
    for (const k of blockCache.keys()) if (k < slot - 400) blockCache.delete(k);
    return slots.map((s) => blockCache.get(s)).filter(Boolean);
  }

  /** The line a character is writing right now, read from their session account. A character's
   *  line ends at the closing quote and the narrator's at the end of the sentence's line; the
   *  model may write a little past either before its Steps stop. */
  async function nowWriting(info, heads, i) {
    const raw = heads?.[i];
    if (!raw) return null;
    const head = b64bytes(raw.data[0]);
    if (head.length < 64 || String.fromCharCode(...head.slice(32, 36)) !== "NSS1") return null;
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const c = info.cast[i];
    let text = "";
    try { text = (await storyText(c.session, info.model, { session: head })).text; } catch { /* shown without text */ }
    if (live.shared && c.id !== "narrator") {
      // A chat model's answer: the line is what it puts in quotes (chatLine in llm/characters.cjs).
      const q = text.indexOf('"');
      text = q < 0 ? "" : text.slice(q + 1).split('"')[0];
    }
    // Cut where the terminal cuts (cutSpeech in llm/terminal.cjs): a character's line ends at
    // the closing quote or the first line break, whichever comes first.
    const end = c.id === "narrator" ? text.indexOf("\n") : text.search(/["\n]/);
    return { c, written: dv.getUint32(32 + 16, true) - dv.getUint32(32 + 20, true), text: end >= 0 ? text.slice(0, end) : text };
  }

  /** Every transaction behind one line, grouped by what it did: the prompt, the Steps that read
   *  it into the model, the Steps that wrote the words, and the Steps that came after the line
   *  was finished. Fetched once per turn, from the line's blocks. */
  const turnCache = new Map();
  async function turnPhases(t, my = gen) {
    const key = `${live.chain}:${t.n}`;
    if (turnCache.has(key)) return turnCache.get(key);
    const lastSlot = t.slots[1] + tail();
    const slots = [];
    for (let s = t.slots[0]; s <= lastSlot; s++) slots.push(s);
    const [tipR, ...got] = await rpcBatch([
      ["getSlot", [{ commitment: "confirmed" }]],
      ...slots.map((s) => ["getBlock", [s, { encoding: "json", transactionDetails: "full", rewards: false, maxSupportedTransactionVersion: MAX_TX_VERSION }]]),
    ]);
    guard(my);
    const phases = { prompt: [], reading: [], writing: [], finished: [], trimmed: [] };
    got.forEach((r, i) => {
      for (const tx of r.result?.transactions || []) {
        const { keys } = txKeys(tx);
        const ix = tx.transaction.message.instructions.map((x) => decodeIx(x, keys)).find((d) => llm.has(d.programId));
        if (!ix || ix.accounts?.[0]?.key !== t.session) continue;
        const said = llmSaid(tx.meta?.logMessages);
        const item = { sig: tx.transaction.signatures[0], slot: slots[i], said, ix };
        if (["StartSession", "StartSessionWith", "Append"].includes(ix.name)) phases.prompt.push(item);
        else if (ix.name === "Rewind") phases.trimmed.push(item);
        else if (ix.name === "Step") (said?.tokens > 0 ? phases.writing : said?.done ? phases.finished : phases.reading).push(item);
      }
    });
    // A line is published at its last word, before its last Steps' blocks exist (they answer
    // "not available"). Keep the result only once the tip is past every block of the line and
    // each one came back; until then it's fetched again on the next refresh.
    if (tipR.result >= lastSlot && got.every((r) => r.result)) {
      turnCache.set(key, phases);
      for (const k of [...turnCache.keys()].slice(0, -8)) turnCache.delete(k);
    }
    return phases;
  }
  function phasesTable(t, phases) {
    const range = (items) => {
      const a = items[0].slot, b = items[items.length - 1].slot;
      return a === b ? blockLink(a) : `${blockLink(a)} to ${blockLink(b)}`;
    };
    const written = phases.writing.map((x) => x.said?.text || "").join("");
    const tokens = phases.writing.reduce((n, x) => n + (x.said?.tokens || 0), 0);
    const p = phases.prompt[0]?.ix;
    const prompt = p ? promptText(p) : null;
    const question = p && p.name !== "StartSession" ? chatQuestion(prompt) : null;
    const stages = [
      question
        ? ["Asked", "neuron", phases.prompt, `Asked the model <span class="said">“${esc(question)}”</span>. Only the question is new: the story before it is already in the session.`]
        : ["Prompt", "neuron", phases.prompt, `Sent the story so far to the model${p?.prompt ? `, ${esc(plural(p.prompt.length, "word piece"))} long` : ""}.${prompt ? ` <span class="said muted">“…${esc(prompt.replace(/\s+/g, " ").slice(-60))}”</span>` : ""}`],
      ["Reading", "muted", phases.reading, live?.shared ? "Ran the model's layers, on the question and then on each new word. A word takes about eight of these, and only the last one writes it." : "Ran the prompt through the model's layers. No words come out yet."],
      ["Writing", "ok", phases.writing, `Wrote ${esc(plural(tokens, "word piece"))}: ${quote(written, 400)}`],
      ["Done", "muted", phases.finished, "The line was already finished, so these did nothing."],
      ["Trimmed", "muted", phases.trimmed, "Took back the words the line didn't use (or a draw that came out empty or repeated a line), so the story the model reads holds only what was shown."],
    ].filter(([, , items]) => items.length);
    const rows = stages.map(([kind, tone, items, what]) => `<tr>${td("Stage", `<span class="pill pill--${tone} kind">${kind}</span>`)}${td("Transactions", esc(num(items.length)), "num")}${td("Blocks", range(items))}${td("What happened", what, "wide")}${td("First one", txLink(items[0].sig, 4))}</tr>`).join("");
    const note = !phases.finished.length ? "" : live?.shared
      ? `<p class="fine panel__pad">A Step that lands after the answer is finished finds nothing to do. Words the model wrote past the line are taken back (Trimmed).</p>`
      : `<p class="fine panel__pad">The terminal sends the same number of Steps every turn. Once the line is finished, the rest have nothing left to do. The model also writes a few words past the closing quote, which the story leaves out.</p>`;
    return table(["Stage", { text: "Transactions", cls: "num" }, "Blocks", "What happened", "First one"], rows, "This line's transactions aren't available yet.") + note;
  }

  /** Latest-transactions table. Consecutive rows that say the same thing fold into one. */
  function txTable(sigs, sums, { withWho = false, withBlock = false, mark = null, max = 10 } = {}) {
    const groups = [];
    sigs.forEach((x, i) => {
      const sum = sums[i];
      const d = describe(sum);
      const who = whoOf(sum);
      const key = [d.kind, d.html, who?.id, Boolean(x.err)].join("|");
      const g = groups[groups.length - 1];
      if (g && g.key === key) g.n += 1;
      else groups.push({ key, x, d, who, n: 1 });
    });
    withWho = withWho && groups.some((g) => g.who);
    const rows = groups.slice(0, max).map(({ x, d, who, n }) => `<tr class="${mark ? mark.isNew(x.signature) : ""}">
      ${td("When", when(x.blockTime))}
      ${withWho ? td("Who", who ? esc(who.name) : '<span class="muted">—</span>') : ""}
      ${td("What it did", `${kindPill(d)}${x.err ? `${failedPill} ` : ""}${d.html}`, "wide")}
      ${withBlock ? td("Block", blockLink(x.slot)) : ""}
      ${td("Transaction", `${txLink(x.signature)}${n > 1 ? `<span class="sub">and ${plural(n - 1, "more like it", "more like it")}</span>` : ""}`)}
    </tr>`).join("");
    const heads = ["When", ...(withWho ? ["Who"] : []), "What it did", ...(withBlock ? ["Block"] : []), "Transaction"];
    return table(heads, rows, "No transactions yet.");
  }

  async function viewLive(my = gen) {
    const info = live || (await loadLive());
    const [slotR, headsR, ...lastR] = await rpcBatch([
      ["getSlot", [{ commitment: "confirmed" }]],
      ["getMultipleAccounts", [info.cast.map((c) => c.session), HEAD]],
      // Each session's newest transaction: whoever was written to last is speaking now, or spoke last.
      ...info.cast.map((c) => ["getSignaturesForAddress", [c.session, { limit: 1 }]]),
    ]);
    if (slotR.error) throw slotR.error;
    const slot = slotR.result;
    try { await llmVocab(info.model); } catch { /* prompts shown as counts */ }
    const last = info.turns[0];
    const lastEnd = last?.slots ? last.slots[1] + tail() : -1;
    const lastSlots = lastR.map((r) => r.result?.[0]?.slot ?? -1);
    // One story session: the terminal says whose turn it is. One per character: whoever's session
    // was written to after the last published line is mid-line.
    const active = live.shared ? info.cast.findIndex((c) => c.id === info.now?.who) : lastSlots.indexOf(Math.max(...lastSlots));
    const inProgress = active >= 0 && (live.shared ? info.now.n > (last?.n ?? 0) : lastSlots[active] > lastEnd);
    const [blocks, now, phases] = await Promise.all([
      recentBlocks(slot, 60, my),
      inProgress ? nowWriting(info, headsR.result?.value, active) : null,
      last?.slots ? turnPhases(last, my).catch((e) => { if (e instanceof Stale) throw e; return null; }) : null,
    ]);
    guard(my);
    const mark = freshness(`live:${info.chain}`);
    // Lines on this chain come from the terminal (they restart at 0 only on a new chain). An
    // older terminal only reports totals since it started, so say that instead.
    const perChain = info.turnsOnChain !== undefined;
    const linesStat = perChain
      ? stat("Lines on this chain", esc(num(info.turnsOnChain)), "the story carries on across chains")
      : stat("Lines so far", esc(num(info.cast.reduce((a, c) => a + c.lines, 0))), "counting every chain");
    const castLines = (c) => (perChain && c.linesOnChain !== undefined ? `${plural(c.linesOnChain, "line")} on this chain` : `${plural(c.lines, "line")} so far`);
    const writer = inProgress ? info.cast[active] : null;
    const isNowBlock = (b) => b.n > 0 && b.slot > lastEnd;
    const sayLine = (t, max) => (t.who === "narrator" ? `<span class="said">${esc(t.line.length > max ? `${t.line.slice(0, max)}…` : t.line)}</span>` : quote(t.line, max));

    // Activity: the numbers, and one bar per block.
    const timed = blocks.filter((b) => b.time);
    const span = timed.length > 1 ? timed[timed.length - 1].time - timed[0].time : 0;
    const perMin = (count) => (span > 0 ? `about ${num(Math.round((count / span) * 60))}` : "—");
    const txCount = blocks.slice(1).reduce((a, b) => a + b.n, 0);
    const max = Math.max(1, ...blocks.map((b) => b.n));
    const bars = blocks.map((b) => {
      const t = b.n > 0 && turnAt(b.slot);
      const cls = b.n === 0 ? "is-empty" : !t && isNowBlock(b) ? "is-now" : "";
      const what = b.n === 0 ? "the pause between lines" : t ? `${t.name}'s line` : isNowBlock(b) ? (writer ? `${writer.name}, writing now` : "a new line, starting now") : "";
      return `<a href="#/block/${esc(encodeURIComponent(b.slot))}" tabindex="-1" class="${cls}" style="--h:${Math.max(2, Math.round((b.n / max) * 100))}%" title="${esc(`Block ${num(b.slot)} · ${plural(b.n, "transaction")}${what ? ` · ${what}` : ""}`)}"></a>`;
    }).join("");
    const pulse = `<dl class="stats-grid">
        ${stat("Latest block", esc(num(slot)), `chain #${esc(info.chain)}`)}
        ${stat("Blocks a minute", esc(perMin(blocks.length - 1)), "over the last 60 blocks")}
        ${stat("Transactions a minute", esc(perMin(txCount)), "almost all of them run the model")}
        ${linesStat}
      </dl>
      ${panel(`<div class="ex-chart">
        <div class="ex-chart__bars" role="img" aria-label="Transactions in each of the last ${blocks.length} blocks">${bars}</div>
        <div class="ex-chart__axis"><span>${blocks[0]?.time ? esc(ago(blocks[0].time)) : ""}</span><span>now</span></div>
        <p class="ex-key"><span><i></i>Writing a line: a prompt, then Steps</span><span><i class="is-now"></i>A line starting right now</span><span><i class="is-empty"></i>Empty: the pause between lines</span></p>
      </div>`)}`;

    // Right now: the line being written, or the newest one.
    const lastTime = last?.slots ? blockCache.get(last.slots[1])?.time : null;
    const nowHtml = inProgress
      ? `<div class="now"><div class="now__head"><span class="pill pill--now">Now</span><strong>${esc(writer.name)} is writing</strong></div>
          <p class="now__text">${now?.text.trim() ? esc(now.text.replace(/^\s+/, "")) : '<span class="muted">The story was just sent to the model. The first words are on their way.</span>'}</p>
          <p class="now__meta">${now ? `${esc(plural(Math.max(0, now.written), "word piece"))} so far, in ` : "In "}${addrLink(writer.session)}</p></div>`
      : last
        ? `<div class="now is-done"><div class="now__head"><span class="pill pill--ok">Just written</span><strong>${esc(last.name)}</strong>${lastTime ? `<span class="muted">${when(lastTime)}</span>` : ""}</div>
          <p class="now__text">${sayLine(last, 400)}</p>
          <p class="now__meta">Turn ${esc(num(last.n))}, written in blocks ${blockLink(last.slots[0])} to ${blockLink(last.slots[1])}. The next character speaks in a moment.</p></div>`
        : '<div class="now is-idle"><p class="now__text muted">The first line on this chain is about to be written.</p></div>';

    // The cast, each with their latest line.
    const cards = info.cast.map((c) => {
      const said = info.turns.find((t) => t.who === c.id);
      return `<a class="ex-card" href="#/address/${encodeURIComponent(c.session)}"><span class="ex-card__k">${esc(c.name)}${writer?.id === c.id ? ' <span class="pill pill--now">writing</span>' : ""}</span><strong>${esc(castLines(c))}</strong>${said ? `<span class="ex-card__said">${esc(said.line)}</span>` : ""}<span class="mono">${live.shared ? "the story session" : "session"} ${esc(short(c.session, 4))}</span></a>`;
    }).join("");

    // The story, newest line first.
    const story = info.turns.slice(0, 6).map((t) => {
      const [a, b] = t.slots || [];
      const where = a === undefined ? "" : a === b ? ` · written in block ${blockLink(a)}` : ` · written in blocks ${blockLink(a)} to ${blockLink(b)}`;
      return `<li class="${mark.isNew(`turn${t.n}`)}"><span class="lines__who">${esc(t.name)}</span><p class="lines__line">${sayLine(t, 400)}</p>
        <p class="lines__meta">Turn ${esc(num(t.n))}${t.promptTx ? ` · prompt ${txLink(t.promptTx, 4)}` : ""}${where} · ${esc(plural(t.stepTxs, "Step"))}</p></li>`;
    }).join("");

    // The newest blocks and the line each one worked on.
    const blockRows = blocks.slice(-8).reverse().map((b) => {
      const t = b.n > 0 && turnAt(b.slot);
      const what = b.n === 0 ? '<span class="muted">No transactions. The pause between lines.</span>'
        : t ? `${esc(t.name)}'s line ${sayLine(t, 70)}`
        : isNowBlock(b) ? `<span class="pill pill--now">Now</span> ${writer ? `${esc(writer.name)} is writing` : "A new line is starting"}`
        : '<span class="muted">—</span>';
      return `<tr class="${mark.isNew(`block${b.slot}`)}">${td("Block", blockLink(b.slot))}${td("When", when(b.time))}${td("Transactions", esc(num(b.n)), "num")}${td("What it worked on", what, "wide")}</tr>`;
    }).join("");

    render(`<div class="ex-title"><h1>Neuron Network</h1></div>
      <p class="ex-lead">Neuron Network is our chain built for AI. Four characters are writing a story on it together, one line at a time, and every word is chosen on chain. This page reads the chain and updates every few seconds.</p>
      ${section("Activity", "How busy the chain is. Each bar is one block, and taller bars hold more transactions.", pulse)}
      ${section("Right now", "The newest line, read from the chain. While a character is mid-line, it shows here as it's written.", nowHtml)}
      ${section("The cast", live.shared ? "Four characters share the story, and one session account holds all of it. Each turn, the terminal asks the model what a character says next." : "Four characters share the story. Each has a session account where its turns are written.", `<div class="ex-cards">${cards}</div>`)}
      ${section("Latest lines", "The story so far, newest first, with the prompt that started each line and the blocks that wrote it.", panel(story ? `<ol class="lines">${story}</ol>` : '<p class="empty">The first line on this chain is being written.</p>'))}
      ${section("Latest blocks", "The newest blocks and the line each one worked on.", panel(table(["Block", "When", { text: "Transactions", cls: "num" }, "What it worked on"], blockRows, "No blocks yet.")))}
      ${last && phases ? section("How the latest line was written", `Every transaction behind turn ${esc(num(last.n))}, ${esc(last.name)}'s line, grouped by what it did.`, panel(phasesTable(last, phases)), `<a class="ex-section__more" href="#/address/${encodeURIComponent(info.program)}">All transactions →</a>`) : ""}`);
    mark.done();
    scheduleRefresh();
  }

  // ---------------------------------------------------------------- Solana devnet and other networks
  async function viewHome(my = gen) {
    const [slotR, heightR, countR, healthR, versionR, genesisR, llmAccR, llmSigsR] = await rpcBatch([
      ["getSlot", [{ commitment: "confirmed" }]],
      ["getBlockHeight", []],
      ["getTransactionCount", []],
      ["getHealth", []],
      ["getVersion", []],
      ["getGenesisHash", []],
      // One call for the three accounts: devnet's public RPC refuses a batch that repeats getAccountInfo.
      ["getMultipleAccounts", [[LLM_DEVNET, LLM_DEVNET_MODEL, LLM_DEVNET_STORY], HEAD]],
      ["getSignaturesForAddress", [LLM_DEVNET, { limit: 15 }]],
    ]);
    if (slotR.error) throw slotR.error;
    const slot = slotR.result;
    const health = healthR.error ? `<span class="pill pill--bad">${esc(healthR.error.message)}</span>` : '<span class="pill pill--ok">Healthy</span>';
    const mark = freshness(`home:${endpoint}`);

    // Where the Neuron LLM is deployed (Solana devnet, or a validator loaded with the same
    // program), the first screen is its own activity: the model, the first story, and the
    // program's latest transactions with the words each one wrote.
    const [programAcc, modelAcc, storyAcc] = llmAccR.result?.value || [];
    if (programAcc) {
      const modelHead = modelAcc && b64bytes(modelAcc.data[0]), storyHead = storyAcc && b64bytes(storyAcc.data[0]);
      const model = modelHead && decodeLlmAccount(LLM_DEVNET, modelHead), story = storyHead && decodeLlmAccount(LLM_DEVNET, storyHead);
      const sigs = llmSigsR.result || [];
      const sums = await summarize(sigs.map((x) => x.signature));
      let opening = null;
      if (story) {
        try { opening = await storyText(LLM_DEVNET_STORY, LLM_DEVNET_MODEL, { session: storyHead, model: modelHead }); } catch { /* card without the quote */ }
      }
      const clip = (t, n) => (t.length > n ? `${t.slice(0, n).replace(/\s+\S*$/, "")}…` : t);
      const card = (href, k, v, desc, addr) => `<a class="ex-card" href="${href}"><span class="ex-card__k">${k}</span><strong>${v}</strong><span class="ex-card__desc">${desc}</span><span class="mono">${esc(short(addr, 6))}</span></a>`;
      const onDevnet = endpoint === DEVNET;
      const modelDesc = !model ? "The model's account isn't on this network." : model.locked ? "The weights. Locked, so nobody can change them." : "The weights, still uploading. They're locked once the upload finishes.";
      const storyDesc = story ? "Written here and checked word for word against a run off chain." : "The first story's account isn't on this network.";
      guard(my);
      render(`<div class="ex-title"><h1>${onDevnet ? "The language model on Solana devnet" : "The language model on this network"}</h1></div>
        <p class="ex-lead">${onDevnet ? "Solana devnet is Solana's public test network. " : ""}The language model runs here as an ordinary Solana program. Its weights sit in one account, and every word of its stories is written by the transactions below.</p>
        ${section("Status", `The network right now, and when the model's program last did something on it.`, `<dl class="stats-grid">
          ${stat("Latest block", esc(num(slot)), heightR.error ? "" : `height ${esc(num(heightR.result))}`)}
          ${stat("Network", health, countR.error ? "" : `${esc(num(countR.result))} transactions so far`, true)}
          ${stat("Program last active", sigs[0]?.blockTime ? esc(ago(sigs[0].blockTime)) : "—", sigs[0]?.blockTime ? esc(new Date(sigs[0].blockTime * 1000).toLocaleString()) : "", true)}
          ${stat("Model", model ? (model.locked ? "Locked" : "Uploading") : "Not found", model ? `${esc(num(model.size))} bytes of weights` : "", true)}
        </dl>`)}
        ${section("What's here", "The three accounts that make up the language model on this network.", `<div class="ex-cards ex-cards--3">
          ${card(`#/address/${LLM_DEVNET_MODEL}`, "The model", model ? (model.locked ? `Locked · ${esc(num(model.size))} bytes` : "Uploading") : "Not found here", modelDesc, LLM_DEVNET_MODEL)}
          ${card(`#/address/${LLM_DEVNET}`, "The program", "neuron_llm", "The code that runs the model, one Step at a time.", LLM_DEVNET)}
          ${card(`#/address/${LLM_DEVNET_STORY}`, "The first story", story ? `${esc(plural(story.written, "word piece"))} · ${story.done ? "finished" : "writing"}` : "Not found here", storyDesc, LLM_DEVNET_STORY)}
        </div>${opening?.text ? `<blockquote class="ex-quote"><p>${opening.prompt ? `<span class="muted">${esc(opening.prompt)}</span>` : ""}${esc(clip(opening.text, 220))}</p><footer>How the first story begins. The prompt is in grey. <a href="#/address/${LLM_DEVNET_STORY}">Read all of it</a></footer></blockquote>` : ""}`)}
        ${section("Latest language model transactions", "What the program's newest transactions did. A run of the same thing is folded into one row.", panel(txTable(sigs, sums, { mark })), `<a class="ex-section__more" href="#/address/${LLM_DEVNET}">All transactions →</a>`)}`);
      mark.done();
      scheduleRefresh();
      return;
    }

    let blocksHtml;
    try {
      const slots = (await rpc("getBlocks", [Math.max(0, slot - 24), slot])).slice(-12).reverse();
      const blocks = await rpcBatch(slots.map((s) => ["getBlock", [s, { transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: MAX_TX_VERSION }]]));
      const rows = slots.map((s, i) => {
        const b = blocks[i].result;
        if (!b) return "";
        return `<tr class="${mark.isNew(`block${s}`)}">${td("Block", blockLink(s))}${td("When", when(b.blockTime))}${td("Transactions", esc((b.signatures || []).length), "num")}${td("Block hash", `<span class="mono" title="${esc(b.blockhash)}">${esc(short(b.blockhash, 8))}</span>`)}</tr>`;
      }).join("");
      blocksHtml = table(["Block", "When", { text: "Transactions", cls: "num" }, "Block hash"], rows, "No blocks yet.");
    } catch (e) {
      if (!methodMissing(e)) throw e;
      blocksHtml = `<p class="empty">This network doesn't support <code>getBlocks</code>, so recent blocks can't be listed. Search for a transaction or address instead.</p>`;
    }
    guard(my);
    render(`<div class="ex-title"><h1>${esc(labelFor(endpoint))}</h1></div>
      <p class="ex-lead">A Solana-compatible network. The language model isn't deployed at the address the explorer knows, so this page shows the network itself.</p>
      ${section("Status", "The network right now.", `<dl class="stats-grid">
        ${stat("Latest block", esc(num(slot)))}
        ${stat("Block height", heightR.error ? "—" : esc(num(heightR.result)))}
        ${stat("Transactions so far", countR.error ? "—" : esc(num(countR.result)))}
        ${stat("Network", health, versionR.error ? "" : `version ${esc(versionR.result["solana-core"] || "")}`, true)}
      </dl>${genesisR.error ? "" : `<p class="fine">Genesis hash <span class="mono">${esc(genesisR.result)}</span></p>`}`)}
      ${section("Latest blocks", "The newest blocks on this network.", panel(blocksHtml))}`);
    mark.done();
    scheduleRefresh();
  }

  let refreshTimer = null;
  let lastOk = 0;
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    if (route().name !== "home") return;
    // Every 3 s against a local node, 5 s on the live chain, and every 30 s against a public
    // RPC, well inside its rate limits (devnet's public RPC limits each method separately).
    const every = isLocalUrl(endpoint) ? 3000 : endpoint === LIVE ? 5000 : 30000;
    refreshTimer = setTimeout(() => {
      if (route().name !== "home") return;
      if (document.hidden) { scheduleRefresh(); return; }
      // The generation this refresh belongs to, taken now: a click or a network switch while
      // it loads makes it stop without drawing (go() bumps the generation).
      const my = gen;
      const refresh = endpoint === LIVE ? loadLive().then(() => viewLive(my)) : viewHome(my);
      refresh.then(() => { if (my === gen) connected(true); }).catch((e) => {
        if (e instanceof Stale || my !== gen) return;
        setConn("bad");
        scheduleRefresh();
      });
    }, every);
  }

  // ---------------------------------------------------------------- blocks
  async function viewBlock(slotText, my = gen) {
    const slot = Number(slotText);
    if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("That isn't a valid block number.");
    let b;
    try {
      b = await rpc("getBlock", [slot, { encoding: "json", transactionDetails: "full", rewards: false, maxSupportedTransactionVersion: MAX_TX_VERSION }]);
    } catch (e) {
      if (methodMissing(e)) throw new Error("This network doesn't support getBlock.");
      // Solana's answers for a block a node doesn't have (the network itself is fine).
      if (e instanceof RpcError && e.code === -32001) {
        // The oldest block goes within seconds (the live chain keeps its last ~5,000), so offer
        // one a little newer, which is still there a minute from now.
        const first = Number((/first available block:\s*(\d+)/i.exec(e.message) || [])[1]);
        throw new Missing(`Block ${num(slot)} is too old to show here.${first ? ` ${networkName()} keeps only its recent blocks, from about ${num(first)} on.` : ""}`, first ? first + 120 : null);
      }
      if (e instanceof RpcError && e.code === -32004) throw new Missing(`Block ${num(slot)} isn't available. It may not have been made yet.`);
      if (e instanceof RpcError && e.code === -32007) throw new Missing(`There's no block ${num(slot)}. That slot was skipped.`);
      if (e instanceof RpcError && e.code === -32009) throw new Missing(`Block ${num(slot)} is too old for this network's server to show.`);
      throw e;
    }
    if (!b) throw new Missing(`There's no block ${num(slot)} on ${networkName()}.`);
    const txs = b.transactions || [];
    const decoded = txs.map((t) => {
      const said = llmSaid(t.meta?.logMessages); // also recognizes the LLM program on a Neuron chain
      const { keys } = txKeys(t);
      const ixs = t.transaction.message.instructions.map((x) => decodeIx(x, keys));
      return { t, said, ix: ixs.find((d) => llm.has(d.programId)), programs: [...new Set(ixs.map((d) => d.label))] };
    });
    const written = decoded.map((d) => d.said?.text || "").join("");
    const prompt = decoded.find((d) => d.ix?.name === "StartSession");
    const whoKey = decoded.find((d) => d.ix)?.ix.accounts?.[0]?.key;
    const who = speaker(whoKey);
    const turn = txs.length ? turnAt(slot) : null;
    const compute = txs.reduce((a, t) => a + (t.meta?.computeUnitsConsumed || 0), 0);
    const llmCount = decoded.filter((d) => d.ix).length;

    let text;
    if (!txs.length) text = endpoint === LIVE ? "This block is empty. On Neuron Network that's the pause between two lines." : "This block has no transactions.";
    else if (llmCount === 0) text = `${esc(plural(txs.length, "transaction"))}, none of them from the language model.`;
    else {
      const parts = [];
      if (who) parts.push(`${esc(who.name)}'s turn.`);
      if (prompt) parts.push(`${who ? esc(who.name) : "Someone"} sent the story so far to the model.`);
      if (written.trim()) parts.push(`The model wrote ${quote(written, 300)}.`);
      else if (!prompt) parts.push("The model worked through its layers. No new words came out in this block.");
      if (llmCount < txs.length) parts.push(`${esc(plural(llmCount, "of its transactions", "of its transactions"))} came from the language model.`);
      text = parts.join(" ");
    }
    const each = decoded.map((d, i) => {
      const desc = d.ix ? describe({ ix: d.ix, said: d.said }) : { kind: "Other", tone: "muted", html: `<span class="muted">${esc(d.programs.filter((p) => p !== "Compute Budget").join(", ") || d.programs.join(", "))}</span>` };
      return { d, i, desc, w: speaker(d.ix?.accounts?.[0]?.key), cu: d.t.meta?.computeUnitsConsumed ?? 0 };
    });
    // A block of Steps is dozens of transactions that each did the same thing: consecutive ones
    // fold into one row, and every one of them is a click away below. "Who" only when someone
    // is named (on the shared story session nobody is).
    const groups = [];
    for (const e of each) {
      const key = [e.desc.kind, e.desc.html, e.w?.id, Boolean(e.d.t.meta?.err)].join("|");
      const g = groups[groups.length - 1];
      if (g && g.key === key) { g.n += 1; g.last = e.i; g.cu += e.cu; }
      else groups.push({ key, ...e, first: e.i, last: e.i, n: 1 });
    }
    const withWho = endpoint === LIVE && each.some((e) => e.w);
    const what = (e) => `${kindPill(e.desc)}${e.d.t.meta?.err ? `${failedPill} ` : ""}${e.desc.html}`;
    const whoCell = (e) => (withWho ? td("Who", e.w ? esc(e.w.name) : '<span class="muted">—</span>') : "");
    const rows = groups.map((g) => `<tr>${td("#", g.n > 1 ? `${esc(g.first + 1)}–${esc(g.last + 1)}` : esc(g.first + 1))}${td("What it did", what(g), "wide")}${whoCell(g)}${td("Compute used", esc(num(g.cu)), "num")}${td("Transaction", `${txLink(g.d.t.transaction.signatures[0])}${g.n > 1 ? `<span class="sub">and ${plural(g.n - 1, "more like it", "more like it")}</span>` : ""}`)}</tr>`).join("");
    const heads = ["#", "What it did", ...(withWho ? ["Who"] : []), { text: "Compute used", cls: "num" }, "Transaction"];
    const everyRow = each.map((e) => `<tr>${td("#", esc(e.i + 1))}${td("What it did", what(e), "wide")}${whoCell(e)}${td("Compute used", esc(num(e.cu)), "num")}${td("Transaction", txLink(e.d.t.transaction.signatures[0]))}</tr>`).join("");
    const everyOne = groups.length < each.length ? folded("Every transaction, one by one", each.length, table(heads, everyRow, "")) : "";
    guard(my);
    render(`${crumbs(`Block ${num(slot)}`)}
      <div class="ex-title"><h1>Block ${esc(num(slot))}</h1><span class="ex-title__nav">${slot > 0 ? `<a href="#/block/${slot - 1}">← ${esc(num(slot - 1))}</a>` : ""}<a href="#/block/${slot + 1}">${esc(num(slot + 1))} →</a></span></div>
      ${summary(text, [["When", when(b.blockTime)], ["Transactions", esc(num(txs.length))], ["Compute used", esc(num(compute))], ...(turn ? [["Part of", `turn ${esc(num(turn.n))}, ${esc(turn.name)}'s line`]] : [])])}
      ${section("Transactions", groups.length < each.length ? "What this block's transactions did, in the order they ran. A run of the same thing is one row." : "Every transaction in this block, in the order they ran.", panel(table(heads, rows, "No transactions in this block.")))}
      ${everyOne}
      ${folded("Block details", null, `<dl class="kvs">
        <dt>Time</dt><dd>${fullTime(b.blockTime)}</dd>
        <dt>Block hash</dt><dd class="mono">${esc(b.blockhash)}</dd>
        <dt>Parent block</dt><dd>${blockLink(b.parentSlot)} <span class="mono muted">${esc(short(b.previousBlockhash, 8))}</span></dd>
        <dt>Block height</dt><dd>${esc(b.blockHeight ?? "—")}</dd>
        ${b.neuron ? `<dt>State root<span class="hint">a fingerprint of every account after this block</span></dt><dd class="mono">${esc(b.neuron.stateRoot)}</dd><dt>Transactions root<span class="hint">a fingerprint of this block's transactions</span></dt><dd class="mono">${esc(b.neuron.txRoot)}</dd>` : ""}
      </dl>`)}`);
  }

  // ---------------------------------------------------------------- transactions
  function renderIx(d, inner = []) {
    const head = `<div class="ix__head"><strong>${esc(d.name)}</strong> ${d.neuron ? `<span class="pill pill--neuron">${esc(d.label)}</span>` : `<span class="pill pill--muted">${esc(d.label)}</span>`}${d.plain ? ` <span class="muted">${esc(d.plain)}</span>` : ""}</div>`;
    const args = d.args && Object.keys(d.args).length ? `<dl class="args">${Object.entries(d.args).map(([k, v]) => `<dt>${esc(human(k))}</dt><dd>${show(v, k)}</dd>`).join("")}</dl>` : "";
    const ev = d.event ? `<dl class="args"><dt>Event</dt><dd><strong>${esc(d.event.name)}</strong></dd>${Object.entries(d.event.fields).map(([k, v]) => `<dt>${esc(human(k))}</dt><dd>${show(v, k)}</dd>`).join("")}</dl>` : "";
    const accts = d.accounts.length && !d.event ? `<dl class="args">${d.accounts.map((a, i) => `<dt>${esc(a.name ? human(a.name) : `Account ${i + 1}`)}</dt><dd>${addrLink(a.key)}</dd>`).join("")}</dl>` : "";
    const innerHtml = inner.length ? `<div class="ix__inner">${inner.map((x) => renderIx(x)).join("")}</div>` : "";
    return `<div class="ix">${head}${args}${ev}${accts}${innerHtml}</div>`;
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
    let rows = `<dt>Format</dt><dd>${esc(version)}</dd>`;
    if (msg.addressTableLookups?.length) rows += `<dt>Lookup tables</dt><dd>${msg.addressTableLookups.map((l) => addrLink(l.accountKey)).join(", ")}</dd>`;
    for (const [k, v] of Object.entries(msg.transactionConfig || {})) {
      if (v === null || v === undefined) continue;
      const [name, fmt] = TX_CONFIG_LABELS[k] || [k, (x) => String(x)];
      rows += `<dt>${esc(name)}</dt><dd>${esc(typeof v === "number" ? fmt(v) : JSON.stringify(v))}</dd>`;
    }
    return rows;
  }

  async function viewTx(sig, my = gen) {
    if (!isBase58(sig)) throw new Error("That isn't a valid transaction signature.");
    const t = await rpc("getTransaction", [sig, { encoding: "json", maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: "confirmed" }]);
    if (!t) throw new Error(`This transaction isn't on ${networkName()}. It may be on the other network, too old for this RPC to keep, or not landed yet.`);
    const said = llmSaid(t.meta?.logMessages); // also learns the LLM's address on a Neuron chain
    const msg = t.transaction.message;
    const { keys, ownCount, writable } = txKeys(t);
    const nSigners = msg.header.numRequiredSignatures;
    const innerBy = new Map((t.meta?.innerInstructions || []).map((g) => [g.index, g.instructions.map((ix) => decodeIx(ix, keys))]));
    const top = msg.instructions.map((ix, i) => ({ d: decodeIx(ix, keys), inner: innerBy.get(i) || [] }));
    const ix = top.map((x) => x.d).find((d) => llm.has(d.programId));
    // Signers that also signed with a post-quantum key (an Attest instruction each). Only
    // where the chain checked them: a transaction that succeeded ran the keys program, so it
    // passed that check, and so did every transaction in a block of the live chain from the
    // one the keys start at. An instruction that merely looks like an Attest (on a chain
    // without the program the transaction fails, but is still recorded) proves nothing.
    const checked = !t.meta?.err || (endpoint === LIVE && live?.keysFrom != null && t.slot >= live.keysFrom);
    const signerKeys = keys.slice(0, nSigners);
    const attested = new Map(checked ? top.filter((x) => x.d.pq && signerKeys.includes(x.d.pq.signer)).map((x) => [x.d.pq.signer, x.d.pq.scheme]) : []);
    const voice = endpoint === LIVE ? signerKeys.map((k) => live?.bySigner?.get(k)).find(Boolean) : null;
    const who = speaker(ix?.accounts?.[0]?.key) || (ix && voice) || null;
    const turn = endpoint === LIVE ? live?.turns.find((x) => x.promptTx === sig) || (who && turnAt(t.slot)?.who === who.id ? turnAt(t.slot) : null) : null;
    const delta = (key) => {
      const i = keys.indexOf(key);
      return i < 0 ? 0 : (t.meta?.postBalances?.[i] ?? 0) - (t.meta?.preBalances?.[i] ?? 0);
    };

    // The opening sentence: what this transaction did, for someone who's never seen one.
    const turnOf = who ? `${esc(who.name)}'s turn. ` : "";
    const lineOf = turn ? ` The line it led to, written in blocks ${blockLink(turn.slots[0])} to ${blockLink(turn.slots[1])}: ${turn.who === "narrator" ? `<span class="said">${esc(turn.line)}</span>` : quote(turn.line, 300)}` : "";
    let text;
    let promptHtml = "";
    if (ix?.name === "StartSession") {
      let ptext = null;
      try { ptext = tokensText(ix.prompt || [], await llmVocab(ix.accounts[1].key)); } catch { /* shown as a count */ }
      text = `${turnOf}${who ? esc(who.name) : "Someone"} sent the story so far to the model, ${esc(plural(ix.prompt?.length || 0, "word piece"))} long. The Step transactions after it run the model and write the answer.${lineOf}`;
      if (ptext !== null) promptHtml = section("What was sent to the model", "The prompt, word for word, as it's stored in this transaction.", panel(`<div class="panel__pad"><p class="story">${esc(ptext)}</p></div>`));
    } else if (ix?.name === "Step") {
      if (said?.tokens > 0) text = `${turnOf}The model wrote ${quote(said.text, 300) || esc(plural(said.tokens, "word piece"))}.${said.done === 1 ? " That ended the story." : said.done === 2 ? " The session reached its length limit here." : ""}`;
      else if (said?.done) text = `${turnOf}Nothing left to write. The session had already finished, so this Step did nothing.`;
      else text = `${turnOf}The model ran part of its layers. No new word came out of this transaction${endpoint === DEVNET ? "; on Solana each word piece takes about three Steps" : ""}.`;
      if (turn) text += ` Part of turn ${esc(num(turn.n))}.`;
    } else if (ix?.name === "CloseSession" || ix?.name === "CloseModel") {
      const to = ix.accounts[2]?.key;
      text = `${ix.name === "CloseSession" ? "Closed a story session" : "Deleted an unfinished model upload"} and returned its deposit${to ? `, ${esc(sol(delta(to) + (to === keys[0] ? t.meta?.fee || 0 : 0)))}, to ${addrLink(to)}` : ""}.`;
    } else if (ix) {
      text = `${esc(ix.plain || ix.name)}.`;
    } else {
      const progs = [...new Set(top.map((x) => x.d.label))];
      text = `A transaction with ${esc(plural(top.length, "instruction"))}, using ${progs.map(esc).join(", ")}.`;
    }
    // Key changes that came with nothing else: say what changed.
    const pqChange = top.map((x) => x.d).find((d) => d.programId === PQ_PROGRAM && d.name !== "Attest");
    if (!ix && pqChange) {
      const owner = pqChange.args?.owner?.pubkey;
      const whose = owner ? addrLink(owner) : "An account";
      text = pqChange.name === "Register" ? `${whose} added a post-quantum key (${esc(pqChange.args.scheme)}), a second key built to hold up against quantum computers.`
        : pqChange.name === "SetRequired" ? (pqChange.args.required ? `${whose} now requires its post-quantum key. From the next block, Neuron Network refuses any transaction from it that lacks that key's signature.` : `${whose} made its post-quantum key optional again.`)
        : pqChange.name === "Rotate" ? `${whose} replaced its post-quantum key.` : text;
    }
    if (attested.size && !t.meta?.err) {
      const names = signerKeys.filter((k) => attested.has(k)).map((k) => (live?.bySigner?.get(k) && endpoint === LIVE ? esc(live.bySigner.get(k).name) : addrLink(k, { inSentence: true })));
      if (names.length) text += ` Signed with two kinds of key each, an ordinary one and a post-quantum one, by ${names.join(" and ")}.`;
    }
    if (t.meta?.err) text = `This transaction failed, so nothing it tried to do took effect. ${text}`;

    const cpiEvents = top.flatMap((x) => x.inner.filter((d) => d.event).map((d) => ({ program: programs.get(d.programId), name: d.event.name, fields: d.event.fields })));
    const events = [...cpiEvents, ...logEvents(t.meta?.logMessages)];
    const accRows = keys.map((k, i) => {
      const dl = (t.meta?.postBalances?.[i] ?? 0) - (t.meta?.preBalances?.[i] ?? 0);
      const change = dl ? `<span class="${dl > 0 ? "pill pill--ok" : "pill pill--bad"}">${dl > 0 ? "+" : "−"}${esc(sol(Math.abs(dl)))}</span>` : '<span class="muted">—</span>';
      const roles = [i === 0 && "Paid the fee", i < nSigners && i > 0 && "Signed", attested.has(k) && "Post-quantum signature too", writable(i) && "Changed", i >= ownCount && "From a lookup table"].filter(Boolean).join(", ") || "Read only";
      return `<tr>${td("Account", addrLink(k))}${td("Role", esc(roles))}${td("SOL change", change)}</tr>`;
    }).join("");

    guard(my);
    render(`${crumbs("Transaction")}
      <div class="ex-title"><h1>Transaction</h1></div>
      <p class="ex-id"><span class="mono">${esc(sig)}</span>${copyBtn(sig)}</p>
      ${summary(text, [["Result", status(t.meta?.err)], ["When", when(t.blockTime)], ["Block", blockLink(t.slot)], ["Fee", esc(sol(t.meta?.fee ?? 0))]], t.meta?.err ? "bad" : "")}
      ${promptHtml}
      ${said && ix?.name === "Step" ? section("What the model wrote", "The word pieces this transaction added to the story.", panel(`<div class="panel__pad"><p class="story">${said.text ? esc(said.text) : '<span class="muted">No new words in this transaction. It ran the model’s inner layers.</span>'}</p><p class="fine">${esc(plural(said.tokens, "word piece"))} in this transaction.</p></div>`)) : ""}
      ${section("Details", "", panel(`<dl class="kvs">
        <dt>Result</dt><dd>${status(t.meta?.err)}${t.meta?.err ? ` <span class="mono muted">${esc(JSON.stringify(t.meta.err))}</span>` : ""}</dd>
        <dt>Block</dt><dd>${blockLink(t.slot)}</dd>
        <dt>Time</dt><dd>${fullTime(t.blockTime)}</dd>
        <dt>Fee</dt><dd>${esc(sol(t.meta?.fee ?? 0))}</dd>
        <dt>Compute used<span class="hint">how much work the network did for it</span></dt><dd>${esc(num(t.meta?.computeUnitsConsumed ?? 0))} units</dd>
        <dt>Paid by</dt><dd>${addrLink(keys[0])}</dd>
        <dt>Signed by<span class="hint">and the kind of signature each one made</span></dt><dd>${signerKeys.map((k) => `${addrLink(k)} <span class="muted">Ed25519${attested.has(k) ? ` and ${esc(attested.get(k))} (post-quantum)` : ""}</span>`).join("<br>")}</dd>
        ${txVersionRows(t)}
        <dt>Recent block hash<span class="hint">ties it to a moment, so it can't be replayed later</span></dt><dd class="mono">${esc(msg.recentBlockhash)}</dd></dl>`))}
      ${events.length ? folded("Neuron events", events.length, events.map((e) => `<div class="ix"><div class="ix__head"><strong>${esc(e.name)}</strong> <span class="pill pill--neuron">${esc(e.program?.label || "")}</span></div>${show(e.fields)}</div>`).join("")) : ""}
      ${folded("Instructions", top.length, top.map((x) => renderIx(x.d, x.inner)).join(""))}
      ${folded("Accounts", keys.length, table(["Account", "Role", "SOL change"], accRows, "No accounts."))}
      ${folded("Program logs", (t.meta?.logMessages || []).length, `<pre class="logs">${esc((t.meta?.logMessages || []).join("\n"))}</pre>`)}`);
  }

  // ---------------------------------------------------------------- accounts
  async function viewAddress(addr, my = gen) {
    let valid = false;
    try { valid = b58decode(addr).length === 32; } catch { /* invalid */ }
    if (!valid) throw new Error("That isn't a valid address.");
    const [infoR, sigsR] = await rpcBatch([
      ["getAccountInfo", [addr, { encoding: "base64", commitment: "confirmed" }]],
      ["getSignaturesForAddress", [addr, { limit: 25 }]],
    ]);
    if (infoR.error) throw infoR.error;
    const info = infoR.result?.value;
    const sigs = sigsR.error ? [] : sigsR.result || [];
    const name = label(addr);
    const head = (title) => `${crumbs(title)}<div class="ex-title"><h1>${esc(title)}</h1></div><p class="ex-id"><span class="mono">${esc(addr)}</span>${copyBtn(addr)}</p>`;

    const pqKey = await pqRecord(addr);
    if (!info) {
      // An address that only signs holds nothing, so it has no account: a character's key
      // on the live chain, or anyone's key that has a post-quantum key of its own.
      const voice = endpoint === LIVE ? live?.bySigner?.get(addr) : null;
      if (voice || pqKey) {
        const what = voice ? `${esc(voice.name)}'s key. It signs the turns ${esc(voice.name)} speaks, next to the terminal. It holds no SOL and owns nothing.` : "A key that signs transactions. It holds no SOL, so there is no account at this address.";
        const both = pqKey ? (pqKey.required ? " Each time it signs twice, with an ordinary signature and a post-quantum one, and the network accepts nothing from it without both." : " It has a post-quantum key too.") : "";
        guard(my);
        render(`${head(name || "Key")}${summary(`${what}${both}`, [])}${pqKey ? pqPanel(pqKey) : ""}${sigs.length ? section("Transactions", "The newest transactions this key signed.", panel(simpleTxTable(sigs))) : ""}`);
        return;
      }
      const why = endpoint === LIVE ? " Accounts from Neuron Network's earlier chains (before it kept one chain going) are gone." : "";
      guard(my);
      render(`${head(name || "Account")}${summary(`This account doesn't exist on ${esc(networkName())}. It may be on the other network, or it was closed.${why}`, [], "bad")}${sigs.length ? section("Transactions", "Transactions that used this address before it closed.", panel(simpleTxTable(sigs))) : ""}`);
      return;
    }
    const data = b64bytes(info.data[0]);
    const neuron = decodeNeuronAccount(info.owner, data);
    const llmAcc = !neuron && decodeLlmAccount(info.owner, data);
    const isLlmProgram = info.executable && llm.has(addr);
    const related = Boolean(llmAcc || isLlmProgram);
    const who = llmAcc?.kind === "session" ? speaker(addr) : null;

    // The opening sentence: what this account is.
    let title = name || "Account";
    let text;
    let body = "";
    if (llmAcc?.kind === "session") {
      title = name || "Story session";
      const all = esc(plural(llmAcc.total, "word piece"));
      const state = llmAcc.done === 0 ? `Right now it has ${all}, and the model is writing the next answer: ${esc(num(llmAcc.written))} so far.`
        : llmAcc.written === 0 ? `Right now it has ${all}, ready for the next turn.`
        : llmAcc.done === 1 ? `It has ${all}. The model ended its last answer after ${esc(plural(llmAcc.written, "word piece"))}.`
        : llmAcc.done === 2 ? `It has ${all}, as many as it has room for. The model wrote ${esc(num(llmAcc.written))} of them.`
        : `It has ${all}. Its last answer stopped at its length limit, ${esc(plural(llmAcc.written, "word piece"))}.`;
      text = `${who ? `${esc(who.name)}'s story session. Every turn, the terminal writes ${esc(who.name)}'s prompt here and the model adds the line.` : "A story session. It holds a prompt, the words the model wrote after it and the model's working memory."} ${state}`;
      body += await storyPanel(addr, llmAcc.fields.model.pubkey, Boolean(who));
      body += section("Details", "", panel(fieldList(llmAcc.fields)));
    } else if (llmAcc?.kind === "part") {
      title = name || "Language model part";
      text = `Part ${esc(num(llmAcc.index + 1))} of a language model too big for one account. It holds ${esc(llmAcc.fields.size)} of the weights, locked together with the model.`;
      body += section("Details", "", panel(fieldList(llmAcc.fields)));
    } else if (llmAcc?.kind === "model") {
      title = name || "Language model";
      text = llmAcc.locked ? `The language model. Its ${esc(num(llmAcc.size))} bytes of weights are locked, so nobody can change them. Every story on this network is written with them.` : "A language model that's still being uploaded. It can't write until it's checked and locked.";
      body += section("Details", "", panel(fieldList(llmAcc.fields)));
    } else if (isLlmProgram) {
      title = name || "Language model program";
      text = "The language model's program, the code that runs the model. Every prompt and every Step transaction calls it.";
    } else if (info.executable) {
      text = `A program: code that runs on ${esc(networkName())}.`;
    } else if (neuron) {
      text = `A ${esc(neuron.program.label)} account (${esc(neuron.name)}).`;
      const ctx = {};
      if (neuron.fields.mint?.pubkey) ctx.decimals = await mintDecimals(neuron.fields.mint.pubkey);
      body += section("Details", "", panel(fieldList(neuron.fields, ctx)));
    } else {
      const tok = decodeTokenAccount(info.owner, data);
      if (tok) {
        text = `A ${esc(tok.kind.toLowerCase())}.`;
        const ctx = tok.mint ? { decimals: await mintDecimals(tok.mint) } : { decimals: tok.fields.decimals };
        body += section("Details", "", panel(fieldList(tok.fields, ctx)));
      } else if (info.owner === "11111111111111111111111111111111" && !data.length) {
        text = name === "The terminal" ? `The terminal's wallet. It signs each character's prompt and pays the fees, ${esc(sol(info.lamports))} left.` : `A wallet holding ${esc(sol(info.lamports))}.`;
      } else {
        text = `An account owned by ${addrLink(info.owner)}, storing ${esc(plural(data.length, "byte"))}.`;
      }
    }

    if (pqKey) body += pqPanel(pqKey);

    let txs;
    if (sigsR.error) {
      txs = `<p class="empty">${methodMissing(sigsR.error) ? "This network doesn't support <code>getSignaturesForAddress</code>." : esc(sigsR.error.message)}</p>`;
    } else if (related) {
      const sums = await summarize(sigs.map((x) => x.signature));
      txs = txTable(sigs, sums, { withWho: endpoint === LIVE && !who, withBlock: true, max: 25 });
    } else {
      txs = simpleTxTable(sigs);
    }
    // On the live chain, a character's session or the program shows how its latest line was
    // written: the newest transactions alone are mostly Steps that found the line finished.
    const latest = endpoint === LIVE && live ? (who ? live.turns.find((x) => x.who === who.id) : isLlmProgram ? live.turns[0] : null) : null;
    if (latest?.slots) {
      const phases = await turnPhases(latest, my).catch((e) => { if (e instanceof Stale) throw e; return null; });
      if (phases) body += section(`How ${who ? `${esc(who.name)}'s` : "the"} latest line was written`, `Every transaction behind turn ${esc(num(latest.n))}${who ? "" : `, ${esc(latest.name)}'s line`}, grouped by what it did.`, panel(phasesTable(latest, phases)));
    }
    guard(my);
    render(`${head(title)}
      ${summary(text, [["Balance", esc(sol(info.lamports))], ["Owned by", addrLink(info.owner)], ["Stores", esc(plural(data.length, "byte"))]])}
      ${body}
      ${section("Transactions", `The newest transactions that used this account${related ? ", and what each one did" : ""}.`, panel(txs))}
      ${folded("Account details", null, `<dl class="kvs">
        <dt>Address</dt><dd class="mono">${esc(addr)}</dd>
        <dt>Balance</dt><dd>${esc(sol(info.lamports))}</dd>
        <dt>Owned by<span class="hint">the program allowed to change it</span></dt><dd>${addrLink(info.owner, { full: true })}</dd>
        <dt>Program</dt><dd>${info.executable ? "Yes, this account is code" : "No"}</dd>
        <dt>Stores</dt><dd>${esc(plural(data.length, "byte"))}</dd></dl>`)}`);
  }
  const simpleTxTable = (sigs) => table(["Transaction", "Block", "When", "Result"], sigs.map((s) => `<tr>${td("Transaction", txLink(s.signature))}${td("Block", blockLink(s.slot))}${td("When", when(s.blockTime))}${td("Result", status(s.err))}</tr>`).join(""), "No transactions yet.");

  // A story's text comes straight from its accounts, in three small reads: the session holds
  // every token, and the model's vocabulary (the last part of the model account) turns tokens
  // into text. Offsets follow llm/core/src/layout.rs. Cheaper on a public RPC than fetching
  // dozens of transactions, and exactly what the program wrote.
  const align8 = (x) => (x + 7) & ~7;
  const vocabs = new Map();
  // Model header, part table (up to 63 addresses) and config; or a session's header.
  const HEAD = { encoding: "base64", dataSlice: { offset: 0, length: 96 + 32 * 63 + 64 } };
  async function llmVocab(model, head) {
    if (vocabs.has(model)) return vocabs.get(model);
    head ||= b64bytes((await rpc("getAccountInfo", [model, HEAD])).value.data[0]);
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const blobLen = dv.getUint32(8, true);
    // A model in parts: the blob starts after the part table, and later parts are accounts.
    const nParts = Math.max(1, dv.getUint32(12, true));
    const ds = 96 + 32 * (nParts - 1);
    const u = (o) => dv.getUint32(ds + o, true);
    const c = { dim: u(4), hidden: u(8), layers: u(12), heads: u(16), kvHeads: u(20), vocab: u(24), seq: u(28), bos: u(36), embCols: u(44) };
    const hs = c.dim / c.heads, kv = c.kvHeads * hs;
    let cur = 0;
    const take = (n) => { const o = cur; cur = align8(o + n); return o; };
    const mat = (k, n) => { take(k * n); take(n * 4); take(n * 4); };
    take(c.dim * 4); mat(c.dim, c.dim); mat(c.dim, kv); mat(c.dim, kv); mat(c.dim, c.dim);
    take(c.dim * 4); mat(c.dim, c.hidden); mat(c.dim, c.hidden); mat(c.hidden, c.dim);
    const stride = cur;
    cur = 64; // model blob header
    // The classifier, in blocks of embCols columns when it's too big for one account.
    const cols = c.embCols || c.vocab;
    take(stride * c.layers); take(c.dim * 4);
    for (let b = 0; b * cols < c.vocab; b++) mat(c.dim, Math.min(cols, c.vocab - b * cols));
    take(c.seq * (hs / 2) * 8);
    const vocabOff = take((c.vocab + 1) * 4), piecesAt = cur - vocabOff;
    // The vocabulary is the blob's last region, so it's in the last part that starts at or
    // before it (each part's header says where it starts).
    let src = model, at = ds + vocabOff;
    if (nParts > 1) {
      const keys = Array.from({ length: nParts - 1 }, (_, i) => b58encode(head.slice(96 + 32 * i, 128 + 32 * i)));
      const heads = (await rpc("getMultipleAccounts", [keys, { encoding: "base64", dataSlice: { offset: 0, length: 48 } }])).value;
      heads.forEach((a, i) => {
        if (!a) return;
        const h = b64bytes(a.data[0]);
        const start = new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(8, true);
        if (start <= vocabOff) { src = keys[i]; at = 48 + vocabOff - start; }
      });
    }
    const tail = b64bytes((await rpc("getAccountInfo", [src, { encoding: "base64", dataSlice: { offset: at, length: blobLen - vocabOff } }])).value.data[0]);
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
  async function storyText(sess, model, heads) {
    if (!heads) {
      const [s, m] = (await rpc("getMultipleAccounts", [[sess, model], HEAD])).value;
      heads = { session: b64bytes(s.data[0]), model: b64bytes(m.data[0]) };
    }
    const { cfg, pieces } = await llmVocab(model, heads.model);
    const hv = new DataView(heads.session.buffer, heads.session.byteOffset + 32, 32);
    const n = hv.getUint32(16, true), nPrompt = hv.getUint32(20, true);
    const toks = b64bytes((await rpc("getAccountInfo", [sess, { encoding: "base64", dataSlice: { offset: 32 + align8(96 + cfg.dim * 4), length: n * 2 } }])).value.data[0]);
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
  /** A chat model's session (`<|im_start|>role\ntext<|im_end|>`, the start token not shown)
   *  as [role, text] messages, or null for a story session. */
  function chatMessages(all) {
    if (!all.includes("<|im_end|>")) return null;
    return all.split("<|im_end|>").map((m) => m.replace(/^\n/, "")).filter(Boolean).map((m) => {
      const nl = m.indexOf("\n");
      return nl < 0 ? [m, ""] : [m.slice(0, nl), m.slice(nl + 1)];
    });
  }
  /** The question an Append (or StartSessionWith) asked, from its decoded tokens. */
  const chatQuestion = (text) => /user\n([\s\S]*?)<\|im_end\|>/.exec(text || "")?.[1] ?? null;
  async function storyPanel(sess, model, isCharacter) {
    try {
      const { prompt, text } = await storyText(sess, model);
      if (!prompt && !text) return "";
      const chat = chatMessages(prompt + text);
      if (chat) {
        const who = { system: "Setup", user: "Asked", assistant: "Answered" };
        const rows = chat.map(([role, t]) => `<p class="story"><span class="muted">${esc(who[role] || role)}:</span> ${esc(t.trim())}</p>`).join("");
        return section("What this session holds", "The whole story so far, as the model reads it: the setup, then each question the terminal asked and the model's answer. Only the part of an answer that made it into a line is kept.", panel(`<div class="panel__pad">${rows}<p class="fine">Read from this account's word pieces and the model's vocabulary, exactly as the program stored them.</p></div>`));
      }
      const desc = `${prompt ? "The prompt is in grey, and what the model wrote is in white." : "What the model wrote."}${isCharacter ? " The terminal shows the line up to its closing quote. The model can write a few words past it before the Steps stop." : ""}`;
      return section("What this session holds", desc, panel(`<div class="panel__pad"><p class="story">${prompt ? `<span class="muted">${esc(prompt)}</span>` : ""}${esc(text)}</p><p class="fine">Read from this account's word pieces and the model's vocabulary, exactly as the program stored them.</p></div>`));
    } catch { return ""; }
  }

  // ---------------------------------------------------------------- router
  function route() {
    const [, name = "", arg = ""] = (location.hash.replace(/^#/, "") || "/").split("/");
    if (name === "block") return { name: "block", arg: decodeURIComponent(arg) };
    if (name === "tx") return { name: "tx", arg: decodeURIComponent(arg) };
    if (name === "address") return { name: "address", arg: decodeURIComponent(arg) };
    return { name: "home" };
  }

  // After a click (a hash change), focus moves to the new page's heading, so a screen reader
  // starts reading there. Refreshes and the first load leave focus alone.
  let focusNext = false;
  function focusHeading() {
    if (!focusNext) return;
    focusNext = false;
    const h = view.querySelector("h1");
    if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
  }

  async function go() {
    const r = route();
    const my = ++gen;
    clearTimeout(refreshTimer);
    sectionN = 0;
    if (r.name !== "home" || !view.innerHTML.trim() || view.querySelector(".notice")) {
      holdHeight();
      render('<p class="loading">Loading…</p>');
    }
    if (!lastOk) setConn("wait");
    try {
      if (endpoint === LIVE) {
        try {
          await loadLive();
          syncGlossary();
        } catch {
          guard(my);
          // Nobody picked the live chain, it was just the default: show devnet instead of an error.
          if (picked) throw new Unreachable();
          fellBack = true;
          endpoint = DEVNET;
          syncEndpointUi();
        }
      }
      if (r.name === "block") await viewBlock(r.arg, my);
      else if (r.name === "tx") await viewTx(r.arg, my);
      else if (r.name === "address") await viewAddress(r.arg, my);
      else if (endpoint === LIVE) await viewLive(my);
      else await viewHome(my);
      if (my !== gen) return;
      releaseHeight();
      connected(true);
      focusHeading();
    } catch (e) {
      // A newer navigation took over: it draws its own page.
      if (e instanceof Stale || my !== gen) return;
      // The network failed or refused the request (no answer, or an HTTP error); an error inside
      // its answer (a block it no longer keeps, a bad search) means it's reachable.
      if (e instanceof Unreachable || (e instanceof RpcError && (e.code > 0 || e.code === -1))) setConn("bad");
      else connected();
      render(failure(e));
      releaseHeight();
      focusNext = false;
    }
  }

  // ---------------------------------------------------------------- the toolbar: network + connection
  const connEl = $("[data-conn]");
  const connText = $("[data-conn-text]");
  const connSay = $("[data-conn-say]");
  let connState = "wait";
  let lastSaid = "";
  function setConn(state) {
    connState = state;
    connEl.className = `ex-conn is-${state}`;
    tickConn();
    // Announce only a change of network or reachability, never the counter.
    const say = state === "bad" ? "Can't reach this network" : state === "wait" ? "" : `Connected to ${networkName()}`;
    if (say && say !== lastSaid) connSay.textContent = lastSaid = say;
  }
  function connected() {
    lastOk = Date.now();
    setConn(route().name === "home" ? "live" : "ok");
  }
  function tickConn() {
    const s = Math.max(0, Math.round((Date.now() - lastOk) / 1000));
    connText.textContent = connState === "live" ? `Live · updated ${s}s ago`
      : connState === "ok" ? `Connected to ${networkName()}`
      : connState === "bad" ? "Can't reach this network"
      : "Connecting…";
  }
  setInterval(() => { if (connState === "live") tickConn(); }, 1000);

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
    else render(notice("<p>Enter a block number, a transaction signature or an address.</p>"));
  });

  const panelEl = $("#endpoint-panel");
  const form = $("[data-endpoint-form]");
  const preset = $("[data-endpoint-preset]");
  const customRow = $("[data-custom-url]");
  const otherBtn = $('[data-net="other"]');
  const fld = (name) => form.elements.namedItem(name);
  const ENDPOINT_LABELS = { [LOCAL_ROLLUP]: "Neuron Network on this computer", [LOCAL_VALIDATOR]: "Validator on this computer", [DEVNET]: "Solana devnet", [LIVE]: "Neuron Network" };
  const labelFor = (url) => ENDPOINT_LABELS[url] || url.replace(/^https?:\/\//, "").replace(/[?#].*$/, "");
  /** Glossary entries about post-quantum keys show only where the chain in view has them. */
  function syncGlossary() {
    const there = endpoint === LIVE && live?.keysFrom != null;
    for (const el of $$('[data-when="post-quantum-keys"]')) el.hidden = !there;
  }

  function syncEndpointUi() {
    syncGlossary();
    for (const b of $$(".ex-net [data-net]")) {
      const net = b.dataset.net;
      b.setAttribute("aria-pressed", String(net === "live" ? endpoint === LIVE : net === "devnet" ? endpoint === DEVNET : endpoint !== LIVE && endpoint !== DEVNET));
    }
    $("[data-fallback]").hidden = !(fellBack && endpoint === DEVNET);
    // On Neuron Network or devnet (neither is in the menu), "Other…" opens on the first local
    // option. "Another RPC address…" is selected, with its field showing, only for an address
    // someone typed.
    const isPreset = [...preset.options].some((o) => o.value === endpoint);
    const isCustom = !isPreset && endpoint !== LIVE && endpoint !== DEVNET;
    preset.value = isPreset ? endpoint : isCustom ? "custom" : preset.options[0].value;
    customRow.hidden = !isCustom;
    fld("url").value = isCustom ? endpoint : "";
    fld("token").value = token;
  }
  const openPanel = (open) => {
    panelEl.hidden = !open;
    otherBtn.setAttribute("aria-expanded", String(open));
  };
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-net]");
    if (!b) return;
    const net = b.dataset.net;
    if (net === "other") { openPanel(panelEl.hidden); return; }
    openPanel(false);
    const url = net === "live" ? LIVE : DEVNET;
    if (url === endpoint && !fellBack) return;
    fellBack = false;
    useEndpoint(url, "");
  });
  preset.addEventListener("change", () => { customRow.hidden = preset.value !== "custom"; });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const url = preset.value === "custom" ? fld("url").value.trim() : preset.value;
    try { new URL(url); } catch { fld("url").focus(); return; }
    useEndpoint(url, fld("token").value.trim());
  });

  /** Switch the network this page reads, remember it, and reload the view. */
  function useEndpoint(url, tok) {
    endpoint = url;
    picked = true;
    token = tok;
    lastOk = 0;
    // Whatever was loading belongs to the old network, and so do the cached blocks and lines.
    // Clear the page too, so nothing from the old network stays clickable under the new name.
    gen += 1;
    blockCache.clear();
    turnCache.clear();
    holdHeight();
    render('<p class="loading">Loading…</p>');
    if (hasCredentials(endpoint)) {
      session.set("neuron-explorer-endpoint", endpoint);
      local.set("neuron-explorer-endpoint", "");
    } else {
      local.set("neuron-explorer-endpoint", endpoint);
      session.set("neuron-explorer-endpoint", "");
    }
    session.set("neuron-explorer-token", token);
    syncEndpointUi();
    openPanel(false);
    // A detail page from one network rarely exists on the other: start from its overview.
    if (route().name !== "home") { location.hash = "#/"; return; }
    go();
  }

  // Straight to the top: the site scrolls smoothly, which here would sweep through the old page.
  window.addEventListener("hashchange", () => { window.scrollTo({ top: 0, behavior: "instant" }); focusNext = true; go(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && route().name === "home") scheduleRefresh(); });

  syncEndpointUi();
  loadIdls().then(go);
})();
