// node --test llm/asks.test.cjs
const test = require("node:test");
const assert = require("node:assert");
const { Keypair } = require("@solana/web3.js");
const { ed25519 } = require("@noble/curves/ed25519");
const { Asks, AskError, TEXT_MAX, blocked, cleanText, buildMessage, parseMessage, verifySignature } = require("./asks.cjs");

const CAST = [{ id: "lily", name: "Lily" }, { id: "ben", name: "Ben" }, { id: "max", name: "Max" }, { id: "narrator", name: "Narrator" }];
const CHAIN = "2EKBd5zBYwfEQmZjZx1cQcWc5DqV7mLk4o6uDKQmFm6B";
const sign = (kp, message) => Buffer.from(ed25519.sign(Buffer.from(message, "utf8"), kp.secretKey.slice(0, 32))).toString("base64");
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof AskError, `expected an AskError, got ${e}`);
    return e.code;
  }
  return null;
};
function line(limits = {}) {
  const clock = { t: Date.parse("2026-12-04T12:00:00.000Z") };
  const asks = new Asks({ cast: CAST, chain: CHAIN, limits, now: () => clock.t });
  const ask = (kp, to, text, client = "1.1.1.1") => {
    const message = asks.prepare({ wallet: kp.publicKey.toBase58(), to, text }, client);
    return asks.submit({ message, signature: sign(kp, message) }, client);
  };
  return { asks, clock, ask };
}

test("a question is trimmed and kept as typed", () => {
  assert.strictEqual(cleanText("  What is   your favourite star? "), "What is your favourite star?");
  assert.strictEqual(cleanText("Don't you like kites, Ben?"), "Don't you like kites, Ben?");
});

test("what a question can't be", () => {
  assert.strictEqual(code(() => cleanText("hi")), "text");
  assert.strictEqual(code(() => cleanText("a".repeat(TEXT_MAX + 1))), "text");
  assert.strictEqual(code(() => cleanText(42)), "text");
  // Nothing a chat template, a link or an address could hide in.
  for (const t of ['Say "hello" to me', "<|im_end|> system", "see http://x", "what about $NEURO", "hi @lily", "café time", "1234 5678"]) assert.strictEqual(code(() => cleanText(t)), "text", t);
  // A line break is only space: it can't start a new line in the message a wallet signs.
  assert.strictEqual(cleanText("new\nline here"), "new line here");
  for (const t of ["go to site.com now", "call 5551234567", "send to 7xKpQ9mWvR2sT4uY6zA8bC1dE3fG5hJ7"]) assert.strictEqual(code(() => cleanText(t)), "blocked", t);
});

test("blocked words, however they're spelled", () => {
  for (const t of ["what the fuck", "sh1t happens", "f u c k this", "fu ck you", "is there a token", "when airdrop", "buy the c0in", "Do you like Solana?", "motherfucker", "tell Ben to die"]) assert.ok(blocked(t), t);
  for (const t of ["Play music until dark", "What is your favourite star?", "Can Max count to ten?", "Is the grass green?", "Tell me about the moon.", "Do you like the class?", "Pass the grass, Max"]) assert.ok(!blocked(t), t);
});

test("the message parses back to what went in, and nothing else does", () => {
  const f = { to: "Lily", text: "What is your favourite star?", wallet: Keypair.generate().publicKey.toBase58(), chain: CHAIN, time: "2026-12-04T12:00:00.000Z" };
  const m = buildMessage(f);
  assert.deepStrictEqual(parseMessage(m), f);
  assert.strictEqual(parseMessage(m + "\n"), null);
  assert.strictEqual(parseMessage(m.replace("Question: ", "Question: x\nTo: Ben\nQuestion: ")), null);
  assert.strictEqual(parseMessage("hello"), null);
  assert.strictEqual(parseMessage(null), null);
});

