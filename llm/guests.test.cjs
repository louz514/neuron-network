// Readers' characters (guests.cjs): what a name may be, the line, and the turns of a visit.
// Run with `npm run terminal:test`.
const test = require("node:test");
const assert = require("node:assert");
const { Guests, GuestError, cleanName, aboutOf, TRAITS, TYPES } = require("./guests.cjs");
const { loadCast, guestArrives, guestSays, guestAnswered } = require("./characters.cjs");

const CAST = [{ id: "lily", name: "Lily" }, { id: "ben", name: "Ben" }, { id: "max", name: "Max" }, { id: "narrator", name: "Narrator" }];
const LOVES = Object.keys(loadCast().topics);
const sheet = (name, more = {}) => ({ name, trait: "shy", type: "cat", love: "the moon", ...more });
const make = (limits = {}, clock = { t: Date.parse("2026-12-12T00:00:00Z") }) => ({ clock, guests: new Guests({ cast: CAST, loves: LOVES, limits, now: () => clock.t }) });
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
  assert.equal(code(() => guests.add(sheet("lily"))), "taken");
  assert.equal(code(() => guests.add(sheet("MAX"))), "taken");
});

test("the rest of a character comes from the lists", () => {
  const { guests } = make();
  const g = guests.add(sheet("mia"));
  assert.equal(g.name, "Mia");
  assert.equal(g.about, "a shy cat who loves the moon");
  assert.equal(aboutOf({ trait: "bold", type: "dragon", love: "rockets" }), "a bold dragon who loves rockets");
  assert.match(g.id, /^[A-Za-z0-9_-]{12}$/);
  for (const bad of [{ trait: "evil" }, { type: "wizard" }, { love: "money" }, { love: undefined }]) assert.equal(code(() => guests.add(sheet("Tom", bad))), "sheet");
  assert.equal(code(() => guests.add()), "name");
  const o = guests.options();
  assert.deepEqual([o.traits, o.types, o.loves.length, o.nameMax], [TRAITS, TYPES, LOVES.length, 12]);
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

test("a visit is three turns: it comes in, it speaks, a friend answers", () => {
  const { guests } = make();
  const mia = guests.add(sheet("Mia"));
  const tom = guests.add(sheet("Tom", { type: "robot" }));
  assert.equal(guests.waiting, 2);
  assert.deepEqual([guests.status(mia.id).state, guests.status(mia.id).ahead, guests.status(tom.id).ahead], ["waiting", 0, 1]);
  assert.deepEqual([guests.turnsAhead(mia.id), guests.turnsAhead(tom.id)], [0, 3]);

  let v = guests.turn(4);
  assert.deepEqual([v.guest.name, v.step, v.again], ["Mia", "arrives", false]);
  // Asked again before the turn ends (it failed and is written again): the same step.
  assert.deepEqual(guests.turn(4).step, "arrives");
  assert.equal(guests.status(mia.id).state, "now");
  assert.deepEqual([guests.status(tom.id).ahead, guests.turnsAhead(tom.id)], [1, 3]);
  guests.wrote({ n: 10, line: "A shy cat named Mia came to the park." });

  v = guests.turn(4);
  assert.deepEqual([v.step, v.again], ["speaks", false]);
  assert.equal(guests.turnsAhead(tom.id), 2);
  guests.wrote({ n: 11, who: "Mia", line: "Hello! I love the moon." });

  v = guests.turn(4);
  assert.equal(v.step, "answered");
  guests.wrote({ n: 12, who: "Ben", line: "Me too!" });

  const done = guests.status(mia.id);
  assert.equal(done.state, "done");
  assert.deepEqual(done.lines, [{ n: 10, who: null, line: "A shy cat named Mia came to the park." }, { n: 11, who: "Mia", line: "Hello! I love the moon." }, { n: 12, who: "Ben", line: "Me too!" }]);
  // The next in line comes in.
  assert.deepEqual([guests.turn(4).guest.name, guests.status(tom.id).state, guests.waiting], ["Tom", "now", 0]);
  assert.equal(guests.status("nobodynobody"), null);
});

test("a turn that comes up empty is tried once more, and the story moves on", () => {
  const { guests } = make();
  const mia = guests.add(sheet("Mia"));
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
  assert.deepEqual([guests.status(mia.id).state, guests.status(mia.id).lines], ["done", []]);
});

test("a new chapter during a visit says who the character is again", () => {
  const { guests } = make();
  guests.add(sheet("Mia"));
  guests.turn(7);
  guests.wrote({ n: 1, line: "Mia came along." });
  assert.equal(guests.turn(8).again, true);
});

test("while many wait, a visit is two turns", () => {
  const { guests } = make({ busyAt: 2, clientPer10Min: 10 });
  const [a, , c] = ["Ann", "Bob", "Cat"].map((n) => guests.add(sheet(n)));
  assert.equal(guests.turnsAhead(c.id), 4);
  guests.turn(1);
  guests.wrote({ n: 1, line: "Ann came." });
  guests.turn(1);
  guests.wrote({ n: 2, who: "Ann", line: "Hi!" });
  // Two still wait, so nobody answers Ann and Bob comes in.
  assert.equal(guests.status(a.id).state, "done");
  assert.deepEqual([guests.turn(1).guest.name, guests.turn(1).step], ["Bob", "arrives"]);
});

test("one place can't fill the line, and the line has an end", () => {
  const { guests, clock } = make({ clientPer10Min: 2, clientPerDay: 3, waitingMax: 4 });
  guests.add(sheet("Ann"), "1.1.1.1");
  guests.add(sheet("Bob"), "1.1.1.1");
  assert.equal(code(() => guests.add(sheet("Cat"), "1.1.1.1")), "rate");
  guests.add(sheet("Cat"), "2.2.2.2");
  clock.t += 11 * 60_000;
  guests.add(sheet("Dan"), "1.1.1.1");
  clock.t += 11 * 60_000;
  // Three in a day from one place.
  assert.equal(code(() => guests.add(sheet("Eve"), "1.1.1.1")), "rate");
  assert.equal(code(() => guests.add(sheet("Eve"), "3.3.3.3")), "full");
  // A name that is turned down doesn't count against anyone.
  assert.equal(code(() => guests.add(sheet("Reader"), "4.4.4.4")), "blocked");
});

test("the line and a visit under way come back after a restart", () => {
  const { guests } = make();
  const mia = guests.add(sheet("Mia"));
  const tom = guests.add(sheet("Tom"));
  guests.turn(1);
  guests.wrote({ n: 1, line: "Mia came along." });
  const again = make().guests;
  again.restore(JSON.parse(JSON.stringify(guests.toJSON())));
  // Mia's visit starts over, ahead of Tom.
  assert.deepEqual([again.waiting, again.status(mia.id).state, again.status(mia.id).ahead, again.status(tom.id).ahead], [2, "waiting", 0, 1]);
  assert.deepEqual([again.turn(2).guest.name, again.turn(2).step], ["Mia", "arrives"]);
  again.restore(undefined);
  assert.equal(again.added, 2);
});
