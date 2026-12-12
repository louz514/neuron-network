// Characters from readers of the live story.
//
// Anyone on the terminal page can put a character of their own into the story, with no wallet
// and nothing to sign: a name they type, and three picks from short lists (what the character
// is like, what it is, and one thing it loves). "Mia is a shy cat who loves the moon." The
// characters wait in a line. When one's turn comes, the story gives it a visit: the narrator
// brings it in, it says a line, and one of the friends answers. Then the next one comes in.
//
// What a reader may send is narrow on purpose. It goes into the model's prompt, onto a public
// page and onto the chain for good, and the model is small enough to repeat what it's told. So
// only the name is typed, it is letters only, and it passes the same word list a reader's
// question does (asks.cjs). The rest is picked from lists, and the thing a character loves is
// one of the topics the model is known to write about (cast.json).
//
// Nobody is asked who they are, so the limits go by where a request comes from.

const crypto = require("crypto");
const { blocked } = require("./asks.cjs");

const NAME_MIN = 2;
const NAME_MAX = 12;
const TRAITS = ["kind", "shy", "clever", "silly", "sleepy", "bold", "happy"];
const TYPES = ["girl", "boy", "dog", "cat", "robot", "dragon", "bear"];
// Not names: the story's own words for who speaks, and words a sentence would trip on.
const RESERVED = new Set("narrator story reader readers guest guests friend friends system user assistant you he she it they we the and me my nobody everyone".split(" "));
// Found anywhere inside a name. A name is one word, so the worst words are looked for inside
// it; the milder ones in asks.cjs only count as the whole name ("Cassie" and "Essex" are names).
const NAME_STEMS = ["hitler", "nazi", "porn", "bitch", "whore", "shit", "penis", "vagina"];

/** Something wrong with a character, worded for the person who made it. `code` is for the page. */
class GuestError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = extra.status || 400;
    if (extra.retryIn) this.retryIn = extra.retryIn;
  }
}

/** The name as the story will write it ("mia" and "MIA" are "Mia"). Throws a GuestError when
 *  it isn't letters only, is too short or long, is taken by the cast, or is a word the story
 *  won't take. `taken`: names already in the story, lowercase. */
function cleanName(raw, taken = []) {
  const ask = `Give your character a name of ${NAME_MIN} to ${NAME_MAX} letters.`;
  if (typeof raw !== "string") throw new GuestError("name", ask);
  const name = raw.trim();
  if (name.length < NAME_MIN || name.length > NAME_MAX) throw new GuestError("name", ask);
  if (!/^[A-Za-z]+$/.test(name)) throw new GuestError("name", "A name is letters only, with no spaces.");
  const low = name.toLowerCase();
  if (taken.includes(low)) throw new GuestError("taken", `${name[0].toUpperCase()}${low.slice(1)} is already in the story. Pick another name.`);
  if (RESERVED.has(low) || blocked(low) || NAME_STEMS.some((s) => low.includes(s))) throw new GuestError("blocked", "That name can't go into the story. Try another one.");
  return low[0].toUpperCase() + low.slice(1);
}

/** "a shy cat who loves the moon" */
const aboutOf = ({ trait, type, love }) => `a ${trait} ${type} who loves ${love}`;

const DEFAULT_LIMITS = {
  clientPer10Min: 3, // characters one address on the network may add in ten minutes
  clientPerDay: 20, // and in a day
  waitingMax: 300, // characters in line, for everyone
  busyAt: 10, // with this many waiting, a visit is two turns (it comes in, it speaks), not three
  tries: 2, // turns the narrator gets to bring a character in, and the character to say its line
  doneKept: 300, // visits that are over and still remembered, for a reader who comes back
};
const DAY = 24 * 3600_000;

class Guests {
  /** `cast`: the story's own characters, [{ id, name }]. `loves`: the things a character may
   *  love (the topics the model knows). */
  constructor({ cast, loves, limits = {}, now = Date.now }) {
    this.taken = cast.map((c) => c.name.toLowerCase());
    this.loves = loves;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.pending = []; // the line, oldest first
    this.visit = null; // the character in the story now: { guest, step, tries, chapter, lines }
    this.done = new Map(); // id -> a visit that is over: { ...guest, lines, ended }
    this.byClient = new Map(); // client -> times it added a character, within a day
    this.added = 0; // characters taken since the start
  }

  get waiting() {
    return this.pending.length;
  }

  /** What the page builds its form from. */
  options() {
    return { nameMin: NAME_MIN, nameMax: NAME_MAX, traits: TRAITS, types: TYPES, loves: this.loves };
  }

