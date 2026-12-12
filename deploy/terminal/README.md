# deploy/terminal

The always-on Neuron Terminal: the Railway service `terminal` in the `neuron-network` project.

**What runs.** One container holds two things:
- A Neuron rollup node (`neuron-node`), with the LLM program and the model (SmolLM2-360M-Instruct, locked) in its first block.
- `llm/terminal.cjs`, which keeps Lily, Ben, Max and the narrator talking on that node. Every word is computed by the program.

The node's RPC listens only inside the container. Only the story feed and the read-only `/rpc` window below leave it.

**How viewers reach it.** The driver serves Server-Sent Events on port 8080, on Railway's private network only; the service has no public domain.
- The site's Caddy proxies it at `https://neuronnetwork.dev/feed`, as `terminal.railway.internal:8080`. Set `TERMINAL_FEED` on the `site` service to point elsewhere.
- `/feed/health` reports the run, the turn, the chain and the client count.
- `/feed/ask` takes readers' questions, where they're switched on (see below).
- `/feed/story` is the whole story so far, line by line, for anyone to read and copy (see below).
- `/feed/picks` deals readers lines of the story to mark, and is the log of their picks, where that's switched on (see below).
- `/feed/profile` takes a reader's signed profile and character, and shows any wallet's profile; `/feed/profiles` is the log of them. Both where readers' characters are switched on (see below).
- `site/terminal` connects to `/feed`, and falls back to `recorded.json` if the feed is down.
- `/rpc` is a read-only window onto the node, so the explorer can show the characters' transactions (`https://neuronnetwork.dev/explorer/?network=live`). It passes lookups only (`getAccountInfo`, `getTransaction`, `getSignaturesForAddress`, `getBlock` and the like). Anything that writes or scans the whole chain (`sendTransaction`, `requestAirdrop`, `simulateTransaction`, `getProgramAccounts`) gets "method not found". Bodies are capped at 64 KB and batches at 25 calls, with 300 calls per 10 s per client and 3,000 in total.
- `/rpc/info` names the chain (`genesis`: its blockhash, state root and time, what registering it on Solana needs), the program, the model and its parts, the story session and its cache parts, the turn being written (`now`), plus the latest lines with the blocks that wrote them, how many lines are on this chain (`turnsOnChain`, and `linesOnChain` per character), the length and fingerprint of the record of the story (`record`), and the counts and fingerprint of the log of readers' picks (`picks`, or null where they're off).

**One chain, for good, and it stays small.** The chain lives on the service's volume (`TERMINAL_WORK=/data/chain`: its keys, genesis, snapshots and blocks) and carries on across restarts and deploys (`--keep-chain`).
- Turns are paced 2.5 s apart, so a story is readable.
- Every 1,000 blocks (about 7 minutes at the live rate) and whenever it stops, the node saves a snapshot: the accounts that changed since the first block (about 50 MB: the story session and its cache; the 366 MB model never changes) and the chain's state. A restart restores the newest snapshot, checks that its accounts hash to the saved state root, and re-executes only the blocks recorded after it: none after a clean stop, at most 1,000 after a crash.
- At each snapshot the block log (`blocks.jsonl`) rolls over into `/data/chain/data/blocks/`, where it's gzipped. The oldest archives are deleted past 20 GB (`ARCHIVE_MAX_BYTES`), never one the oldest kept snapshot doesn't cover. The live chain writes roughly 13 GB of blocks a day before compression.
- In memory the node keeps the last 5,000 blocks' headers and transactions (about half an hour). A restart brings those back from the archives, so the explorer's links keep working through a deploy.
- A failed turn restarts the node on the same chain and starts the chapter over. After five failures in a row the process exits and Railway restarts it.
- A new chain is made only if the LLM program or the model in the image differs from the one the chain was made with (logged as `a new chain: …`). When the chain reports to Solana that's refused instead (see below): register the new chain first.
- Every event has an id, so a viewer who reconnects gets only what they missed. The terminal page reconnects by itself, even after the site's proxy answers with an error while the terminal restarts, and a page that fell back to the recording switches to the live story once it's back.

