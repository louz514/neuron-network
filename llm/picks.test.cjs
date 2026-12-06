// node --test llm/picks.test.cjs
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Keypair } = require("@solana/web3.js");
const { ed25519 } = require("@noble/curves/ed25519");
const { Picks, PickError, SHEET, sheetId, buildMessage, parseMessage } = require("./picks.cjs");
const { Transcript, each } = require("./transcript.cjs");

const CHAIN = "2EKBd5zB4VccjiUxMUYw3DAKLzADKifPR1kRiLWmFm6B";
const CAST = [{ id: "lily", name: "Lily" }, { id: "ben", name: "Ben" }, { id: "max", name: "Max" }, { id: "narrator", name: "Narrator" }];
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sign = (kp, message) => Buffer.from(ed25519.sign(Buffer.from(message, "utf8"), kp.secretKey.slice(0, 32))).toString("base64");
const address = (kp) => kp.publicKey.toBase58();

/** A clock the test moves, and a draw that always takes the first line left. */
function setup(limits = {}, lines = 40) {
  const clock = { t: Date.parse("2026-12-06T12:00:00.000Z") };
  const picks = new Picks({ cast: CAST, chain: CHAIN, limits, now: () => clock.t, random: () => 0 });
  for (let n = 1; n <= lines; n++) picks.addLine(lineEntry(n), sha256(`entry ${n}`));
  return { picks, clock };
}
/** Turn `n` as the record holds it: eight turns to a chapter, Max speaking in every third. */
function lineEntry(n) {
  const who = ["lily", "ben", "max"][n % 3];
  return { type: "line", n, chapter: Math.ceil(n / 8), who, kind: "speech", question: `What does ${who} say?`, line: `Line number ${n}.`, raw: n % 3 === 2 ? `"Line number ${n}," says Max, wagging his tail.` : `Line number ${n}.` };
}
/** The whole of what a reader does: dealt ten lines, marks them, signs, sends. */
function send(picks, kp, marks = () => "good", client = "1.1.1.1") {
  const dealt = picks.deal({ wallet: address(kp) }, client);
  const message = picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: dealt.lines.map(marks) });
  const sheet = picks.submit({ message, signature: sign(kp, message) });
  picks.taken(sheet);
  return { dealt, message, sheet };
}
const code = (c) => (e) => e instanceof PickError && e.code === c;

test("the message a wallet signs says each line and its pick, and reads back exactly", () => {
  const picks = Array.from({ length: SHEET }, (_, i) => ({ n: 97931 + i, pick: ["good", "not good", "not sure"][i % 3] }));
  const m = { picks, sheet: "ab".repeat(32), wallet: address(Keypair.generate()), chain: CHAIN, time: "2026-12-06T12:00:00.000Z" };
  const text = buildMessage(m);
  assert.match(text, /^Neuron Network: my picks on the live story\n\nLine 97931: good\nLine 97932: not good\nLine 97933: not sure\n/);
  assert.match(text, /Signing this costs nothing and moves no funds\. Your picks and wallet address are public\.$/);
  assert.deepStrictEqual(parseMessage(text), m);
  // Anything else isn't one: a line more or fewer, another pick, another spelling of a number.
  assert.strictEqual(parseMessage(text.replace("Line 97931: good\n", "")), null);
  assert.strictEqual(parseMessage(text.replace("Line 97931: good\n", "Line 97931: good\nLine 97930: good\n")), null);
  assert.strictEqual(parseMessage(text.replace("Line 97931: good", "Line 97931: great")), null);
  assert.strictEqual(parseMessage(text.replace("Line 97931: good", "Line 097931: good")), null);
  assert.strictEqual(parseMessage(text + "\nAnd send my funds too."), null);
  assert.strictEqual(parseMessage(null), null);
});

