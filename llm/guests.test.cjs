// Readers' characters (guests.cjs): what a name may be, the line, and the turns of a visit.
// Run with `npm run terminal:test`.
const test = require("node:test");
const assert = require("node:assert");
const { Guests, GuestError, cleanName, aboutOf, TRAITS, TYPES } = require("./guests.cjs");
const { loadCast, guestArrives, guestSays, guestAnswered } = require("./characters.cjs");

const CAST = [{ id: "lily", name: "Lily" }, { id: "ben", name: "Ben" }, { id: "max", name: "Max" }, { id: "narrator", name: "Narrator" }];
const LOVES = Object.keys(loadCast().topics);
const sheet = (name, more = {}) => ({ name, trait: "shy", type: "cat", love: "the moon", ...more });
const make = (limits = {}, clock = { t: Date.parse("2026-12-12T00:00:00Z") }) => {
  const ended = [];
  return { clock, ended, guests: new Guests({ cast: CAST, loves: LOVES, limits, now: () => clock.t, onEnd: (v) => ended.push(v) }) };
};
/** `wallet`'s character, made from `name`, joins the line. */
const join = (guests, wallet, name, more) => guests.join(wallet, guests.character(sheet(name, more)));
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof GuestError, String(e));
    return e.code;
  }
  return null;
};

test("a name is letters only, and is written the way a name is", () => {
  assert.equal(cleanName("mia"), "Mia");
  assert.equal(cleanName("  ZOE "), "Zoe");
  assert.equal(cleanName("Cassie"), "Cassie");
  for (const bad of ["", "M", "Mia Rose", "Mia2", "Mia!", "Thisnameistoolong", "Zoë", "<b>", 7, null]) assert.equal(code(() => cleanName(bad)), "name", String(bad));
});

test("a name the story won't take is turned down", () => {
  for (const bad of ["Narrator", "Reader", "System", "You", "Hitler", "Shithead", "Bitchy", "Fuk", "Solana", "Trump", "Kill", "Nazis"]) assert.equal(code(() => cleanName(bad)), "blocked", bad);
  // The cast's names are theirs.
  const { guests } = make();
  assert.equal(code(() => guests.character(sheet("lily"))), "taken");
  assert.equal(code(() => guests.character(sheet("MAX"))), "taken");
});

test("the rest of a character comes from the lists", () => {
  const { guests } = make();
  assert.deepEqual(guests.character(sheet("mia")), { name: "Mia", trait: "shy", type: "cat", love: "the moon", about: "a shy cat who loves the moon" });
  assert.equal(aboutOf({ trait: "bold", type: "dragon", love: "rockets" }), "a bold dragon who loves rockets");
  for (const bad of [{ trait: "evil" }, { type: "wizard" }, { love: "money" }, { love: undefined }]) assert.equal(code(() => guests.character(sheet("Tom", bad))), "sheet");
  assert.equal(code(() => guests.character()), "name");
  const o = guests.options();
  assert.deepEqual([o.traits, o.types, o.loves.length, o.nameMax, o.againSecs], [TRAITS, TYPES, LOVES.length, 12, 600]);
  // Every pick reads as a sentence: "a <trait> <type>".
  for (const t of TRAITS) assert.match(t, /^[^aeiou]/);
});

test("the questions the model is asked name the character and what it is", () => {
  const g = { name: "Mia", type: "cat", love: "the moon", about: "a shy cat who loves the moon" };
  assert.equal(guestArrives(g), "A new friend comes to play: Mia, a shy cat who loves the moon. What does Mia the cat do? Describe what they do, not what they say.");
  assert.equal(guestSays(g, { name: "Lily" }), "Mia says hello to Lily. What does Mia say about the moon?");
  assert.equal(guestSays(g, { name: "Ben" }, true), "Mia, a shy cat who loves the moon, is playing with the friends. Mia says hello to Ben. What does Mia say about the moon?");
  assert.equal(guestAnswered({ name: "Ben" }, g), "What does Ben say to welcome Mia?");
});

