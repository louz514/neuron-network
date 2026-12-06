// Tests for the terminal's character sheets (llm/characters.cjs): node --test llm/
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCast, topicsIn, updateLikes, storyPersona, storyIntro, chapterOpening, chatSystem, chapterAsk, turnAsk, chatLine, isEcho } = require("./characters.cjs");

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

test("a chat model gets the cast in its system message, likes at each chapter, a question each turn", () => {
  const c = cast([[], ["snowmen"]], [[], ["snowmen"]], [[], []]);
  c[1].likes = ["snowmen"];
  c[0].likes = [];
  assert.equal(chatSystem(c), "You write a children's story about three friends: Lily, a curious girl who loves the stars; Ben, a brave boy who likes to build things; and Max, a funny dog who loves to play. Each answer is one or two short sentences that move the story along. Something new happens in every answer.");
  assert.equal(chapterAsk(c, "One snowy morning,"), "The story begins: One snowy morning, the three friends went out to play. (Ben keeps talking about snowmen.) What happens first?");
  c[0].likes = ["kites", "the moon"];
  assert.equal(chapterAsk(c, null), "The story begins: Once upon a time, the three friends went out to play. (Lily keeps talking about kites and the moon, and Ben about snowmen.) What happens first?");
  assert.equal(turnAsk("speech", c[1], c[0]), "What does Ben say to Lily?");
  assert.equal(turnAsk("narration", c[1], c[0]), "What happens next?");
  assert.equal(turnAsk("narration", c[1], c[0], cf.narration, 1), cf.narration[1]);
});

test("a chapter's first question can carry where the story stopped, and then asks what happens next", () => {
  const c = cast([[], ["snowmen"]], [[], ["snowmen"]], [[], []]);
  c[0].likes = ["kites", "the moon"];
  c[1].likes = ["snowmen"];
  const stopped = "Max found a red ball under the old tree. Lily laughed and threw it far.";
  assert.equal(
    chapterAsk(c, "One snowy morning,", stopped),
    "The story so far: Max found a red ball under the old tree. Lily laughed and threw it far. The story goes on: One snowy morning, the three friends went out to play again. (Lily keeps talking about kites and the moon, and Ben about snowmen.) What happens next?"
  );
  c[0].likes = [];
  c[1].likes = [];
  assert.equal(chapterAsk(c, null, stopped), `The story so far: ${stopped} The story goes on: Later, the three friends went out to play again. What happens next?`);
  // Nothing carried is the question as it always was.
  for (const none of [null, undefined, ""]) assert.equal(chapterAsk(c, "One snowy morning,", none), "The story begins: One snowy morning, the three friends went out to play. What happens first?");
});

test("a speech is the words in the first quotes, at most two sentences; the rest of the reply is let go", () => {
  const keep = (raw, kind, name, ended) => {
    const r = chatLine(raw, kind, name, ended);
    return [r.line, raw.slice(0, r.keep)];
  };
  // Cut at the limit inside the quote: two sentences, kept up to there.
  assert.deepEqual(keep('Ben said, "You are a great picker-up! Let us find a cozy place. I have some from last night, and', "speech", "Ben", false), ["You are a great picker-up! Let us find a cozy place.", 'Ben said, "You are a great picker-up! Let us find a cozy place.']);
  // A whole quote with its attribution: kept to the end of that sentence.
  const raw = '"I think I have a special idea for a snowman," Ben exclaimed, his eyes shining. Then he ran off.';
  assert.deepEqual(keep(raw, "speech", "Ben", true), ["I think I have a special idea for a snowman.", '"I think I have a special idea for a snowman," Ben exclaimed, his eyes shining.']);
  // No quotes: what follows a leading name; narration where speech was asked for is no line.
  assert.deepEqual(keep("Max: Woof! Let us play in the snow.", "speech", "Max", true), ["Woof! Let us play in the snow.", "Max: Woof! Let us play in the snow."]);
  assert.equal(chatLine("Then they packed their bags and set off.", "speech", "Ben", true).line, "");
  // Nothing complete yet: no line.
  assert.equal(chatLine('Ben said, "I think we should', "speech", "Ben", false).line, "");
  // The model ended its reply without a full stop: it still counts.
  assert.equal(chatLine('"Let us go"', "speech", "Lily", true).line, "Let us go");
});

test("a line copied out of a longer one is an echo too", () => {
  assert.ok(isEcho("Okay, okay, Max, I'll take you to the galaxy and play with Ben.", ['Lily says, "Okay, okay, Max, I\'ll take you to the galaxy and play with Ben." She and Max head to the spaceship.']));
  assert.ok(!isEcho("Let's go to the galaxy, Max!", ["Okay, Max, I'll take you to the galaxy and play with Ben."]));
  // A copied sentence with a new one after it.
  assert.ok(isEcho("Hey buddy, I was thinking we should try building the biggest kite we've ever made. Maybe we can use the old string machines.", ["Hey buddy! I was thinking we should try building the biggest kite we've ever made."]));
});

test("a line that opens like a recent one, or shares most of its words, is an echo", () => {
  const before = "They continue playing outside, and Ben builds a big tree fort, while Lily tries to find her way home again, but she gets lost.";
  assert.ok(isEcho("They continue playing outside, and Max runs over, barking at Lily to come back.", [before]));
  // 84% of its words are in the earlier line (from a recorded story).
  assert.ok(isEcho("Ben builds another big tree fort while they continue playing outside, and Lily tries her best not get lost again.", [before]));
  assert.ok(!isEcho("Hey, buddy! I just saw this pretty shiny thing in the air.", ["Hey, buddy, I bet this new bit is a spaceship!"]));
});

test("narration stops where someone starts talking, and never talks about the story itself", () => {
  assert.equal(chatLine('Lily says, "Okay, Max." She runs off.', "narration", "Narrator", true).line, "");
  assert.deepEqual(chatLine('The ground cracked open. Lily looked up, "Wow!"', "narration", "Narrator", true), { line: "The ground cracked open.", keep: 24 });
  assert.equal(chatLine("The story goes to a beautiful park.", "narration", "Narrator", true).line, "");
  assert.equal(chatLine("Lily: The stars twinkled like diamonds.", "narration", "Narrator", true).line, "");
});

test("narration is the reply's first two sentences", () => {
  assert.deepEqual(chatLine("The snow sparkled like diamonds. They were drawn to the hill. Max barked.", "narration", "Narrator", true), { line: "The snow sparkled like diamonds. They were drawn to the hill.", keep: 61 });
  assert.equal(chatLine("The snow sparkled and they were drawn to", "narration", "Narrator", false).line, "");
  assert.equal(chatLine("They all went home", "narration", "Narrator", true).line, "They all went home");

});

test("a reader's question becomes the turn's prompt, to a character or to the narrator", () => {
  const { readerAsk } = require("./characters.cjs");
  assert.strictEqual(readerAsk("speech", { name: "Lily" }, "What is your favourite star?"), 'A reader of the story asks Lily: "What is your favourite star?" What does Lily say?');
  assert.strictEqual(readerAsk("narration", { name: "Narrator" }, "Then it starts to snow"), 'A reader of the story says: "Then it starts to snow." What happens next? Describe what they do, not what they say.');
});