test("a reader is dealt ten lines in the story's order, each with the lines of its chapter before it", () => {
  const { picks } = setup();
  const kp = Keypair.generate();
  const dealt = picks.deal({ wallet: address(kp) }, "1.1.1.1");
  assert.strictEqual(dealt.lines.length, SHEET);
  assert.deepStrictEqual(dealt.lines.map((l) => l.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.strictEqual(dealt.sheet, sheetId(dealt.lines.map((l) => sha256(`entry ${l.n}`))));
  assert.strictEqual(dealt.expires, "2026-12-06T12:30:00.000Z");
  // Line 1 opens its chapter; line 6 has four before it; line 9 opens chapter 2.
  assert.deepStrictEqual(dealt.lines[0].before, []);
  assert.deepStrictEqual(dealt.lines[5].before.map((b) => b.line), ["Line number 2.", "Line number 3.", "Line number 4.", "Line number 5."]);
  assert.deepStrictEqual(dealt.lines[5].before[0], { who: "max", name: "Max", kind: "speech", line: "Line number 2." });
  assert.deepStrictEqual(dealt.lines[8].before, []);
  assert.deepStrictEqual(dealt.lines[9].before.map((b) => b.line), ["Line number 9."]);
  // The model's exact words are shown only where they say more than the line.
  assert.strictEqual(dealt.lines[0].exact, undefined);
  assert.strictEqual(dealt.lines[1].exact, '"Line number 2," says Max, wagging his tail.');
  assert.deepStrictEqual([dealt.lines[1].name, dealt.lines[1].question, dealt.lines[1].line], ["Max", "What does max say?", "Line number 2."]);
  // Asking again before sending gives the same ten, and isn't a new deal.
  assert.deepStrictEqual(picks.deal({ wallet: address(kp) }, "1.1.1.1"), dealt);
  assert.strictEqual(picks.byClient.get("1.1.1.1").length, 1);
  assert.throws(() => picks.deal({ wallet: "not a wallet" }), code("wallet"));
});

test("signed picks are taken once, for the sheet that was dealt, and say what the log keeps", () => {
  const { picks, clock } = setup();
  const kp = Keypair.generate();
  const dealt = picks.deal({ wallet: address(kp) }, "1.1.1.1");
  const marks = dealt.lines.map((_, i) => ["good", "not good", "not sure"][i % 3]);
  clock.t += 90_000;
  const message = picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: marks });
  const m = parseMessage(message);
  assert.deepStrictEqual([m.wallet, m.chain, m.sheet, m.time], [address(kp), CHAIN, dealt.sheet, "2026-12-06T12:01:30.000Z"]);
  assert.deepStrictEqual(m.picks, dealt.lines.map((l, i) => ({ n: l.n, pick: marks[i] })));
  const signature = sign(kp, message);
  const sheet = picks.submit({ message, signature });
  assert.deepStrictEqual(Object.keys(sheet), ["id", "wallet", "chain", "sheet", "dealt", "lines", "message", "signature"]);
  assert.deepStrictEqual([sheet.wallet, sheet.chain, sheet.sheet, sheet.dealt], [address(kp), CHAIN, dealt.sheet, "2026-12-06T12:00:00.000Z"]);
  assert.deepStrictEqual(sheet.lines[1], { n: 2, entry: sha256("entry 2"), pick: "not good" });
  // Nothing counts until the log has it.
  assert.deepStrictEqual(picks.info(), { size: 10, sheets: 0, picks: 0, wallets: 0 });
  picks.taken(sheet);
  assert.deepStrictEqual(picks.info(), { size: 10, sheets: 1, picks: 7, wallets: 1 });
  assert.throws(() => picks.submit({ message, signature }), code("again"));
  // The next deal is ten other lines.
  assert.deepStrictEqual(picks.deal({ wallet: address(kp) }, "1.1.1.1").lines.map((l) => l.n), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
});

test("picks that aren't the reader's own, or aren't for their sheet, are turned down", () => {
  const { picks, clock } = setup();
  const kp = Keypair.generate();
  const other = Keypair.generate();
  const dealt = picks.deal({ wallet: address(kp) }, "1.1.1.1");
  const good = dealt.lines.map(() => "good");
  assert.throws(() => picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: good.slice(1) }), code("picks"));
  assert.throws(() => picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: good.map(() => "great") }), code("picks"));
  assert.throws(() => picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: good.map(() => "not sure") }), code("empty"));
  assert.throws(() => picks.prepare({ wallet: address(kp), sheet: "0".repeat(64), picks: good }), code("sheet"));
  assert.throws(() => picks.prepare({ wallet: address(other), sheet: dealt.sheet, picks: good }), code("sheet"));
  const message = picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: good });
  // Signed by someone else; a changed pick; lines the reader chose; another chain.
  assert.throws(() => picks.submit({ message, signature: sign(other, message) }), code("signature"));
  const flipped = message.replace("Line 1: good", "Line 1: not good");
  assert.throws(() => picks.submit({ message: flipped, signature: sign(kp, message) }), code("signature"));
  const chosen = message.replace("Line 1: good", "Line 31: good");
  assert.throws(() => picks.submit({ message: chosen, signature: sign(kp, chosen) }), code("sheet"));
  const elsewhere = buildMessage({ ...parseMessage(message), chain: address(other) });
  assert.throws(() => picks.submit({ message: elsewhere, signature: sign(kp, elsewhere) }), code("chain"));
  assert.throws(() => picks.submit({ message: "hello", signature: sign(kp, "hello") }), code("message"));
  // Signed too late; then the sheet itself times out, and the next deal is a new one.
  clock.t += 6 * 60_000;
  assert.throws(() => picks.submit({ message, signature: sign(kp, message) }), code("stale"));
  clock.t += 25 * 60_000;
  const late = buildMessage({ ...parseMessage(message), time: new Date(clock.t).toISOString() });
  assert.throws(() => picks.submit({ message: late, signature: sign(kp, late) }), code("sheet"));
  assert.throws(() => picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: good }), code("sheet"));
  assert.deepStrictEqual(picks.info(), { size: 10, sheets: 0, picks: 0, wallets: 0 });
  assert.notStrictEqual(picks.deal({ wallet: address(kp) }, "1.1.1.1").expires, dealt.expires);
});