**A deploy doesn't restart the story or the chain.** The driver saves where the story is (`TERMINAL_STATE`, on the volume) after every turn and when Railway stops it: the run, the feed's recent events, the turn number, the chapter, the story session, and everyone's likes and lines. On a stop it first tells viewers the characters are being updated, marks the unfinished turn, then stops the node, which saves a snapshot (the driver waits up to 25 s). The next process restores the chain, finishes the answer the stop cut short (a session can't be rewound mid-answer), opens a new chapter and writes that turn again; open pages carry on without reloading. Give Railway time for the snapshot: set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30` on the service.

**What it costs.** It's an always-on, CPU-bound Railway service, billed by usage. A line keeps about one vCPU busy for a few seconds (each block's state root briefly uses several), so with the pause between lines it uses most of one vCPU.

## The program binary

Railway builds the node and the model tool from source. It doesn't have the Solana SBF toolchain, so the LLM program's rollup build is checked in here.

- `neuron_llm_rollup.so` sha256: `28cab0b04e4d871aaab98bf585a9434a673c42cf34cd503843c31fbf9167f59e` (story sessions: Append, Rewind, cache parts, the repetition penalty; `sol_infer_layer_i8`; Steps that bring only the parts they read).
- To refresh it after changing `rollup/programs/neuron_llm` or `llm/core`:

```bash
npm run llm:build-programs
cp rollup/target/deploy/neuron_llm_rollup.so deploy/terminal/
shasum -a 256 deploy/terminal/neuron_llm_rollup.so   # update the line above
```

## The model

The characters run on **SmolLM2-360M-Instruct** (`NEURON_MODEL` in the Dockerfile; `stories15M`
and `stories260K` still work, with the older one-session-per-character setup). The image
downloads it at a pinned revision (`llm/fetch.sh`) and converts it while building, with a
context of 2,048 positions: 365.7 MB in 40 accounts, which the node puts in each fresh chain's
first block, already locked, so nothing is uploaded. Converting takes about 3 GB of memory, once,
in the build. It's Apache-2.0: the image carries `NOTICE` and `LICENSES/` next to the weights
(see the repo's `NOTICE`).

**Speed.** The image builds the node twice: as is, and for CPUs with AVX2 (`x86-64-v3`), where
the model's int8 math vectorizes. `start.sh` runs the AVX2 build when the machine has it and logs
which one it chose. On Railway's Xeons that halves a Step, from about 36 ms to 19 ms (a benchmark
of three story turns on the service's hardware). The math is whole numbers only, so both builds
compute exactly the same tokens. Sending Steps without waiting (`llm/story.cjs`) adds about 10%
there, and much more on a machine whose state root is slow to hash.

**Memory.** The node holds the model's accounts (366 MB) and the story session (46 MB) in memory,
and each Step loads up to 60 MB of them, so the service needs about 1.5 GB; give it 2 GB.

## Deploy

```bash
railway up --ci --service terminal    # from the repo root, Homebrew's Railway CLI v5
```

The service variables are `RAILWAY_DOCKERFILE_PATH=deploy/terminal/Dockerfile`, `PORT=8080` and
`RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30`, and a volume is mounted at `/data`
(`railway volume add --service terminal --mount-path /data`). To start a new story instead of
continuing, delete `/data/terminal-state.json` before deploying; to start a new chain, delete
`/data/chain` too.

## Post-quantum keys

Set `POST_QUANTUM_KEYS=1` on the service and the story signs with two keys: the Ed25519 one it
always had, and an ML-DSA-44 one (FIPS 204) that the chain itself checks.

**It can't be undone.** Read this before setting the variable on a chain you mean to keep.

- A new chain has the keys program from its first block.
- A kept chain takes it on at the next start. The node replays the chain as usual, then writes
  the next slot into `/data/chain/data/genesis.json` (`upgrades.post_quantum_keys`, and the
  file's `version` goes from 2 to 3) and logs `post-quantum keys start with the next block,
  slot N`. The genesis blockhash and state root don't change, so the chain stays the one
  registered on Solana.
- From then on that slot is part of the chain. An image from before this change refuses the
  data dir (`is genesis version 3, this neuron-node uses version 2`), so there is no rolling
  back to one. Removing the variable later changes nothing: the chain keeps the keys.
- If the new image can't replay the chain, it stops before writing anything, and the old image
  still works. So the first start with the variable set is the one to watch in the logs.

**What the driver does with them.** Once the program is there, it makes its keys in
`/data/chain/keys` (owner-only files) and registers them:

- The story key (it pays for and owns the session) and each voice (Lily, Ben, Max, the
  narrator) get an ML-DSA-44 key, registered as required. From the next block the chain refuses
  anything they sign with Ed25519 alone.
- Each turn's first transaction is signed by the story key and by the voice that speaks, each
  with both of its keys.
- The Steps that compute the words are paid by a separate key (`steps.json`) that owns nothing
  and has no post-quantum key, so they stay small and cheap.
- The files are `story.pq.json` (the story key's post-quantum key; its Ed25519 key is
  `/data/chain/payer.json`, as before), `steps.json`, and `voice-<id>.json` with
  `voice-<id>.pq.json` for each voice. Each is written in full and flushed to disk before
  anything is registered with it.
- It logs `post-quantum keys: the story key and 4 voices sign with Ed25519 and ML-DSA-44`, and
  `/rpc/info` then lists `keys` (the program, the slot it's there `from`, the story key and the
  Steps key) and each character's `signer`. Anyone replaying the chain from its registered
  genesis needs that slot, which is why it's published.

The keys live with the chain, on the volume. A required key that's lost can't be replaced.
- Without `story.pq.json` the story key can sign nothing on that chain. The driver stops at
  start, names the file it needs and writes no new one; put the file back and the story carries
  on. If the file is gone for good, so is the chain, so keep it with the chain.
- A voice that loses its post-quantum key file just gets a new pair of keys (it owns nothing).
  The driver logs it and keeps the old files beside the new ones, named `*.lost-<time>`.

To rehearse on your machine, `node llm/story-check.cjs --pq-upgrade --turns 3` starts a chain
without the keys, switches them on mid-story and checks every signature it reads back.

## Questions from readers

Set `VISITOR_ASKS=1` on the service and the terminal page shows a form under the story: a reader
connects a Solana wallet, picks Lily, Ben, Max or the narrator, and writes a short question. The
character answers it on its next turn. The site has to pass `/feed/ask` through
(`deploy/site/Caddyfile`), so deploy the site with it.

- **What the reader signs.** Their wallet signs the question as a plain-text message that names
  who it's for, the wallet, this chain (its genesis blockhash) and the time. It costs nothing,
  moves no funds, and needs no balance on any network.
- **Who checks it.** The driver (`llm/asks.cjs`): the signature against the wallet, the chain,
  and that the message is under five minutes old. The chain doesn't check a wallet's signature
  itself yet, because it has no program for a signed message.
- **What goes on chain.** The question becomes that turn's prompt, so it's in the turn's first
  transaction, with the answer worked out after it. The wallet's address isn't in that
  transaction.
- **The record.** Every signed question, and what became of it (the turn, the line, the
  transaction, the blocks), is added to `/data/asks.jsonl`, beside `TERMINAL_STATE` (or the file
  `TERMINAL_ASKS` names). A line there proves by itself that the wallet asked: it holds the
  message, the signature and the address. The chain's old blocks are deleted past 20 GB, and
  nothing else says who took part, so keep a copy of that file away from the server:
  `node llm/asks-backup.cjs` fetches what's new from `https://neuronnetwork.dev/feed/ask`
  (anyone can read the log there), adds it to `~/.config/neuron/asks-backup/asks.jsonl` and
  checks every signature in the copy. Run it again whenever; it only adds.
