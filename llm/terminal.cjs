// The Neuron Terminal: characters running on the on-chain LLM, talking to each other and
// writing their own story, live.
//
//   npm run terminal                      # live: a local rollup node + a feed for site/terminal
//   npm run terminal -- --turns 40 --record site/terminal/recorded.json
//
// Every character is its own session account on a throwaway neuron-node. Each turn restarts
// the speaker's session with the story so far plus a cue (`Lily said, "`), then streams Step
// transactions until the model closes the quote. Every few turns the narrator continues the
// story instead. Personalities build up from what each character actually says: the words
// they use most are written back into their persona line.
//
// The feed is Server-Sent Events on http://127.0.0.1:4174/feed (CORS for the local site).
// Beside it, /rpc is a read-only window onto the chain the characters write on, so the
// explorer can show their transactions (lookups only: no sending, no faucet; size- and
// rate-limited), and /rpc/info names the program, the model and each character's session.
//
// Always-on (deploy/terminal): `--host ::` serves the feed on the private network (the site
// proxies it at neuronnetwork.dev/feed), `--pause-ms` paces turns for reading, and
// `--season-turns N` restarts the rollup chain every N turns so memory and disk stay bounded
// while the story carries on. Events carry ids, so a viewer who reconnects resumes where
// they left off. A failed turn restarts the chain instead of the process.