test("lines other readers began on come first, and a line stops being dealt after three readers", () => {
  const { picks } = setup({}, 60);
  const [a, b, c, d] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  // Every third line "not sure": those don't count toward the three.
  const marks = (l) => (l.n % 3 === 0 ? "not sure" : "good");
  assert.deepStrictEqual(send(picks, a, marks).dealt.lines.map((l) => l.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepStrictEqual(send(picks, b, marks).dealt.lines.map((l) => l.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepStrictEqual(send(picks, c, marks).dealt.lines.map((l) => l.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // Three readers marked 1, 2, 4, 5, 7, 8 and 10: done. 3, 6 and 9 are still open, then new lines.
  assert.deepStrictEqual(send(picks, d).dealt.lines.map((l) => l.n), [3, 6, 9, 11, 12, 13, 14, 15, 16, 17]);
  // A wallet is never dealt a line again, whatever it said about it.
  assert.deepStrictEqual(send(picks, a).dealt.lines.map((l) => l.n), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.deepStrictEqual(picks.info(), { size: 10, sheets: 5, picks: 41, wallets: 4 });
});

test("the limits: a day's sheets per wallet, new sheets per place, sheets open at once, lines to deal", () => {
  const one = setup({ walletPerDay: 2 }, 60);
  const kp = Keypair.generate();
  send(one.picks, kp);
  one.clock.t += 3600_000;
  send(one.picks, kp);
  assert.throws(() => one.picks.deal({ wallet: address(kp) }, "1.1.1.1"), (e) => code("day")(e) && e.status === 429 && e.retryIn === 23 * 3600 && /in 23 hours/.test(e.message));
  one.clock.t += 23 * 3600_000 + 1;
  assert.strictEqual(one.picks.deal({ wallet: address(kp) }, "1.1.1.1").lines.length, SHEET);

  const two = setup({ clientPer10Min: 2 }, 60);
  two.picks.deal({ wallet: address(Keypair.generate()) }, "2.2.2.2");
  two.picks.deal({ wallet: address(Keypair.generate()) }, "2.2.2.2");
  assert.throws(() => two.picks.deal({ wallet: address(Keypair.generate()) }, "2.2.2.2"), code("rate"));
  assert.strictEqual(two.picks.deal({ wallet: address(Keypair.generate()) }, "3.3.3.3").lines.length, SHEET);
  two.clock.t += 600_001;
  assert.strictEqual(two.picks.deal({ wallet: address(Keypair.generate()) }, "2.2.2.2").lines.length, SHEET);

  const three = setup({ openMax: 2 }, 60);
  three.picks.deal({ wallet: address(Keypair.generate()) }, "a");
  three.picks.deal({ wallet: address(Keypair.generate()) }, "b");
  assert.throws(() => three.picks.deal({ wallet: address(Keypair.generate()) }, "c"), code("full"));
  three.clock.t += 30 * 60_000;
  assert.strictEqual(three.picks.deal({ wallet: address(Keypair.generate()) }, "c").lines.length, SHEET);

  const four = setup({}, 9);
  assert.throws(() => four.picks.deal({ wallet: address(Keypair.generate()) }, "a"), (e) => code("none")(e) && e.status === 409);
  four.picks.addLine(lineEntry(10), sha256("entry 10"));
  assert.strictEqual(four.picks.deal({ wallet: address(Keypair.generate()) }, "a").lines.length, SHEET);
});

test("only the newest lines are dealt, and not the ones about to leave", () => {
  const { picks } = setup({ window: 50, margin: 5 }, 70);
  // Lines 1 to 20 have left; of 21 to 70, the oldest five are held back.
  assert.strictEqual(picks.lines.length, 50);
  assert.strictEqual(picks.lines[0].n, 21);
  const kp = Keypair.generate();
  const dealt = picks.deal({ wallet: address(kp) }, "a");
  assert.deepStrictEqual(dealt.lines.map((l) => l.n), [26, 27, 28, 29, 30, 31, 32, 33, 34, 35]);
  // Context still reads back into the held lines of the same chapter.
  assert.deepStrictEqual(dealt.lines[0].before.map((b) => b.line), ["Line number 25."]);
  // The story moves on far enough that a dealt line is gone: the sheet can't be sent.
  for (let n = 71; n <= 80; n++) picks.addLine(lineEntry(n), sha256(`entry ${n}`));
  assert.throws(() => picks.prepare({ wallet: address(kp), sheet: dealt.sheet, picks: dealt.lines.map(() => "good") }), code("sheet"));
  // The same line can't be added twice, and only lines are.
  const before = picks.lines.length;
  picks.addLine(lineEntry(80), sha256("entry 80"));
  picks.addLine({ type: "pass", n: 81 }, sha256("entry 81"));
  assert.strictEqual(picks.lines.length, before);
});

test("a restart: the record gives the lines back, the log who read what, the saved state the open sheets", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "picks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { t: Date.parse("2026-12-06T12:00:00.000Z") };
  const story = new Transcript(path.join(dir, "story.jsonl"), () => clock.t);
  const log = new Transcript(path.join(dir, "picks.jsonl"), () => clock.t);
  const fresh = () => {
    const p = new Picks({ cast: CAST, chain: CHAIN, now: () => clock.t, random: () => 0 });
    each(story.file, (e, hash) => { if (e.chain === 2) p.addLine(e, hash); });
    if (fs.existsSync(log.file)) each(log.file, (e) => p.addLogged(e));
    return p;
  };
  // The story so far: a start, an older chain's line, a passed turn, then 30 lines.
  story.add({ type: "start", chain: 2, next: 1 });
  story.add({ chain: 1, ...lineEntry(99) });
  story.add({ type: "pass", chain: 2, n: 0 });
  const first = new Picks({ cast: CAST, chain: CHAIN, now: () => clock.t, random: () => 0 });
  for (let n = 1; n <= 30; n++) {
    const whole = { chain: 2, ...lineEntry(n) };
    story.add(whole);
    first.addLine(whole, story.head);
  }
  const [a, b] = [Keypair.generate(), Keypair.generate()];
  const { sheet } = send(first, a, (l) => (l.n === 1 ? "not sure" : "not good"));
  log.add({ type: "picks", ...sheet });
  // A sheet from another chain is in the log too: it counts, but marks no line here.
  log.add({ type: "picks", ...sheet, wallet: address(b), chain: address(b), signature: "other" });
  const open = first.deal({ wallet: address(b) }, "b");
  const saved = JSON.parse(JSON.stringify(first.toJSON()));
  assert.strictEqual(saved.open.length, 1);

  clock.t += 60_000;
  const again = fresh();
  again.restore(saved);
  assert.deepStrictEqual(again.lines.map((l) => l.n), first.lines.map((l) => l.n));
  assert.deepStrictEqual(again.lines.map((l) => l.id), first.lines.map((l) => l.id));
  assert.deepStrictEqual(again.info(), { size: 10, sheets: 2, picks: 18, wallets: 2 });
  // The reader who was halfway gets the same ten lines and can send them.
  assert.deepStrictEqual(again.deal({ wallet: address(b) }, "b"), open);
  const message = again.prepare({ wallet: address(b), sheet: open.sheet, picks: open.lines.map(() => "good") });
  again.taken(again.submit({ message, signature: sign(b, message) }));
  // The first reader isn't dealt their lines again, and their signature can't be sent again.
  assert.deepStrictEqual(again.deal({ wallet: address(a) }, "a").lines.map((l) => l.n), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.throws(() => again.submit({ message: sheet.message, signature: sheet.signature }), code("again"));
  // Their sheet of the last day still counts toward the day's limit.
  assert.strictEqual(again.sent.get(address(a)).length, 1);
  // A saved sheet whose lines are gone, or that isn't what it says, is dropped.
  const none = fresh();
  none.restore({ open: [{ ...saved.open[0], lines: saved.open[0].lines.map(() => "x") }, { ...saved.open[0], id: "0".repeat(64) }, null] });
  assert.strictEqual(none.open.size, 0);
  // A new chain starts over: no lines, nothing open, the counts stay.
  again.reset(address(a));
  assert.strictEqual(again.lines.length, 0);
  assert.strictEqual(again.open.size, 0);
  assert.strictEqual(again.info().sheets, 3);
  assert.throws(() => again.deal({ wallet: address(b) }, "b"), code("none"));
});

test("each: every entry of a record with its hash, or only the newest", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "each-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "story.jsonl");
  const rec = new Transcript(file);
  for (let n = 1; n <= 3000; n++) rec.add({ type: "line", n, line: "x".repeat(600 + (n % 89)) });
  const all = [];
  each(file, (e, hash) => all.push([e.n, hash]));
  assert.strictEqual(all.length, 3000);
  assert.strictEqual(all[2999][1], rec.info().head);
  const raw = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.strictEqual(all[0][1], sha256(raw[0]));
  assert.strictEqual(JSON.parse(raw[1]).prev, all[0][1]);
  // The last 100,000 bytes: whole entries only, ending with the last one.
  const tail = [];
  each(file, (e, hash) => tail.push([e.n, hash]), 100_000);
  assert.ok(tail.length > 100 && tail.length < 160);
  assert.deepStrictEqual(tail, all.slice(-tail.length));
  // A line that isn't an entry is passed over; part of an entry at the end is left out.
  fs.appendFileSync(file, 'not json\n{"type":"line","n":3001');
  const more = [];
  each(file, (e) => more.push(e.n));
  assert.strictEqual(more.length, 3000);
});

test("a copy of the log checks out, or says what's wrong with it", (t) => {
  const { check } = require("./picks-backup.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "picks-copy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const story = new Transcript(path.join(dir, "story.jsonl"));
  const log = new Transcript(path.join(dir, "picks.jsonl"));
  const picks = new Picks({ cast: CAST, chain: CHAIN, random: () => 0 });
  story.add({ type: "start", chain: 2, next: 1 });
  for (let n = 1; n <= 30; n++) {
    const whole = { chain: 2, ...lineEntry(n) };
    story.add(whole);
    picks.addLine(whole, story.head);
  }
  const [a, b] = [Keypair.generate(), Keypair.generate()];
  log.add({ type: "picks", ...send(picks, a, (l) => (l.n % 2 ? "good" : "not good")).sheet });
  log.add({ type: "picks", ...send(picks, b, (l) => (l.n === 1 ? "not sure" : "good")).sheet });
  const c = check(log.file, story.file);
  assert.deepStrictEqual(c.problems, []);
  assert.deepStrictEqual([c.sheets, c.wallets, c.good, c.notGood, c.notSure, c.lines, c.inStory], [2, 2, 14, 5, 1, 10, 10]);
  assert.deepStrictEqual([c.bytes, c.head], [log.info().bytes, log.info().head]);
  // Without a copy of the story, or with one that stops early, the lines just aren't all found.
  assert.strictEqual(check(log.file).inStory, null);
  const short = path.join(dir, "short.jsonl");
  fs.writeFileSync(short, fs.readFileSync(story.file, "utf8").split("\n").slice(0, 6).join("\n") + "\n");
  assert.deepStrictEqual([check(log.file, short).problems, check(log.file, short).inStory], [[], 5]);

  // The last entry changed in a copy (nothing follows it, so only its own checks can tell).
  const raw = fs.readFileSync(log.file, "utf8").split("\n").filter(Boolean);
  const last = JSON.parse(raw[1]);
  const copy = path.join(dir, "copy.jsonl");
  const problems = (entry, storyFile = story.file) => {
    fs.writeFileSync(copy, `${raw[0]}\n${JSON.stringify(entry)}\n`);
    return check(copy, storyFile).problems;
  };
  assert.deepStrictEqual(problems(last), []);
  const flipped = { ...last, lines: last.lines.map((l, i) => (i === 3 ? { ...l, pick: "not good" } : l)) };
  assert.deepStrictEqual(problems(flipped), ["entry 2: the message doesn't say what the entry says"]);
  assert.deepStrictEqual(problems({ ...last, wallet: address(a) }), ["entry 2: the message doesn't say what the entry says"]);
  const moved = { ...last, lines: last.lines.map((l, i) => (i === 3 ? { ...l, entry: sha256("another line") } : l)) };
  assert.deepStrictEqual(problems(moved), ["entry 2: the lines aren't the sheet the wallet signed"]);
  assert.deepStrictEqual(problems({ ...last, signature: JSON.parse(raw[0]).signature }), [`entry 2: the signature isn't ${address(b)}'s`]);
  // An entry changed in the middle shows in the chain of entries as well.
  fs.writeFileSync(copy, `${JSON.stringify({ ...JSON.parse(raw[0]), dealt: "2020-01-01T00:00:00.000Z" })}\n${raw[1]}\n`);
  assert.deepStrictEqual(check(copy, story.file).problems, ["entry 2 doesn't follow the entry before it"]);
  // A story that holds something else under a picked line's hash.
  const other = new Transcript(path.join(dir, "other.jsonl"));
  other.add({ type: "start", chain: 2, next: 1 });
  each(story.file, (e) => { if (e.type === "line") other.add({ type: e.type, chain: e.chain, n: e.n, chapter: e.chapter, who: e.who, kind: e.kind, question: e.question, line: e.line, raw: e.raw }); });
  assert.strictEqual(check(log.file, other.file).inStory, 0);
});
