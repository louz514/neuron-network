// Readers' profiles.
//
// A reader who connects a Solana wallet on the site has a profile, named by the wallet's
// address: a display name if they choose one, one character of their own (guests.cjs), and
// what the wallet has done here: the lines its character said in the story, the questions it
// asked the cast (asks.cjs) and the lines it marked (picks.cjs).
//
// The wallet signs its profile as a message, which costs nothing and moves no funds. The same
// message says whether to send the character into the story, so making a character and
// sending it in is one signature, and so is sending it in again later. The terminal checks
// the signature here and keeps every signed profile in a log beside the story (terminal.cjs),
// each entry naming the hash of the one before. A line of that log proves on its own that the
// wallet chose it: the message, the signature and the address are all anyone needs.
//
// A display name is shown on our pages and never goes to the model. The character's name
// does, which is why it is held to the narrower rules in guests.cjs.

const crypto = require("crypto");
const { plain, blocked, walletBytes, verifySignature } = require("./asks.cjs");
const { GuestError, NAME_MIN, NAME_MAX, NAME_STEMS, TRAITS, TYPES, aboutOf } = require("./guests.cjs");

const DISPLAY_MIN = 2;
const DISPLAY_MAX = 20;
const HEADER = "Neuron Network: my profile";
const FOOTER = "Signing this costs nothing and moves no funds. Your profile and wallet address are public.";
// A display name can't pass for ours, or for one of the story's own voices.
const RESERVED = ["neuron", "official", "admin", "support", "staff", "moderator", "narrator"];

/** Something wrong with a profile, worded for the person who sent it. `code` is for the page. */
class ProfileError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = extra.status || 400;
    if (extra.retryIn) this.retryIn = extra.retryIn;
  }
}
/** Runs `fn`, turning what the character or the line turns down into a ProfileError. */
function guarded(fn) {
  try {
    return fn();
  } catch (e) {
    if (e instanceof GuestError) throw new ProfileError(e.code, e.message, { status: e.status, retryIn: e.retryIn });
    throw e;
  }
}

/** The display name as it will be shown, or null for none. Throws a ProfileError when it's
 *  too short or long, uses anything but letters, digits and single spaces, hyphens or
 *  underscores, could pass for ours, or holds a word the site won't show. */
function cleanDisplay(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const ask = `A display name is ${DISPLAY_MIN} to ${DISPLAY_MAX} letters or numbers.`;
  if (typeof raw !== "string") throw new ProfileError("display", ask);
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) return null;
  if (name.length < DISPLAY_MIN || name.length > DISPLAY_MAX) throw new ProfileError("display", ask);
  if (!/^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/.test(name)) throw new ProfileError("display", "Use letters and numbers, with single spaces, hyphens or underscores between them.");
  // Looked at with the usual stand-ins put back ("neur0n"), as words and run together.
  const low = plain(name);
  const joined = low.replace(/[ _-]/g, "");
  if (RESERVED.some((r) => joined.includes(r)) || blocked(low) || blocked(joined) || NAME_STEMS.some((s) => joined.includes(s))) throw new ProfileError("blocked", "That name can't be used here. Try another one.");
  return name;
}

// ---- the message a wallet signs --------------------------------------------------------------
// Plain text, so the wallet shows the reader exactly what they're signing. `chain` is the
// chain's genesis blockhash: a profile signed for this chain can't be replayed on another.

function buildMessage({ name, character, visit, wallet, chain, time }) {
  const named = name ? `Name: ${name}\n` : "";
  return `${HEADER}\n\n${named}Character: ${character.name}, ${aboutOf(character)}\nSend it into the story: ${visit ? "yes" : "no"}\n\nWallet: ${wallet}\nChain: ${chain}\nTime: ${time}\n\n${FOOTER}`;
}

const B58 = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const MESSAGE = new RegExp(
  `^${HEADER}\\n\\n(?:Name: ([A-Za-z0-9 _-]{${DISPLAY_MIN},${DISPLAY_MAX}})\\n)?Character: ([A-Z][a-z]{${NAME_MIN - 1},${NAME_MAX - 1}}), a (${TRAITS.join("|")}) (${TYPES.join("|")}) who loves ([a-z ]{1,24})\\nSend it into the story: (yes|no)\\n\\nWallet: (${B58})\\nChain: (${B58})\\nTime: (\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)\\n\\n${FOOTER.replace(/\./g, "\\.")}$`
);

/** The fields of a message made by `buildMessage`, or null if it isn't exactly one. */
function parseMessage(message) {
  const m = typeof message === "string" ? MESSAGE.exec(message) : null;
  if (!m) return null;
  const out = { name: m[1] || null, character: { name: m[2], trait: m[3], type: m[4], love: m[5] }, visit: m[6] === "yes", wallet: m[7], chain: m[8], time: m[9] };
  return buildMessage(out) === message ? out : null;
}