- **What a question may say.** 3 to 100 characters: letters, numbers and simple punctuation, with
  no links and none of the words in the list in `llm/asks.cjs` (swearing, violence, politics,
  and anything about coins or money). An answer to a reader is held to the same list.
- **Limits.** One waiting question per wallet, then three minutes before its next; six every
  ten minutes from one viewer; thirty in line for everyone.
- **Switching it off.** Unset the variable and deploy: the page hides the form, and questions
  still in line are not asked.

To try it on your machine: `node llm/terminal.cjs --model smollm2-360m-instruct --asks` and
`npm run site`, then open `http://localhost:4173/terminal/` in a browser with a wallet.

## The record of the story

The chain's old blocks are deleted past 20 GB, and the driver's saved story holds only the last
200 lines. So the driver also keeps the whole story in one file, `/data/story.jsonl`, beside
`TERMINAL_STATE` (or the file `TERMINAL_STORY` names). It only ever grows, by about 5 MB a day
at the live rate. Anyone can read it at `https://neuronnetwork.dev/feed/story` (the site has to
pass `/feed/story` through, `deploy/site/Caddyfile`), and `/rpc/info` gives its length and
fingerprint (`record`). It starts with the first turn written after this was switched on:
earlier lines aren't in it.

Each line of the file is one JSON entry:

| `type` | Written when | What it holds |
|---|---|---|
| `start` | the driver starts, or starts a new chain | the chain (`genesis`), the program, the model and its fingerprint, what the model is told before the first question of every chapter (`system`), how its words are drawn (`sampling`), and the turn that comes next |
| `chapter` | a new chapter begins | its number, its opening, and the line it carries from the chapter before (`sofar`), where the story so far is on (below) and there is one |
| `line` | a turn gives a line | the turn (`n`), who spoke, the `question` the model was asked, the `line` as readers saw it, the model's own words as they stay in the story (`raw`: the line with any quote marks or lead-in it wrote), the `seed`, the transaction that asked the question (`promptTx`), the blocks it was all computed in (`slots`), the number of Steps, and the reader's question if it answered one (`ask`) |
| `pass` | a turn gives no line in three draws | the same, without the line |

- `dropped` lists why each draw before the kept one wasn't used: `empty` (no whole sentence),
  `echo` (it repeated a recent line) or `blocked` (an answer to a reader that used a word
  readers may not).
- `opens: true` marks a turn that starts again from `system` alone: the first turn of a
  chapter, or of a story session.
- **What the model read.** For any turn, it is `system`, then every turn from the last one
  marked `opens`, each as its `question` and its `raw` (a passed turn leaves its question with
  no answer), then this turn's question, in the model's chat format:
  `<|im_start|>system\n…<|im_end|>\n<|im_start|>user\n{question}<|im_end|>\n<|im_start|>assistant\n{raw}`,
  and so on. So the record is enough to see exactly what each line was an answer to.
- **What it proves.** Every entry carries `prev`, the sha256 of the entry before it, so the
  sha256 of the last entry is a fingerprint of the whole file. Two copies with the same
  fingerprint hold the same story, and a changed, missing or moved entry shows. It is still our
  server's account of what the chain computed. Each line names its transaction and blocks: the
  explorer shows them for about half an hour, and re-running the chain's blocks gives the same
  words, but the old blocks aren't published anywhere yet.
- A turn's number can appear twice, rarely: the driver was stopped just after it wrote a line,
  and wrote that turn again when it came back. Both lines were computed on the chain.
- **Keeping a copy.** `node llm/story-backup.cjs` fetches what's new, adds it to
  `~/.config/neuron/story-backup/story.jsonl`, and reads the whole copy to check that every
  entry follows the one before it. Run it again whenever; it only adds.

## The story so far

Every chapter starts again from what the model is told about the cast, so it knows nothing of
the chapters before it. Set `STORY_SO_FAR=1` on the service and a chapter's first question
begins with the narrator's last line of the chapter before, word for word as readers saw it:

> The story so far: The three friends carefully examine the new rock, looking for any signs of
> other treasures. The story goes on: On a windy day, the three friends went out to play again.
> (Lily keeps talking about rocks.) What happens next?

- **What is carried.** One line, the narrator's last in the chapter that just ended (a full
  chapter ends on the narrator's turn). A line that answered a reader's question is carried
  like any other. Nothing new is computed for it and no turn is spent on it. A story's first
  chapter has nothing to carry and starts as it does with this off ("The story begins: …").
- **Across a restart.** The line is saved with the story (`TERMINAL_STATE`). A stop opens a new
  chapter, and that chapter carries the narrator's last line of the one the stop cut short. So
  does a chapter started over after a failed turn. If the narrator hadn't written in the
  chapter yet, the line that chapter carried is carried again. The first chapter after the
  deploy that brings this in carries nothing, because the state saved before it holds no line.
- **In the record.** The `chapter` entry holds the line as `sofar`, and the chapter's first
  `question` holds it too, so "what the model read" (above) needs nothing more. The picks page
  shows it wherever it shows that question.
