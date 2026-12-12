// Readers' picks on the story's lines.
//
// The model writes every line of the live story, and the record of the story keeps each one
// (transcript.cjs). Here a reader is dealt ten of those lines, marks each one "good",
// "not good" or "not sure", and signs all ten picks at once with a Solana wallet. Signing a
// message costs nothing and moves no funds. The terminal checks the signature and adds the
// signed picks to a log beside the story (terminal.cjs), which anyone can read.
//
// The reader doesn't choose the lines. The terminal deals them: lines other readers have
// already begun on come first, so that each line is read by several people, and the rest are
// drawn from the newest part of the story. A wallet is never dealt a line twice.
//
// A line of the log proves by itself that the wallet made those picks: the message, the
// signature and the address are all anyone needs to check it. The message names its ten lines
// by turn number and by one `Sheet` value, the sha256 of the ten lines' own hashes in the
// record, so the picks can't be moved onto other lines.
//
// Like a reader's question, the chain doesn't check the wallet's signature itself yet.

const crypto = require("crypto");
const { walletBytes, verifySignature } = require("./asks.cjs");

const SHEET = 10;
const PICKS = ["good", "not good", "not sure"];
const HEADER = "Neuron Network: my picks on the live story";
const FOOTER = "Signing this costs nothing and moves no funds. Your picks and wallet address are public.";

/** Something wrong with a reader's picks, worded for the reader. `code` is for the page. */
class PickError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = extra.status || 400;
    if (extra.retryIn) this.retryIn = extra.retryIn;
  }
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
/** What a sheet is called: the sha256 of its lines' hashes in the record, in the order dealt. */
const sheetId = (entryHashes) => sha256(entryHashes.join("\n"));

// ---- the message a wallet signs --------------------------------------------------------------
// Plain text, so the wallet shows the reader exactly what they're signing: each line by its
// turn number with the pick beside it. `chain` is the chain's genesis blockhash.

function buildMessage({ picks, sheet, wallet, chain, time }) {
  const lines = picks.map((p) => `Line ${p.n}: ${p.pick}`).join("\n");
  return `${HEADER}\n\n${lines}\nSheet: ${sheet}\n\nWallet: ${wallet}\nChain: ${chain}\nTime: ${time}\n\n${FOOTER}`;
}

const MESSAGE = new RegExp(
  `^${HEADER}\\n\\n((?:Line \\d{1,12}: (?:${PICKS.join("|")})\\n){${SHEET}})Sheet: ([0-9a-f]{64})\\n\\nWallet: ([1-9A-HJ-NP-Za-km-z]{32,44})\\nChain: ([1-9A-HJ-NP-Za-km-z]{32,44})\\nTime: (\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)\\n\\n${FOOTER.replace(/\./g, "\\.")}$`
);

/** The fields of a message made by `buildMessage`, or null if it isn't exactly one. */
function parseMessage(message) {
  const m = typeof message === "string" ? MESSAGE.exec(message) : null;
  if (!m) return null;
  const picks = m[1]
    .trimEnd()
    .split("\n")
    .map((l) => /^Line (\d+): (.+)$/.exec(l))
    .map((x) => ({ n: Number(x[1]), pick: x[2] }));
  const out = { picks, sheet: m[2], wallet: m[3], chain: m[4], time: m[5] };
  // Only the one way of writing it ("Line 7", never "Line 007").
  return buildMessage(out) === message ? out : null;
}

// ---- dealing lines and taking picks ----------------------------------------------------------
const DEFAULT_LIMITS = {
  perLine: 3, // readers who mark a line good or not good before it stops being dealt
  window: 3000, // lines that can be dealt: the newest of the record (about nine hours of story)
  context: 4, // lines of the same chapter shown before each one
  sheetMs: 30 * 60_000, // how long a reader has to send a sheet they were dealt
  margin: 300, // lines the story may write in that time: the oldest that many aren't dealt
  walletPerDay: 20, // sheets a wallet may send in 24 hours
  clientPer10Min: 12, // new sheets dealt to one address on the network (many phones can share one)
  openMax: 500, // sheets dealt and not yet sent, for everyone together
  freshMs: 5 * 60_000, // how old a signed message may be
  aheadMs: 60_000, // and how far ahead of our clock
};