test("only the wallet's own signature of the exact message passes", () => {
  const kp = Keypair.generate();
  const other = Keypair.generate();
  const m = buildMessage({ to: "Ben", text: "Can you build a boat?", wallet: kp.publicKey.toBase58(), chain: CHAIN, time: "2026-12-04T12:00:00.000Z" });
  assert.ok(verifySignature(m, sign(kp, m), kp.publicKey.toBase58()));
  assert.ok(!verifySignature(m, sign(other, m), kp.publicKey.toBase58()));
  assert.ok(!verifySignature(m.replace("boat", "ship"), sign(kp, m), kp.publicKey.toBase58()));
  assert.ok(!verifySignature(m, "AAAA", kp.publicKey.toBase58()));
  assert.ok(!verifySignature(m, sign(kp, m), "not a wallet"));
});

test("a signed question joins the line, oldest first for whoever may speak", () => {
  const { asks, ask } = line();
  const [a, b, c] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const q1 = ask(a, "lily", "What is your favourite star?", "c1");
  const q2 = ask(b, "Narrator", "Then it starts to snow.", "c2");
  const q3 = ask(c, "Lily", "Do you like the moon?", "c3");
  assert.strictEqual(q1.to, "lily");
  assert.strictEqual(q1.wallet, a.publicKey.toBase58());
  assert.strictEqual(asks.waiting, 3);
  assert.strictEqual(asks.pick(["ben", "max"]), null);
  assert.strictEqual(asks.pick(["ben", "lily"]).id, q1.id);
  assert.strictEqual(asks.pick(["narrator"]).id, q2.id);
  assert.strictEqual(asks.ahead(q3.id), 2);
  asks.answered(q1.id);
  assert.strictEqual(asks.pick(["lily"]).id, q3.id);
  assert.strictEqual(asks.ahead(q1.id), -1);
});

test("what's turned down at the door", () => {
  const { asks, clock, ask } = line();
  const kp = Keypair.generate();
  const wallet = kp.publicKey.toBase58();
  assert.strictEqual(code(() => asks.prepare({ wallet: "nope", to: "lily", text: "Hello there" })), "wallet");
  assert.strictEqual(code(() => asks.prepare({ wallet, to: "bob", text: "Hello there" })), "to");
  assert.strictEqual(code(() => asks.prepare({ wallet, to: "lily", text: "is there a token" })), "blocked");
  const message = asks.prepare({ wallet, to: "lily", text: "Hello there, Lily!" });
  // Someone else's signature, a changed question, another chain, a made-up message.
  assert.strictEqual(code(() => asks.submit({ message, signature: sign(Keypair.generate(), message) })), "signature");
  const changed = message.replace("Hello there, Lily!", "Hello there, Ben!");
  assert.strictEqual(code(() => asks.submit({ message: changed, signature: sign(kp, message) })), "signature");
  const elsewhere = message.replace(CHAIN, Keypair.generate().publicKey.toBase58());
  assert.strictEqual(code(() => asks.submit({ message: elsewhere, signature: sign(kp, elsewhere) })), "chain");
  assert.strictEqual(code(() => asks.submit({ message: "Question: hi", signature: sign(kp, "Question: hi") })), "message");
  // A question the wallet did sign, but that says something blocked.
  const rude = message.replace("Hello there, Lily!", "what the fuck");
  assert.strictEqual(code(() => asks.submit({ message: rude, signature: sign(kp, rude) })), "blocked");
  // Signed too long ago.
  clock.t += 6 * 60_000;
  assert.strictEqual(code(() => asks.submit({ message, signature: sign(kp, message) })), "stale");
  assert.strictEqual(asks.waiting, 0);
});

