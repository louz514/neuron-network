// Keeps a copy of the log of readers' questions, away from the server, and checks it.
//
//   node llm/asks-backup.cjs [--url https://neuronnetwork.dev] [--out ~/.config/neuron/asks-backup/asks.jsonl]
//
// The terminal serves its log at /feed/ask (terminal.cjs, serveLog). The log only grows,
// so the copy is brought up to date by fetching what comes after its own size; it is never
// shortened or replaced. If the server's log is shorter than the copy (a new volume, a log
// that was removed), nothing is fetched and this says so: the copy is then the only record.
// Afterwards every question in the copy is checked: the message must parse, name the wallet,
// the question and who it's for, and carry that wallet's signature.

const fs = require("fs");
const { parseMessage, verifySignature } = require("./asks.cjs");
const { arg, outFile, copyLog } = require("./copy-log.cjs");

const URL_BASE = arg("url", "https://neuronnetwork.dev").replace(/\/$/, "");
const OUT = outFile(".config/neuron/asks-backup/asks.jsonl");

/** Problems found in a copy of the log, and what it holds. */
function check(text) {
  const problems = [];
  const asked = new Map();
  const wallets = new Set();
  let answered = 0;
  const lines = text.split("\n").filter(Boolean);
  lines.forEach((raw, i) => {
    let e;
    try {
      e = JSON.parse(raw);
    } catch (_) {
      return problems.push(`line ${i + 1} isn't JSON`);
    }
    if (e.type === "asked") {
      const m = parseMessage(e.message);
      if (!m || m.wallet !== e.wallet || m.text !== e.text || m.chain !== e.chain || m.to.toLowerCase() !== String(e.to).toLowerCase()) return problems.push(`line ${i + 1}: the message doesn't say what the entry says`);
      if (!verifySignature(e.message, e.signature, e.wallet)) return problems.push(`line ${i + 1}: the signature isn't ${e.wallet}'s`);
      asked.set(e.id, e);
      wallets.add(e.wallet);
    } else if (e.type === "answered") {
      if (!asked.has(e.id)) return problems.push(`line ${i + 1}: an answer to a question that isn't in the log`);
      answered += 1;
    }
  });
  return { problems, lines: lines.length, questions: asked.size, wallets: wallets.size, answered };
}

async function main() {
  const { before, have, shorter, none } = await copyLog({ base: URL_BASE, route: "/feed/ask", header: "asks", out: OUT });
  if (none) return console.error("the server has no log of questions yet");
  if (shorter) console.error(`the server's log is shorter than the copy (${shorter} The copy has ${have} bytes). Nothing was fetched: ${OUT} is now the only record of the rest.`);
  const c = check(fs.readFileSync(OUT, "utf8"));
  console.log(`${OUT}: ${have - before} new bytes, ${have} in all`);
  console.log(`${c.questions} question${c.questions === 1 ? "" : "s"} from ${c.wallets} wallet${c.wallets === 1 ? "" : "s"}, ${c.answered} answered; every signature ${c.problems.length ? "did NOT check out" : "checks out"}`);
  for (const p of c.problems) console.error(`  ${p}`);
  if (c.problems.length) process.exit(1);
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { check };
