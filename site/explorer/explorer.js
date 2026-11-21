// Neuron Explorer: a dependency-free block explorer for the Neuron rollup (and any
// Solana-compatible RPC). Neuron accounts, instructions and events are decoded from
// the program IDLs in ./idl. Everything from the RPC is escaped before rendering.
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
  // Run locally, the explorer reads the local rollup. On the public site it reads Solana devnet,
  // where the LLM program runs, so the first screen works without a node.
  const LOCAL_ROLLUP = "http://127.0.0.1:8999";
  const LOCAL_VALIDATOR = "http://127.0.0.1:8899";
  const DEVNET = "https://api.devnet.solana.com";
  const ON_LOCALHOST = ["localhost", "127.0.0.1", ""].includes(location.hostname);
  const DEFAULT_ENDPOINT = ON_LOCALHOST ? LOCAL_ROLLUP : DEVNET;
  const isLocalUrl = (url) => /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url);
  /** URLs that carry credentials (?api-key=…, user:pass@) are kept for this tab only, never in localStorage. */
  const hasCredentials = (url) => {
    try { const u = new URL(url); return Boolean(u.search || u.username || u.password); } catch { return true; }
  };
  let endpoint = session.get("neuron-explorer-endpoint") || local.get("neuron-explorer-endpoint") || DEFAULT_ENDPOINT;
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

  function failure(e) {
    if (e instanceof Unreachable) {
      return notice(`<p><strong>Can't reach the RPC at <span class="mono">${esc(labelFor(endpoint))}</span>.</strong></p>
        <p>If it's a <code>neuron-node</code>: make sure it's running (<code>npm run rollup:node</code>) and that this page's origin, <span class="mono">${esc(location.origin)}</span>, is listed in <code>rpc_cors_origins</code>.</p>`);
    }
    return notice(`<p><strong>${esc(e.message || String(e))}</strong></p>`);
  }

  // ---------------------------------------------------------------- views
  let refreshTimer = null;

  async function viewHome() {
    const [slotR, heightR, countR, healthR, versionR, genesisR] = await rpcBatch([
      ["getSlot", [{ commitment: "confirmed" }]],
      ["getBlockHeight", []],
      ["getTransactionCount", []],
      ["getHealth", []],
      ["getVersion", []],
      ["getGenesisHash", []],
    ]);
    if (slotR.error) throw slotR.error;
    const slot = slotR.result;
    const stat = (k, v, small) => `<div class="stat"><dt>${k}</dt><dd${small ? ' class="small"' : ""}>${v}</dd></div>`;
    const health = healthR.error ? `<span class="pill pill--bad">${esc(healthR.error.message)}</span>` : '<span class="pill pill--ok">Healthy</span>';
    let html = `<div class="ex-title"><h1>Overview</h1><span class="mono">${esc(labelFor(endpoint))}</span></div>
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
    // Every 3 s against a local node; every 15 s against a remote RPC, inside public rate limits.
    const every = isLocalUrl(endpoint) ? 3000 : 15000;
    refreshTimer = setTimeout(() => { refreshTimer = null; if (route().name === "home" && !document.hidden) viewHome().catch(() => {}); else scheduleRefresh(); }, every);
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
    const head = `<div class="ix__head"><strong>${esc(d.name)}</strong> ${d.neuron ? `<span class="pill pill--neuron">${esc(d.label)}</span>` : `<span class="pill pill--muted">${esc(d.label)}</span>`}</div>`;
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
    const msg = t.transaction.message;
    const { keys, ownCount, writable } = txKeys(t);
    const nSigners = msg.header.numRequiredSignatures;
    const innerBy = new Map((t.meta?.innerInstructions || []).map((g) => [g.index, g.instructions.map((ix) => decodeIx(ix, keys))]));
    const top = msg.instructions.map((ix, i) => ({ d: decodeIx(ix, keys), inner: innerBy.get(i) || [] }));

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
      if (neuron) {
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
    if (r.name !== "home") render('<p class="loading">Loading…</p>');
    try {
      if (r.name === "block") await viewBlock(r.arg);
      else if (r.name === "tx") await viewTx(r.arg);
      else if (r.name === "address") await viewAddress(r.arg);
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
  const ENDPOINT_LABELS = { [LOCAL_ROLLUP]: "Rollup on this computer", [LOCAL_VALIDATOR]: "Validator on this computer", [DEVNET]: "Solana devnet" };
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
    endpoint = url;
    token = fld("token").value.trim();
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
  });

  window.addEventListener("hashchange", () => { window.scrollTo(0, 0); go(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && route().name === "home") scheduleRefresh(); });

  syncEndpointUi();
  loadIdls().then(go);
})();
