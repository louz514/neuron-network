// Keeps a copy of the log of readers' profiles, away from the server, and checks it.
//
//   node llm/profiles-backup.cjs [--url https://neuronnetwork.dev] [--out ~/.config/neuron/profiles-backup/profiles.jsonl]
//                                [--story ~/.config/neuron/story-backup/story.jsonl]
//
// The terminal serves the log at /feed/profiles (terminal.cjs, serveLog; profiles.cjs says
// what it is). It only grows, so the copy is brought up to date by fetching what comes after
// its own size; it is never shortened or replaced. If the server's log is shorter than the
// copy, nothing is fetched and this says so: the copy is then the only record of the rest.
// Afterwards the whole copy is read:
//  - every entry must follow the one before it, and where the copy is as long as the server's
//    log, its fingerprint must be the server's too;
//  - every signed profile's message must say what its entry says (the wallet, the chain, the
//    display name, the character and whether it was sent into the story), and carry that
//    wallet's signature;
//  - every visit must be of a character its wallet had signed by then;
//  - with a copy of the story beside it (llm/story-backup.cjs), every line of a visit must be
//    that turn's line in the story.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { verifySignature } = require("./asks.cjs");
const { parseMessage } = require("./profiles.cjs");
const { check: checkChain, each } = require("./transcript.cjs");
const { arg, outFile, copyLog } = require("./copy-log.cjs");

const URL_BASE = arg("url", "https://neuronnetwork.dev").replace(/\/$/, "");
const OUT = outFile(".config/neuron/profiles-backup/profiles.jsonl");
const STORY = path.resolve(arg("story", path.join(os.homedir(), ".config/neuron/story-backup/story.jsonl")).replace(/^~(?=\/)/, os.homedir()));
const count = (n, word) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
const idOf = (signature) => crypto.createHash("sha256").update(String(signature)).digest("base64url").slice(0, 12);

/** What a copy of the log holds, and anything wrong with it. `story`: a copy of the record of
 *  the story to look the visits' lines up in, if there is one. */
function check(file, story = null) {
  const chain = checkChain(file);
  const out = { problems: [...chain.problems], bytes: chain.bytes, head: chain.head, signed: 0, wallets: 0, named: 0, visits: 0, lines: 0, inStory: null };
  const characters = new Map(); // wallet -> the names of the characters it has signed
  const names = new Map(); // wallet -> the display name it signed last
  const said = new Map(); // a turn's number -> the line a visit holds for it
  let i = 0;
  each(file, (e) => {
    i += 1;
    if (e.type === "profile") {
      const m = parseMessage(e.message);
      const c = e.character || {};
      const same = m && m.wallet === e.wallet && m.chain === e.chain && m.name === (e.name || null) && m.visit === e.visit && ["name", "trait", "type", "love"].every((k) => m.character[k] === c[k]);
      if (!same) return out.problems.push(`entry ${i}: the message doesn't say what the entry says`);
      if (!verifySignature(e.message, e.signature, e.wallet)) return out.problems.push(`entry ${i}: the signature isn't ${e.wallet}'s`);
      if (e.id !== idOf(e.signature)) return out.problems.push(`entry ${i}: its id isn't its signature's`);
      out.signed += 1;
      if (!characters.has(e.wallet)) characters.set(e.wallet, new Set());
      characters.get(e.wallet).add(c.name);
      names.set(e.wallet, e.name || null);
    } else if (e.type === "visit") {
      const lines = Array.isArray(e.lines) ? e.lines : [];
      if (!(characters.get(e.wallet) || new Set()).has(e.name)) return out.problems.push(`entry ${i}: a visit of ${e.name}, a character ${e.wallet} hadn't signed`);
      out.visits += 1;
      for (const l of lines) {
        if (said.has(l.n) && said.get(l.n) !== l.line) out.problems.push(`entry ${i}: turn ${l.n} is another line in an earlier visit`);
        said.set(l.n, l.line);
      }
    }
  });
  out.wallets = characters.size;
  out.named = [...names.values()].filter(Boolean).length;
  out.lines = said.size;
  if (story && fs.existsSync(story)) {
    const found = new Set();
    const other = new Set();
    each(story, (e) => {
      if (!said.has(e.n)) return;
      if (e.type === "line" && e.line === said.get(e.n)) found.add(e.n);
      else other.add(e.n);
    });
    for (const n of other) if (!found.has(n)) out.problems.push(`turn ${n} of a visit isn't that line in the story`);
    out.inStory = found.size;
  }
  return out;
}

async function main() {
  const { before, have, shorter, none } = await copyLog({ base: URL_BASE, route: "/feed/profiles", header: "profiles", out: OUT });
  if (none) return console.error("the server has no log of profiles yet");
  if (shorter) console.error(`the server's log is shorter than the copy (${shorter} The copy has ${have} bytes). Nothing was fetched: ${OUT} is now the only record of the rest.`);
  const c = check(OUT, STORY);
  // The server's own fingerprint, if no profile or visit came in since the copy was made.
  let live = null;
  try {
    live = ((await (await fetch(`${URL_BASE}/rpc/info`, { signal: AbortSignal.timeout(15_000) })).json()).guests || {}).record || null;
  } catch (_) {}
  const same = live && live.bytes === c.bytes;
  if (same && live.head !== c.head) c.problems.push(`the server's fingerprint is ${live.head}, the copy's is ${c.head}`);
  console.log(`${OUT}: ${have - before} new bytes, ${have} in all`);
  console.log(`${count(c.signed, "signed profile")} from ${count(c.wallets, "wallet")} (${c.named.toLocaleString("en-US")} with a display name), ${count(c.visits, "visit")} with ${count(c.lines, "line")}; every entry and signature ${c.problems.length ? "did NOT check out" : "checks out"}`);
  if (c.inStory !== null && c.lines) console.log(c.inStory === c.lines ? `every line of a visit is in the copy of the story (${STORY})` : `${c.inStory.toLocaleString("en-US")} of the ${count(c.lines, "line")} of visits are in the copy of the story (${STORY}); bring that copy up to date to find the rest`);
  console.log(`fingerprint ${c.head}${same && live.head === c.head ? ", the same as the server's" : ""}`);
  for (const p of c.problems) console.error(`  ${p}`);
  if (c.problems.length) process.exit(1);
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { check };