  /** A reader's character joins the line. Throws a GuestError if it can't. */
  add({ name, trait, type, love } = {}, client = "?") {
    const clean = cleanName(name, this.taken);
    if (!TRAITS.includes(trait) || !TYPES.includes(type) || !this.loves.includes(love)) throw new GuestError("sheet", "Pick one from each list.");
    const now = this.now();
    const mine = (this.byClient.get(client) || []).filter((t) => now - t < DAY);
    if (mine.filter((t) => now - t < 600_000).length >= this.limits.clientPer10Min) throw new GuestError("rate", "That's a lot of characters from one place. Try again in a few minutes.", { status: 429, retryIn: 600 });
    if (mine.length >= this.limits.clientPerDay) throw new GuestError("rate", "That's a lot of characters from one place today. Come back tomorrow.", { status: 429 });
    if (this.pending.length >= this.limits.waitingMax) throw new GuestError("full", "A lot of characters are waiting. Try again in a few minutes.", { status: 429, retryIn: 300 });
    const guest = { id: crypto.randomBytes(9).toString("base64url"), name: clean, trait, type, love, about: aboutOf({ trait, type, love }), at: new Date(now).toISOString() };
    this.byClient.set(client, [...mine, now]);
    if (this.byClient.size > 20_000) for (const [k, v] of this.byClient) if (!v.some((t) => now - t < DAY)) this.byClient.delete(k);
    this.pending.push(guest);
    this.added += 1;
    return guest;
  }

  /** Turns a visit takes right now: three, or two while many wait. */
  get visitTurns() {
    return this.pending.length >= this.limits.busyAt ? 2 : 3;
  }

  /** How many turns of the story come before `id`'s own first turn, or null if it isn't in line. */
  turnsAhead(id) {
    const i = this.pending.findIndex((g) => g.id === id);
    if (i < 0) return null;
    const order = ["arrives", "speaks", "answered"];
    const left = this.visit ? Math.max(1, this.visitTurns - order.indexOf(this.visit.step)) : 0;
    return left + i * this.visitTurns;
  }

  /** Where a character is: in line, in the story now, or done, with the lines of its visit.
   *  Null for one this doesn't know (it was never here, or it was long ago). */
  status(id) {
    const i = this.pending.findIndex((g) => g.id === id);
    if (i >= 0) return { state: "waiting", ahead: i + (this.visit ? 1 : 0), turns: this.turnsAhead(id), name: this.pending[i].name, about: this.pending[i].about };
    if (this.visit && this.visit.guest.id === id) return { state: "now", name: this.visit.guest.name, about: this.visit.guest.about, lines: this.visit.lines };
    const d = this.done.get(id);
    return d ? { state: "done", name: d.name, about: d.about, lines: d.lines } : null;
  }

  // ---- the story's side -----------------------------------------------------------------

  /** The visit the story's next turn belongs to, if any: the one under way, or the next
   *  character in line coming in. `step` is "arrives" (the narrator brings it in), "speaks"
   *  (its own line) or "answered" (a friend answers it). `again`: a new chapter began since
   *  it came in, so the story no longer holds who it is. Asking twice gives the same answer:
   *  a visit moves on only when `wrote` or `passed` says its turn is over. */
  turn(chapter) {
    if (!this.visit) {
      const guest = this.pending.shift();
      if (!guest) return null;
      this.visit = { guest, step: "arrives", tries: 0, chapter, lines: [] };
    }
    const v = this.visit;
    return { guest: v.guest, step: v.step, again: v.step !== "arrives" && v.chapter !== chapter };
  }

  /** The visit's turn ended with a line (`who`: the speaker's name, or null for the narrator). */
  wrote({ n, who = null, line }) {
    if (!this.visit) return;
    this.visit.lines.push({ n, who, line });
    this.advance();
  }

  /** The visit's turn ended without a line. Coming in and the character's own line are each
   *  tried once more; then the story moves on. */
  passed() {
    if (!this.visit) return;
    const v = this.visit;
    if (v.step !== "answered" && ++v.tries < this.limits.tries) return;
    this.advance();
  }

  advance() {
    const v = this.visit;
    v.tries = 0;
    if (v.step === "arrives") v.step = "speaks";
    else if (v.step === "speaks" && this.pending.length < this.limits.busyAt && v.lines.some((l) => l.who === v.guest.name)) v.step = "answered";
    else this.end();
  }

  end() {
    const v = this.visit;
    this.visit = null;
    this.done.set(v.guest.id, { ...v.guest, lines: v.lines, ended: new Date(this.now()).toISOString() });
    while (this.done.size > this.limits.doneKept) this.done.delete(this.done.keys().next().value);
  }

  // ---- across a restart -----------------------------------------------------------------

  toJSON() {
    return { pending: this.pending, visit: this.visit, done: [...this.done.values()].slice(-100), added: this.added };
  }

  restore(saved) {
    if (!saved) return;
    this.pending = Array.isArray(saved.pending) ? saved.pending : [];
    // A visit the stop cut short starts over: its turn is written again from the top.
    if (saved.visit && saved.visit.guest) this.pending.unshift(saved.visit.guest);
    this.done = new Map((saved.done || []).map((d) => [d.id, d]));
    this.added = saved.added || 0;
  }
}

module.exports = { Guests, GuestError, cleanName, aboutOf, TRAITS, TYPES, NAME_MIN, NAME_MAX };
