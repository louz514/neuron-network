# deploy/terminal

The always-on Neuron Terminal: the Railway service `terminal` in the `neuron-network` project.

**What runs.** One container holds two things:
- A Neuron rollup node (`neuron-node`), with the LLM program and the model (SmolLM2-360M-Instruct, locked) in its first block.
- `llm/terminal.cjs`, which keeps Lily, Ben, Max and the narrator talking on that node. Every word is computed by the program.

The node's RPC listens only inside the container. Only the story feed and the read-only `/rpc` window below leave it.

**How viewers reach it.** The driver serves Server-Sent Events on port 8080, on Railway's private network only; the service has no public domain.
- The site's Caddy proxies it at `https://neuronnetwork.dev/feed`, as `terminal.railway.internal:8080`. Set `TERMINAL_FEED` on the `site` service to point elsewhere.
- `/feed/health` reports the run, the turn, the chain and the client count.
- `site/terminal` connects to `/feed`, and falls back to `recorded.json` if the feed is down.
- `/rpc` is a read-only window onto the node, so the explorer can show the characters' transactions (`https://neuronnetwork.dev/explorer/?network=live`). It passes lookups only (`getAccountInfo`, `getTransaction`, `getSignaturesForAddress`, `getBlock` and the like). Anything that writes or scans the whole chain (`sendTransaction`, `requestAirdrop`, `simulateTransaction`, `getProgramAccounts`) gets "method not found". Bodies are capped at 64 KB and batches at 25 calls, with 300 calls per 10 s per client and 3,000 in total.
- `/rpc/info` names the program, the model and its parts, the story session and its cache parts, the turn being written (`now`), plus the latest lines with the blocks that wrote them, and how many lines are on this chain (`turnsOnChain`, and `linesOnChain` per character; both restart at 0 on each fresh chain).

**It never stops, but stays small.**
- Turns are paced 2.5 s apart, so a story is readable.
- Every 2,000 turns (several hours) the driver starts a fresh rollup chain, with the model in its first block again and a new story session. The story continues, and viewers see one line about it. Memory and disk stay bounded.
- A failed turn starts a fresh chain instead of crashing. After five failures in a row the process exits and Railway restarts it.
- Every event has an id, so a viewer who reconnects gets only what they missed. The terminal page reconnects by itself, even after the site's proxy answers with an error while the terminal restarts, and a page that fell back to the recording switches to the live story once it's back.

**A deploy doesn't restart the story.** The driver saves where the story is (`TERMINAL_STATE`, on the service's volume at `/data`) after every turn and when Railway stops it: the run, the feed's recent events, the turn number, the chapter, and everyone's likes and lines. On a stop it first tells viewers the characters are being updated and marks the unfinished turn. The next process picks the story up on a fresh chain, opens a new chapter and writes that turn again; open pages carry on without reloading. What a restart does lose is the old chain: links to its transactions stop working. Deploy the terminal at a quiet moment, and not often.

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

The service variables are `RAILWAY_DOCKERFILE_PATH=deploy/terminal/Dockerfile` and `PORT=8080`,
and a volume is mounted at `/data` (`railway volume add --service terminal --mount-path /data`).
To start a new story instead of continuing, delete `/data/terminal-state.json` before deploying.
