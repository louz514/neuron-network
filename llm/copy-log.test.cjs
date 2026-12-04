// node --test llm/copy-log.test.cjs
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { copyLog } = require("./copy-log.cjs");
const { Transcript, check } = require("./transcript.cjs");

/** A server that answers the way the terminal serves a log (terminal.cjs, serveLog), a few
 *  hundred bytes at a time. `busy` requests are turned away first. */
async function serve(t, file, { chunk = 300, busy = 0 } = {}) {
  const state = { requests: 0, busy };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    if (state.busy > 0) {
      state.busy -= 1;
      return res.writeHead(429).end("{}");
    }
    if (!fs.existsSync(file)) return res.writeHead(404).end("{}");
    const all = fs.readFileSync(file);
    const from = Number(new URL(req.url, "http://x").searchParams.get("from") || 0);
    if (from > all.length) return res.writeHead(416, { "Content-Type": "application/json" }).end(JSON.stringify({ message: `The log is ${all.length} bytes long.` }));
    const part = all.subarray(from, from + chunk);
    const end = part.lastIndexOf(10) + 1;
    res.writeHead(200, { "X-Story-Next": String(from + end), "X-Story-Size": String(all.length) });
    res.end(part.subarray(0, end));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}`, state };
}
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const grow = (rec, from, to) => {
  for (let n = from; n <= to; n++) rec.add({ type: "line", n, who: "max", line: `Woof number ${n}!` });
};

test("a copy is fetched in parts, then only what's new, and is the same file", async (t) => {
  const dir = scratch(t);
  const [file, out] = [path.join(dir, "story.jsonl"), path.join(dir, "copy", "story.jsonl")];
  const rec = new Transcript(file);
  grow(rec, 1, 40);
  const { base, state } = await serve(t, file);
  const args = { base, route: "/feed/story", header: "story", out };
  assert.deepStrictEqual(await copyLog(args), { before: 0, have: rec.info().bytes });
  assert.ok(state.requests > 10, "it took many requests");
  assert.ok(fs.readFileSync(out).equals(fs.readFileSync(file)));
  // Nothing new: one request, nothing written.
  state.requests = 0;
  assert.deepStrictEqual(await copyLog(args), { before: rec.info().bytes, have: rec.info().bytes });
  assert.strictEqual(state.requests, 1);
  // The story goes on: only the new part is fetched.
  const before = rec.info().bytes;
  grow(rec, 41, 45);
  assert.deepStrictEqual(await copyLog(args), { before, have: rec.info().bytes });
  assert.ok(fs.readFileSync(out).equals(fs.readFileSync(file)));
  assert.deepStrictEqual([check(out).problems, check(out).head], [[], rec.info().head]);
});

test("turned away for asking too fast, it waits and carries on", async (t) => {
  const dir = scratch(t);
  const [file, out] = [path.join(dir, "story.jsonl"), path.join(dir, "copy.jsonl")];
  const rec = new Transcript(file);
  grow(rec, 1, 5);
  const { base, state } = await serve(t, file, { busy: 2 });
  assert.deepStrictEqual(await copyLog({ base, route: "/feed/story", header: "story", out, wait: 5 }), { before: 0, have: rec.info().bytes });
  // Turned away every time: it gives up with an error and writes nothing more.
  state.busy = 100;
  grow(rec, 6, 7);
  await assert.rejects(copyLog({ base, route: "/feed/story", header: "story", out, wait: 1 }), /answered 429/);
  assert.ok(fs.statSync(out).size < rec.info().bytes);
});

test("a server with a shorter log, or none, never shortens the copy", async (t) => {
  const dir = scratch(t);
  const [file, out] = [path.join(dir, "story.jsonl"), path.join(dir, "copy.jsonl")];
  const { base } = await serve(t, file);
  const args = { base, route: "/feed/story", header: "story", out };
  // No log and no copy yet.
  assert.deepStrictEqual(await copyLog(args), { before: 0, have: 0, none: true });
  assert.ok(!fs.existsSync(out));
  const rec = new Transcript(file);
  grow(rec, 1, 6);
  await copyLog(args);
  const copy = fs.readFileSync(out);
  // The server's log starts over, shorter than the copy.
  fs.writeFileSync(file, "");
  grow(new Transcript(file), 1, 2);
  const r = await copyLog(args);
  assert.match(r.shorter, /bytes long/);
  assert.ok(fs.readFileSync(out).equals(copy));
  // The server's log is gone, and there is a copy: that's an error, and the copy stays.
  fs.rmSync(file);
  await assert.rejects(copyLog(args), /answered 404/);
  assert.ok(fs.readFileSync(out).equals(copy));
});