const DEFAULT_LIMITS = {
  changeEveryMs: 60_000, // a wallet's next change to its profile, when it isn't sending its character in
  clientPer10Min: 6, // signed profiles from one address on the network in ten minutes
  clientPerDay: 40, // and in a day
  freshMs: 5 * 60_000, // how old a signed message may be
  aheadMs: 60_000, // and how far ahead of our clock
  linesKept: 20, // lines from a character's visits shown on its profile
  questionsKept: 10, // a wallet's latest questions shown on its profile
};
const DAY = 24 * 3600_000;
const sameCharacter = (a, b) => Boolean(a && b && a.name === b.name && a.trait === b.trait && a.type === b.type && a.love === b.love);

class Profiles {
  /** `line`: the line of characters (a Guests). `chain`: the chain's genesis blockhash. */
  constructor({ line, chain, limits = {}, now = Date.now }) {
    this.line = line;
    this.chain = chain;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.byWallet = new Map(); // wallet -> { wallet, name, character, since, changed, visits, said, lines }
    this.names = new Map(); // a display name, lowercase -> the wallet that has it
    this.acts = new Map(); // wallet -> { asked, answered, questions, sheets, marked }
    this.seen = new Set(); // signatures taken, so one can't be sent twice
    this.byClient = new Map(); // client -> times of its signed profiles, within a day
    this.lastChange = new Map(); // wallet -> when its profile last changed
  }

  get count() {
    return this.byWallet.size;
  }

  /** What the page needs to know about profiles. */
  options() {
    return { displayMin: DISPLAY_MIN, displayMax: DISPLAY_MAX, count: this.count };
  }

  /** Everything `sheet` asks for, checked: { wallet, name, character, visit }. */
  wanted({ wallet, name, character, visit } = {}) {
    if (!walletBytes(wallet)) throw new ProfileError("wallet", "That isn't a Solana wallet address.");
    const display = cleanDisplay(name);
    if (display && (this.names.get(display.toLowerCase()) || wallet) !== wallet) throw new ProfileError("taken", `${display} is another reader's name. Pick another one.`);
    const ch = guarded(() => this.line.character(character || {}));
    return { wallet, name: display, character: ch, visit: Boolean(visit) };
  }

  /** Throws if `wallet` (sending from `client`) can't save this right now. */
  checkLimits(want, client) {
    const now = this.now();
    const have = this.byWallet.get(want.wallet);
    if (want.visit) guarded(() => this.line.checkJoin(want.wallet));
    else {
      if (have && have.name === want.name && sameCharacter(have.character, want.character)) throw new ProfileError("same", "That is your profile already.");
      const last = this.lastChange.get(want.wallet);
      if (last && now - last < this.limits.changeEveryMs) throw new ProfileError("wait", "You changed your profile a moment ago. Try again in a minute.", { status: 429, retryIn: Math.ceil((this.limits.changeEveryMs - (now - last)) / 1000) });
    }
    const mine = (this.byClient.get(client) || []).filter((t) => now - t < DAY);
    this.byClient.set(client, mine);
    if (mine.filter((t) => now - t < 600_000).length >= this.limits.clientPer10Min) throw new ProfileError("rate", "That's a lot from one place. Try again in a few minutes.", { status: 429, retryIn: 600 });
    if (mine.length >= this.limits.clientPerDay) throw new ProfileError("rate", "That's a lot from one place today. Come back tomorrow.", { status: 429 });
  }

  /** Step one: the message for the wallet to sign. Everything is checked here first, so a
   *  reader isn't asked to sign a profile that would be turned down. */
  prepare(sheet, client = "?") {
    const want = this.wanted(sheet);
    this.checkLimits(want, client);
    return buildMessage({ ...want, chain: this.chain, time: new Date(this.now()).toISOString() });
  }

  /** Step two: the signed message. Checks it all again (nothing from step one is remembered)
   *  and returns the profile as the log keeps it. It counts once `apply` is given it. */
  check({ message, signature } = {}, client = "?") {
    const m = parseMessage(message);
    if (!m) throw new ProfileError("message", "That isn't a profile this page made. Send it again.");
    if (m.chain !== this.chain) throw new ProfileError("chain", "That was signed for another chain. Send it again.");
    const want = this.wanted(m);
    if (want.name !== m.name || want.character.name !== m.character.name) throw new ProfileError("message", "That isn't a profile this page made. Send it again.");
    const now = this.now();
    const at = Date.parse(m.time);
    if (!(at >= now - this.limits.freshMs && at <= now + this.limits.aheadMs)) throw new ProfileError("stale", "That took too long to sign. Send it again.");
    if (!verifySignature(message, signature, m.wallet)) throw new ProfileError("signature", "The signature doesn't match the wallet.");
    if (this.seen.has(signature)) throw new ProfileError("again", "That was already sent.");
    this.checkLimits(want, client);
    this.byClient.get(client).push(now);
    if (this.byClient.size > 20_000) for (const [k, v] of this.byClient) if (!v.some((t) => now - t < DAY)) this.byClient.delete(k);
    const { name, trait, type, love } = want.character;
    return {
      type: "profile",
      id: crypto.createHash("sha256").update(signature).digest("base64url").slice(0, 12),
      wallet: m.wallet,
      name: want.name,
      character: { name, trait, type, love },
      visit: want.visit,
      chain: m.chain,
      message,
      signature,
    };
  }

