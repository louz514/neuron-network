// Character sheets for the Neuron Terminal: who each character is (fixed), and the likes
// that grow from what they actually say. The sheet is data; turning it into a prompt is a
// separate renderer, so the same characters carry over to a bigger model that wants a
// different prompt style (story sentences for a TinyStories model, a persona prompt for an
// instruction-following one).
//
// Likes come from a list of topics the model knows (llm/cast.json), never from raw words: a
// topic becomes a like after it comes up in a character's own recent lines, stays while they
// keep mentioning it, and belongs to one character at a time, so the cast stays distinct.
"use strict";
const fs = require("fs");
const path = require("path");

const NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** The cast file, plus a word -> topic index for spotting topics in a line. */
function loadCast(file = path.join(__dirname, "cast.json")) {
  const cast = JSON.parse(fs.readFileSync(file, "utf8"));
  const topicOf = new Map();
  for (const [topic, words] of Object.entries(cast.topics)) for (const w of words) topicOf.set(w, topic);
  return { ...cast, topicOf };
}

/** The topics a line mentions, each once. */
function topicsIn(text, topicOf) {
  const found = new Set();
  for (const w of text.toLowerCase().match(/[a-z]+/g) || []) {
    const t = topicOf.get(w);
    if (t) found.add(t);
  }
  return [...found];
}

/** How many of `lines` mention each topic. */
function countTopics(lines, topicOf) {
  const counts = new Map();
  for (const l of lines) for (const t of topicsIn(l, topicOf)) counts.set(t, (counts.get(t) || 0) + 1);
  return counts;
}

/**
 * Re-derives every character's likes from their own lines (`c.lines`, newest last). A like is
 * kept while it comes up in their last `keep` lines and nobody mentions it more. A new one needs `min` mentions in their
 * last `recent` lines, more than any other character's, and mustn't be anyone's fixed
 * `loves` or already belong to someone else. At most `max` each, dealt one per character per round. Returns the ids whose likes
 * changed.
 */
function updateLikes(chars, topicOf, { recent = 12, keep = 24, min = 2, max = 2 } = {}) {
  const counts = new Map(chars.map((c) => [c.id, countTopics(c.lines.slice(-recent), topicOf)]));
  const n = (id, t) => counts.get(id).get(t) || 0;
  // A like stays while its owner keeps mentioning it, until someone else brings it up more.
  const kept = new Map(chars.map((c) => {
    const still = countTopics(c.lines.slice(-keep), topicOf);
    return [c.id, c.likes.filter((t) => still.get(t) && chars.every((o) => o.id === c.id || n(o.id, t) <= n(c.id, t)))];
  }));
  // A character's fixed loves are theirs alone, like the likes others already hold.
  const taken = new Set([...kept.values()].flat().concat(chars.flatMap((c) => c.loves || [])));
  // New likes are dealt one per character per round, fewest likes first, so one character
  // can't take every topic in sight before the others get a turn.
  // The characters share one story, so they all talk about the scene (a boat, a rocket). A
  // like is what sets a character apart: a topic they bring up more than anyone else does.
  const likes = new Map([...kept].map(([id, l]) => [id, [...l]]));
  const most = (t, id) => chars.every((o) => o.id === id || n(o.id, t) < n(id, t));
  const wants = new Map(chars.map((c) => [c.id, [...counts.get(c.id)]
    .filter(([t, n]) => n >= min && most(t, c.id))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([t]) => t)]));
  for (let round = 0; round < max; round++) {
    const order = chars.map((c, i) => ({ c, i })).sort((a, b) => likes.get(a.c.id).length - likes.get(b.c.id).length || a.i - b.i);
    for (const { c } of order) {
      if (likes.get(c.id).length >= max) continue;
      const t = wants.get(c.id).find((x) => !taken.has(x));
      if (t === undefined) continue;
      likes.get(c.id).push(t);
      taken.add(t);
    }
  }
  const changed = [];
  for (const c of chars) {
    const l = likes.get(c.id);
    if (l.join() !== c.likes.join()) changed.push(c.id);
    c.likes = l;
  }
  return changed;
}

