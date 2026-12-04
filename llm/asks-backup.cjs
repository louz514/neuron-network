// Keeps a copy of the log of readers' questions, away from the server, and checks it.
//
//   node llm/asks-backup.cjs [--url https://neuronnetwork.dev] [--out ~/.config/neuron/asks-backup/asks.jsonl]
//
// The terminal serves its log at /feed/ask (terminal.cjs, serveAsksLog). The log only grows,
// so the copy is brought up to date by fetching what comes after its own size; it is never
// shortened or replaced. If the server's log is shorter than the copy (a new volume, a log
// that was removed), nothing is fetched and this says so: the copy is then the only record.
// Afterwards every question in the copy is checked: the message must parse, name the wallet,
// the question and who it's for, and carry that wallet's signature.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseMessage, verifySignature } = require("./asks.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 || process.argv[i + 1] === undefined ? fallback : process.argv[i + 1];
}
const URL_BASE = arg("url", "https://neuronnetwork.dev").replace(/\/$/, "");
const OUT = path.resolve(arg("out", path.join(os.homedir(), ".config/neuron/asks-backup/asks.jsonl")).replace(/^~(?=\/)/, os.homedir()));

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
  fs.mkdirSync(path.dirname(OUT), { recursive: true, mode: 0o700 });
  let have = fs.existsSync(OUT) ? fs.statSync(OUT).size : 0;
  const before = have;
  for (;;) {
    const r = await fetch(`${URL_BASE}/feed/ask?from=${have}`, { signal: AbortSignal.timeout(30_000) });
    if (r.status === 416) {
      console.error(`the server's log is shorter than the copy (${(await r.json()).message} The copy has ${have} bytes). Nothing was fetched: ${OUT} is now the only record of the rest.`);
      break;
    }
    if (r.status === 404 && have === 0) {
      console.error("the server has no log of questions yet");
      return;
    }
    if (!r.ok) throw new Error(`${URL_BASE}/feed/ask answered ${r.status}`);
    const next = Number(r.headers.get("x-asks-next"));
    const size = Number(r.headers.get("x-asks-size"));
    const body = Buffer.from(await r.arrayBuffer());
    if (!Number.isInteger(next) || next !== have + body.length) throw new Error("the server's answer doesn't add up; nothing was written");
    if (body.length) fs.appendFileSync(OUT, body, { mode: 0o600 });
    have = next;
    if (have >= size || !body.length) break;
  }
  const c = check(fs.readFileSync(OUT, "utf8"));
  console.log(`${OUT}: ${have - before} new bytes, ${have} in all`);
  console.log(`${c.questions} question${c.questions === 1 ? "" : "s"} from ${c.wallets} wallet${c.wallets === 1 ? "" : "s"}, ${c.answered} answered; every signature ${c.problems.length ? "did NOT check out" : "checks out"}`);
  for (const p of c.problems) console.error(`  ${p}`);
  if (c.problems.length) process.exit(1);
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { check };
