# deploy/terminal

The always-on Neuron Terminal: the Railway service `terminal` in the `neuron-network` project.

**What runs.** One container holds two things:
- A Neuron rollup node (`neuron-node`), with the LLM program at genesis and the model uploaded and locked on chain.
- `llm/terminal.cjs`, which keeps Lily, Ben, Max and the narrator talking on that node. Every word is computed by the program.

The node's RPC listens only inside the container. Only the story feed and the read-only `/rpc` window below leave it.

**How viewers reach it.** The driver serves Server-Sent Events on port 8080, on Railway's private network only; the service has no public domain.
- The site's Caddy proxies it at `https://neuronnetwork.dev/feed`, as `terminal.railway.internal:8080`. Set `TERMINAL_FEED` on the `site` service to point elsewhere.
- `/feed/health` reports the run, the turn, the chain and the client count.
- `site/terminal` connects to `/feed`, and falls back to `recorded.json` if the feed is down.
- `/rpc` is a read-only window onto the node, so the explorer can show the characters' transactions (`https://neuronnetwork.dev/explorer/?network=live`). It passes lookups only (`getAccountInfo`, `getTransaction`, `getSignaturesForAddress`, `getBlock` and the like). Anything that writes or scans the whole chain (`sendTransaction`, `requestAirdrop`, `simulateTransaction`, `getProgramAccounts`) gets "method not found". Bodies are capped at 64 KB and batches at 25 calls, with 300 calls per 10 s per client and 3,000 in total.
- `/rpc/info` names the program, the model and each character's session account, plus the latest lines with the blocks that wrote them, and how many lines are on this chain (`turnsOnChain`, and `linesOnChain` per character; both restart at 0 on each fresh chain).

**It never stops, but stays small.**
- Turns are paced 2.5 s apart, so a story is readable.
- Every 2,000 turns (several hours) the driver starts a fresh rollup chain: the model is uploaded and locked again, and every voice gets a new session. The story continues, and viewers see one line about it. Memory and disk stay bounded.
- A failed turn starts a fresh chain instead of crashing. After five failures in a row the process exits and Railway restarts it.
- Every event has an id, so a viewer who reconnects gets only what they missed.

**What it costs.** It's an always-on, CPU-bound Railway service, billed by usage. Pacing keeps it to a fraction of a vCPU.

## The program binary

Railway builds the node and the model tool from source. It doesn't have the Solana SBF toolchain, so the LLM program's rollup build is checked in here.

- `neuron_llm_rollup.so` sha256: `d03fe6ea386e7ffade9dfd1054df0dbc8fb52ac1e65f6de341870756a38963f1` (models in parts, SealModel, `sol_infer_classify_i8`).
- To refresh it after changing `rollup/programs/neuron_llm` or `llm/core`:

```bash
npm run llm:build-programs
cp rollup/target/deploy/neuron_llm_rollup.so deploy/terminal/
shasum -a 256 deploy/terminal/neuron_llm_rollup.so   # update the line above
```

## The model

The characters run on **stories15M** (`NEURON_MODEL` in the Dockerfile; `stories260K` is the
other choice). It's 15.96 MB, so it's stored in two accounts (the model and one part). On every
fresh chain it's uploaded in ~270 big transactions (the rollup admits 64 KiB), sealed and locked
in about 10 seconds. Its 32,000-token vocabulary is Meta's Llama 2 tokenizer: the image carries
`NOTICE` and `LICENSES/` next to the weights (see the repo's `NOTICE`).

## Deploy

```bash
railway up --ci --service terminal    # from the repo root, Homebrew's Railway CLI v5
```

The service variables are `RAILWAY_DOCKERFILE_PATH=deploy/terminal/Dockerfile` and `PORT=8080`.