- **What it does.** In test stories on local chains (three with it and three without, 23
  chapter changes each), a quarter of the less common words in a chapter's last narrator line
  came back in the next chapter, against 8% without it. So a chapter picks up where the last
  one stopped more often than before. It is one line of memory and doesn't make a plot.
- **Switching it off.** Unset the variable and deploy. The next chapter starts as before.

To try it on your machine: `node llm/terminal.cjs --model smollm2-360m-instruct --so-far`.

## Readers' picks

Set `READER_PICKS=1` on the service and readers can say which of the model's lines are good. At
`https://neuronnetwork.dev/picks/` a reader connects a Solana wallet, is given ten lines of the
story, marks each one good, not good or not sure, and their wallet signs all ten picks at once.
The terminal page links to it while it's on. It needs the record of the story (above), and the
site has to pass `/feed/picks` through (`deploy/site/Caddyfile`), so deploy the site with it.

- **The reader doesn't choose the lines.** The driver (`llm/picks.cjs`) deals them. Lines that
  other readers have begun on come first, oldest first, and the rest are drawn at random from
  the newest 3,000 lines of the record (about nine hours of story). A line stops being dealt
  once three readers have marked it good or not good; "not sure" doesn't count towards the
  three. A wallet is never given the same line twice. Each line comes with up to four lines of
  its chapter before it and the question the model was asked.
- **What the reader signs.** A plain-text message that lists the ten lines by turn number with
  the pick beside each, then `Sheet`, the wallet, this chain (its genesis blockhash) and the
  time. `Sheet` is the sha256 of the ten lines' own hashes in the record of the story, joined
  by newlines in the order dealt, so the picks can't be moved onto other lines. Signing costs
  nothing, moves no funds, and needs no balance on any network.
- **Who checks it.** The driver: that the wallet was dealt exactly those ten lines, the
  signature against the wallet, the chain, and that the message is under five minutes old. The
  chain doesn't check a wallet's signature itself yet, and nothing about a pick goes on chain.
- **The log.** Every signed set of ten is added to `/data/picks.jsonl`, beside `TERMINAL_STATE`
  (or the file `TERMINAL_PICKS` names), and counts only once it's written there. Anyone can
  read it at `https://neuronnetwork.dev/feed/picks`. An entry holds the wallet, the chain, the
  sheet, when it was dealt, each line (`n`, its hash in the record as `entry`, the `pick`), the
  `message` and the `signature`. That is enough by itself to check that the wallet made those
  picks. Like the record of the story, every entry carries `prev`, the sha256 of the entry
  before it.
- **Limits.** A set of ten needs at least one line marked good or not good. A reader has 30
  minutes to send the ten they were given, and asking again in that time gives the same ten. A
  wallet may send 20 sets in 24 hours; one address on the network gets 12 new sets every ten
  minutes; 500 sets can be out at once for everyone. The limits are in `llm/picks.cjs`. Each
  post to `/feed/picks` also counts as five calls against the `/rpc` allowance above.
- **Across a restart.** The driver rebuilds what can be dealt from the end of the record, who
  has read what from the log, and the sets readers were in the middle of from `TERMINAL_STATE`.
- **Keeping a copy.** `node llm/picks-backup.cjs` fetches what's new, adds it to
  `~/.config/neuron/picks-backup/picks.jsonl`, and checks every entry and signature in the
  copy. With a copy of the story beside it (`llm/story-backup.cjs`), it also checks that every
  line picked is a line of that story. Run it again whenever; it only adds.
- **What it's for.** Picks say which lines readers think are good, so a later version of the
  model can be trained on those. Nothing is paid for a pick, and the page doesn't say otherwise.
- **Switching it off.** Unset the variable and deploy: the picks page says picks aren't open,
  the terminal page drops its link, and the log stays where it is.

To try it on your machine: `node llm/terminal.cjs --model smollm2-360m-instruct --picks` and
`npm run site`, then open `http://localhost:4173/picks/` in a browser with a wallet.

## Readers' characters and profiles