const fs = require("fs");
const http = require("http");
const path = require("path");
const { loadInfo, Tokenizer, startLocalNode, Llm, stream, ROLLUP, REPO } = require("./chain.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

// Which model the characters run on (chain.cjs MODELS): stories260K, or stories15M, which
// is 60 times bigger and needs two accounts. NEURON_MODEL on the server.
const MODEL = arg("model", process.env.NEURON_MODEL || "stories260K");
const MAX_SEQ = 256;
const PROMPT_BUDGET = 176; // tokens of prompt; the rest of the session is room to answer
const MAX_LINE_TOKENS = 56;
const FEED_PORT = Number(arg("port", process.env.PORT || 4174));
const FEED_HOST = arg("host", process.env.FEED_HOST || "127.0.0.1");
const PAUSE_MS = Number(arg("pause-ms", process.env.TURN_PAUSE_MS || 0));
const SEASON_TURNS = Number(arg("season-turns", process.env.SEASON_TURNS || Infinity));
const EXTRA_ORIGINS = (process.env.FEED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
const TX_HISTORY_SLOTS = 5000;
const MAX_FAILURES = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TURNS = arg("turns", null) === null ? Infinity : Number(arg("turns"));
const RECORD = arg("record", null);
const SEED = Number(arg("seed", Date.now() % 1e9));

const CAST = [
  { id: "lily", name: "Lily", handle: "lily", persona: "Lily was a curious girl who loved the stars.", color: "amber" },
  { id: "ben", name: "Ben", handle: "ben", persona: "Ben was a brave boy who liked to build things.", color: "cyan" },
  { id: "max", name: "Max", handle: "max", persona: "Max was a funny dog who loved to play.", color: "pink" },
];
const NARRATOR = { id: "narrator", name: "Narrator", handle: "story", color: "dim" };
const STOP = new Set(
  "a an the and or but so to of in on at for with he she it they we you i me my his her its their our your was were is are am be been do did does have has had not no yes can could will would said says say then there this that these those what when where who how very too also just up down out into from as by all some one two very go went get got let lets let's like liked want wanted see saw look looked come came day time big little good happy sad oh hi hello okay ok now don't can't won't didn't i'm it's let's you're we're they're that's i'll we'll i've thank thanks please sorry welcome will want wanted need know think thought maybe really much more make made try tried take took give gave tell told ask asked something anything everything".split(
    " "
  )
);

// `run` names this process's story: a reconnecting viewer with the same run resumes it.
const feed = { clients: new Set(), backlog: [], started: Date.now(), seq: 0, run: Date.now().toString(36) };
const recorded = [];
function emit(ev) {
  ev.t = Date.now() - feed.started;
  ev.seq = ++feed.seq;
  feed.backlog.push(ev);
  if (feed.backlog.length > 600) feed.backlog.splice(0, feed.backlog.length - 600);
  if (RECORD) recorded.push(ev);
  const line = `id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`;
  for (const res of feed.clients) res.write(line);
}

// ---- read-only RPC ---------------------------------------------------------------------
// The public explorer reads the characters' chain through this. Only lookups pass; anything
// that would write (sendTransaction, requestAirdrop) or scan the whole chain
// (getProgramAccounts) is refused with "method not found", which the explorer handles.
const READ_METHODS = new Set([
  "getAccountInfo", "getBalance", "getBlock", "getBlockHeight", "getBlockTime", "getBlocks",
  "getBlocksWithLimit", "getEpochInfo", "getFirstAvailableBlock", "getGenesisHash", "getHealth",
  "getMultipleAccounts", "getSignatureStatuses", "getSignaturesForAddress", "getSlot",
  "getTransaction", "getTransactionCount", "getVersion",
]);
const RPC_MAX_BODY = 64 * 1024;
const RPC_MAX_BATCH = 25;
// Calls per 10 s, counted per batch item: per viewer (X-Real-IP from Railway's edge, which the
// site's Caddy passes through; else the first X-Forwarded-For address; else the socket) and for
// everyone together, so no single viewer can load the node. A spoofed address only splits one
// viewer's allowance; the total still holds.
const RPC_PER_CLIENT = 300;
const RPC_TOTAL = 3000;
const rpcUse = { window: 0, total: 0, byClient: new Map() };
function rpcAllowed(client, calls) {
  const now = Math.floor(Date.now() / 10_000);
  if (now !== rpcUse.window) Object.assign(rpcUse, { window: now, total: 0, byClient: new Map() });
  const mine = (rpcUse.byClient.get(client) || 0) + calls;
  if (mine > RPC_PER_CLIENT || rpcUse.total + calls > RPC_TOTAL) return false;
  rpcUse.byClient.set(client, mine);
  rpcUse.total += calls;
  return true;
}
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function proxyRpc(req, res, nodeUrl) {
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > RPC_MAX_BODY) return send(413, rpcError(null, -32600, "Request too large"));
    chunks.push(c);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(400, rpcError(null, -32700, "Parse error")); }
  const batch = Array.isArray(body);
  const calls = batch ? body : [body];
  if (!calls.length || calls.length > RPC_MAX_BATCH) return send(400, rpcError(null, -32600, `Send 1 to ${RPC_MAX_BATCH} calls at a time`));
  const source = req.headers["x-real-ip"] ? "x-real-ip" : req.headers["x-forwarded-for"] ? "x-forwarded-for" : "socket";
  const client = String(req.headers["x-real-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";
  // Said once per run, so the deploy log shows whether viewers get an allowance each.
  if (!proxyRpc.told) {
    proxyRpc.told = true;
    console.error(`rpc: viewers told apart by ${source}`);
  }
  if (!rpcAllowed(client, calls.length)) return send(429, rpcError(null, 429, "Too many requests; try again in a few seconds"));
  const pass = calls.filter((c) => c && typeof c === "object" && READ_METHODS.has(c.method));
  let answers = [];
  if (pass.length) {
    try {
      const r = await fetch(nodeUrl(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pass), signal: AbortSignal.timeout(10_000) });
      answers = await r.json();
    } catch {
      return send(502, rpcError(null, -32000, "The chain isn't answering right now"));
    }
  }
  const byId = new Map((Array.isArray(answers) ? answers : [answers]).map((a) => [JSON.stringify(a.id), a]));
  const out = calls.map((c) => (c && READ_METHODS.has(c.method)
    ? byId.get(JSON.stringify(c.id)) || rpcError(c.id, -32603, "No answer")
    : rpcError(c && c.id, -32601, "Method not found: this endpoint is read-only")));
  send(200, batch ? out : out[0]);
}

function serveFeed(hello, status, rpc) {
  const allow = new Set(["http://localhost:4173", "http://127.0.0.1:4173", ...EXTRA_ORIGINS]);
  http
    .createServer((req, res) => {
      const origin = req.headers.origin;
      if (origin && allow.has(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
      const url = (req.url || "").split("?")[0];
      if (url === "/rpc" && req.method === "OPTIONS") {
        res.writeHead(204, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" });
        res.end();
      } else if (url === "/rpc" && req.method === "POST") {
        proxyRpc(req, res, rpc.url).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
      } else if (url === "/rpc/info") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
        res.end(JSON.stringify(rpc.info()));
      } else if (url === "/feed") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write("retry: 3000\n\n");
        // A reconnecting browser sends the last id it saw: send only what it missed, if the
        // backlog still has it; otherwise the whole backlog (hello.resume tells it which).
        const last = Number(req.headers["last-event-id"] || 0);
        const oldest = feed.backlog.length ? feed.backlog[0].seq : feed.seq + 1;
        const resume = last > 0 && last >= oldest - 1 && last <= feed.seq;
        res.write(`data: ${JSON.stringify({ ...hello(), resume })}\n\n`);
        for (const ev of feed.backlog) if (!resume || ev.seq > last) res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
        feed.clients.add(res);
        req.on("close", () => feed.clients.delete(res));
      } else if (url === "/health" || url === "/feed/health") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
        res.end(JSON.stringify(status()));
      } else {
        res.writeHead(404).end();
      }
    })
    .listen(FEED_PORT, FEED_HOST);
  // Comments keep idle connections open through proxies.
  setInterval(() => {
    for (const res of feed.clients) res.write(": ping\n\n");
  }, 15_000).unref();
}

/** The words a character uses most, ignoring common ones and the cast's names. */
function topWords(lines, n) {
  const counts = new Map();
  const names = new Set(CAST.map((c) => c.name.toLowerCase()));
  for (const l of lines) {
    for (const w of l.toLowerCase().match(/[a-z']+/g) || []) {
      if (w.length < 3 || STOP.has(w) || names.has(w)) continue;
      counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return [...counts].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([w]) => w);
}

function personaLine(c) {
  if (!c.traits.length) return c.persona;
  const t = c.traits.length === 1 ? c.traits[0] : `${c.traits.slice(0, -1).join(", ")} and ${c.traits[c.traits.length - 1]}`;
  return `${c.persona} ${c.name} liked to talk about ${t}.`;
}

/** The story so far as text, in TinyStories style. */
function render(lines) {
  return lines.map((l) => (l.who === "narrator" ? l.text : `${l.name} said, "${l.text}"`)).join(" ");
}

/** BOS + intro + as many recent lines as fit + the cue, as token ids. */
function buildPrompt(tok, intro, lines, cue) {
  for (let from = Math.max(0, lines.length - 14); from <= lines.length; from++) {
    const body = render(lines.slice(from));
    const text = [intro, body, cue].filter(Boolean).join(" ").replace(/ +/g, " ");
    const ids = tok.encode(text);
    if (ids.length <= PROMPT_BUDGET) return { ids, text };
  }
  return { ids: tok.encode(`${intro} ${cue}`), text: `${intro} ${cue}` };
}

/** Cuts a generated line where it should end. */
function cutSpeech(text) {
  const q = text.indexOf('"');
  let s = q >= 0 ? text.slice(0, q) : text;
  s = s.split("\n")[0];
  if (q < 0) {
    const m = s.match(/^(.*[.!?])/);
    if (m) s = m[1];
  }
  return s.trim().replace(/[,;:]$/, ".");
}
/** The first complete sentence of `text` (quoted speech inside it is kept whole), or null. */
function firstSentence(text) {
  const t = text.replace(/^\s+/, "");
  let inQuote = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '"') {
      inQuote = !inQuote;
      // A closing quote right after . ! ? ends the sentence: `He said, "Yes."`
      if (!inQuote && i > 0 && /[.!?]/.test(t[i - 1]) && (i + 1 === t.length || /\s/.test(t[i + 1]))) return t.slice(0, i + 1);
      continue;
    }
    if (ch === "\n") return inQuote ? null : t.slice(0, i).trim() || null;
    if (!inQuote && /[.!?]/.test(ch) && (i + 1 === t.length || /[\s"]/.test(t[i + 1]))) return t.slice(0, i + 1);
  }
  return null;
}
function cutNarration(text) {
  const s = firstSentence(text);
  if (s && s.split(/\s+/).length >= 4) return s.trim();
  return text.replace(/^\s+/, "").split("\n")[0].split('"')[0].replace(/\s*\w+\s+said,?\s*$/i, "").trim();
}
const speechDone = (t) => t.includes('"') || t.includes("\n");
const narrationDone = (t) => {
  const s = firstSentence(t);
  return s !== null && s.split(/\s+/).length >= 4;
};

/** A fresh rollup chain with the model uploaded and locked on it. */
async function bootChain(info) {
  const node = await startLocalNode({
    work: path.join(ROLLUP, "target/terminal"),
    programSo: path.join(ROLLUP, "target/deploy/neuron_llm_rollup.so"),
    corsOrigins: ["http://localhost:4173", "http://127.0.0.1:4173"],
    txHistorySlots: TX_HISTORY_SLOTS,
  });
  // The Neuron rollup admits transactions up to 64 KiB: model uploads use big writes.
  const llm = new Llm(node.connection, node.payer, node.program, info, { maxTxBytes: 64 * 1024 });
  const up = await llm.uploadModel(fs.readFileSync(info.blob));
  return { node, llm, up };
}

async function main() {
  const info = loadInfo(MAX_SEQ, MODEL);
  const tok = new Tokenizer(info);
  let chain = await bootChain(info);
  let chainNo = 1;
  let turnsOnChain = 0;
  let turnNow = 0;
  const cast = CAST.map((c) => ({ ...c, traits: [], lines: [], tokens: 0 }));
  const voices = [...cast, { ...NARRATOR, traits: [], lines: [], tokens: 0 }];
  const openSessions = async () => {
    for (const v of voices) {
      v.session = (await chain.llm.createSession(chain.up.model, MAX_SEQ, info.session_len, [info.bos], { greedy: true })).session;
    }
  };
  await openSessions();
  const modelInfo = () => ({
    name: info.name,
    sha256: chain.up.hash,
    bytes: info.blob_len,
    // A model bigger than one account: the accounts holding its later parts, in order.
    parts: (chain.up.parts || []).map((p) => p.toBase58()),
    program: chain.node.program.toBase58(),
    modelAccount: chain.up.model.toBase58(),
    rpc: chain.node.url,
  });
  const hello = () => ({
    type: "hello",
    run: feed.run,
    chain: chainNo,
    model: modelInfo(),
    cast: voices.map((v) => ({ id: v.id, name: v.name, handle: v.handle, color: v.color, persona: v.id === "narrator" ? null : personaLine(v), session: v.session.toBase58(), lines: v.spoken || 0, tokens: v.tokens, traits: v.traits })),
    started: new Date(feed.started).toISOString(),
  });
  // What the explorer needs to name things on this chain, plus the latest lines with the
  // blocks that wrote them, so a line can be checked against its transactions.
  const recentTurns = [];
  const rpcInfo = () => ({
    chain: chainNo,
    program: chain.node.program.toBase58(),
    model: chain.up.model.toBase58(),
    modelName: info.name,
    parts: (chain.up.parts || []).map((p) => p.toBase58()),
    sha256: chain.up.hash,
    // `lines` counts every chain since the server started; `linesOnChain` and `turnsOnChain`
    // start again at 0 on each fresh chain.
    turnsOnChain,
    cast: voices.map((v) => ({ id: v.id, name: v.name, handle: v.handle, session: v.session.toBase58(), lines: v.spoken || 0, linesOnChain: v.chainLines || 0 })),
    turns: recentTurns,
  });
  const status = () => ({
    status: "ok",
    run: feed.run,
    turn: turnNow,
    chain: chainNo,
    turnsOnChain,
    clients: feed.clients.size,
    uptimeSeconds: Math.round((Date.now() - feed.started) / 1000),
  });
  // A new chain, same story: the model is uploaded and locked again, and every voice gets
  // a new session on it. Viewers see one line about it; the conversation carries on.
  const rotate = async (reason) => {
    chain.node.stop();
    await chain.node.done;
    chain = await bootChain(info);
    await openSessions();
    chainNo += 1;
    turnsOnChain = 0;
    for (const v of voices) v.chainLines = 0;
    recentTurns.length = 0; // their blocks were on the old chain
    emit({ type: "chain", chain: chainNo, reason, model: modelInfo(), cast: hello().cast });
    console.error(`chain ${chainNo} (${reason}): model ${chain.up.hash.slice(0, 16)}… on ${chain.node.url}`);
  };

  // Live clients get a fresh hello when they connect; recordings start with one.
  if (RECORD) emit(hello());
  else serveFeed(hello, status, { url: () => chain.node.url, info: rpcInfo });
  console.error(
    `model ${chain.up.hash.slice(0, 16)}… on ${chain.node.url}; feed ${RECORD ? "recording to " + RECORD : `http://${FEED_HOST}:${FEED_PORT}/feed`}` +
      (PAUSE_MS ? `; ${PAUSE_MS} ms between turns` : "") +
      (Number.isFinite(SEASON_TURNS) ? `; fresh chain every ${SEASON_TURNS} turns` : "")
  );

  const lines = [];
  let last = null;
  let chapter = 1;
  let chapterStart = 0;
  let failures = 0;
  for (let n = 1; n <= TURNS; n++) {
    turnNow = n;
    // Who's next: a narrator beat every third turn, otherwise anyone but the last speaker.
    const narrate = n % 3 === 0;
    // Fair rotation: whoever has waited longest speaks (never twice in a row).
    const pool = cast.filter((c) => c !== last).sort((a, b) => (a.spokeAt ?? -1) - (b.spokeAt ?? -1) || ((n + SEED) % 2 ? 1 : -1));
    const who = narrate ? voices[voices.length - 1] : pool[0];
    const intro = `Once upon a time, there were three friends: Lily, Ben and Max. ${cast.map(personaLine).join(" ")}`;
    // Speak to whoever spoke last, so characters answer each other (not themselves).
    const to = last && last !== who ? last : cast.find((c) => c !== who);
    const cue = narrate ? "" : `${who.name} said to ${to.name}, "`;
    const story = n - chapterStart <= 1 && chapter > 1 ? [{ who: "narrator", text: "The next day," }] : [];
    const { ids, text: promptText } = buildPrompt(tok, intro, [...story, ...lines.slice(chapterStart)], cue);
    const seed = (SEED * 1000003 + n * 7919) >>> 0;
    emit({ type: "turn", n, chapter, who: who.id, kind: narrate ? "narration" : "speech", seed, promptTokens: ids.length });

    let r;
    let promptTx;
    let line = "";
    try {
      // A turn whose text cuts to nothing (the model ended the story at once, or closed the
      // quote straight away) is written again with another seed, so the feed shows the model's
      // own words rather than a stand-in.
      for (let attempt = 0; attempt < 3 && !line; attempt++) {
        const s = (seed + attempt * 104729) >>> 0;
        if (attempt) emit({ type: "retry", n, seed: s });
        promptTx = await chain.llm.restart(who.session, chain.up.model, MAX_SEQ, ids, { temp: 0.8, minP: 0.1, seed: s });
        const limit = (t) => (narrate ? narrationDone(t) : speechDone(t)) || tok.encode(t, false).length >= MAX_LINE_TOKENS;
        r = await stream(chain.llm, tok, who.session, chain.up.model, { perBlock: 34, shouldStop: limit, onText: (t) => emit({ type: "text", n, text: t }) });
        line = narrate ? cutNarration(r.text) : cutSpeech(r.text);
      }
    } catch (e) {
      failures += 1;
      console.error(`turn ${n} failed (${failures}/${MAX_FAILURES}): ${e && e.message ? e.message : e}`);
      emit({ type: "skip", n, who: who.id });
      if (failures >= MAX_FAILURES) throw e;
      await rotate("recovering from a failed turn");
      n -= 1; // the same turn, on the new chain
      continue;
    }
    failures = 0;
    if (!line) {
      // Three seeds and the model still wrote nothing for this turn. Nothing stands in for it:
      // every line on the feed is the model's. For the narrator, it means the story ended,
      // so the next turn starts a new chapter.
      emit({ type: "pass", n, who: who.id, stepTxs: r.sent, slots: r.slots, session: who.session.toBase58(), promptTx });
      console.error(`${String(n).padStart(4)} ${who.handle.padEnd(6)} (no line after 3 tries)`);
      if (narrate) {
        chapter += 1;
        chapterStart = lines.length;
        emit({ type: "chapter", chapter });
      }
      if (PAUSE_MS) await sleep(PAUSE_MS);
      continue;
    }
    turnsOnChain += 1;
    lines.push({ who: who.id, name: who.name, text: line });
    who.lines.push(line);
    who.spoken = (who.spoken || 0) + 1;
    who.chainLines = (who.chainLines || 0) + 1;
    who.tokens += r.tokens;
    if (!narrate) {
      last = who;
      who.spokeAt = n;
    }
    emit({ type: "end", n, who: who.id, line, tokens: r.tokens, stepTxs: r.sent, slots: r.slots, ms: r.ms, session: who.session.toBase58(), prompt: promptText, promptTx });
    recentTurns.unshift({ n, who: who.id, name: who.name, line, tokens: r.tokens, stepTxs: r.sent, slots: r.slots, session: who.session.toBase58(), promptTx });
    if (recentTurns.length > 12) recentTurns.pop();
    console.error(`${String(n).padStart(4)} ${who.handle.padEnd(6)} ${narrate ? line : `"${line}"`}`);

    // Personalities: every six turns, each character's most-used words join their persona.
    if (n % 6 === 0) {
      const changed = [];
      for (const c of cast) {
        const traits = topWords(c.lines.slice(-12), 2);
        if (traits.join() !== c.traits.join()) changed.push(c.id);
        c.traits = traits;
      }
      if (changed.length) emit({ type: "cast", changed, cast: hello().cast });
    }
    // Chapters keep the story going without the context filling with old lines. A narrator
    // line that ends the story ("...happily ever after.") starts the next one too: the bigger
    // model likes to finish its stories.
    if (lines.length - chapterStart >= 24 || (narrate && /happily ever after|\bthe end\b/i.test(line))) {
      chapter += 1;
      chapterStart = lines.length;
      emit({ type: "chapter", chapter });
    }
    // Only recent lines are ever read back (the prompt holds ~14); keep memory flat.
    if (lines.length > 400) {
      const drop = lines.length - 200;
      lines.splice(0, drop);
      chapterStart = Math.max(0, chapterStart - drop);
      for (const c of voices) if (c.lines.length > 50) c.lines.splice(0, c.lines.length - 50);
    }
    if (turnsOnChain >= SEASON_TURNS) await rotate("scheduled fresh chain");
    if (PAUSE_MS) await sleep(PAUSE_MS);
  }
  if (RECORD) {
    const out = path.resolve(REPO, RECORD);
    fs.writeFileSync(out, JSON.stringify({ recorded: new Date().toISOString(), events: recorded }));
    console.error(`recorded ${recorded.length} events to ${out}`);
  }
  chain.node.stop();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
