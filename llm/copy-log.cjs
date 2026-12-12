// Brings a copy of a log the terminal serves up to date (terminal.cjs, serveLog), for
// asks-backup.cjs, story-backup.cjs, picks-backup.cjs and profiles-backup.cjs. A log only grows, so the copy is brought up to date by
// fetching what comes after its own size; it is never shortened or replaced.

const fs = require("fs");
const os = require("os");
const path = require("path");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 || process.argv[i + 1] === undefined ? fallback : process.argv[i + 1];
}
/** `--out`, or `fallback` under the home directory. */
const outFile = (fallback) => path.resolve(arg("out", path.join(os.homedir(), fallback)).replace(/^~(?=\/)/, os.homedir()));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Appends to `out` what `base + route` has after it. `header` names the log in the answer's
 * headers (X-<header>-Next, X-<header>-Size). Gives back the copy's size before and after, and:
 *  - `shorter`: the server's log is shorter than the copy (a new volume, a log that was
 *    removed). Nothing was fetched; the copy is then the only record of the rest;
 *  - `none`: the server has no such log, and there's no copy either.
 */
async function copyLog({ base, route, header, out, wait = 10_000 }) {
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  let have = fs.existsSync(out) ? fs.statSync(out).size : 0;
  const before = have;
  for (let busy = 0; ; ) {
    const r = await fetch(`${base}${route}?from=${have}`, { signal: AbortSignal.timeout(30_000) });
    // Asked too fast (a long log is many requests): wait for the next window.
    if (r.status === 429 && busy < 6) {
      busy += 1;
      await sleep(wait);
      continue;
    }
    if (r.status === 416) return { before, have, shorter: (await r.json()).message };
    if (r.status === 404 && have === 0) return { before, have, none: true };
    if (!r.ok) throw new Error(`${base}${route} answered ${r.status}`);
    const next = Number(r.headers.get(`x-${header}-next`));
    const size = Number(r.headers.get(`x-${header}-size`));
    const body = Buffer.from(await r.arrayBuffer());
    if (!Number.isInteger(next) || next !== have + body.length) throw new Error("the server's answer doesn't add up; nothing was written");
    if (body.length) fs.appendFileSync(out, body, { mode: 0o600 });
    have = next;
    if (have >= size || !body.length) return { before, have };
  }
}

module.exports = { arg, outFile, copyLog };
