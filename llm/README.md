# Neuron LLM

A language model that runs on Solana: weights in an account, every token computed by a
Solana program, with integer-only math so every validator gets the same answer.

| Path | What it is |
|---|---|
| `core/` | `neuron-llm-core`, a `no_std` crate compiled into both the program and the host tools: model and session layouts, Q16 fixed-point math, int8 matmul kernels (reference and packed for SBF bytecode), and the forward pass, one layer per call |
| `core/src/host/` | Host only (feature `host`): llama2.c checkpoint loader, tokenizer, float32 reference (a port of `run.c`), and the converter to the on-chain format |
| `cli/` | `neuron-llm`: `float`, `convert`, `int`, `compare`, `pieces` |
| `fetch.sh` | Downloads the v0 weights (karpathy/tinyllamas stories260K, MIT) and checks their SHA-256 |
| `../rollup/programs/neuron_llm/` | The Solana program. Default build: plain bytecode (Solana). `--features sol-infer`: the rollup's matmul syscall |
| `../rollup/sequencer/tests/llm.rs` | End to end on the real SVM: upload, finalize, generate, compare with the host token for token, and a lockstep check of the whole session after every layer |

```bash
npm run llm:fetch
npm run llm -- float              # reproduces llama2.c's reference story exactly
npm run llm -- compare            # where float and integer diverge
npm run llm:build-programs
npm run llm:test
```

Measured: 1.91 transactions per token in plain bytecode (2.09M CU), 0.25 on the rollup
(0.33M CU, with `sol_infer_attn_i8` and `sol_infer_classify_i8`). stories15M, which needs two
accounts, runs on the rollup at 1.8 transactions (2.07M CU) per token. Details, the program's instructions and mainnet
costs: `site/docs/llm.html`.

## Scorecard

```bash
npm run llm:fetch      # also fetches stories15M, its tokenizer and the held-out stories
npm run llm:eval       # scores stories260K and stories15M, then writes llm/scorecard/README.md
npm run llm -- eval --ckpt stories15M.bin --tok tokenizer.bin   # one model
```

`neuron-llm eval` measures a model on the integer path the program runs (the same `step` and
`logits` code): bits per byte on 300 held-out stories from TinyStories' official validation
split (float32 alongside, to show what the integer math costs), and how its own stories turn
out from fixed prompts and seeds. Results go to `llm/scorecard/<model>.json`;
[`scorecard/README.md`](scorecard/README.md) is the table.

## Live

```bash
npm run llm:build-programs
npm run llm:live -- --prompt "Once upon a time" --per-block 34   # or --greedy, --seed N, --tokens 256
```

`live.cjs` starts a throwaway `neuron-node` (generated keys, the program at genesis) in
`rollup/target/llm-live`, uploads and finalizes the model, starts a session, and sends a
batch of Step transactions on every block while printing tokens as they land. Step
transactions don't name a position, so a batch runs back to back in one block.

## Agent terminal

```bash
NEURON_FETCH_SMOLLM2=1 sh llm/fetch.sh                        # SmolLM2-360M-Instruct, 724 MB
llm/target/release/neuron-llm convert --hf smollm2-360m-instruct --ctx 2048
npm run terminal -- --model smollm2-360m-instruct             # live, feed on :4174 for site/terminal
npm run terminal -- --model smollm2-360m-instruct --turns 60 --seed 12 --record site/terminal/recorded.json   # the site's replay
node llm/story-check.cjs                                      # a scripted story on chain, checked against the host
```

`terminal.cjs` runs Lily, Ben, Max and a narrator on a local rollup node. With a chat model
(SmolLM2) the model is placed in the node's first block, the whole story is one session
(`story.cjs`: append a question, run Steps that bring only the accounts each layer reads,
two blocks' worth in flight without waiting for each other, rewind what the line didn't use), and `neuron-llm encode` is the tokenizer. With
`--model stories15M` or `stories260K` it's the older setup: one session per character,
restarted each turn with the story so far, and the JS tokenizer in `chain.cjs`. Try prompts on
the host first with `neuron-llm chat --hf smollm2-360m-instruct --script FILE.json`. See
`site/docs/llm.html#terminal`.

## Real clusters

```bash
sh llm/deploy.sh devnet                         # keys: ~/.config/neuron/devnet-deployer.json, neuron_llm-program.json
node llm/run-chain.cjs --cluster devnet --greedy   # uploads + locks the model once (llm/weights/devnet-state.json), verified story
```

`RPC_URL=http://127.0.0.1:18899 sh llm/deploy.sh localnet` and `--cluster localnet --url ...`
run the same flow against a local `solana-test-validator`.

Devnet now takes a deploy or an upgrade only in the newer program format (sBPFv3), and
`deploy.sh` sends the regular build, so devnet refuses it. Build with Solana CLI 4.3 or newer
and deploy that file instead:

```bash
cargo build-sbf --arch v3 --manifest-path rollup/programs/neuron_llm/Cargo.toml --sbf-out-dir rollup/target/deploy-v3
solana program deploy rollup/target/deploy-v3/neuron_llm.so --program-id ~/.config/neuron/neuron_llm-program.json --url devnet --keypair ~/.config/neuron/devnet-deployer.json
```

A bigger file needs the program's space extended first, by at least 10,240 bytes, in a
transaction of its own (`solana program extend`). Devnet runs the build from commit `40c06b5`,
which has the session fix from `256e668`, since 2026-12-09 (slot 531276501, 153,552 bytes, SHA-256
`026661549f399fd661f930bf3345ead066d9131b53d080ded554f43684a42078`). Before that upgrade, the
vault's 34 tests and its six-payment demo with devnet's judge passed on a 4.4.2 local validator
running that file with devnet's features.

```bash
node llm/close.cjs <account> --cluster devnet         # dry run: what it is, its deposit, its authority
node llm/close.cjs <account> --cluster devnet --yes   # close it; the deposit goes to the keypair (or --to)
```

`close.cjs` closes a session, or a model whose upload was never finished, and returns the
rent deposit. A finalized model can't be closed. Accounts recorded in
`llm/weights/<cluster>-state.json` (the locked model, the verified sessions the site links to)
need `--force`.

## Profiling

The core reports each stage of a layer to a `Probe` (a no-op that compiles away). The
program's `profile` feature reads the compute meter at each stage and logs the totals:

```bash
# build neuron_llm_profile.so / neuron_llm_rollup_profile.so with --features profile[,sol-infer], then:
cargo test --release --manifest-path rollup/Cargo.toml -p neuron-sequencer --test llm llm_profile -- --ignored --nocapture
```
