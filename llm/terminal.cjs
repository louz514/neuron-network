// The Neuron Terminal: characters running on the on-chain LLM, talking to each other and
// writing their own story, live.
//
//   npm run terminal                      # live: a local rollup node + a feed for site/terminal
//   npm run terminal -- --turns 40 --record site/terminal/recorded.json
//
// Every character is its own session account on a throwaway neuron-node. Each turn restarts
// the speaker's session with the story so far plus a cue (`Lily said, "`), then streams Step
// transactions until the model closes the quote. Every few turns the narrator continues the
// story instead. Personalities build up from what each character actually says: topics they
// keep bringing up become their likes (llm/characters.cjs, cast and topics in llm/cast.json).
//
// The feed is Server-Sent Events on http://127.0.0.1:4174/feed (CORS for the local site).
// Beside it, /rpc is a read-only window onto the chain the characters write on, so the
// explorer can show their transactions (lookups only: no sending, no faucet; size- and
// rate-limited), and /rpc/info names the program, the model and each character's session.
//
// Always-on (deploy/terminal): `--host ::` serves the feed on the private network (the site
// proxies it at neuronnetwork.dev/feed), `--pause-ms` paces turns for reading, and
// `--keep-chain` keeps one chain going in TERMINAL_WORK (a volume) across restarts and deploys:
// the node saves snapshots and archives old blocks, so memory and disk stay bounded (see
// KEEP_CHAIN). Without it, `--season-turns N` starts a fresh chain every N turns instead. Events
// carry ids, so a viewer who reconnects resumes where they left off. A failed turn restarts the
// node (or, without --keep-chain, starts a fresh chain) instead of the process. With a chat
// model and TERMINAL_STATE set (a file on a volume), the story survives restarts too: see
// loadState. Beside that file the terminal keeps the whole story, line by line, for anyone to
// read at /feed/story (see STORY_LOG), and readers can be dealt ten of its lines and sign their
// picks on them (see READER_PICKS).

const fs = require("fs");
const http = require("http");
const path = require("path");
const { Keypair, PublicKey } = require("@solana/web3.js");
const { loadInfo, Tokenizer, startLocalNode, Llm, stream, MODELS, ROLLUP, REPO } = require("./chain.cjs");
const { loadCast, updateLikes, storyPersona, storyIntro, chapterOpening, chatSystem, chapterAsk, turnAsk, readerAsk, guestArrives, guestSays, guestAnswered, chatLine, isEcho } = require("./characters.cjs");
const { chatInfo, Encoder, ChatModel, StorySession, DONE } = require("./story.cjs");
const pq = require("./pq.cjs");
const { Asks, AskError, TEXT_MAX, blocked } = require("./asks.cjs");
const { Transcript, each } = require("./transcript.cjs");
const { Picks, PickError } = require("./picks.cjs");
const { Guests } = require("./guests.cjs");
const { Profiles, ProfileError } = require("./profiles.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}

// Which model the characters run on: stories260K or stories15M (chain.cjs MODELS), uploaded on
// each fresh chain and prompted with TinyStories-style story text; or a chat model converted
// into llm/weights (smollm2-360m-instruct), placed in each chain's first block and asked a
// question every turn (see runChat). NEURON_MODEL on the server.
const MODEL = arg("model", process.env.NEURON_MODEL || "stories260K");
const CHAT = !MODELS[MODEL];
const MAX_SEQ = 256;
const PROMPT_BUDGET = 176; // tokens of prompt; the rest of the session is room to answer
const MAX_LINE_TOKENS = 56;
const FEED_PORT = Number(arg("port", process.env.PORT || 4174));
const FEED_HOST = arg("host", process.env.FEED_HOST || "127.0.0.1");
const PAUSE_MS = Number(arg("pause-ms", process.env.TURN_PAUSE_MS || 0));
const SEASON_TURNS = Number(arg("season-turns", process.env.SEASON_TURNS || Infinity));
const EXTRA_ORIGINS = (process.env.FEED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
const TX_HISTORY_SLOTS = 5000;
// One chain for good (chat models): it lives in TERMINAL_WORK and carries on after a restart or
// a deploy. The node snapshots it every SNAPSHOT_EVERY_SLOTS blocks and when it stops, rolls its
// block log into gzipped archives, and deletes the oldest past ARCHIVE_MAX_BYTES; a restart
// restores the newest snapshot. A new chain is made only if the LLM program or the model
// changed (and not at all when it reports to Solana: that needs registering a new chain).
const KEEP_CHAIN = arg("keep-chain", null) !== null || process.env.TERMINAL_KEEP_CHAIN === "1";
const STORAGE = {
  snapshot_every_slots: Number(process.env.SNAPSHOT_EVERY_SLOTS || 1000),
  snapshots_keep: 3,
  archive_max_bytes: Number(process.env.ARCHIVE_MAX_BYTES || 20e9),
};
// Checkpoints to Solana (neuron_settlement) from a kept chain: SETTLEMENT_RPC_URL, a chain id,
// and the sequencer's key (SETTLEMENT_SEQUENCER_KEY, the keypair's JSON, or a file in
// SETTLEMENT_SEQUENCER_KEYPAIR). The URL stays in the environment (the node expands it), so an
// API key in it is never written to disk. Registering the chain on Solana is a one-time step
// with the settlement program's admin key, away from this server (deploy/terminal/README.md).
function settlementConfig() {
  if (!process.env.SETTLEMENT_RPC_URL) return null;
  if (!KEEP_CHAIN) throw new Error("SETTLEMENT_RPC_URL needs --keep-chain: checkpoints are of one chain that carries on");
  let keypair = process.env.SETTLEMENT_SEQUENCER_KEYPAIR;
  if (!keypair && process.env.SETTLEMENT_SEQUENCER_KEY) {
    // Outside the volume: written fresh at every start, gone with the container.
    keypair = path.join(require("os").tmpdir(), "neuron-sequencer.json");
    fs.writeFileSync(keypair, process.env.SETTLEMENT_SEQUENCER_KEY.trim(), { mode: 0o600 });
  }
  if (!keypair) throw new Error("SETTLEMENT_RPC_URL is set but not the sequencer's key (SETTLEMENT_SEQUENCER_KEY or SETTLEMENT_SEQUENCER_KEYPAIR)");
  return {
    solana_rpc_url: "${SETTLEMENT_RPC_URL}",
    chain_id: Number(process.env.SETTLEMENT_CHAIN_ID || 1),
    sequencer_keypair: keypair,
    // About a minute of blocks on the live chain.
    every_blocks: Number(process.env.SETTLEMENT_EVERY_BLOCKS || 150),
  };
}
const SETTLEMENT = settlementConfig();
// Post-quantum keys (POST_QUANTUM_KEYS=1 on the server): the node switches them on, from
// genesis on a new chain and from the next block on a kept one, where they then stay for good
// (the slot is written into the chain's genesis.json). On a chain that has them, the story
// key and every voice sign with an ML-DSA-44 key next to the Ed25519 one (see bootKeys).
const POST_QUANTUM_KEYS = arg("post-quantum-keys", null) !== null || process.env.POST_QUANTUM_KEYS === "1";
const MAX_FAILURES = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TURNS = arg("turns", null) === null ? Infinity : Number(arg("turns"));
const RECORD = arg("record", null);
const SEED = Number(arg("seed", Date.now() % 1e9));

// The cast: fixed personas, plus likes that grow from what each character says.
const CAST_FILE = loadCast();
const CAST = CAST_FILE.characters;
const NARRATOR = CAST_FILE.narrator;

// `run` names this process's story: a reconnecting viewer with the same run resumes it.
const feed = { clients: new Set(), backlog: [], started: Date.now(), seq: 0, run: Date.now().toString(36) };
const recorded = [];

// ---- carrying the story across restarts -----------------------------------------------------
// With TERMINAL_STATE naming a file (on a volume, in deploy/terminal), the chat terminal saves
// where the story is after every turn and when it's stopped: the run, the feed's recent events,
// the turn number, the chapter, and everyone's likes and lines. The next process picks it up,
// so open pages carry on as after a dropped connection. Its chain is new (the old one went with
// the process), so it starts a new chapter, and links to the old chain's transactions stop
// working.
const STATE_FILE = process.env.TERMINAL_STATE || null;
const STATE_VERSION = 1;

// Questions from readers (VISITOR_ASKS=1 on the server, chat models only): a reader's wallet
// signs a short question for one of the cast, and that character answers it on its next turn
// (asks.cjs). Every signed question, and what became of it, is added to a log beside the saved
// story: a line there proves by itself that the wallet asked.
const VISITOR_ASKS = arg("asks", null) !== null || process.env.VISITOR_ASKS === "1";
const ASKS_LOG = process.env.TERMINAL_ASKS || (STATE_FILE ? path.join(path.dirname(STATE_FILE), "asks.jsonl") : null);
function logAsk(entry) {
  if (!ASKS_LOG) return;
  try {
    fs.mkdirSync(path.dirname(ASKS_LOG), { recursive: true });
    fs.appendFileSync(ASKS_LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch (e) {
    console.error(`couldn't add to ${ASKS_LOG}: ${e.message}`);
  }
}

// The story, kept (transcript.cjs): every line and passed turn of a chat model's story, with
// its question, its transaction and its blocks, in a file beside the saved story that only ever
// grows. Anyone can read it (GET /feed/story) and keep a checked copy (llm/story-backup.cjs).
const STORY_LOG = process.env.TERMINAL_STORY || (STATE_FILE ? path.join(path.dirname(STATE_FILE), "story.jsonl") : null);

// Readers' picks (READER_PICKS=1 on the server, chat models only, and only where the story has
// a record): a reader's wallet is dealt ten lines of the record and signs a pick on each one,
// "good", "not good" or "not sure" (picks.cjs). Every signed sheet is added to a log beside the
// record and kept the same way, each entry naming the hash of the one before. Anyone can read it
// (GET /feed/picks) and keep a checked copy (llm/picks-backup.cjs).
const READER_PICKS = arg("picks", null) !== null || process.env.READER_PICKS === "1";
const PICKS_LOG = process.env.TERMINAL_PICKS || (STATE_FILE ? path.join(path.dirname(STATE_FILE), "picks.jsonl") : null);

// Readers' profiles and characters (READER_CHARACTERS=1 on the server, chat models only): a
// reader who connects a wallet has a profile (profiles.cjs) with one character of their own, a
// name they type and three picks from short lists (guests.cjs). The wallet signs the profile,
// and the same signature can send the character into the story. Characters that were sent wait
// in a line, and each gets a visit of two or three turns: the narrator brings it in, it says a
// line, and one of the friends welcomes it. Every signed profile and every visit is added to a
// log beside the saved story, kept like the story's record (each entry names the hash of the
// one before). Anyone can read it (GET /feed/profiles). Without a place for it the profiles
// last only until the terminal stops.
const READER_CHARACTERS = arg("characters", null) !== null || process.env.READER_CHARACTERS === "1";
const PROFILES_LOG = process.env.TERMINAL_PROFILES || (STATE_FILE ? path.join(path.dirname(STATE_FILE), "profiles.jsonl") : null);

function loadState() {
  if (!STATE_FILE) return null;
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return s.version === STATE_VERSION && s.model === MODEL ? s : null;
  } catch (_) {
    return null;
  }
}

function saveState(state) {
  if (!STATE_FILE || !state) return;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state));
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  } catch (e) {
    console.error(`couldn't save the story to ${STATE_FILE}: ${e.message}`);
  }
}

