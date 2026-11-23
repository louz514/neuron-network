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

// ---- echoes -------------------------------------------------------------------------

const words = (s) => s.toLowerCase().match(/[a-z']+/g) || [];

/**
 * Whether `line` repeats one of `recent` (texts): four words or more, with at least 80% of
 * their distinct words in common. Short replies ("Yes!", "Me too!") may repeat.
 */
function isEcho(line, recent) {
  const a = new Set(words(line));
  if (a.size < 4) return false;
  return recent.some((r) => {
    const b = new Set(words(r));
    if (b.size < 4) return false;
    let both = 0;
    for (const w of a) if (b.has(w)) both += 1;
    return both / (a.size + b.size - both) >= 0.8;
  });
}

module.exports = { loadCast, topicsIn, updateLikes, storyPersona, storyIntro, chapterOpening, isEcho };
