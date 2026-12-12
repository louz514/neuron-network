// Readers' characters in the live story.
//
// A reader with a profile (profiles.cjs) has one character of their own: a name they type, and
// three picks from short lists (what the character is like, what it is, and one thing it
// loves). "Mia is a shy cat who loves the moon." Their wallet signs it, and they can send it
// into the story. The characters that were sent wait in a line. When one's turn comes, the
// story gives it a visit: the narrator brings it in, it says a line, and one of the friends
// welcomes it. Then the next one comes in. A character can come back later.
//
// What a reader may send is narrow on purpose. It goes into the model's prompt, onto a public
// page and onto the chain for good, and the model is small enough to repeat what it's told. So
// only the name is typed, it is letters only, and it passes the same word list a reader's
// question does (asks.cjs). The rest is picked from lists, and the thing a character loves is
// one of the topics the model is known to write about (cast.json).
//
// This file is the character and the line. Who a wallet is, and the message it signs, are in
// profiles.cjs.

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
 *  won't take. `taken`: the cast's names, lowercase. */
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

const waitWords = (secs) => {
  const mins = Math.ceil(secs / 60);
  return mins <= 1 ? "a minute" : `${mins} minutes`;
};

const DEFAULT_LIMITS = {
  againMs: 10 * 60_000, // a character can come back this long after its last visit ended
  waitingMax: 300, // characters in line, for everyone
  busyAt: 10, // with this many waiting, a visit is two turns (it comes in, it speaks), not three
  tries: 2, // turns the narrator gets to bring a character in, and the character to say its line
  doneKept: 2000, // wallets whose last visit is remembered
};

class Guests {
  /** `cast`: the story's own characters, [{ id, name }]. `loves`: the things a character may
   *  love (the topics the model knows). `onEnd(visit)`: told each visit that is over. */
  constructor({ cast, loves, limits = {}, now = Date.now, onEnd = null }) {
    this.taken = cast.map((c) => c.name.toLowerCase());
    this.loves = loves;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.onEnd = onEnd;
    this.pending = []; // the line, oldest first: { wallet, by, name, trait, type, love, about, at }
    this.visit = null; // the character in the story now: { guest, step, tries, chapter, lines }
    this.done = new Map(); // wallet -> its last visit: { wallet, name, about, lines, ended }
    this.sent = 0; // characters sent in since the start
  }

  get waiting() {
    return this.pending.length;
  }

  /** What the page builds its form from. */
  options() {
    return { nameMin: NAME_MIN, nameMax: NAME_MAX, traits: TRAITS, types: TYPES, loves: this.loves, againSecs: Math.round(this.limits.againMs / 1000) };
  }

  /** A character as the story takes it: { name, trait, type, love, about }. Throws a
   *  GuestError if the name won't do or a pick isn't from its list. */
  character({ name, trait, type, love } = {}) {
    const clean = cleanName(name, this.taken);
    if (!TRAITS.includes(trait) || !TYPES.includes(type) || !this.loves.includes(love)) throw new GuestError("sheet", "Pick one from each list.");
    return { name: clean, trait, type, love, about: aboutOf({ trait, type, love }) };
  }

  /** Seconds until `wallet`'s character can come back (0: it can now). */
  againIn(wallet) {
    const last = this.done.get(wallet);
    if (!last) return 0;
    return Math.max(0, Math.ceil((Date.parse(last.ended) + this.limits.againMs - this.now()) / 1000));
  }

  /** Throws a GuestError if `wallet`'s character can't join the line right now. */
  checkJoin(wallet) {
    if (this.pending.some((g) => g.wallet === wallet) || (this.visit && this.visit.guest.wallet === wallet)) throw new GuestError("busy", "Your character is already on its way into the story.", { status: 429 });
    const again = this.againIn(wallet);
    if (again > 0) throw new GuestError("wait", `Your character can come back in ${waitWords(again)}.`, { status: 429, retryIn: again });
    if (this.pending.length >= this.limits.waitingMax) throw new GuestError("full", "A lot of characters are waiting. Try again in a few minutes.", { status: 429, retryIn: 300 });
  }

  /** `wallet`'s character joins the line. `character` is what `character()` gave; `by` is the
   *  name on the wallet's profile, if it has one. */
  join(wallet, character, by = null) {
    this.checkJoin(wallet);
    const guest = { wallet, by, ...character, at: new Date(this.now()).toISOString() };
    this.pending.push(guest);
    this.sent += 1;
    return guest;
  }

  /** Turns a visit takes right now: three, or two while many wait. */
  get visitTurns() {
    return this.pending.length >= this.limits.busyAt ? 2 : 3;
  }

  /** How many turns of the story come before `wallet`'s character's first turn, or null if
   *  it isn't in line. */
  turnsAhead(wallet) {
    const i = this.pending.findIndex((g) => g.wallet === wallet);
    if (i < 0) return null;
    const order = ["arrives", "speaks", "answered"];
    const left = this.visit ? Math.max(1, this.visitTurns - order.indexOf(this.visit.step)) : 0;
    return left + i * this.visitTurns;
  }

  /** Where `wallet`'s character is: in line, in the story now, or neither, with its last
   *  visit and how many seconds until it can come back. */
  status(wallet) {
    const i = this.pending.findIndex((g) => g.wallet === wallet);
    if (i >= 0) return { state: "waiting", ahead: i + (this.visit ? 1 : 0), turns: this.turnsAhead(wallet) };
    if (this.visit && this.visit.guest.wallet === wallet) return { state: "now", lines: this.visit.lines };
    return { state: "idle", last: this.done.get(wallet) || null, again: this.againIn(wallet) };
  }

  // ---- the story's side -----------------------------------------------------------------

  /** The visit the story's next turn belongs to, if any: the one under way, or the next
   *  character in line coming in. `step` is "arrives" (the narrator brings it in), "speaks"
   *  (its own line) or "answered" (a friend welcomes it). `again`: a new chapter began since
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
    const ended = { wallet: v.guest.wallet, name: v.guest.name, about: v.guest.about, lines: v.lines, ended: new Date(this.now()).toISOString() };
    this.done.delete(ended.wallet);
    this.done.set(ended.wallet, ended);
    while (this.done.size > this.limits.doneKept) this.done.delete(this.done.keys().next().value);
    if (this.onEnd) this.onEnd(ended);
  }

  // ---- across a restart -----------------------------------------------------------------

  toJSON() {
    return { pending: this.pending, visit: this.visit, done: [...this.done.values()].slice(-200), sent: this.sent };
  }

  restore(saved) {
    if (!saved) return;
    const whole = (g) => g && typeof g.wallet === "string" && typeof g.name === "string";
    this.pending = (Array.isArray(saved.pending) ? saved.pending : []).filter(whole);
    // A visit the stop cut short starts over: its turn is written again from the top.
    if (saved.visit && whole(saved.visit.guest)) this.pending.unshift(saved.visit.guest);
    this.done = new Map((saved.done || []).filter((d) => d && d.wallet).map((d) => [d.wallet, d]));
    this.sent = saved.sent || 0;
  }
}

module.exports = { Guests, GuestError, cleanName, aboutOf, TRAITS, TYPES, NAME_MIN, NAME_MAX, NAME_STEMS };
