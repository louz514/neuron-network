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

const MAX_SEQ = 256;
const PROMPT_BUDGET = 176; // tokens of prompt; the rest of the session is room to answer
const MAX_LINE_TOKENS = 56;
const FEED_PORT = Number(arg("port", 4174));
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

const feed = { clients: new Set(), backlog: [], started: Date.now() };
const recorded = [];
function emit(ev) {
  ev.t = Date.now() - feed.started;
  feed.backlog.push(ev);
  if (feed.backlog.length > 600) feed.backlog.splice(0, feed.backlog.length - 600);
  if (RECORD) recorded.push(ev);
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of feed.clients) res.write(line);
}

function serveFeed(hello) {
  const allow = new Set(["http://localhost:4173", "http://127.0.0.1:4173"]);
  http
    .createServer((req, res) => {
      const origin = req.headers.origin;
      if (origin && allow.has(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
      if (req.url === "/feed") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        res.write(`data: ${JSON.stringify(hello())}\n\n`);
        for (const ev of feed.backlog) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        feed.clients.add(res);
        req.on("close", () => feed.clients.delete(res));
      } else {
        res.writeHead(404).end();
      }
    })
    .listen(FEED_PORT, "127.0.0.1");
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

async function main() {
  const info = loadInfo(MAX_SEQ);
  const tok = new Tokenizer(info);
  const node = await startLocalNode({ work: path.join(ROLLUP, "target/terminal"), programSo: path.join(ROLLUP, "target/deploy/neuron_llm_rollup.so"), corsOrigins: ["http://localhost:4173", "http://127.0.0.1:4173"] });
  const llm = new Llm(node.connection, node.payer, node.program, info);
  const up = await llm.uploadModel(fs.readFileSync(info.blob));
  const cast = CAST.map((c) => ({ ...c, traits: [], lines: [], tokens: 0 }));
  const voices = [...cast, { ...NARRATOR, traits: [], lines: [], tokens: 0 }];
  for (const v of voices) {
    v.session = (await llm.createSession(up.model, MAX_SEQ, info.session_len, [info.bos], { greedy: true })).session;
  }
  const hello = () => ({
    type: "hello",
    model: { sha256: up.hash, bytes: info.blob_len, program: node.program.toBase58(), modelAccount: up.model.toBase58(), rpc: node.url },
    cast: voices.map((v) => ({ id: v.id, name: v.name, handle: v.handle, color: v.color, persona: v.id === "narrator" ? null : personaLine(v), session: v.session.toBase58(), lines: v.lines.length, tokens: v.tokens, traits: v.traits })),
    started: new Date(feed.started).toISOString(),
  });
  // Live clients get a fresh hello when they connect; recordings start with one.
  if (RECORD) emit(hello());
  else serveFeed(hello);
  console.error(`model ${up.hash.slice(0, 16)}… on ${node.url}; feed ${RECORD ? "recording to " + RECORD : `http://127.0.0.1:${FEED_PORT}/feed`}`);

  const lines = [];
  let last = null;
  let chapter = 1;
  let chapterStart = 0;
  for (let n = 1; n <= TURNS; n++) {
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

    await llm.restart(who.session, up.model, MAX_SEQ, ids, { temp: 0.8, minP: 0.1, seed });
    const limit = (t) => (narrate ? narrationDone(t) : speechDone(t)) || tok.encode(t, false).length >= MAX_LINE_TOKENS;
    const r = await stream(llm, tok, who.session, up.model, { perBlock: 34, shouldStop: limit, onText: (t) => emit({ type: "text", n, text: t }) });
    let line = narrate ? cutNarration(r.text) : cutSpeech(r.text);
    if (!line) line = narrate ? "They looked at each other." : "Hmm.";
    lines.push({ who: who.id, name: who.name, text: line });
    who.lines.push(line);
    who.tokens += r.tokens;
    if (!narrate) {
      last = who;
      who.spokeAt = n;
    }
    emit({ type: "end", n, who: who.id, line, tokens: r.tokens, stepTxs: r.sent, slots: r.slots, ms: r.ms, session: who.session.toBase58(), prompt: promptText });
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
    // Chapters keep the story going without the context filling with old lines.
    if (lines.length - chapterStart >= 24) {
      chapter += 1;
      chapterStart = lines.length;
      emit({ type: "chapter", chapter });
    }
  }
  if (RECORD) {
    const out = path.resolve(REPO, RECORD);
    fs.writeFileSync(out, JSON.stringify({ recorded: new Date().toISOString(), events: recorded }));
    console.error(`recorded ${recorded.length} events to ${out}`);
  }
  node.stop();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