// Live-only: how a line's work is going, about once a second. Viewers who connect later don't
// need it, and kept in the backlog it would crowd out real lines; it has no id, so a reconnect
// resumes from the last real event.
function emitLive(ev) {
  ev.t = Date.now() - feed.started;
  if (RECORD) recorded.push(ev);
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of feed.clients) res.write(line);
}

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

// What a page posts for a reader (a question, picks): a small JSON object. Gives back
// { body }, or { status } when it's too long (413) or isn't one (400).
const POST_MAX_BODY = 4096;
async function postedObject(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > POST_MAX_BODY) return { status: 413 };
    chunks.push(c);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = null; }
  return body && typeof body === "object" && !Array.isArray(body) ? { body } : { status: 400 };
}
const sendJson = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};
const clientOf = (req) => String(req.headers["x-real-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";

// A reader's question, in two steps (see asks.cjs): { wallet, to, text } gets back the message
// to sign ({ sign }); { message, signature } puts the question in line. Limits are per wallet and per
// viewer (told apart the way /rpc tells them apart).
async function takeAsk(req, res, ask) {
  if (!ask) return sendJson(res, 404, { error: "closed", message: "Questions aren't open right now." });
  const { body, status } = await postedObject(req);
  if (status === 413) return sendJson(res, 413, { error: "size", message: "That's too long to be a question." });
  if (!body) return sendJson(res, 400, { error: "body", message: "That isn't a question this page made. Send it again." });
  const client = clientOf(req);
  try {
    sendJson(res, 200, body.signature !== undefined ? ask.submit(body, client) : ask.prepare(body, client));
  } catch (e) {
    if (!(e instanceof AskError)) throw e;
    sendJson(res, e.status, { error: e.code, message: e.message, retryIn: e.retryIn });
  }
}

// A reader's picks, in three steps (see picks.cjs): { wallet } gets back ten lines to read;
// { wallet, sheet, picks } the message to sign ({ sign }); { message, signature } sends the
// signed picks. Limits are per wallet and per viewer, as for questions; and since a signature
// is checked for anything that looks like picks, every post also counts against the viewer's
// and everyone's allowance of calls (rpcAllowed), five calls each.
async function takePick(req, res, pick) {
  if (!pick) return sendJson(res, 404, { error: "closed", message: "Picks aren't open right now." });
  if (!rpcAllowed(clientOf(req), 5)) return sendJson(res, 429, { error: "rate", message: "That's a lot at once from one place. Try again in a few seconds." });
  const { body, status } = await postedObject(req);
  if (!body) return sendJson(res, status, { error: status === 413 ? "size" : "body", message: "That isn't a set of picks this page made. Send it again." });
  try {
    sendJson(res, 200, body.signature !== undefined ? pick.submit(body) : body.picks !== undefined ? pick.prepare(body) : pick.deal(body, clientOf(req)));
  } catch (e) {
    if (!(e instanceof PickError)) throw e;
    sendJson(res, e.status, { error: e.code, message: e.message, retryIn: e.retryIn });
  }
}

// A reader's profile, in two steps (see profiles.cjs): { wallet, name, character, visit } gets
// back the message to sign ({ sign }); { message, signature } saves the profile and, if it says
// so, sends the character into the story. Limits are per wallet and per viewer; and since a
// signature is checked for anything that looks like a profile, every post also counts as two
// calls against the viewer's and everyone's allowance (rpcAllowed).
async function takeProfile(req, res, profile) {
  if (!profile) return sendJson(res, 404, { error: "closed", message: "The story isn't taking characters right now." });
  if (!rpcAllowed(clientOf(req), 2)) return sendJson(res, 429, { error: "rate", message: "That's a lot at once from one place. Try again in a few seconds." });
  const { body, status } = await postedObject(req);
  if (!body) return sendJson(res, status, { error: status === 413 ? "size" : "body", message: "That isn't a profile this page made. Send it again." });
  try {
    sendJson(res, 200, body.signature !== undefined ? profile.submit(body, clientOf(req)) : profile.prepare(body, clientOf(req)));
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    sendJson(res, e.status, { error: e.code, message: e.message, retryIn: e.retryIn });
  }
}

// The terminal's logs, for anyone to read and check: readers' questions (GET /feed/ask), the
// story (GET /feed/story), readers' picks (GET /feed/picks) and readers' profiles (GET
// /feed/profiles). `?from=<byte>` gives whole lines from that offset, up to LOG_CHUNK, with
// where the next read starts and the log's size in headers (X-Asks-Next and X-Asks-Size, or
// X-Story-…, X-Picks-…, X-Profiles-…). A log only ever grows, so
// a copy is kept up to date by asking for what comes after the copy's own size
// (llm/asks-backup.cjs, llm/story-backup.cjs, llm/picks-backup.cjs). Each "asked" line of the
// questions and each sheet of picks carries the message and the wallet's signature of it; each
// entry of the story and of the picks names the hash of the entry before it.
const LOG_CHUNK = 256 * 1024;
function serveLog(req, res, file, name, none) {
  const fail = (status, error, message) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error, message }));
  };
  if (!file || !fs.existsSync(file)) return fail(404, "none", none);
  if (!rpcAllowed(clientOf(req), 10)) return fail(429, "rate", "Too many requests; try again in a few seconds");
  const size = fs.statSync(file).size;
  const from = Number(new URLSearchParams((req.url || "").split("?")[1] || "").get("from") || 0);
  if (!Number.isInteger(from) || from < 0 || from > size) return fail(416, "range", `The log is ${size} bytes long.`);
  const buf = Buffer.alloc(Math.min(LOG_CHUNK, size - from));
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, buf.length, from);
  } finally {
    fs.closeSync(fd);
  }
  // Whole lines only (a line is a few KB at most, so a chunk always holds one).
  const end = buf.lastIndexOf(10) + 1;
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", [`X-${name}-Next`]: String(from + end), [`X-${name}-Size`]: String(size), "Access-Control-Expose-Headers": `X-${name}-Next, X-${name}-Size` });
  res.end(buf.subarray(0, end));
}

