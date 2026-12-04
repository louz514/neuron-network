// node --test llm/transcript.test.cjs
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Transcript, check } = require("./transcript.cjs");

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "story.jsonl");
}
const quiet = (t) => t.mock.method(console, "error", () => {});
const entries = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
const line = (n, text) => ({ type: "line", n, who: "lily", question: "What does Lily say to Ben?", line: text });
/** A record of a start and turns 1..n (every fourth a passed turn). */
function write(file, n) {
  const t = new Transcript(file, () => Date.parse("2026-12-04T12:00:00.000Z"));
  t.add({ type: "start", chain: 1, system: "A story about Lily, Ben and Max." });
  for (let i = 1; i <= n; i++) t.add(i % 4 ? line(i, `Line number ${i}.`) : { type: "pass", n: i, who: "ben" });
  return t;
}

test("each entry names the one before it, and the last one's hash is the fingerprint", (t) => {
  const file = scratch(t);
  const rec = write(file, 8);
  const raw = entries(file);
  assert.strictEqual(raw.length, 9);
  assert.strictEqual(JSON.parse(raw[0]).prev, null);
  for (let i = 1; i < raw.length; i++) assert.strictEqual(JSON.parse(raw[i]).prev, sha256(raw[i - 1]));
  assert.deepStrictEqual(rec.info(), { bytes: fs.statSync(file).size, head: sha256(raw[8]) });
  assert.strictEqual(JSON.parse(raw[1]).at, "2026-12-04T12:00:00.000Z");
  assert.deepStrictEqual(check(file), { problems: [], entries: 9, lines: 6, passes: 2, first: 1, last: 7, bytes: rec.info().bytes, head: rec.info().head });
});

test("a record that isn't there yet is made by its first entry, folders and all", (t) => {
  const file = path.join(path.dirname(scratch(t)), "deeper", "story.jsonl");
  const rec = new Transcript(file);
  assert.deepStrictEqual(rec.info(), { bytes: 0, head: null });
  assert.ok(rec.add(line(1, "Hello.")));
  assert.strictEqual(check(file).lines, 1);
});

test("a restart carries on from the last entry", (t) => {
  const file = scratch(t);
  const before = write(file, 3).info();
  const again = new Transcript(file);
  assert.deepStrictEqual(again.info(), before);
  again.add(line(4, "And then it rained."));
  const c = check(file);
  assert.deepStrictEqual(c.problems, []);
  assert.strictEqual(c.entries, 5);
  assert.strictEqual(c.head, again.info().head);
});

test("part of an entry left by a stop mid-write is dropped, and the record carries on", (t) => {
  const file = scratch(t);
  const before = write(file, 3).info();
  fs.appendFileSync(file, '{"at":"2026-12-04T12:00:05.000Z","type":"line","n":4,"li');
  assert.match(check(file).problems[0], /middle of an entry/);
  const again = new Transcript(file);
  assert.deepStrictEqual(again.info(), before);
  assert.strictEqual(fs.statSync(file).size, before.bytes);
  again.add(line(4, "The cat came back."));
  assert.deepStrictEqual(check(file).problems, []);
  // Only a torn first entry: the record starts over from nothing.
  const other = path.join(path.dirname(file), "other.jsonl");
  fs.writeFileSync(other, '{"type":"sta');
  assert.deepStrictEqual(new Transcript(other).info(), { bytes: 0, head: null });
  assert.strictEqual(fs.statSync(other).size, 0);
});

test("a long record: the last entry is found from the end of the file", (t) => {
  const file = scratch(t);
  const rec = new Transcript(file);
  // Past 1 MiB, with an entry that crosses the boundary wherever it falls.
  for (let i = 1; i <= 1500; i++) rec.add(line(i, "x".repeat(700 + (i % 97))));
  assert.ok(rec.info().bytes > 1 << 20);
  assert.deepStrictEqual(new Transcript(file).info(), rec.info());
  const c = check(file);
  assert.deepStrictEqual([c.problems, c.lines, c.last, c.head], [[], 1500, 1500, rec.info().head]);
  // One entry bigger than the part read from the end.
  rec.add(line(1501, "y".repeat((1 << 20) + 5000)));
  assert.deepStrictEqual(new Transcript(file).info(), rec.info());
  assert.deepStrictEqual(check(file).problems, []);
});

test("an entry that can't be written is left out, and the next follows the last that was", (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip("root can write to a read-only file");
  quiet(t);
  const file = scratch(t);
  const rec = write(file, 2);
  const before = rec.info();
  fs.chmodSync(file, 0o444);
  assert.strictEqual(rec.add(line(3, "Nobody will read this.")), false);
  assert.deepStrictEqual(rec.info(), before);
  fs.chmodSync(file, 0o644);
  assert.ok(rec.add(line(4, "This one is kept.")));
  const c = check(file);
  assert.deepStrictEqual([c.problems, c.entries, c.last], [[], 4, 4]);
});

test("a changed, missing, moved or broken entry shows", (t) => {
  const file = scratch(t);
  write(file, 6);
  const raw = entries(file);
  const copy = path.join(path.dirname(file), "copy.jsonl");
  const problems = (list) => {
    fs.writeFileSync(copy, list.join("\n") + "\n");
    return check(copy).problems;
  };
  assert.deepStrictEqual(problems(raw), []);
  // A changed line: the entry after it no longer follows.
  assert.deepStrictEqual(problems(raw.map((r, i) => (i === 2 ? r.replace("Line number 2.", "Line number two.") : r))), ["entry 4 doesn't follow the entry before it"]);
  // A missing one.
  assert.deepStrictEqual(problems(raw.filter((_, i) => i !== 3)), ["entry 4 doesn't follow the entry before it"]);
  // The start cut off.
  assert.deepStrictEqual(problems(raw.slice(1)), ["entry 1 doesn't follow the entry before it"]);
  // Two swapped.
  assert.strictEqual(problems([raw[0], raw[2], raw[1], ...raw.slice(3)]).length, 3);
  // Something that isn't an entry.
  assert.deepStrictEqual(problems([...raw.slice(0, 2), "not json", ...raw.slice(2)]), ["entry 3 isn't JSON", "entry 4 doesn't follow the entry before it"]);
  // The last entry changed: nothing follows it, so only its fingerprint gives it away.
  const changed = raw.map((r, i) => (i === raw.length - 1 ? r.replace("Line number 6.", "Line number six.") : r));
  assert.notDeepStrictEqual(changed, raw);
  assert.deepStrictEqual(problems(changed), []);
  assert.notStrictEqual(check(copy).head, check(file).head);
});