  /** A signed profile takes effect: one `check` returned, or one read back from the log
   *  (`at`: when it was written). Returns the wallet's profile. */
  apply(entry, at = null) {
    const when = at || new Date(this.now()).toISOString();
    let p = this.byWallet.get(entry.wallet);
    if (!p) {
      p = { wallet: entry.wallet, name: null, character: null, since: when, changed: when, visits: 0, said: 0, lines: [] };
      this.byWallet.set(entry.wallet, p);
    }
    const name = entry.name || null;
    // A name another wallet took first stays theirs (the log is read back in order).
    const free = !name || (this.names.get(name.toLowerCase()) || entry.wallet) === entry.wallet;
    if (free && name !== p.name) {
      if (p.name) this.names.delete(p.name.toLowerCase());
      if (name) this.names.set(name.toLowerCase(), entry.wallet);
      p.name = name;
    }
    p.character = { ...entry.character, about: aboutOf(entry.character) };
    p.changed = when;
    this.lastChange.set(entry.wallet, Date.parse(when) || this.now());
    if (entry.signature) {
      this.seen.add(entry.signature);
      if (this.seen.size > 20_000) this.seen = new Set([...this.seen].slice(-10_000));
    }
    return p;
  }

  // ---- what a wallet has done ------------------------------------------------------------

  /** A visit of a wallet's character is over: { wallet, name, lines: [{ n, who, line }], ended }. */
  noteVisit({ wallet, name, lines = [], ended = null }) {
    const p = this.byWallet.get(wallet);
    if (!p) return;
    p.visits += 1;
    p.said += lines.filter((l) => l.who === name).length;
    for (const l of lines) p.lines.push({ n: l.n, who: l.who, line: l.line, at: ended });
    if (p.lines.length > this.limits.linesKept) p.lines = p.lines.slice(-this.limits.linesKept);
  }

  actsOf(wallet) {
    let a = this.acts.get(wallet);
    if (!a) {
      a = { asked: 0, answered: 0, questions: [], sheets: 0, marked: 0 };
      this.acts.set(wallet, a);
    }
    return a;
  }

  /** An entry of the questions' log: a wallet asked, or its question was answered. */
  noteAsk(e) {
    if (!e || typeof e.wallet !== "string") return;
    if (e.type === "asked") {
      const a = this.actsOf(e.wallet);
      a.asked += 1;
      a.questions.push({ id: e.id, to: e.to, text: e.text, at: e.at || new Date(this.now()).toISOString() });
      if (a.questions.length > this.limits.questionsKept) a.questions.shift();
    } else if (e.type === "answered") {
      const a = this.actsOf(e.wallet);
      a.answered += 1;
      const q = a.questions.find((x) => x.id === e.id);
      if (q) Object.assign(q, { n: e.n, line: e.line });
    }
  }

  /** A sheet of picks a wallet signed: [{ pick }] ("not sure" isn't a mark). */
  notePicks(wallet, lines = []) {
    if (typeof wallet !== "string") return;
    const a = this.actsOf(wallet);
    a.sheets += 1;
    a.marked += lines.filter((l) => l && l.pick !== "not sure").length;
  }

  /** An entry of the profiles' log, read back at the start. */
  addLogged(e) {
    if (!e || typeof e.wallet !== "string") return;
    if (e.type === "profile" && e.character) this.apply(e, e.at);
    else if (e.type === "visit") this.noteVisit(e);
  }

  /** A wallet's profile as the pages show it, or null for a wallet that has done nothing here. */
  get(wallet) {
    const p = this.byWallet.get(wallet);
    const a = this.acts.get(wallet);
    if (!p && !a) return null;
    return {
      wallet,
      name: p ? p.name : null,
      since: p ? p.since : null,
      character: p ? p.character : null,
      visits: p ? p.visits : 0,
      said: p ? p.said : 0,
      lines: p ? p.lines : [],
      questions: { asked: a ? a.asked : 0, answered: a ? a.answered : 0, recent: a ? a.questions : [] },
      picks: { sheets: a ? a.sheets : 0, marked: a ? a.marked : 0 },
    };
  }
}

module.exports = { Profiles, ProfileError, DISPLAY_MIN, DISPLAY_MAX, cleanDisplay, buildMessage, parseMessage };
