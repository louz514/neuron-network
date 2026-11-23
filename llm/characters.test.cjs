// Tests for the terminal's character sheets (llm/characters.cjs): node --test llm/
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCast, topicsIn, updateLikes, storyPersona, storyIntro, chapterOpening, isEcho } = require("./characters.cjs");

const cf = loadCast();
const sheet = (id, lines = [], likes = []) => ({ ...cf.characters.find((c) => c.id === id), lines, likes });
const cast = (lily, ben, max) => [sheet("lily", ...lily), sheet("ben", ...ben), sheet("max", ...max)];

test("topics are found by their word forms, once per line", () => {
  assert.deepEqual(topicsIn("Look at the kites! My kite is red.", cf.topicOf), ["kites"]);
  assert.deepEqual(topicsIn("A rocket to the moon", cf.topicOf).sort(), ["rockets", "the moon"]);
  assert.deepEqual(topicsIn("I like to talk about smart things", cf.topicOf), []);
});

test("a like goes to whoever brings the topic up most, not to everyone in the scene", () => {
  const c = cast(
    [["Let's sail the boat!", "The boat is fast."]],
    [["I love boats!", "Boats are the best.", "My boat is blue.", "A rocket!"]],
    [["Rockets go up!", "My rocket is red.", "Is that a boat?"]]
  );
  updateLikes(c, cf.topicOf);
  assert.deepEqual(c.map((x) => x.likes), [[], ["boats"], ["rockets"]]);
});

test("likes are never shared, and nobody takes another character's fixed love", () => {
  const c = cast(
    [["I see the stars.", "Stars are pretty."]],
    [["The stars shine.", "I count stars.", "So many stars!"]],
    [["Woof, kites!", "My kite flies.", "Kites are fun."]]
  );
  updateLikes(c, cf.topicOf);
  const all = c.flatMap((x) => x.likes);
  assert.equal(new Set(all).size, all.length);
  assert.ok(!c[1].likes.includes("the stars"), "Ben can't take Lily's fixed love");
  assert.deepEqual(c[2].likes, ["kites"]);
});

test("at most two likes each, dealt one per round", () => {
  const c = cast([[]], [["boats boats", "boats cars", "cars trucks", "trucks boats", "cars trucks"]], [[]]);
  updateLikes(c, cf.topicOf);
  assert.equal(c[1].likes.length, 2);
});

test("a like moves on when someone else talks about it more, and fades when it stops coming up", () => {
  const c = cast([[]], [["My boat!", "A boat."], ["boats"]], [["boats boats", "A boat.", "Boats!", "Boat time."]]);
  updateLikes(c, cf.topicOf);
  assert.deepEqual(c[1].likes, [], "Max mentions boats more now");
  assert.deepEqual(c[2].likes, ["boats"]);
  c[2].lines.push(...Array(24).fill("Let's play a game of tag."));
  updateLikes(c, cf.topicOf);
  assert.ok(!c[2].likes.includes("boats"), "boats faded after 24 lines without them");
});

test("updateLikes reports who changed", () => {
  const c = cast([[]], [["Kites!", "My kite."]], [[]]);
  assert.deepEqual(updateLikes(c, cf.topicOf), ["ben"]);
  assert.deepEqual(updateLikes(c, cf.topicOf), []);
});

test("sheets render as story sentences", () => {
  const lily = sheet("lily", [], ["kites", "the sea"]);
  assert.equal(storyPersona(lily), "Lily was a curious girl who loved the stars. She also liked kites and the sea.");
  assert.equal(storyPersona(sheet("ben")), "Ben was a brave boy who liked to build things.");
  assert.match(storyIntro(cast([[]], [[]], [[]])), /^Once upon a time, there were three friends: Lily, Ben and Max\. Lily was/);
});

test("chapter openings start at chapter 2 and visit every one before repeating", () => {
  assert.equal(chapterOpening(cf.openings, 1, 5), null);
  const n = cf.openings.length;
  const seen = new Set(Array.from({ length: n }, (_, i) => chapterOpening(cf.openings, i + 2, 5)));
  assert.equal(seen.size, n);
  assert.equal(chapterOpening(cf.openings, 2, 5), chapterOpening(cf.openings, 2 + n, 5));
});

test("echoes are caught; short replies may repeat", () => {
  assert.ok(isEcho("I like smart and I can talk about stars!", ["I like smart and I can talk about stars too!"]));
  assert.ok(!isEcho("Yes, let's!", ["Yes, let's!"]));
  assert.ok(!isEcho("Let's build a castle!", ["Let's build a tower!"]));
  assert.ok(!isEcho("We can fly the kite at the beach today.", ["Max ran to the park with his ball."]));
});
