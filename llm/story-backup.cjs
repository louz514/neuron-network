// Keeps a copy of the record of the story, away from the server, and checks it.
//
//   node llm/story-backup.cjs [--url https://neuronnetwork.dev] [--out ~/.config/neuron/story-backup/story.jsonl]
//
// The terminal serves the record at /feed/story (terminal.cjs, serveLog; transcript.cjs says
// what it is). It only grows, so the copy is brought up to date by fetching what comes after
// its own size; it is never shortened or replaced. If the server's record is shorter than the
// copy, nothing is fetched and this says so: the copy is then the only record of the rest.
// Afterwards the whole copy is read: every entry must follow the one before it. Where the
// copy is as long as the server's record, its fingerprint must be the server's too.

const { check } = require("./transcript.cjs");
const { arg, outFile, copyLog } = require("./copy-log.cjs");

const URL_BASE = arg("url", "https://neuronnetwork.dev").replace(/\/$/, "");
const OUT = outFile(".config/neuron/story-backup/story.jsonl");
const count = (n, word) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

async function main() {
  const { before, have, shorter, none } = await copyLog({ base: URL_BASE, route: "/feed/story", header: "story", out: OUT });
  if (none) return console.error("the server has no record of the story yet");
  if (shorter) console.error(`the server's record is shorter than the copy (${shorter} The copy has ${have} bytes). Nothing was fetched: ${OUT} is now the only record of the rest.`);
  const c = check(OUT);
  // The server's own fingerprint, if the story hasn't moved on since the copy was made (it
  // writes a line every few seconds, so often it has, and the next run will tell).
  let live = null;
  try {
    live = (await (await fetch(`${URL_BASE}/rpc/info`, { signal: AbortSignal.timeout(15_000) })).json()).record || null;
  } catch (_) {}
  const same = live && live.bytes === c.bytes;
  if (same && live.head !== c.head) c.problems.push(`the server's fingerprint is ${live.head}, the copy's is ${c.head}`);
  console.log(`${OUT}: ${have - before} new bytes, ${have} in all`);
  console.log(`${count(c.lines, "line")}${c.lines ? ` (turns ${c.first} to ${c.last})` : ""} and ${count(c.passes, "passed turn")}; every entry ${c.problems.length ? "did NOT check out" : "follows the one before it"}`);
  console.log(`fingerprint ${c.head}${same && live.head === c.head ? ", the same as the server's" : ""}`);
  for (const p of c.problems) console.error(`  ${p}`);
  if (c.problems.length) process.exit(1);
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
