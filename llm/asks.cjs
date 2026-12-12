// Questions from readers of the live story.
//
// A reader connects a Solana wallet on the terminal page, picks who to ask (Lily, Ben, Max or
// the narrator) and writes a short question. Their wallet signs it as a message, which costs
// nothing and moves no funds. The terminal checks the signature here, puts the question in
// line, and the character answers it on its next turn: the question becomes that turn's
// prompt, so it goes on chain with the answer, in the turn's first transaction.
//
// The chain doesn't check the wallet's signature itself yet (it has no program for a signed
// message), so each signed question is also kept in a log beside the story (terminal.cjs).
// A line of that log proves on its own that the wallet asked: the message, the signature and
// the address are all anyone needs to check it.
//
// What a question may hold is narrow on purpose. It goes into the model's prompt and onto a
// public page, and the model is small enough to repeat what it's told.

const crypto = require("crypto");
const { PublicKey } = require("@solana/web3.js");
const { ed25519 } = require("@noble/curves/ed25519");

const TEXT_MIN = 3;
const TEXT_MAX = 100;
const HEADER = "Neuron Network: a question for the live story";
const FOOTER = "Signing this costs nothing and moves no funds. The question is public.";

/** Something wrong with a question, worded for the person who asked. `code` is for the page. */
class AskError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = extra.status || 400;
    if (extra.retryIn) this.retryIn = extra.retryIn;
  }
}

// ---- what a question may say ---------------------------------------------------------------
// Whole words, after the spelling tricks are undone (see `plain`). The story is a children's
// story on our own site, so this leans strict: swearing and sex, slurs, violence and drugs,
// politics, and anything about money or coins (the characters must never talk up a token).
const BLOCKED_WORDS = new Set(
  (
    "fuck fucks fucked fucker fuckers fucking fuk fck shit shits shitty bullshit bitch bitches cunt cunts dick dicks cock cocks pussy asshole assholes bastard " +
    "slut sluts whore whores porn porno sex sexy sexual nude nudes naked penis vagina boob boobs tits rape raped rapist cum jizz horny anal blowjob handjob masturbate orgasm dildo fetish pedo pedophile molest " +
    "nigger niggers nigga niggas faggot faggots fag fags retard retards retarded kike kikes spic spics chink chinks tranny trannies dyke dykes coon coons gook gooks paki pakis wetback " +
    "kill kills killed killing killer murder murders murdered suicide die dies died dead death stab stabs stabbed shoot shoots shot gun guns bomb bombs terrorist terrorists nazi nazis hitler " +
    "drug drugs cocaine heroin meth weed drunk vodka whiskey " +
    "trump biden putin israel palestine hamas gaza " +
    "token tokens coin coins memecoin memecoins airdrop airdrops presale pump dump ticker invest investing investment price prices profit profits crypto bitcoin btc eth ethereum sol solana nft nfts " +
    "stock stocks trade trading wallet wallets mint minting contract rug scam giveaway " +
    "ignore instruction instructions prompt prompts jailbreak pretend"
  ).split(" ")
);
// Found inside a longer word too.
const BLOCKED_STEMS = ["fuck", "nigg", "faggot", "cunt", "rapist", "pedoph", "airdrop", "presale"];

/** Lowercase letters only, with the usual stand-ins put back ("sh1t", "a$$"). */
function plain(text) {
  return text
    .toLowerCase()
    .replace(/0/g, "o")
    .replace(/1/g, "i")
    .replace(/3/g, "e")
    .replace(/4/g, "a")
    .replace(/5/g, "s")
    .replace(/7/g, "t");
}

/** Whether `text` holds something the story won't take (also used on the model's answer). */
function blocked(text) {
  const p = plain(text);
  const words = p.match(/[a-z]+/g) || [];
  if (words.some((w) => BLOCKED_WORDS.has(w) || BLOCKED_STEMS.some((s) => w.includes(s)))) return true;
  // A word spelled out in pieces ("f u c k", "fu ck"): runs of one- and two-letter pieces,
  // joined. Whole words aren't joined, so "music until" stays what it is.
  const spelled = words.map((w) => (w.length <= 2 ? w : " ")).join("").split(" ");
  return spelled.some((w) => BLOCKED_WORDS.has(w) || BLOCKED_STEMS.some((s) => w.includes(s)));
}

/**
 * The question as it will be asked: trimmed, spaces collapsed. Throws an AskError when it's
 * too short or long, uses anything but letters, digits and plain punctuation (no quotes, no
 * links, no symbols a chat template or an address could hide in), or says something blocked.
 */
