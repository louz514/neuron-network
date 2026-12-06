// Keeps a copy of the log of readers' picks, away from the server, and checks it.
//
//   node llm/picks-backup.cjs [--url https://neuronnetwork.dev] [--out ~/.config/neuron/picks-backup/picks.jsonl]
//                             [--story ~/.config/neuron/story-backup/story.jsonl]
//
// The terminal serves the log at /feed/picks (terminal.cjs, serveLog; picks.cjs says what it
// is). It only grows, so the copy is brought up to date by fetching what comes after its own
// size; it is never shortened or replaced. If the server's log is shorter than the copy,
// nothing is fetched and this says so: the copy is then the only record of the rest.
// Afterwards the whole copy is read:
//  - every entry must follow the one before it, and where the copy is as long as the server's
//    log, its fingerprint must be the server's too;
//  - every sheet's message must say what its entry says (the wallet, the chain, each line and
//    its pick), name the sheet its lines make, and carry that wallet's signature;
//  - with a copy of the story beside it (llm/story-backup.cjs), every line picked must be a
//    line of that story, under the same turn number.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { verifySignature } = require("./asks.cjs");
const { parseMessage, sheetId } = require("./picks.cjs");
const { check: checkChain, each } = require("./transcript.cjs");
const { arg, outFile, copyLog } = require("./copy-log.cjs");

const URL_BASE = arg("url", "https://neuronnetwork.dev").replace(/\/$/, "");
const OUT = outFile(".config/neuron/picks-backup/picks.jsonl");
const STORY = path.resolve(arg("story", path.join(os.homedir(), ".config/neuron/story-backup/story.jsonl")).replace(/^~(?=\/)/, os.homedir()));
const count = (n, word) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

/** What a copy of the log holds, and anything wrong with it. `story`: a copy of the record of
 *  the story to look the picked lines up in, if there is one. */
function check(file, story = null) {
  const chain = checkChain(file);
  const out = { problems: [...chain.problems], bytes: chain.bytes, head: chain.head, sheets: 0, wallets: 0, good: 0, notGood: 0, notSure: 0, lines: 0, inStory: null };
  const wallets = new Set();
  const picked = new Map(); // a line's hash in the record -> the turn number the sheets give it
  let i = 0;
  each(file, (e) => {
    i += 1;
    if (e.type !== "picks") return;
    const m = parseMessage(e.message);
    const lines = Array.isArray(e.lines) ? e.lines : [];
    if (!m || m.wallet !== e.wallet || m.chain !== e.chain || m.sheet !== e.sheet || lines.length !== m.picks.length || !lines.every((l, k) => l && l.n === m.picks[k].n && l.pick === m.picks[k].pick)) return out.problems.push(`entry ${i}: the message doesn't say what the entry says`);
    if (sheetId(lines.map((l) => l.entry)) !== e.sheet) return out.problems.push(`entry ${i}: the lines aren't the sheet the wallet signed`);
    if (!verifySignature(e.message, e.signature, e.wallet)) return out.problems.push(`entry ${i}: the signature isn't ${e.wallet}'s`);
    out.sheets += 1;
    wallets.add(e.wallet);
    for (const l of lines) {
      out[l.pick === "good" ? "good" : l.pick === "not good" ? "notGood" : "notSure"] += 1;
      if (picked.has(l.entry) && picked.get(l.entry) !== l.n) out.problems.push(`entry ${i}: line ${l.n} is another turn's line in an earlier sheet`);
      picked.set(l.entry, l.n);
    }
  });
  out.wallets = wallets.size;
  out.lines = picked.size;
  if (story && fs.existsSync(story)) {
    out.inStory = 0;
    each(story, (e, hash) => {
      if (!picked.has(hash)) return;
      if (e.type === "line" && e.n === picked.get(hash)) out.inStory += 1;
      else out.problems.push(`line ${picked.get(hash)} of the picks is turn ${e.n} in the story (a ${e.type})`);
    });
  }
  return out;
}

async function main() {
  const { before, have, shorter, none } = await copyLog({ base: URL_BASE, route: "/feed/picks", header: "picks", out: OUT });
  if (none) return console.error("the server has no log of picks yet");
  if (shorter) console.error(`the server's log is shorter than the copy (${shorter} The copy has ${have} bytes). Nothing was fetched: ${OUT} is now the only record of the rest.`);
  const c = check(OUT, STORY);
  // The server's own fingerprint, if no picks came in since the copy was made.
  let live = null;
  try {
    live = ((await (await fetch(`${URL_BASE}/rpc/info`, { signal: AbortSignal.timeout(15_000) })).json()).picks || {}).record || null;
  } catch (_) {}
  const same = live && live.bytes === c.bytes;
  if (same && live.head !== c.head) c.problems.push(`the server's fingerprint is ${live.head}, the copy's is ${c.head}`);
  console.log(`${OUT}: ${have - before} new bytes, ${have} in all`);
  console.log(`${count(c.sheets, "sheet")} from ${count(c.wallets, "wallet")}: ${c.good.toLocaleString("en-US")} good, ${c.notGood.toLocaleString("en-US")} not good, ${c.notSure.toLocaleString("en-US")} not sure, on ${count(c.lines, "line")}; every entry and signature ${c.problems.length ? "did NOT check out" : "checks out"}`);
  if (c.inStory !== null) console.log(c.inStory === c.lines ? `every line picked is in the copy of the story (${STORY})` : `${c.inStory.toLocaleString("en-US")} of the ${count(c.lines, "line")} picked are in the copy of the story (${STORY}); bring that copy up to date to find the rest`);
  console.log(`fingerprint ${c.head}${same && live.head === c.head ? ", the same as the server's" : ""}`);
  for (const p of c.problems) console.error(`  ${p}`);
  if (c.problems.length) process.exit(1);
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { check };