function serveFeed(hello, status, rpc, ask = null, pick = null, profile = null) {
  const allow = new Set(["http://localhost:4173", "http://127.0.0.1:4173", ...EXTRA_ORIGINS]);
  http
    .createServer((req, res) => {
      const origin = req.headers.origin;
      if (origin && allow.has(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
      const url = (req.url || "").split("?")[0];
      if ((url === "/rpc" || url === "/feed/ask" || url === "/feed/picks" || url === "/feed/profile") && req.method === "OPTIONS") {
        res.writeHead(204, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" });
        res.end();
      } else if (url === "/rpc" && req.method === "POST") {
        proxyRpc(req, res, rpc.url).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
      } else if (url === "/feed/ask" && req.method === "GET") {
        serveLog(req, res, ASKS_LOG, "Asks", "No questions have been asked here.");
      } else if (url === "/feed/story" && req.method === "GET") {
        serveLog(req, res, STORY_LOG, "Story", "The story has no record here yet.");
      } else if (url === "/feed/ask" && req.method === "POST") {
        takeAsk(req, res, ask).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
      } else if (url === "/feed/picks" && req.method === "GET") {
        serveLog(req, res, PICKS_LOG, "Picks", "No picks have been sent here.");
      } else if (url === "/feed/picks" && req.method === "POST") {
        takePick(req, res, pick).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
      } else if (url === "/feed/profiles" && req.method === "GET") {
        serveLog(req, res, PROFILES_LOG, "Profiles", "No profiles have been made here.");
      } else if (url === "/feed/profile" && req.method === "POST") {
        takeProfile(req, res, profile).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
      } else if (url === "/feed/profile" && req.method === "GET") {
        // A wallet's profile: its name, its character and where that is (in line, in the story
        // now, or neither), and what the wallet has done here. A wallet with none is an
        // ordinary answer (every reader's wallet is one at first), so it isn't a 404, which a
        // browser writes into its console as an error.
        const wallet = new URLSearchParams((req.url || "").split("?")[1] || "").get("wallet") || "";
        if (!profile) sendJson(res, 404, { error: "closed", message: "The story isn't taking characters right now." });
        else if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) sendJson(res, 400, { error: "wallet", message: "That isn't a Solana wallet address." });
        else if (!rpcAllowed(clientOf(req), 1)) sendJson(res, 429, { error: "rate", message: "Too many requests; try again in a few seconds" });
        else sendJson(res, 200, profile.get(wallet) || { none: true, message: "That wallet has no profile here yet." });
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
        // A reconnecting browser sends the last id it saw (a header, or ?last= from a page that
        // reconnects itself): send only what it missed, if the backlog still has it; otherwise
        // the whole backlog (hello.resume tells it which).
        const query = new URLSearchParams((req.url || "").split("?")[1] || "");
        const last = Number(req.headers["last-event-id"] || query.get("last") || 0);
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
  const cast = CAST.map((c) => ({ ...c, likes: [], lines: [], tokens: 0 }));
  const voices = [...cast, { ...NARRATOR, likes: [], lines: [], tokens: 0 }];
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
    cast: voices.map((v) => ({ id: v.id, name: v.name, handle: v.handle, color: v.color, persona: v.id === "narrator" ? null : storyPersona(v), session: v.session.toBase58(), lines: v.spoken || 0, tokens: v.tokens, traits: v.likes })),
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
  // How the current chapter opens ("One snowy morning,"): it stays at the top of the
  // chapter's story in the prompt, so each chapter starts somewhere new. The model writes the
  // rest; the opening is shown on the page as part of the chapter heading.
  let opening = null;
  const newChapter = () => {
    chapter += 1;
    chapterStart = lines.length;
    opening = chapterOpening(CAST_FILE.openings, chapter, SEED);
    emit({ type: "chapter", chapter, opening });
  };
  // Personalities: every six turns, topics a character keeps bringing up become their likes,
  // distinct from everyone else's (llm/characters.cjs).
  const growLikes = (n) => {
    if (n % 6 !== 0) return;
    const changed = updateLikes(cast, CAST_FILE.topicOf);
    if (changed.length) emit({ type: "cast", changed, cast: hello().cast });
  };
  let failures = 0;
  for (let n = 1; n <= TURNS; n++) {
    turnNow = n;
    // Who's next: a narrator beat every third turn, otherwise anyone but the last speaker.
    const narrate = n % 3 === 0;
    // Fair rotation: whoever has waited longest speaks (never twice in a row).
    const pool = cast.filter((c) => c !== last).sort((a, b) => (a.spokeAt ?? -1) - (b.spokeAt ?? -1) || ((n + SEED) % 2 ? 1 : -1));
    const who = narrate ? voices[voices.length - 1] : pool[0];
    const intro = storyIntro(cast);
    // Speak to whoever spoke last, so characters answer each other (not themselves).
    const to = last && last !== who ? last : cast.find((c) => c !== who);
    const cue = narrate ? "" : `${who.name} said to ${to.name}, "`;
    const story = opening ? [{ who: "narrator", text: opening }] : [];
    const { ids, text: promptText } = buildPrompt(tok, intro, [...story, ...lines.slice(chapterStart)], cue);
    const seed = (SEED * 1000003 + n * 7919) >>> 0;
    emit({ type: "turn", n, chapter, who: who.id, kind: narrate ? "narration" : "speech", seed, promptTokens: ids.length });

    let r;
    let promptTx;
    let line = "";
    try {
      // A turn whose text cuts to nothing (the model ended the story at once, or closed the
      // quote straight away) is written again with another seed, so the feed shows the model's
      // own words rather than a stand-in. So is a line that echoes one of the last few: the
      // model likes to copy a line it can see in the prompt. After three tries the last
      // echo stands (it's still the model's line).
      // An answer that repeats the question or a recent line is drawn again; one that still
      // does after three draws passes, so a copy never enters the story (the model, once it
      // sees itself copying, copies more).
      const recent = [question, ...lines.slice(-8).map((l) => l.text)];
      for (let attempt = 0; attempt < 3 && (!line || isEcho(line, recent)); attempt++) {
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
      // Likes still grow on a turn that passes (every sixth turn is the narrator's).
      growLikes(n);
      if (narrate) newChapter();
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

    growLikes(n);
    // Chapters keep the story going without the context filling with old lines. A narrator
    // line that ends the story ("...happily ever after.") starts the next one too: the bigger
    // model likes to finish its stories.
    if (lines.length - chapterStart >= 24 || (narrate && /happily ever after|\bthe end\b/i.test(line))) newChapter();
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

// ---- a chat model: one story session, a question every turn -----------------------------
// The whole cast shares one session on the chain. Its system message says who is in the
// story; each turn appends a question ("What does Ben say to Lily?") and the model answers.
// Only the new tokens are computed: the session keeps its key/value cache (2,048 positions,
// in parts of a few layers). The line is the answer's first quoted speech, or for the
// narrator its first sentences; whatever the line doesn't use is taken back off the session
// (Rewind), so the story the model reads holds only what viewers saw. A turn that comes out
// empty, or echoes a recent line, is drawn again from the same place. A new chapter rewinds to
// the end of the system message and starts from there.
const CHAT_MAX_NEW = 40; // tokens an answer may take; a line is at most two sentences
// Recent words count 1.25 times less (the last 64 positions, punctuation exempt), which keeps a
// small model out of loops; at 1.3 its grammar starts to fray.
const CHAT_SAMPLING = { temp: 1.0, minP: 0.1, repeat: 1.25, repeatWindow: 64 };
const CHAPTER_TURNS = 16; // a small model starts to repeat itself in a long chapter
const CHAT_ROOM = 220; // positions kept free for the next turn; less starts a new chapter
// The story so far (STORY_SO_FAR=1 on the server, chat models only): a chapter's first question
// begins with the narrator's last line of the chapter before, so the story carries on from
// where it stopped and doesn't begin again each time. The model's own words, as readers saw
// them; nothing more is computed for it.
const SO_FAR = arg("so-far", null) !== null || process.env.STORY_SO_FAR === "1";

/** A rollup chain with the model placed in its first block, already locked: a fresh one, or
 *  with KEEP_CHAIN the one in TERMINAL_WORK, carrying on. */
async function bootChatChain(info) {
  const work = path.resolve(ROLLUP, process.env.TERMINAL_WORK || "target/terminal");
  const node = await startLocalNode({
    work,
    programSo: path.join(ROLLUP, "target/deploy/neuron_llm_rollup.so"),
    corsOrigins: ["http://localhost:4173", "http://127.0.0.1:4173"],
    txHistorySlots: TX_HISTORY_SLOTS,
    blockTimeMs: 50,
    models: [{ path: info.blob }],
    keep: KEEP_CHAIN,
    storage: KEEP_CHAIN ? STORAGE : null,
    settlement: SETTLEMENT,
    postQuantumKeys: POST_QUANTUM_KEYS,
  });
  const llm = new Llm(node.connection, node.payer, node.program, info, { maxTxBytes: 64 * 1024 });
  const keys = await bootKeys(node, llm, work, [...CAST.map((c) => c.id), NARRATOR.id]);
  return { node, llm, keys, model: await ChatModel.at(info, node.program, node.models[0]) };
}

/**
 * On a chain with post-quantum keys switched on, who signs what:
 *  - the story's key (the payer, which the story session answers to) gets a post-quantum key
 *    and requires it, so nothing can be done to the story with a forged Ed25519 signature;
 *  - each voice gets a key pair of its own, with a required post-quantum key, and co-signs the
 *    turns it speaks;
 *  - a key that controls nothing pays for the Steps. A turn is hundreds of them, anyone may
 *    run one and the answer is the same whoever does, so they carry no 2.4 KB signature.
 * The keys live beside the chain (and go when it does). Null where the chain has no such keys.
 */
async function bootKeys(node, llm, work, voiceIds) {
  if (node.postQuantumFrom === null) return null;
  // A chain that has just taken the keys on has them from its next block: wait for it
  // (an empty one comes within seconds), since the program isn't there before.
  while ((await node.connection.getSlot("processed")) < node.postQuantumFrom) await sleep(100);
  if (!(await pq.isActive(node.connection))) throw new Error(`post-quantum keys start at slot ${node.postQuantumFrom} but their program isn't on the chain`);
  await pq.load();
  const dir = path.join(work, "keys");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  // Key files are made whole and on disk before anything is registered with them (see
  // pq.createSecretFile): a key the chain requires and no file holds can't be replaced.
  const keypair = (name) => {
    const file = path.join(dir, `${name}.json`);
    if (!fs.existsSync(file)) pq.createSecretFile(file, JSON.stringify([...Keypair.generate().secretKey]));
    try {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(pq.readSecretFile(file))));
    } catch (e) {
      throw new Error(`${file} is not a readable keypair file${e.code ? `: ${e.code}` : ""}`); // (never what it holds)
    }
  };
  // The payer first: once its key is required (an earlier run), it can't even fund the Step
  // payer without attesting. If its post-quantum key file is gone, or holds another key than
  // the one registered, this stops the start: the story key owns the session, and nothing
  // here can stand in for it. (Checked before a key file is made, so a lost file isn't
  // papered over with a new key that the chain has never seen.)
  const storyFile = path.join(dir, "story.pq.json");
  const registered = await pq.readRecord(node.connection, node.payer.publicKey);
  if (registered && !(fs.existsSync(storyFile) && pq.PqKey.read(storyFile).keyHash.equals(registered.keyHash))) {
    throw new Error(
      `post-quantum keys: the story key ${node.payer.publicKey.toBase58()} has a post-quantum key registered on this chain, and ${storyFile} ${fs.existsSync(storyFile) ? "holds another one" : "is missing"}. ` +
        (registered.required ? "The chain requires that key, so without it the story key can sign nothing here. " : "") +
        "Put the file back (it was made with the chain, in the same directory), or start a new chain."
    );
  }
  await llm.requirePq(node.payer, pq.PqKey.readOrCreate(storyFile));
  llm.stepPayer = keypair("steps");
  await llm.fundStepPayer();
  // A voice only co-signs the turns it speaks and owns nothing. Its files are named
  // `voice-<id>`, apart from the terminal's own (`steps`, `story`). If a voice's Ed25519 key
  // has a post-quantum key registered that its file no longer holds, that pair can't sign
  // again, so the voice gets a new pair and the old files are kept aside.
  const voices = {};
  for (const id of voiceIds) {
    const files = [path.join(dir, `voice-${id}.json`), path.join(dir, `voice-${id}.pq.json`)];
    for (let fresh = false; ; fresh = true) {
      const [signer, key] = [keypair(`voice-${id}`), pq.PqKey.readOrCreate(files[1])];
      const record = await pq.readRecord(node.connection, signer.publicKey);
      if (record && !record.keyHash.equals(key.keyHash)) {
        if (fresh) throw new Error(`${id}'s new key ${signer.publicKey.toBase58()} already has another post-quantum key registered`);
        const aside = `.lost-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        for (const f of files) fs.renameSync(f, f + aside);
        console.error(`post-quantum keys: ${id}'s key ${signer.publicKey.toBase58()} is registered with a post-quantum key that ${files[1]} doesn't hold. ${id} gets a new pair; the old files are kept as *${aside}`);
        continue;
      }
      await llm.requirePq(signer, key);
      voices[id] = signer;
      break;
    }
  }
  console.error(`post-quantum keys: the story key and ${voiceIds.length} voices sign with Ed25519 and ML-DSA-44; Steps are paid by ${llm.stepPayer.publicKey.toBase58()}`);
  return { from: node.postQuantumFrom, story: node.payer.publicKey, steps: llm.stepPayer.publicKey, voices };
}

/** The story session at `address` on `chain`, ready for the next turn: an answer a stop cut
 *  short is finished first (a session can't be rewound mid-answer). Null if it's gone, or
 *  doesn't start with `systemIds` (the cast changed): a new one is made then. */
async function reattachStory(chain, address, systemIds) {
  const story = await StorySession.attach(chain.llm, chain.model, new PublicKey(address));
  let st;
  try {
    st = await story.read();
  } catch (_) {
    return null;
  }
  if (st.done === DONE.running) {
    await story.run({ onTokens: () => {} });
    st = await story.read();
  }
  if (st.tokens.length < systemIds.length || systemIds.some((t, i) => st.tokens[i] !== t)) {
    await story.close().catch(() => {});
    return null;
  }
  return story;
}

/** How many of `tokens` it takes to cover the first `chars` characters of their text. */
function tokensFor(story, tokens, chars) {
  const want = Buffer.byteLength(story.text(tokens).slice(0, chars));
  let bytes = 0;
  for (let k = 0; k < tokens.length; k++) {
    if (bytes >= want) return k;
    bytes += story.model.vocab[tokens[k]].length;
  }
  return tokens.length;
}

async function runChat() {
  const saved = loadState();
  const SEED_RUN = saved ? saved.seed : SEED;
  if (saved) Object.assign(feed, { run: saved.run, started: saved.started, seq: saved.seq, backlog: saved.backlog });
  // Stopped (a deploy): tell viewers, end the turn being written, save, and go. Registered
  // before the node starts, so it runs before chain.cjs's own handler.
  let snapshot = null;
  let now = null; // the turn being written, for the explorer: { n, who, kind }
  let chain = null;
  // Set once a stop begins: from then on a turn that fails (its node is going away) waits for
  // the exit instead of restarting anything.
  let stopping = false;
  const parkIfStopping = () => (stopping ? new Promise(() => {}) : null);
  process.once("SIGTERM", async () => {
    stopping = true;
    if (now) emit({ type: "skip", n: now.n, who: now.who });
    emit({ type: "pause", reason: "update" });
    if (snapshot) saveState(snapshot(now ? now.n : null));
    console.error("stopping: the story is saved");
    // The node saves a snapshot of the chain as it stops: wait for it (but not forever).
    if (chain && chain.node.isRunning()) {
      chain.node.stop();
      await Promise.race([chain.node.done, sleep(25_000)]);
      console.error(chain.node.isRunning() ? "the node didn't stop in time" : "the node stopped");
    }
    setTimeout(() => process.exit(143), 300);
  });
  const info = chatInfo(MODEL);
  const enc = new Encoder(MODEL);
  chain = await bootChatChain(info);
  // The saved story was written on this very chain (kept across the restart), or on an older one.
  const sameChain = Boolean(saved && !chain.node.fresh && saved.genesis === chain.node.genesis.genesis_blockhash);
  let chainNo = saved ? (sameChain ? saved.chainNo : saved.chainNo + 1) : 1;
  let turnsOnChain = sameChain ? saved.turnsOnChain || 0 : 0;
  if (chain.node.fresh) console.error(`a new chain: ${chain.node.reason}`);
  let turnNow = 0;
  const cast = CAST.map((c) => ({ ...c, likes: [], lines: [], tokens: 0 }));
  const voices = [...cast, { ...NARRATOR, likes: [], lines: [], tokens: 0 }];
  // The system message, computed once per chain: every chapter starts right after it.
  const system = chatSystem(cast);
  const systemIds = [info.bos, ...(await enc.encode(`system\n${system}`))];
  const askIds = (q) => enc.encode(`<|im_end|>\n<|im_start|>user\n${q}<|im_end|>\n<|im_start|>assistant\n`);
  let story = null; // the story session on the current chain (made on its first turn)
  const sessionOf = () => (story ? story.session.toBase58() : null);
  // Who co-signs a voice's turns (its own key), where the chain has post-quantum keys.
  const signersOf = (v) => (chain.keys && chain.keys.voices[v.id] ? [chain.keys.voices[v.id]] : []);
  const signerOf = (v) => signersOf(v).map((k) => k.publicKey.toBase58())[0] || null;
  // Readers' questions, where they're switched on: the line of them, and the two steps the
  // page takes.
  const asks = VISITOR_ASKS ? new Asks({ cast: voices.map((v) => ({ id: v.id, name: v.name })), chain: chain.node.genesis.genesis_blockhash }) : null;
  if (asks && sameChain) asks.restore(saved.asks);
  const asksInfo = () => (asks ? { max: TEXT_MAX, waiting: asks.waiting } : null);
  const askApi = asks && {
    prepare: (body, client) => ({ sign: asks.prepare(body, client) }),
    submit: (body, client) => {
      const a = asks.submit(body, client);
      logAsk({ type: "asked", id: a.id, wallet: a.wallet, to: a.to, text: a.text, chain: asks.chain, message: a.message, signature: a.signature });
      if (profiles) profiles.noteAsk({ type: "asked", id: a.id, wallet: a.wallet, to: a.to, text: a.text });
      emit({ type: "ask", id: a.id, to: a.to, by: a.wallet, text: a.text, waiting: asks.waiting });
      return { ok: true, id: a.id, to: a.to, ahead: asks.ahead(a.id) };
    },
  };
  // The record of the story (see STORY_LOG). If its file can't be opened, the story goes on
  // without one.
  let transcript = null;
  try {
    if (STORY_LOG) transcript = new Transcript(STORY_LOG);
  } catch (e) {
    console.error(`no record of the story is being kept: ${STORY_LOG}: ${e.message}`);
  }
  // Readers' picks, where they're switched on and the story has a record. The lines that can be
  // dealt are the newest of the record, on this chain; the log of signed picks says who has
  // already read which.
  let picks = null;
  let picksLog = null;
  if (READER_PICKS && !(transcript && PICKS_LOG)) console.error("picks aren't open: the story has no record here (TERMINAL_STATE)");
  else if (READER_PICKS) {
    try {
      picksLog = new Transcript(PICKS_LOG);
      picks = new Picks({ cast: voices.map((v) => ({ id: v.id, name: v.name })), chain: chain.node.genesis.genesis_blockhash });
      each(STORY_LOG, (e, hash) => { if (e.chain === chainNo) picks.addLine(e, hash); }, picks.limits.window * 2048);
      if (fs.existsSync(PICKS_LOG)) each(PICKS_LOG, (e) => picks.addLogged(e));
      if (sameChain) picks.restore(saved.picks);
    } catch (e) {
      picks = null;
      console.error(`picks aren't open: ${PICKS_LOG}: ${e.message}`);
    }
  }
  const picksInfo = () => (picks ? picks.info() : null);
  const pickApi = picks && {
    deal: (body, client) => picks.deal(body, client),
    prepare: (body) => ({ sign: picks.prepare(body) }),
    submit: (body) => {
      // Counted only once they're in the log: the log is what the picks are.
      const sheet = picks.submit(body);
      if (!picksLog.add({ type: "picks", ...sheet })) throw new PickError("down", "Your picks couldn't be saved just now. Send them again in a minute.", { status: 503 });
      picks.taken(sheet);
      if (profiles) profiles.notePicks(sheet.wallet, sheet.lines);
      return { ok: true, id: sheet.id, ...picks.info() };
    },
  };
  // Readers' profiles and characters, where they're switched on: who each wallet is, the line
  // of characters sent into the story, and the two steps the page takes.
  let profiles = null;
  let profilesLog = null;
  const guests = READER_CHARACTERS
    ? new Guests({
        cast: voices.map((v) => ({ id: v.id, name: v.name })),
        loves: Object.keys(CAST_FILE.topics),
        // A visit that is over goes on its wallet's profile, and into the log.
        onEnd: (v) => {
          profiles.noteVisit(v);
          if (profilesLog) profilesLog.add({ type: "visit", wallet: v.wallet, name: v.name, about: v.about, lines: v.lines, ended: v.ended, chain: chainNo });
        },
      })
    : null;
  if (guests) {
    profiles = new Profiles({ line: guests, chain: chain.node.genesis.genesis_blockhash });
    try {
      if (PROFILES_LOG) {
        profilesLog = new Transcript(PROFILES_LOG);
        if (fs.existsSync(PROFILES_LOG)) each(PROFILES_LOG, (e) => profiles.addLogged(e));
      } else console.error("profiles last only until this stops: there is no place to keep them (TERMINAL_STATE)");
      // What each wallet did before: its questions and its picks, from their own logs.
      if (ASKS_LOG && fs.existsSync(ASKS_LOG)) each(ASKS_LOG, (e) => profiles.noteAsk(e));
      if (PICKS_LOG && fs.existsSync(PICKS_LOG)) each(PICKS_LOG, (e) => { if (e.type === "picks") profiles.notePicks(e.wallet, e.lines); });
    } catch (e) {
      console.error(`the profiles' log couldn't be read: ${PROFILES_LOG}: ${e.message}`);
    }
    if (saved) guests.restore(saved.guests);
  }
  // How long a turn has been taking, pause included, so a reader can be told about how long
  // the wait is. Unknown until a turn has been written.
  let turnMs = 0;
  const waitFor = (turns) => (turns === null || turns === undefined || !turnMs ? null : Math.max(10, Math.ceil((turns * turnMs) / 10_000) * 10));
  const guestsInfo = () => (guests ? { ...guests.options(), ...profiles.options(), waiting: guests.waiting } : null);
  /** A wallet's profile for the pages: what profiles.cjs holds, and where its character is. */
  const profileOf = (wallet) => {
    const p = profiles.get(wallet);
    if (!p) return null;
    const s = p.character ? guests.status(wallet) : null;
    return { ...p, visit: s && { state: s.state, ahead: s.ahead, wait: s.state === "waiting" ? waitFor(s.turns) : undefined, lines: s.state === "now" ? s.lines : s.last ? s.last.lines : undefined, was: s.last ? s.last.name : undefined, again: s.again } };
  };
  const profileApi = guests && {
    prepare: (body, client) => ({ sign: profiles.prepare(body, client) }),
    submit: (body, client) => {
      // Counted only once it's in the log, where there is one: the log is what the profiles are.
      const entry = profiles.check(body, client);
      if (profilesLog && !profilesLog.add(entry)) throw new ProfileError("down", "Your profile couldn't be saved just now. Send it again in a minute.", { status: 503 });
      const p = profiles.apply(entry);
      if (entry.visit) {
        guests.join(entry.wallet, p.character, p.name);
        emit({ type: "guest", waiting: guests.waiting });
      }
      return { ok: true, id: entry.id, profile: profileOf(entry.wallet) };
    },
    get: (wallet) => profileOf(wallet),
  };
  const keep = (entry) => {
    if (!transcript) return false;
    const whole = { chain: chainNo, ...entry };
    const kept = transcript.add(whole);
    // A line that's in the record can be dealt to readers, under its hash there.
    if (kept && picks) picks.addLine(whole, transcript.head);
    return kept;
  };
  // What it takes to follow the entries after it: the chain, the model, what the model is told
  // before the first question of every chapter (`system`), how its words are drawn, and the
  // turn that comes next.
  const keepStart = (turn) => keep({ type: "start", genesis: chain.node.genesis.genesis_blockhash, program: chain.node.program.toBase58(), model: { name: info.name, sha256: info.fingerprint }, system, sampling: { ...CHAT_SAMPLING, maxNew: CHAT_MAX_NEW }, next: turn });
  if (sameChain && saved.session) {
    story = await reattachStory(chain, saved.session, systemIds);
    console.error(story ? `the story session ${saved.session} carries on` : `the story session ${saved.session} can't carry on: starting a new one`);
  }

  const modelInfo = () => ({
    name: info.name,
    sha256: info.fingerprint,
    bytes: info.blob_len,
    parts: chain.model.parts.map((p) => p.toBase58()),
    program: chain.node.program.toBase58(),
    modelAccount: chain.model.address.toBase58(),
    rpc: chain.node.url,
    // Placed in the chain's first block, not uploaded; all voices share one session.
    genesis: true,
    shared: true,
    // The chain carries on across restarts (snapshots), instead of starting fresh.
    kept: KEEP_CHAIN,
  });
  const hello = () => ({
    type: "hello",
    run: feed.run,
    chain: chainNo,
    model: modelInfo(),
    cast: voices.map((v) => ({ id: v.id, name: v.name, handle: v.handle, color: v.color, persona: v.id === "narrator" ? null : storyPersona(v), session: sessionOf(), signer: signerOf(v), lines: v.spoken || 0, tokens: v.tokens, traits: v.likes })),
    started: new Date(feed.started).toISOString(),
    // Whether readers can ask the cast a question, how long one may be and how many wait.
    asks: asksInfo(),
    // Whether readers can send picks on the story's lines, and how many have been sent.
    picks: picksInfo(),
    // Whether readers can make a profile and put a character of their own into the story:
    // the lists it is made from, how long a name may be, and how many wait.
    guests: guestsInfo(),
  });
  const recentTurns = [];
  const rpcInfo = () => ({
    chain: chainNo,
    // What registering this chain on Solana needs (neuron-node init-settlement).
    genesis: { blockhash: chain.node.genesis.genesis_blockhash, stateRoot: chain.node.genesis.genesis_state_root, time: chain.node.genesis.genesis_time },
    settlement: SETTLEMENT ? { chainId: SETTLEMENT.chain_id, everyBlocks: SETTLEMENT.every_blocks } : null,
    program: chain.node.program.toBase58(),
    model: chain.model.address.toBase58(),
    modelName: info.name,
    parts: chain.model.parts.map((p) => p.toBase58()),
    sha256: info.fingerprint,
    session: sessionOf(),
    cacheParts: story ? story.kv.map((k) => k.toBase58()) : [],
    now,
    turnsOnChain,
    cast: voices.map((v) => ({ id: v.id, name: v.name, handle: v.handle, session: sessionOf(), signer: signerOf(v), lines: v.spoken || 0, linesOnChain: v.chainLines || 0 })),
    // Post-quantum keys, where the chain has them: the program, the block it's there from
    // (0: since genesis; replaying the chain needs this number), the story's key (the
    // session's authority) and who pays for Steps. Each voice's own key is its `signer` above.
    keys: chain.keys ? { program: pq.PROGRAM_ID.toBase58(), scheme: "ML-DSA-44", from: chain.keys.from, story: chain.keys.story.toBase58(), steps: chain.keys.steps.toBase58() } : null,
    asks: asksInfo(),
    // The record of the story at /feed/story: its length and the hash of its last entry.
    record: transcript ? transcript.info() : null,
    // Readers' picks at /feed/picks: how many lines a sheet holds, the counts so far, and the
    // log's length and the hash of its last entry.
    picks: picks ? { ...picks.info(), record: picksLog.info() } : null,
    // Readers' profiles and characters: how many profiles there are, how many characters wait
    // for their visit and how many were sent in since the start, and the profiles' log (its
    // length and the hash of its last entry).
    guests: guests ? { profiles: profiles.count, waiting: guests.waiting, sent: guests.sent, record: profilesLog ? profilesLog.info() : null } : null,
    turns: recentTurns,
  });
  const status = () => ({ status: "ok", run: feed.run, turn: turnNow, chain: chainNo, turnsOnChain, kept: KEEP_CHAIN, clients: feed.clients.size, asksWaiting: asks ? asks.waiting : null, guestsWaiting: guests ? guests.waiting : null, uptimeSeconds: Math.round((Date.now() - feed.started) / 1000) });
  const rotate = async (reason) => {
    chain.node.stop();
    await chain.node.done;
    chain = await bootChatChain(info);
    if (KEEP_CHAIN && !chain.node.fresh) {
      // The same chain, restarted from its snapshot: the story session is still there.
      const at = story ? story.session.toBase58() : null;
      story = at ? await reattachStory(chain, at, systemIds) : null;
      console.error(`chain ${chainNo} restarted (${reason})`);
      // The failed turn may have left part of a question or answer in the story: start the
      // chapter over from the setup.
      if (story) newChapter();
      return;
    }
    story = null;
    chainNo += 1;
    turnsOnChain = 0;
    if (asks) asks.chain = chain.node.genesis.genesis_blockhash;
    if (picks) picks.reset(chain.node.genesis.genesis_blockhash);
    if (profiles) profiles.chain = chain.node.genesis.genesis_blockhash;
    for (const v of voices) v.chainLines = 0;
    recentTurns.length = 0;
    keepStart(turnNow);
    emit({ type: "chain", chain: chainNo, reason, model: modelInfo(), cast: hello().cast });
    console.error(`chain ${chainNo} (${reason}): ${info.name} at genesis on ${chain.node.url}`);
  };

  if (RECORD) emit(hello());
  else serveFeed(hello, status, { url: () => chain.node.url, info: rpcInfo }, askApi, pickApi, profileApi);
  console.error(`${info.name} (${info.fingerprint.slice(0, 16)}…) at genesis on ${chain.node.url}; feed ${RECORD ? "recording to " + RECORD : `http://${FEED_HOST}:${FEED_PORT}/feed`}` + (PAUSE_MS ? `; ${PAUSE_MS} ms between turns` : "") + (KEEP_CHAIN ? `; one chain, kept in ${process.env.TERMINAL_WORK || "target/terminal"}` + (SETTLEMENT ? `, checkpointed to Solana every ${SETTLEMENT.every_blocks} blocks` : "") : Number.isFinite(SEASON_TURNS) ? `; fresh chain every ${SEASON_TURNS} turns` : ""));

  const lines = [];
  let last = null;
  let chapter = 1;
  let chapterTurn = 0; // turns in this chapter so far; 0 starts it
  let opening = null;
  // Where the story stopped: the narrator's last line before this chapter, which the chapter's
  // first question begins with (SO_FAR).
  let sofar = null;
  let lastNarration = null; // the narrator's latest line in the chapter being written
  const newChapter = () => {
    // The chapter that ends hands on its last narration. One the narrator never wrote in (a
    // stop or a failed turn came first) leaves what was carried as it is.
    if (lastNarration) sofar = lastNarration;
    lastNarration = null;
    chapter += 1;
    chapterTurn = 0;
    opening = chapterOpening(CAST_FILE.openings, chapter, SEED_RUN);
    emit({ type: "chapter", chapter, opening });
    keep({ type: "chapter", chapter, opening, sofar: (SO_FAR && sofar) || undefined });
  };
  const growLikes = (n) => {
    if (n % 6 !== 0) return;
    const changed = updateLikes(cast, CAST_FILE.topicOf);
    if (changed.length) emit({ type: "cast", changed, cast: hello().cast });
  };
  let failures = 0;
  let narrations = SEED_RUN; // which narrator question comes next
  let next = 1; // the turn to write next
  snapshot = (turn) => ({
    version: STATE_VERSION,
    model: MODEL,
    seed: SEED_RUN,
    savedAt: new Date().toISOString(),
    run: feed.run,
    started: feed.started,
    seq: feed.seq,
    backlog: feed.backlog,
    n: turn ?? next,
    chapter,
    sofar,
    lastNarration,
    narrations,
    chainNo,
    // The chain and story session it's on, so a restart on the same chain carries on with them.
    genesis: chain.node.genesis.genesis_blockhash,
    session: sessionOf(),
    turnsOnChain,
    last: last ? last.id : null,
    voices: voices.map((v) => ({ id: v.id, likes: v.likes, lines: v.lines, spoken: v.spoken || 0, tokens: v.tokens, spokeAt: v.spokeAt ?? null, chainLines: v.chainLines || 0 })),
    lines: lines.slice(-200),
    asks: asks ? asks.toJSON() : undefined,
    picks: picks ? picks.toJSON() : undefined,
    guests: guests ? guests.toJSON() : undefined,
  });
  keepStart(saved ? saved.n : next);
  if (saved) {
    for (const s of saved.voices) {
      const v = voices.find((x) => x.id === s.id);
      if (v) Object.assign(v, { likes: s.likes, lines: s.lines, spoken: s.spoken, tokens: s.tokens, spokeAt: s.spokeAt ?? undefined, chainLines: sameChain ? s.chainLines || 0 : 0 });
    }
    lines.push(...saved.lines);
    chapter = saved.chapter;
    // The chapter the stop cut short hands on its last narration, like any other.
    sofar = saved.lastNarration || saved.sofar || null;
    narrations = saved.narrations;
    last = voices.find((v) => v.id === saved.last) || null;
    next = saved.n;
    // Back after a stop, on the same chain (kept) or a new one; a new chapter either way.
    emit({ type: "chain", chain: chainNo, reason: "update", kept: sameChain, model: modelInfo(), cast: hello().cast });
    newChapter();
    console.error(`picked up the story at turn ${next}, chapter ${chapter} (saved ${saved.savedAt})`);
  }
  for (let n = next; n <= TURNS; n++) {
    turnNow = n;
    const began = Date.now();
    const starts = chapterTurn === 0 || !story;
    // A reader's character, if one is in the story or next in line (never on the turn that
    // opens a chapter): its visit takes the next turns. The narrator brings it in, it says a
    // line, and a friend welcomes it (guests.cjs). A turn that fails and is written again gets
    // the same step of the same visit.
    const visit = guests && !starts ? guests.turn(chapter) : null;
    // The narrator opens each chapter and comes in every third turn of it.
    const narrate = starts || (visit ? visit.step === "arrives" : chapterTurn % 3 === 0);
    const pool = cast.filter((c) => c !== last).sort((a, b) => (a.spokeAt ?? -1) - (b.spokeAt ?? -1) || ((n + SEED_RUN) % 2 ? 1 : -1));
    // A reader's question comes first, if one waits for someone who may speak now (the
    // narrator on a narrator's turn; never the turn that opens a chapter). It stays in line
    // until its turn ends, so a turn that fails and is written again asks it again.
    const asked = asks && !starts && !visit ? asks.pick(narrate ? [NARRATOR.id] : pool.map((c) => c.id)) : null;
    // The reader's character speaks for itself on its own turn: a voice for that one line.
    const guestVoice = visit && visit.step === "speaks" ? { id: "guest", name: visit.guest.name, handle: visit.guest.name.toLowerCase(), color: "guest", likes: [], lines: [], tokens: 0 } : null;
    const who = narrate ? voices[voices.length - 1] : guestVoice || (asked ? pool.find((c) => c.id === asked.to) : pool[0]);
    // A reader's character speaks to one of the friends, and the friend who answers speaks to it.
    const to = visit && visit.step === "answered" ? { name: visit.guest.name } : last && last !== who && (!guestVoice || cast.includes(last)) ? last : cast.find((c) => c !== who);
    const kind = narrate ? "narration" : "speech";
    const question = starts
      ? chapterAsk(cast, opening, SO_FAR ? sofar : null)
      : visit
        ? visit.step === "arrives" ? guestArrives(visit.guest) : visit.step === "speaks" ? guestSays(visit.guest, to, visit.again) : guestAnswered(who, visit.guest)
        : asked ? readerAsk(kind, who, asked.text) : turnAsk(kind, who, to, CAST_FILE.narration, narrations++);
    const ask = asked ? { id: asked.id, by: asked.wallet, text: asked.text } : undefined;
    // On the events and in the record of a visit's turns: whose visit (the character, the
    // wallet it belongs to and the name on that wallet's profile), and which step of it.
    // `name` is the speaker's, on the character's own line (it isn't one of the cast).
    const guest = visit ? { name: visit.guest.name, about: visit.guest.about, step: visit.step, wallet: visit.guest.wallet, by: visit.guest.by || undefined } : undefined;
    const name = guestVoice ? guestVoice.name : undefined;
    // What a turn took, pause included, kept as a moving average for the wait a reader is told.
    const timed = () => { turnMs = turnMs ? turnMs * 0.8 + (Date.now() - began) * 0.2 : Date.now() - began; };
    const seed = (SEED_RUN * 1000003 + n * 7919) >>> 0;

    let r;
    let steps = 0;
    let line = "";
    let kept = 0;
    let promptTx;
    // Why each draw that wasn't used wasn't: "empty", "echo" or "blocked".
    const dropped = [];
    // The blocks of this line: from its question to the last word taken back.
    let slots;
    try {
      // Rarely: tops up the key that pays for Steps (before the line's own blocks begin).
      if (chain.keys) await chain.llm.fundStepPayer();
      // The newest block is already made: this line's first transaction lands in the next one.
      const firstSlot = (await chain.node.connection.getSlot("processed")) + 1;
      now = { n, who: who.id, kind };
      const prompt = await askIds(question);
      emit({ type: "turn", n, chapter, who: who.id, name, kind, seed, promptTokens: prompt.length, question, ask, guest });
      if (!story) {
        story = await StorySession.create(chain.llm, chain.model, { prompt: [...systemIds, ...prompt], maxNew: CHAT_MAX_NEW, sampling: { ...CHAT_SAMPLING, seed }, cosigners: signersOf(who) });
        promptTx = story.lastTx;
      } else {
        if (starts) await story.rewind(systemIds.length);
        promptTx = await story.append(prompt, CHAT_MAX_NEW, signersOf(who));
      }
      const replyStart = (await story.read()).nPrompt;
      // An answer that repeats the question or a recent line is drawn again; one that still
      // does after three draws passes, so a copy never enters the story (the model, once it
      // sees itself copying, copies more).
      // The narrator's own last few lines too, which fall further back.
      const narration = lines.filter((l) => l.who === "narrator").slice(-4).map((l) => l.text);
      const recent = [question, ...lines.slice(-8).map((l) => l.text), ...narration];
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) {
          // Drawn again from the same place: the generator has moved on, so it comes out new.
          emit({ type: "retry", n, seed });
          await story.rewind(replyStart - 1);
          await story.append(prompt.slice(-1), CHAT_MAX_NEW, signersOf(who));
        }
        const decoder = new TextDecoder("utf-8");
        let raw = "";
        let shown = "";
        let workAt = 0;
        r = await story.run({
          onProgress: ({ sent, writing }) => {
            if (Date.now() - workAt < 1000) return;
            workAt = Date.now();
            emitLive({ type: "work", n, phase: writing ? "writing" : "reading", txs: steps + sent, again: attempt > 0 });
          },
          onTokens: (ts) => {
            raw += decoder.decode(Buffer.concat(ts.map((t) => chain.model.vocab[t])), { stream: true });
            const { line: so } = chatLine(raw, kind, who.name, false);
            if (so.length > shown.length && so.startsWith(shown)) {
              emit({ type: "text", n, text: so.slice(shown.length) });
              shown = so;
            }
          },
        });
        steps += r.sent;
        const res = chatLine(story.text(r.tokens), kind, who.name, r.done === DONE.ended);
        // An answer to a reader is held to what a reader may ask (the model repeats what it's told).
        const why = !res.line ? "empty" : isEcho(res.line, recent) ? "echo" : (asked || visit) && blocked(res.line) ? "blocked" : null;
        line = why ? "" : res.line;
        kept = tokensFor(story, r.tokens, res.keep);
        if (line) break;
        dropped.push(why);
      }
      // The story keeps only what the line used (an empty turn keeps nothing of its answer).
      if (!line) kept = 0;
      if (kept < r.tokens.length) await story.rewind(replyStart + kept);
      slots = [firstSlot, await chain.node.connection.getSlot("processed")];
      now = null;
    } catch (e) {
      await parkIfStopping();
      now = null;
      failures += 1;
      console.error(`turn ${n} failed (${failures}/${MAX_FAILURES}): ${e && e.message ? e.message : e}`);
      emit({ type: "skip", n, who: who.id });
      if (failures >= MAX_FAILURES) throw e;
      await rotate("recovering from a failed turn");
      n -= 1;
      continue;
    }
    failures = 0;
    chapterTurn += 1;
    if (!line) {
      // A passed turn still counts as theirs, so someone else speaks next.
      if (!narrate) {
        last = who;
        who.spokeAt = n;
      }
      // The reader's question gets one more turn, then it's let go.
      const again = asked ? asks.passed(asked.id) : false;
      if (asked && !again) logAsk({ type: "unanswered", id: asked.id, wallet: asked.wallet, n });
      if (visit) guests.passed();
      emit({ type: "pass", n, who: who.id, name, stepTxs: steps, slots, session: sessionOf(), promptTx, ask: ask && { ...ask, again }, guest });
      keep({ type: "pass", n, chapter, opens: starts || undefined, who: who.id, name, kind, question, seed, dropped, stepTxs: steps, slots, promptTx, session: sessionOf(), ask: ask && { ...ask, again }, guest });
      console.error(`${String(n).padStart(4)} ${who.handle.padEnd(6)} (no line after 3 tries)`);
      growLikes(n);
      next = n + 1;
      saveState(snapshot());
      if (PAUSE_MS) await sleep(PAUSE_MS);
      timed();
      continue;
    }
    turnsOnChain += 1;
    lines.push({ who: who.id, name: who.name, text: line });
    who.lines.push(line);
    who.spoken = (who.spoken || 0) + 1;
    who.chainLines = (who.chainLines || 0) + 1;
    who.tokens += kept;
    if (!narrate) {
      last = who;
      who.spokeAt = n;
    }
    if (asked) {
      asks.answered(asked.id);
      logAsk({ type: "answered", id: asked.id, wallet: asked.wallet, n, who: who.id, line, promptTx, slots, chain: asks.chain });
      if (profiles) profiles.noteAsk({ type: "answered", id: asked.id, wallet: asked.wallet, n, line });
    }
    if (visit) guests.wrote({ n, who: narrate ? null : who.name, line });
    emit({ type: "end", n, who: who.id, name, line, tokens: kept, stepTxs: steps, slots, ms: r.ms, session: sessionOf(), prompt: question, promptTx, ask, guest });
    keep({ type: "line", n, chapter, opens: starts || undefined, who: who.id, name, kind, question, line, raw: story.text(r.tokens.slice(0, kept)), seed, dropped: dropped.length ? dropped : undefined, tokens: kept, stepTxs: steps, slots, promptTx, session: sessionOf(), ms: r.ms, ask, guest });
    recentTurns.unshift({ n, who: who.id, name: who.name, line, tokens: kept, stepTxs: steps, slots, session: sessionOf(), promptTx, ask });
    if (recentTurns.length > 12) recentTurns.pop();
    console.error(`${String(n).padStart(4)} ${who.handle.padEnd(6)} ${narrate ? line : `"${line}"`}   (${steps} Steps, ${(r.ms / 1000).toFixed(1)} s)`);
    growLikes(n);
    if (narrate) lastNarration = line;
    const after = await story.read();
    const used = after.tokens.length;
    if (process.env.STORY_DEBUG) console.error(`---- the story the model reads (${used} tokens):\n${story.text(after.tokens)}\n----`);
    if (chapterTurn >= CHAPTER_TURNS || used > info.max_seq - CHAT_ROOM || (narrate && !starts && /happily ever after|\bthe end\b/i.test(line))) newChapter();
    if (lines.length > 400) lines.splice(0, lines.length - 200);
    for (const c of voices) if (c.lines.length > 50) c.lines.splice(0, c.lines.length - 50);
    if (!KEEP_CHAIN && turnsOnChain >= SEASON_TURNS) await rotate("scheduled fresh chain");
    next = n + 1;
    saveState(snapshot());
    if (PAUSE_MS) await sleep(PAUSE_MS);
    timed();
  }
  if (RECORD) {
    const out = path.resolve(REPO, RECORD);
    fs.writeFileSync(out, JSON.stringify({ recorded: new Date().toISOString(), events: recorded }));
    console.error(`recorded ${recorded.length} events to ${out}`);
  }
  enc.close();
  chain.node.stop();
  process.exit(0);
}

(CHAT ? runChat : main)().catch((e) => {
  console.error(e);
  process.exit(1);
});