const DAY = 24 * 3600_000;
/** A line without its quote marks and closing punctuation: the model's exact words are shown
 *  beside a line only when they say more than the line does. */
const bare = (s) => String(s || "").replace(/["“”]/g, "").trim().replace(/[.,;:!?]+$/, "");

class Picks {
  /** `cast`: who writes lines, [{ id, name }]. `chain`: the chain's genesis blockhash. */
  constructor({ cast, chain, limits = {}, now = Date.now, random = Math.random }) {
    this.cast = cast;
    this.chain = chain;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.random = random;
    this.lines = []; // the lines that can be dealt, oldest first
    this.first = 0; // how many lines have left the front of `lines`
    this.byId = new Map(); // a line's hash in the record -> the line
    this.open = new Map(); // wallet -> the sheet it was dealt and hasn't sent
    this.sent = new Map(); // wallet -> when it sent its recent sheets
    this.byClient = new Map(); // client -> when it was dealt its recent sheets
    this.seen = new Set(); // signatures taken, so one can't be sent twice
    this.wallets = new Set(); // every wallet that has sent picks
    this.totals = { sheets: 0, picks: 0 };
  }

  nameOf(id) {
    const c = this.cast.find((x) => x.id === id);
    return c ? c.name : id;
  }

  /** A line the story just wrote: `entry` as the record holds it, `id` its hash there. */
  addLine(entry, id) {
    if (!entry || entry.type !== "line" || !id || this.byId.has(id)) return;
    const line = { id, seq: this.first + this.lines.length, n: entry.n, chapter: entry.chapter, who: entry.who, name: entry.name, kind: entry.kind, question: entry.question, line: entry.line, raw: entry.raw, by: new Map() };
    this.lines.push(line);
    this.byId.set(id, line);
    while (this.lines.length > this.limits.window) {
      this.byId.delete(this.lines.shift().id);
      this.first += 1;
    }
  }

  /** Picks already in the log (when the terminal starts): `entry` as the log holds it. */
  addLogged(entry) {
    if (!entry || entry.type !== "picks" || !Array.isArray(entry.lines)) return;
    this.totals.sheets += 1;
    this.wallets.add(entry.wallet);
    this.seen.add(entry.signature);
    const at = Date.parse(entry.at);
    if (this.now() - at < DAY) this.sent.set(entry.wallet, [...(this.sent.get(entry.wallet) || []), at]);
    for (const l of entry.lines) {
      if (l.pick !== "not sure") this.totals.picks += 1;
      const line = entry.chain === this.chain ? this.byId.get(l.entry) : null;
      if (line) line.by.set(entry.wallet, l.pick);
    }
  }

  /** A new chain: its lines are new, and nothing dealt on the old one can be sent. */
  reset(chain) {
    this.chain = chain;
    this.first += this.lines.length;
    this.lines = [];
    this.byId.clear();
    this.open.clear();
  }

  /** How many readers have marked `line` good or not good. */
  marked(line) {
    let k = 0;
    for (const p of line.by.values()) if (p !== "not sure") k += 1;
    return k;
  }

  /** The sheet `wallet` was dealt and can still send, or null. */
  sheetOf(wallet) {
    const s = this.open.get(wallet);
    if (!s) return null;
    if (this.now() - s.dealt < this.limits.sheetMs && s.lines.every((id) => this.byId.has(id))) return s;
    this.open.delete(wallet);
    return null;
  }

  /** A sheet as the page shows it: each line with the lines of its chapter that came before. */
  view(sheet) {
    return {
      sheet: sheet.id,
      expires: new Date(sheet.dealt + this.limits.sheetMs).toISOString(),
      lines: sheet.lines.map((id) => {
        const l = this.byId.get(id);
        const before = [];
        for (let i = l.seq - this.first - 1; i >= 0 && before.length < this.limits.context; i--) {
          const b = this.lines[i];
          if (b.chapter !== l.chapter) break;
          before.unshift({ who: b.who, name: b.name || this.nameOf(b.who), kind: b.kind, line: b.line });
        }
        return { n: l.n, chapter: l.chapter, who: l.who, name: l.name || this.nameOf(l.who), kind: l.kind, question: l.question, line: l.line, exact: bare(l.raw) !== bare(l.line) ? l.raw : undefined, before };
      }),
    };
  }

  /** Step one: ten lines for `wallet` to read. Asking again before they're sent (a page
   *  reloaded, say) gives the same ten. */
  deal({ wallet }, client = "?") {
    if (!walletBytes(wallet)) throw new PickError("wallet", "That isn't a Solana wallet address.");
    const mine = this.sheetOf(wallet);
    if (mine) return this.view(mine);
    const now = this.now();
    const sent = (this.sent.get(wallet) || []).filter((t) => now - t < DAY);
    this.sent.set(wallet, sent);
    if (sent.length >= this.limits.walletPerDay) {
      const retryIn = Math.ceil((DAY - (now - sent[0])) / 1000);
      const hours = Math.ceil(retryIn / 3600);
      throw new PickError("day", `You've read a lot of lines today. You can read more in ${hours === 1 ? "an hour" : `${hours} hours`}.`, { status: 429, retryIn });
    }
    const dealt = (this.byClient.get(client) || []).filter((t) => now - t < 600_000);
    this.byClient.set(client, dealt);
    if (dealt.length >= this.limits.clientPer10Min) throw new PickError("rate", "That's a lot of new lines from one place. Try again in a few minutes.", { status: 429 });
    for (const [w, s] of this.open) if (now - s.dealt >= this.limits.sheetMs) this.open.delete(w);
    if (this.open.size >= this.limits.openMax) throw new PickError("full", "A lot of people are reading lines right now. Try again in a few minutes.", { status: 429 });

    // Lines someone has begun on come first, oldest first; the rest are drawn at random.
    // Not the oldest ones, which would leave the window before the reader is done.
    const from = this.first + this.lines.length + this.limits.margin - this.limits.window;
    const can = this.lines.filter((l) => l.seq >= from && !l.by.has(wallet) && this.marked(l) < this.limits.perLine);
    const begun = can.filter((l) => l.by.size > 0).slice(0, SHEET);
    const fresh = can.filter((l) => l.by.size === 0);
    while (begun.length < SHEET && fresh.length) begun.push(fresh.splice(Math.floor(this.random() * fresh.length), 1)[0]);
    if (begun.length < SHEET) throw new PickError("none", "There aren't ten new lines for you yet. Try again in a little while.", { status: 409 });
    // In the story's order, so the reader moves forward through it.
    const lines = begun.sort((a, b) => a.seq - b.seq).map((l) => l.id);
    const sheet = { id: sheetId(lines), wallet, lines, ns: lines.map((id) => this.byId.get(id).n), dealt: now };
    this.open.set(wallet, sheet);
    dealt.push(now);
    if (this.byClient.size > 20000) for (const [c, ts] of this.byClient) if (!ts.some((t) => now - t < 600_000)) this.byClient.delete(c);
    return this.view(sheet);
  }

  /** Throws if `picks` isn't one pick for each line of a sheet, with at least one line marked. */
  checkPicks(picks) {
    if (!Array.isArray(picks) || picks.length !== SHEET || !picks.every((p) => PICKS.includes(p))) throw new PickError("picks", "That isn't a set of picks this page made. Send it again.");
    if (picks.every((p) => p === "not sure")) throw new PickError("empty", "Mark at least one line good or not good before you send.");
  }

  /** Step two: the message for the wallet to sign. Everything is checked here first, so a
   *  reader isn't asked to sign picks that would be turned down. */
  prepare({ wallet, sheet, picks }) {
    if (!walletBytes(wallet)) throw new PickError("wallet", "That isn't a Solana wallet address.");
    const mine = this.sheetOf(wallet);
    if (!mine || mine.id !== sheet) throw new PickError("sheet", "Those lines have timed out. Start again with ten new ones.", { status: 409 });
    this.checkPicks(picks);
    return buildMessage({ picks: mine.ns.map((n, i) => ({ n, pick: picks[i] })), sheet: mine.id, wallet, chain: this.chain, time: new Date(this.now()).toISOString() });
  }

  /** Step three: the signed message. Checks it all again (only the dealt sheet is remembered)
   *  and returns the picks as the log keeps them. They count once `taken` is told they're in
   *  the log. */
  submit({ message, signature }) {
    const m = parseMessage(message);
    if (!m) throw new PickError("message", "That isn't a set of picks this page made. Send it again.");
    if (m.chain !== this.chain) throw new PickError("chain", "Those picks were signed for another chain. Start again.");
    const now = this.now();
    const at = Date.parse(m.time);
    if (!(at >= now - this.limits.freshMs && at <= now + this.limits.aheadMs)) throw new PickError("stale", "That took too long to sign. Send it again.");
    if (!verifySignature(message, signature, m.wallet)) throw new PickError("signature", "The signature doesn't match the wallet.");
    if (this.seen.has(signature)) throw new PickError("again", "Those picks were already sent.");
    const mine = this.sheetOf(m.wallet);
    if (!mine || mine.id !== m.sheet || !mine.ns.every((n, i) => n === m.picks[i].n)) throw new PickError("sheet", "Those lines have timed out. Start again with ten new ones.", { status: 409 });
    this.checkPicks(m.picks.map((p) => p.pick));

    return {
      id: crypto.createHash("sha256").update(signature).digest("base64url").slice(0, 12),
      wallet: m.wallet,
      chain: m.chain,
      sheet: mine.id,
      dealt: new Date(mine.dealt).toISOString(),
      lines: mine.lines.map((id, i) => ({ n: mine.ns[i], entry: id, pick: m.picks[i].pick })),
      message,
      signature,
    };
  }

  /** The picks `submit` returned are in the log: count them, and close the sheet. */
  taken(sheet) {
    const now = this.now();
    for (const l of sheet.lines) {
      const line = this.byId.get(l.entry);
      if (line) line.by.set(sheet.wallet, l.pick);
      if (l.pick !== "not sure") this.totals.picks += 1;
    }
    this.totals.sheets += 1;
    this.wallets.add(sheet.wallet);
    this.open.delete(sheet.wallet);
    this.seen.add(sheet.signature);
    if (this.seen.size > 20000) this.seen = new Set([...this.seen].slice(-10000));
    this.sent.set(sheet.wallet, [...(this.sent.get(sheet.wallet) || []).filter((t) => now - t < DAY), now]);
    if (this.sent.size > 20000) for (const [w, ts] of this.sent) if (!ts.some((t) => now - t < DAY)) this.sent.delete(w);
  }

  /** What the page shows before anyone connects: the size of a sheet, and the counts so far. */
  info() {
    return { size: SHEET, sheets: this.totals.sheets, picks: this.totals.picks, wallets: this.wallets.size };
  }

  toJSON() {
    const now = this.now();
    return { open: [...this.open.values()].filter((s) => now - s.dealt < this.limits.sheetMs) };
  }

  /** Sheets that were dealt when the terminal stopped (after its lines are back, `addLine`). */
  restore(saved) {
    for (const s of (saved && saved.open) || []) {
      if (s && Array.isArray(s.lines) && s.lines.length === SHEET && s.lines.every((id) => this.byId.has(id)) && sheetId(s.lines) === s.id) this.open.set(s.wallet, s);
    }
  }
}

module.exports = { Picks, PickError, SHEET, PICKS, sheetId, buildMessage, parseMessage };