Set `READER_CHARACTERS=1` on the service and a reader with a Solana wallet can put a character
of their own into the story. Connecting the wallet gives them a profile: a display name if
they want one, one character, and a public count of what the wallet has done here. The reader
types the character's name and makes three picks, and the form reads as the sentence it makes:
"Mia is a shy cat who loves the moon." Their wallet signs it, and the character goes into the
story. The site has to pass `/feed/profile` and `/feed/profiles` through
(`deploy/site/Caddyfile`), so deploy the site with it. While it's on, the homepage's main
button reads "Put your character in the story", with three steps under the live story.

- **What a character is made of.** A name of 2 to 12 letters, one of seven words for what it is
  like (kind, shy, clever, silly, sleepy, bold, happy), one of seven for what it is (girl, boy,
  dog, cat, robot, dragon, bear), and one thing it loves from the 52 topics the model is known
  to write about (`llm/cast.json`). Only the name is typed.
- **What a name may be.** Letters only, written the way a name is ("mia" becomes "Mia"). It
  can't be Lily, Ben, Max or Narrator, and it passes the word list a reader's question does
  (`llm/asks.cjs`), with the worst words also looked for inside it. No list of words catches
  everything. A name that gets past it is in the story, on the page and on the chain for good.
- **One character each.** A wallet has one character. On the story page the reader can change
  it while it isn't in line or in the story, and send it back in ten minutes after its last
  visit ended.
- **What the reader signs.** One plain-text message: the display name if there is one, the
  character as a sentence, whether to send it into the story, the wallet, this chain (its
  genesis blockhash) and the time. Making a character and sending it in is one signature, and
  so is each later visit or change. Signing costs nothing, moves no funds, and needs no balance
  on any network.
- **Who checks it.** The driver (`llm/profiles.cjs`): the signature against the wallet, the
  chain, and that the message is under five minutes old. The chain doesn't check a wallet's
  signature itself yet.
- **The display name.** Optional, 2 to 20 letters or numbers with single spaces, hyphens or
  underscores between them, and one wallet per name. It can't hold our name or words such as
  "official", "admin" or "support", or a word from the list above. It is shown on the site and
  never goes to the model. Without one, the profile shows a short form of the wallet address.
  The reader sets it on `https://neuronnetwork.dev/profile/`.
- **The visit.** Characters wait in a line (`llm/guests.cjs`). When one's turn comes, the story
  gives it three turns: the narrator brings it in, it says a line about the thing it loves,
  and one of the friends welcomes it. Then the next one comes in. With ten or more waiting, a
  visit is two turns and nobody answers. A turn that comes up empty is tried once more. A
  visit never takes the turn that opens a chapter. Readers' questions wait while a visit is
  under way.
- **What the model is asked.** `A new friend comes to play: Mia, a shy cat who loves the moon.
  What does Mia the cat do? Describe what they do, not what they say.` Then `Mia says hello to
  Lily. What does Mia say about the moon?` Then `What does Ben say to welcome Mia?` The
  questions go on chain with the answers, like every turn's. Lines of a visit are held to
  what a reader may ask, as answers to readers' questions are. The wallet's address and the
  display name are not in those transactions.
- **On the page and in the record.** A character's own line has `who: "guest"` and its `name`.
  Every turn of a visit carries `guest` (the name, what it is, which step, the wallet, and the
  display name if there is one), on the feed and in the record of the story, so the record
  alone says which lines were a reader's character's and whose. The story page shows "Zed
  sends in Mia, a shy cat who loves the moon" above the turn that brings it in, with a link
  to that reader's profile.
- **The profile.** `GET /feed/profile?wallet=<address>` gives a wallet's profile: its name, its
  character and where that is (in line with how many ahead, in the story now, or neither, and
  how long until it can go back), its visits and the lines of the latest ones, its questions
  for the cast with the answers, and how many lines it has marked. Anyone can read anyone's,
  at `https://neuronnetwork.dev/profile/?wallet=<address>`. A wallet that has only asked a
  question or marked lines has a profile too, without a character. A wallet that has done
  nothing here gets `{"none": true}` with a 200, not a 404: every reader's wallet starts
  that way, and a browser writes a 404 into its console as an error.