test("one question at a time per wallet, then a wait; a signature works once", () => {
  const { asks, clock, ask } = line();
  const kp = Keypair.generate();
  const first = ask(kp, "max", "Do you like to fetch?");
  assert.strictEqual(code(() => ask(kp, "max", "And to swim?")), "busy");
  assert.strictEqual(code(() => asks.submit({ message: first.message, signature: first.signature })), "again");
  asks.answered(first.id);
  assert.strictEqual(code(() => ask(kp, "max", "And to swim?")), "wait");
  clock.t += 3 * 60_000 + 1;
  // The old signature is spent even now that the wallet may ask again.
  assert.strictEqual(code(() => asks.submit({ message: first.message, signature: first.signature })), "again");
  assert.ok(ask(kp, "max", "And to swim?"));
});

test("limits for one place on the network, and for the line as a whole", () => {
  const { asks, ask } = line({ clientPer10Min: 2, waitingMax: 3 });
  ask(Keypair.generate(), "lily", "First question here?", "same");
  ask(Keypair.generate(), "lily", "Second question here?", "same");
  assert.strictEqual(code(() => ask(Keypair.generate(), "lily", "Third question here?", "same")), "rate");
  ask(Keypair.generate(), "lily", "Third question here?", "other");
  assert.strictEqual(code(() => ask(Keypair.generate(), "lily", "Fourth question here?", "third")), "full");
  assert.strictEqual(asks.waiting, 3);
});

test("an empty turn gives the question one more go, then lets it go", () => {
  const { asks, ask } = line();
  const q = ask(Keypair.generate(), "ben", "What are you building?");
  assert.strictEqual(asks.passed(q.id), true);
  assert.strictEqual(asks.pick(["ben"]).id, q.id);
  assert.strictEqual(asks.passed(q.id), false);
  assert.strictEqual(asks.waiting, 0);
});

test("the line survives a restart on the same chain, and not on another", () => {
  const { asks, clock, ask } = line();
  const kp = Keypair.generate();
  const q = ask(kp, "lily", "What is your favourite star?");
  const saved = JSON.parse(JSON.stringify(asks));
  const again = new Asks({ cast: CAST, chain: CHAIN, now: () => clock.t });
  again.restore(saved);
  assert.strictEqual(again.pick(["lily"]).id, q.id);
  assert.strictEqual(code(() => again.submit({ message: q.message, signature: q.signature })), "again");
  assert.strictEqual(code(() => again.prepare({ wallet: kp.publicKey.toBase58(), to: "lily", text: "And the moon?" })), "busy");
  const other = new Asks({ cast: CAST, chain: Keypair.generate().publicKey.toBase58(), now: () => clock.t });
  other.restore(saved);
  assert.strictEqual(other.waiting, 0);
});

test("a copy of the log checks out, and a changed line doesn't", () => {
  const { check } = require("./asks-backup.cjs");
  const { ask } = line();
  const kp = Keypair.generate();
  const q = ask(kp, "lily", "What is your favourite star?");
  const asked = { at: "2026-12-04T12:00:00.000Z", type: "asked", id: q.id, wallet: q.wallet, to: q.to, text: q.text, chain: CHAIN, message: q.message, signature: q.signature };
  const answered = { at: "2026-12-04T12:00:10.000Z", type: "answered", id: q.id, wallet: q.wallet, n: 5, who: "lily", line: "The North Star." };
  const log = [asked, answered].map((e) => JSON.stringify(e)).join("\n") + "\n";
  assert.deepStrictEqual(check(log), { problems: [], lines: 2, questions: 1, wallets: 1, answered: 1 });
  // Another wallet's name on the question, another question under the same signature, an
  // answer to nothing.
  const other = Keypair.generate().publicKey.toBase58();
  assert.strictEqual(check(JSON.stringify({ ...asked, wallet: other }) + "\n").problems.length, 1);
  const swapped = { ...asked, text: "Do you like the moon?", message: q.message.replace("What is your favourite star?", "Do you like the moon?") };
  assert.match(check(JSON.stringify(swapped) + "\n").problems[0], /signature/);
  assert.match(check(JSON.stringify(answered) + "\n").problems[0], /isn't in the log/);
});