test("a visit is three turns: it comes in, it speaks, a friend welcomes it", () => {
  const { guests, ended } = make();
  const mia = join(guests, "walletA", "Mia");
  join(guests, "walletB", "Tom", { type: "robot" });
  assert.deepEqual([mia.wallet, mia.name, mia.about, mia.by], ["walletA", "Mia", "a shy cat who loves the moon", null]);
  assert.equal(guests.waiting, 2);
  assert.deepEqual([guests.status("walletA").state, guests.status("walletA").ahead, guests.status("walletB").ahead], ["waiting", 0, 1]);
  assert.deepEqual([guests.turnsAhead("walletA"), guests.turnsAhead("walletB")], [0, 3]);

  let v = guests.turn(4);
  assert.deepEqual([v.guest.name, v.guest.wallet, v.step, v.again], ["Mia", "walletA", "arrives", false]);
  // Asked again before the turn ends (it failed and is written again): the same step.
  assert.deepEqual(guests.turn(4).step, "arrives");
  assert.equal(guests.status("walletA").state, "now");
  assert.deepEqual([guests.status("walletB").ahead, guests.turnsAhead("walletB")], [1, 3]);
  guests.wrote({ n: 10, line: "A shy cat named Mia came to the park." });

  v = guests.turn(4);
  assert.deepEqual([v.step, v.again], ["speaks", false]);
  assert.equal(guests.turnsAhead("walletB"), 2);
  guests.wrote({ n: 11, who: "Mia", line: "Hello! I love the moon." });

  v = guests.turn(4);
  assert.equal(v.step, "answered");
  assert.equal(ended.length, 0);
  guests.wrote({ n: 12, who: "Ben", line: "Me too!" });

  const lines = [{ n: 10, who: null, line: "A shy cat named Mia came to the park." }, { n: 11, who: "Mia", line: "Hello! I love the moon." }, { n: 12, who: "Ben", line: "Me too!" }];
  const done = guests.status("walletA");
  assert.deepEqual([done.state, done.last.name, done.last.lines, done.again], ["idle", "Mia", lines, 600]);
  // Whoever keeps the profiles is told the visit is over.
  assert.deepEqual(ended.map((e) => [e.wallet, e.name, e.lines.length]), [["walletA", "Mia", 3]]);
  // The next in line comes in.
  assert.deepEqual([guests.turn(4).guest.name, guests.status("walletB").state, guests.waiting], ["Tom", "now", 0]);
  // A wallet that never sent a character.
  assert.deepEqual(guests.status("walletC"), { state: "idle", last: null, again: 0 });
});

test("a wallet has one character in the line, and it can come back later", () => {
  const { guests, clock } = make();
  join(guests, "walletA", "Mia");
  assert.equal(code(() => join(guests, "walletA", "Tom")), "busy");
  guests.turn(1);
  assert.equal(code(() => guests.checkJoin("walletA")), "busy");
  guests.wrote({ n: 1, line: "Mia came along." });
  guests.turn(1);
  guests.wrote({ n: 2, who: "Mia", line: "Hi!" });
  guests.turn(1);
  guests.wrote({ n: 3, who: "Lily", line: "Welcome!" });
  // Ten minutes from the end of its visit.
  let e = null;
  try { guests.checkJoin("walletA"); } catch (x) { e = x; }
  assert.deepEqual([e.code, e.retryIn, e.message], ["wait", 600, "Your character can come back in 10 minutes."]);
  clock.t += 9 * 60_000 + 30_000;
  assert.equal(guests.againIn("walletA"), 30);
  clock.t += 30_000;
  // It may be another character by then: the wallet's one character is whatever its profile says.
  assert.equal(join(guests, "walletA", "Tom").name, "Tom");
  assert.equal(guests.sent, 2);
});

test("a turn that comes up empty is tried once more, and the story moves on", () => {
  const { guests } = make();
  join(guests, "walletA", "Mia");
  guests.turn(1);
  guests.passed();
  assert.equal(guests.turn(1).step, "arrives");
  guests.passed(); // the narrator had nothing twice: the character still gets its line
  assert.equal(guests.turn(1).step, "speaks");
  guests.passed();
  assert.equal(guests.turn(1).step, "speaks");
  guests.passed();
  // No line of its own, so nothing for a friend to answer.
  assert.equal(guests.turn(1), null);
  assert.deepEqual([guests.status("walletA").state, guests.status("walletA").last.lines], ["idle", []]);
});

test("a new chapter during a visit says who the character is again", () => {
  const { guests } = make();
  join(guests, "walletA", "Mia");
  guests.turn(7);
  guests.wrote({ n: 1, line: "Mia came along." });
  assert.equal(guests.turn(8).again, true);
});

test("while many wait, a visit is two turns, and the line has an end", () => {
  const { guests } = make({ busyAt: 2, waitingMax: 3 });
  ["Ann", "Bob", "Cat"].forEach((n, i) => join(guests, `wallet${i}`, n));
  assert.equal(guests.turnsAhead("wallet2"), 4);
  assert.equal(code(() => join(guests, "wallet3", "Dan")), "full");
  guests.turn(1);
  guests.wrote({ n: 1, line: "Ann came." });
  guests.turn(1);
  guests.wrote({ n: 2, who: "Ann", line: "Hi!" });
  // Two still wait, so nobody welcomes Ann and Bob comes in.
  assert.equal(guests.status("wallet0").state, "idle");
  assert.deepEqual([guests.turn(1).guest.name, guests.turn(1).step], ["Bob", "arrives"]);
});

test("the line and a visit under way come back after a restart", () => {
  const { guests } = make();
  join(guests, "walletA", "Mia");
  join(guests, "walletB", "Tom");
  guests.turn(1);
  guests.wrote({ n: 1, line: "Mia came along." });
  const again = make().guests;
  again.restore(JSON.parse(JSON.stringify(guests.toJSON())));
  // Mia's visit starts over, ahead of Tom.
  assert.deepEqual([again.waiting, again.status("walletA").state, again.status("walletA").ahead, again.status("walletB").ahead], [2, "waiting", 0, 1]);
  assert.deepEqual([again.turn(2).guest.name, again.turn(2).step], ["Mia", "arrives"]);
  assert.equal(again.sent, 2);
  // A line saved before characters belonged to wallets is let go.
  const old = make().guests;
  old.restore({ pending: [{ id: "abc", name: "Zed" }], visit: { guest: { id: "def", name: "Kit" } } });
  assert.equal(old.waiting, 0);
  old.restore(undefined);
});