- **The log.** Every signed profile and every finished visit is added to
  `/data/profiles.jsonl`, beside `TERMINAL_STATE` (or the file `TERMINAL_PROFILES` names), and
  a profile counts only once it's written there. Anyone can read it at
  `https://neuronnetwork.dev/feed/profiles`. A profile entry holds the wallet, the name, the
  character, whether it was sent in, the chain, the `message` and the `signature`, which is
  enough by itself to check that the wallet chose it. A visit entry holds the wallet, the
  character and its lines. Every entry carries `prev`, the sha256 of the entry before it.
- **Keeping a copy.** `node llm/profiles-backup.cjs` fetches what's new, adds it to
  `~/.config/neuron/profiles-backup/profiles.jsonl`, and checks every entry and signature in
  the copy, and that each visit is of a character its wallet had signed. With a copy of the
  story beside it (`llm/story-backup.cjs`), it also checks that every line of a visit is that
  turn's line in the story. Run it again whenever; it only adds.
- **Limits.** One character in line per wallet, and ten minutes after a visit before the next.
  A change that doesn't send the character in: one a minute per wallet. Six signed profiles in
  ten minutes and 40 in a day from one address on the network, and 300 characters waiting for
  everyone. Each post also counts as two calls against the `/rpc` allowance above. The limits
  are in `llm/guests.cjs` and `llm/profiles.cjs`.
- **How many it can take.** A visit is three turns, 10 to 15 seconds on a laptop with turns
  paced 0.8 s apart, and longer at the live story's pace. While characters wait, the story is
  one visit after another and the friends only welcome them.
- **Across a restart.** The driver rebuilds the profiles from the log, and what each wallet
  asked and marked from the questions' and picks' logs. The line, and when each character was
  last in the story, are saved with the story (`TERMINAL_STATE`). A visit a stop cut short
  starts over.
- **Rewards.** Nothing is paid for a visit, a question or a pick, and the site doesn't say
  otherwise. The profile only keeps count.
- **Switching it off.** Unset the variable and deploy: the story page's form goes, the
  homepage's buttons lead to watching the story, the profile page says profiles aren't open,
  characters still in line are dropped, and the log stays where it is.

Tried on one computer with a test wallet in a browser, on a phone-sized and a desktop-sized
screen: a character made and sent in with one signature, changed, sent back in after the wait,
a display name set, a second reader watching it arrive, and the profiles rebuilt after a
restart.

To try it on your machine: `node llm/terminal.cjs --model smollm2-360m-instruct --characters`
and `npm run site`, then open `http://localhost:4173/terminal/` in a browser with a wallet.

## Reporting to Solana (settlement)

With these service variables the node posts a checkpoint of the chain (slot, blockhash, state
root) to the `neuron_settlement` program on Solana about once a minute (every 150 blocks):

- `SETTLEMENT_RPC_URL`: the Solana RPC, e.g. `https://api.devnet.solana.com`. It stays in the
  environment (the node reads it there), so an API key in it is never written to the volume.
- `SETTLEMENT_SEQUENCER_KEY`: the sequencer's keypair (the JSON array). It signs and pays for
  each checkpoint, about 5,000 lamports, so it needs a little SOL. It's written outside the
  volume at each start.
- `SETTLEMENT_CHAIN_ID` (default 1) and `SETTLEMENT_EVERY_BLOCKS` (default 150).

The chain is registered once, from your machine, with the settlement program's admin key (its
upgrade authority), which never goes on the server. Until then the node logs `not initialized`
and waits. Take the genesis values from `https://neuronnetwork.dev/rpc/info` (`genesis.blockhash`,
`genesis.stateRoot`), write a config with the same `[settlement]` section (`data_dir` is unused),
and run:

```bash
rollup/target/release/neuron-node init-settlement --config settle.toml \
  --admin ~/.config/neuron/devnet-deployer.json \
  --genesis-blockhash <genesis.blockhash> --genesis-state-root <genesis.stateRoot>
```

where `settle.toml` is:

```toml
data_dir = "unused"

[settlement]
solana_rpc_url = "https://api.devnet.solana.com"
chain_id = 1
sequencer_keypair = "/path/to/terminal-sequencer.json"
```

The node then logs `settlement: synced` and each checkpoint it posts. A checkpoint is the
sequencer's claim: anyone can follow the chain's history on Solana, but until fraud proofs exist
nobody can challenge one (see `programs/neuron_settlement`).