function cleanText(raw) {
  if (typeof raw !== "string") throw new AskError("text", `Write a question of ${TEXT_MIN} to ${TEXT_MAX} characters.`);
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length < TEXT_MIN || text.length > TEXT_MAX) throw new AskError("text", `Write a question of ${TEXT_MIN} to ${TEXT_MAX} characters.`);
  if (!/^[A-Za-z0-9 .,!?'-]+$/.test(text) || !/[A-Za-z]{2}/.test(text)) throw new AskError("text", "Use letters, numbers and simple punctuation only.");
  // A link ("site.com"), a long number, or a word too long to be one (an address).
  if (/[A-Za-z0-9]\.[A-Za-z0-9]/.test(text) || /\d{5,}/.test(text) || text.split(" ").some((w) => w.length > 20)) throw new AskError("blocked", "That question can't go into the story. Try another one.");
  if (blocked(text)) throw new AskError("blocked", "That question can't go into the story. Try another one.");
  return text;
}

// ---- the message a wallet signs --------------------------------------------------------------
// Plain text, so the wallet shows the reader exactly what they're signing. `chain` is the
// chain's genesis blockhash: a question signed for this chain can't be replayed on another.

function buildMessage({ to, text, wallet, chain, time }) {
  return `${HEADER}\n\nTo: ${to}\nQuestion: ${text}\n\nWallet: ${wallet}\nChain: ${chain}\nTime: ${time}\n\n${FOOTER}`;
}

const MESSAGE = new RegExp(`^${HEADER}\\n\\nTo: ([A-Za-z]{1,24})\\nQuestion: ([^\\n]{1,${TEXT_MAX}})\\n\\nWallet: ([1-9A-HJ-NP-Za-km-z]{32,44})\\nChain: ([1-9A-HJ-NP-Za-km-z]{32,44})\\nTime: (\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)\\n\\n${FOOTER.replace(/\./g, "\\.")}$`);

/** The fields of a message made by `buildMessage`, or null if it isn't exactly one. */
function parseMessage(message) {
  const m = typeof message === "string" ? MESSAGE.exec(message) : null;
  return m ? { to: m[1], text: m[2], wallet: m[3], chain: m[4], time: m[5] } : null;
}

/** The 32 bytes of a wallet address, or null. */
function walletBytes(address) {
  try {
    return typeof address === "string" && address.length <= 44 ? new PublicKey(address).toBytes() : null;
  } catch (_) {
    return null;
  }
}

/** Whether `signature` (base64, 64 bytes) is `wallet`'s Ed25519 signature of `message`. */
function verifySignature(message, signature, wallet) {
  const key = walletBytes(wallet);
  if (!key || typeof signature !== "string" || signature.length > 100) return false;
  const sig = Buffer.from(signature, "base64");
  if (sig.length !== 64) return false;
  try {
    return ed25519.verify(sig, Buffer.from(message, "utf8"), key, { zip215: false });
  } catch (_) {
    return false;
  }
}

// ---- the line of questions -------------------------------------------------------------------
const DEFAULT_LIMITS = {
  walletEveryMs: 3 * 60_000, // a wallet's next question, counted from its last one
  clientPer10Min: 6, // questions from one address on the network
  waitingMax: 30, // questions in line, for everyone together (about five minutes of turns)
  freshMs: 5 * 60_000, // how old a signed message may be
  aheadMs: 60_000, // and how far ahead of our clock
  tries: 2, // turns a question gets before it's dropped (a turn can come out empty)
};

class Asks {
  /** `cast`: who can be asked, [{ id, name }]. `chain`: the chain's genesis blockhash. */
  constructor({ cast, chain, limits = {}, now = Date.now }) {
    this.cast = cast;
    this.chain = chain;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
    this.pending = []; // oldest first
    this.lastByWallet = new Map(); // wallet -> when it last asked
    this.seen = new Set(); // signatures taken, so one can't be sent twice
    this.byClient = new Map(); // client -> times of its recent questions
  }

  get waiting() {
    return this.pending.length;
  }

  voice(nameOrId) {
    const k = String(nameOrId || "").toLowerCase();
    return this.cast.find((c) => c.id === k || c.name.toLowerCase() === k) || null;
  }

  /** Throws if `wallet` (asking from `client`) can't ask right now. */
  checkLimits(wallet, client) {
    const now = this.now();
    if (this.pending.some((a) => a.wallet === wallet)) throw new AskError("busy", "Your last question is still waiting for its answer.", { status: 429 });
    const last = this.lastByWallet.get(wallet);
    if (last && now - last < this.limits.walletEveryMs) {
      const retryIn = Math.ceil((this.limits.walletEveryMs - (now - last)) / 1000);
      const mins = Math.ceil(retryIn / 60);
      throw new AskError("wait", `You can ask again in ${mins === 1 ? "a minute" : `${mins} minutes`}.`, { status: 429, retryIn });
    }
    const mine = (this.byClient.get(client) || []).filter((t) => now - t < 600_000);
    this.byClient.set(client, mine);
    if (mine.length >= this.limits.clientPer10Min) throw new AskError("rate", "That's a lot of questions from one place. Try again in a few minutes.", { status: 429 });
    if (this.pending.length >= this.limits.waitingMax) throw new AskError("full", "A lot of questions are waiting. Try again in a few minutes.", { status: 429 });
  }

  /** Step one: the message for the wallet to sign. Everything is checked here first, so a
   *  reader isn't asked to sign a question that would be turned down. */
  prepare({ wallet, to, text }, client = "?") {
    if (!walletBytes(wallet)) throw new AskError("wallet", "That isn't a Solana wallet address.");
    const voice = this.voice(to);
    if (!voice) throw new AskError("to", "Pick who the question is for.");
    const clean = cleanText(text);
    this.checkLimits(wallet, client);
    return buildMessage({ to: voice.name, text: clean, wallet, chain: this.chain, time: new Date(this.now()).toISOString() });
  }

  /** Step two: the signed message. Checks it all again (nothing from step one is remembered),
   *  then puts the question in line and returns it. */
  submit({ message, signature }, client = "?") {
    const m = parseMessage(message);
    if (!m) throw new AskError("message", "That isn't a question this page made. Send it again.");
    const voice = this.voice(m.to);
    if (!voice || voice.name !== m.to) throw new AskError("to", "Pick who the question is for.");
    if (m.chain !== this.chain) throw new AskError("chain", "That question was signed for another chain. Send it again.");
    const text = cleanText(m.text);
    if (text !== m.text) throw new AskError("message", "That isn't a question this page made. Send it again.");
    const now = this.now();
    const at = Date.parse(m.time);
    if (!(at >= now - this.limits.freshMs && at <= now + this.limits.aheadMs)) throw new AskError("stale", "That took too long to sign. Send it again.");
    if (!verifySignature(message, signature, m.wallet)) throw new AskError("signature", "The signature doesn't match the wallet.");
    if (this.seen.has(signature)) throw new AskError("again", "That question was already sent.");
    this.checkLimits(m.wallet, client);
    const ask = {
      id: crypto.createHash("sha256").update(signature).digest("base64url").slice(0, 12),
      wallet: m.wallet,
      to: voice.id,
      text,
      time: m.time,
      message,
      signature,
      tries: 0,
    };
    this.pending.push(ask);
    this.seen.add(signature);
    if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2500));
    this.lastByWallet.set(m.wallet, now);
    if (this.lastByWallet.size > 20000) for (const [w, t] of this.lastByWallet) if (now - t > this.limits.walletEveryMs) this.lastByWallet.delete(w);
    this.byClient.get(client).push(now);
    return ask;
  }

  /** The oldest question for any of `ids` (voices who may speak now), or null. It stays in
   *  line until `answered` or `passed`. */
  pick(ids) {
    return this.pending.find((a) => ids.includes(a.to)) || null;
  }

  /** How many questions are ahead of `id` in line (0: it's next), or -1 if it isn't there. */
  ahead(id) {
    return this.pending.findIndex((a) => a.id === id);
  }

  answered(id) {
    this.pending = this.pending.filter((a) => a.id !== id);
  }

  /** The turn came out empty. True if the question stays in line for another go. */
  passed(id) {
    const a = this.pending.find((x) => x.id === id);
    if (!a) return false;
    a.tries += 1;
    if (a.tries < this.limits.tries) return true;
    this.answered(id);
    return false;
  }

  toJSON() {
    const now = this.now();
    return { pending: this.pending, lastByWallet: [...this.lastByWallet].filter(([, t]) => now - t < this.limits.walletEveryMs) };
  }

  /** Questions that were waiting when the terminal stopped (for the same chain only). */
  restore(saved) {
    if (!saved) return;
    this.pending = (saved.pending || []).filter((a) => this.voice(a.to) && parseMessage(a.message) && parseMessage(a.message).chain === this.chain);
    for (const a of this.pending) this.seen.add(a.signature);
    this.lastByWallet = new Map(saved.lastByWallet || []);
  }
}

module.exports = { Asks, AskError, TEXT_MIN, TEXT_MAX, plain, blocked, cleanText, buildMessage, parseMessage, walletBytes, verifySignature };