const list = (xs) => (xs.length === 1 ? xs[0] : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

// ---- renderers: TinyStories-style story text (stories260K, stories15M) ----------------

/** "Lily was a curious girl who loved the stars. She also liked kites and the sea." */
function storyPersona(c) {
  return c.likes.length ? `${c.persona} ${c.pronoun} also liked ${list(c.likes)}.` : c.persona;
}

/** "Once upon a time, there were three friends: Lily, Ben and Max." and every persona. */
function storyIntro(chars) {
  const n = NUMBERS[chars.length] || String(chars.length);
  return `Once upon a time, there were ${n} friends: ${list(chars.map((c) => c.name))}. ${chars.map(storyPersona).join(" ")}`;
}

/**
 * The opening of chapter `chapter` (2 onwards; the first starts with the intro alone): one of
 * `openings`, stepping through all of them before any repeats, from a place set by `seed`.
 */
function chapterOpening(openings, chapter, seed) {
  if (chapter < 2 || !openings || !openings.length) return null;
  const n = openings.length;
  // A step that shares no factor with n visits every opening once per n chapters.
  let step = 7;
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  while (gcd(step, n) !== 1) step += 1;
  return openings[(((seed % n) + (chapter - 2) * step) % n + n) % n];
}

// ---- renderers: a chat model (SmolLM2-Instruct) --------------------------------------
// One story session for the whole cast: a system message that says who is in the story, a
// question for each turn ("What does Ben say to Lily?"), and the model's answer.

/** "You write a children's story about three friends: Lily, a curious girl who ...". */
function chatSystem(chars) {
  const n = NUMBERS[chars.length] || String(chars.length);
  const who = chars.map((c) => `${c.name}, ${c.about}`);
  const all = who.length > 1 ? `${who.slice(0, -1).join("; ")}; and ${who[who.length - 1]}` : who[0];
  return `You write a children's story about ${n} friends: ${all}. Each answer is one or two short sentences that move the story along. Something new happens in every answer.`;
}

/** A chapter's first question: where it starts, and as an aside what the friends keep talking
 *  about ("Lily likes kites." on its own line makes a small model answer "I like ..."). With
 *  `sofar`, the narrator's last line of the chapter before comes first, so the story carries on
 *  from where it stopped and doesn't begin again. */
function chapterAsk(chars, opening, sofar = null) {
  const n = NUMBERS[chars.length] || String(chars.length);
  const keen = chars.filter((c) => c.likes.length).map((c, i) => (i === 0 ? `${c.name} keeps talking about ${list(c.likes)}` : `${c.name} about ${list(c.likes)}`));
  const aside = keen.length ? ` (${keen.length > 1 ? `${keen.slice(0, -1).join(", ")}, and ${keen[keen.length - 1]}` : keen[0]}.)` : "";
  if (sofar) return `The story so far: ${sofar} The story goes on: ${opening || "Later,"} the ${n} friends went out to play again.${aside} What happens next?`;
  return `The story begins: ${opening || "Once upon a time,"} the ${n} friends went out to play.${aside} What happens first?`;
}

/** The question for a turn: a line of speech from `who` to `to`, or for the narrator one of
 *  `narration` (a different one each time: asked the same question, a small model tends to
 *  give the same answer). */
function turnAsk(kind, who, to, narration = ["What happens next?"], n = 0) {
  return kind === "narration" ? narration[n % narration.length] : `What does ${who.name} say to ${to.name}?`;
}

/** Where the first `max` sentences of `t` end (or the last complete one before), -1 if none. */
/** A reader's question as a turn's prompt (asks.cjs): put to a character, or to the narrator
 *  as what happens next. `text` holds no quotes of its own. */
function readerAsk(kind, who, text) {
  const said = /[.!?]$/.test(text) ? text : `${text}.`;
  return kind === "narration"
    ? `A reader of the story says: "${said}" What happens next? Describe what they do, not what they say.`
    : `A reader of the story asks ${who.name}: "${said}" What does ${who.name} say?`;
}
/** A reader's character comes into the story (guests.cjs): the narrator's question for the
 *  turn that brings it in. `g.about` is "a shy cat who loves the moon". */
function guestArrives(g) {
  return `A new friend comes to play: ${g.name}, ${g.about}. What does ${g.name} the ${g.type} do? Describe what they do, not what they say.`;
}

/** The question for a reader's character's own line. It asks about the thing the character
 *  loves, so the line is the character's and not anyone's. With `again` (a new chapter began
 *  since it came in, so the story no longer holds who it is) it says who it is first. */
function guestSays(g, to, again = false) {
  return `${again ? `${g.name}, ${g.about}, is playing with the friends. ` : ""}${g.name} says hello to ${to.name}. What does ${g.name} say about ${g.love}?`;
}

/** The question for the friend who answers a reader's character: a welcome, so a visit ends
 *  kindly whatever the story was doing. */
function guestAnswered(who, g) {
  return `What does ${who.name} say to welcome ${g.name}?`;
}
function sentenceEnd(t, max) {
  let n = 0;
  let end = -1;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\n") return end;
    if (/[.!?]/.test(t[i]) && (i + 1 === t.length || /[\s"]/.test(t[i + 1]))) {
      n += 1;
      end = i + 1;
      if (n === max) return end;
    }
  }
  return end;
}

/**
 * The line in a reply, and how much of the reply stays in the story (`keep`, a character
 * index; the rest is taken back). A speech is the words in the reply's first quotes, at most
 * two sentences (or, without quotes, what follows a leading "Max:"); narration is the reply's
 * first two sentences. `ended`: the model finished the reply itself, so a last sentence
 * without a full stop still counts. No complete sentence gives an empty line.
 */
function chatLine(raw, kind, name, ended) {
  const none = { line: "", keep: 0 };
  const tidy = (s) => s.replace(/\s+/g, " ").trim().replace(/[,;:]$/, ".");
  if (kind === "speech") {
    const q = raw.indexOf('"');
    if (q >= 0) {
      const close = raw.indexOf('"', q + 1);
      const inner = raw.slice(q + 1, close < 0 ? raw.length : close);
      const cut = sentenceEnd(inner, 2);
      if (close >= 0 && (cut < 0 || cut >= inner.trimEnd().length || sentenceEnd(inner, 3) === cut)) {
        // The whole quote, and the rest of its sentence (`, Ben said.`) if it ends before
        // another quote opens.
        const rest = raw.slice(close + 1);
        const e = sentenceEnd(rest, 1);
        const nextQ = rest.indexOf('"');
        const line = tidy(inner);
        return line ? { line, keep: close + 1 + (e >= 0 && (nextQ < 0 || e <= nextQ) ? e : 0) } : none;
      }
      if (cut < 0) return close < 0 && ended && tidy(inner) ? { line: tidy(inner), keep: raw.length } : none;
      return { line: tidy(inner.slice(0, cut)), keep: q + 1 + cut };
    }
    // Without quotes it's only a speech when it says whose it is ("Max: Woof!"); otherwise it's
    // narration where speech was asked for, which reads wrong in the speaker's voice.
    const m = raw.match(new RegExp(`^\\s*${name}( (said|says|replied|asked|exclaimed|shouted))?[,:]\\s*`, "i"));
    if (!m) return none;
    const body = raw.slice(m[0].length);
    const cut = sentenceEnd(body, 2);
    if (cut < 0) return ended && tidy(body) ? { line: tidy(body), keep: raw.length } : none;
    return { line: tidy(body.slice(0, cut)), keep: m[0].length + cut };
  }
  // Narration says what happens; speech is the characters' own turn, so narration stops where
  // someone starts talking. And it tells the story rather than talking about it ("The story
  // goes to ...").
  const q = raw.indexOf('"');
  const text = q < 0 ? raw : raw.slice(0, q);
  if (/^\s*(the story|this story|so,|\w+:)/i.test(text)) return none;
  const cut = sentenceEnd(text, 2);
  if (cut < 0) return q < 0 && ended && tidy(text) && !text.includes("\n") ? { line: tidy(text), keep: text.length } : none;
  return { line: tidy(text.slice(0, cut)), keep: cut };
}

// ---- echoes -------------------------------------------------------------------------

const words = (s) => s.toLowerCase().match(/[a-z']+/g) || [];

/**
 * Whether `line` repeats one of `recent` (texts): four words or more, with at least 80% of
 * their distinct words in common; six words or more, 80% of them found in one recent text (a
 * line copied out of a longer one, or a sentence of it); or the same first four words as a
 * recent text (a narrator opening every line "They continue playing outside, and"). Short
 * replies ("Yes!", "Me too!") may repeat.
 */
function isEcho(line, recent) {
  const a = new Set(words(line));
  if (a.size < 4) return false;
  // Each sentence too: a copied sentence with a new one after it is still a copy.
  const sentences = line.split(/(?<=[.!?])\s+/).map((s) => new Set(words(s))).filter((s) => s.size >= 6);
  const opening = words(line).slice(0, 4).join(" ");
  return recent.some((r) => {
    const b = new Set(words(r));
    if (b.size < 4) return false;
    const inR = (x) => [...x].filter((w) => b.has(w)).length;
    const both = inR(a);
    return both / (a.size + b.size - both) >= 0.8 || [a, ...sentences].some((x) => x.size >= 6 && inR(x) / x.size >= 0.8) || words(r).slice(0, 4).join(" ") === opening;
  });
}

module.exports = { loadCast, topicsIn, updateLikes, storyPersona, storyIntro, chapterOpening, chatSystem, chapterAsk, turnAsk, readerAsk, guestArrives, guestSays, guestAnswered, chatLine, isEcho };
