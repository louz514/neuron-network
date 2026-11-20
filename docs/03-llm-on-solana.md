# 03 · Running an LLM on Solana

## Starting point: SLM (chatslm-io/solana-language-model)

- Weights stored in Solana accounts, inference executed by an on-chain Solana program.
- Fixed layout: 4 layers, hidden dim 128, vocab 8,196, 16-token context. GGUF checkpoint with pinned identity (repo, commit, file, SHA-256, size).
- Stack: TypeScript / Node 24, Next.js UI, Rust program (Solana platform-tools v1.58), Playwright.
- Reported one local run: 1 forward pass = 1,176 model commands = 150 transactions = 1 output token.
- 0 stars, 7 commits, no releases, no stated license, no training data disclosed, no business model.
- **Verdict:** proof of concept for verifiable on-chain inference. Not usable as-is. Its best reusable ideas are model pinning and the on-chain program as a referee.

## Why the current design is slow

Solana limits (approx.): ~1.4M compute units per transaction, ~1,232-byte transactions, ~10MB max account, no native floating point. Soft-float eats the budget.

## Fixes inside the current design

1. **Integer-only math:** int8/int4 quantization, fixed-point. Biggest single win.
2. **Fuse kernels:** pack as many matmul rows per tx as the budget allows; use address lookup tables to touch more weight accounts.
3. **Shard for parallelism:** split each layer's weights across accounts so chunks run in parallel in the same slot.
4. **KV cache in an account:** reuse attention state per token.

## Why a 7B "regular LLM" can't run fully on mainnet (rough math)

- Weights: ~3.5GB at int4 = 350+ accounts
- Compute: ~7B multiply-adds per token; a tx does low hundreds of thousands, so tens of thousands of txs per token
- A 200-token reply = hours of blocks and very high cost

Rule of thumb: **each token needs ~1 multiply-add per parameter.**

## The three tiers (all estimates, validate in prototype)

| Where | Model size | Speed | Trust |
|---|---|---|---|
| **Tier 1:** Solana mainnet | 1M to 30M params | ~3 sec/token | Fully on-chain |
| **Tier 2:** Neuron rollup, native CPU int matmul syscall | 0.5B to 1.5B | a few tokens/sec | Every node re-executes |
| **Tier 3:** Neuron rollup + GPU `sol_infer` | 7B to 70B | normal LLM speed | Sampled verification + slashing |

### Tier 1: a whole LLM fully on Solana mainnet
- TinyStories-class model (1M to 30M params) = ~4 to 100 txs per token.
- 8M params at int8 = ~8MB, fits one account. Rent-exempt storage on the order of tens of SOL, one-time.
- One layer per slot with parallel txs: ~8 slots, ~3 sec/token for 8 layers.
- Quality: simple coherent English, short replies. A real, complete LM with weights and inference fully on mainnet.
- **Headline:** "the first real LLM running entirely on Solana."
- Path: fork SLM, port/train TinyStories model, int8, fused kernels.

### Tier 2: the sweet spot
- Native integer matmul syscall on our rollup runs as optimized CPU code instead of bytecode.
- CPUs do billions of int8 multiply-adds per sec: 0.5B to 1.5B models (Qwen / Llama-1B class) at a few tokens/sec.
- **Determinism for free:** integer math on CPU is bit-exact, so every validator can re-execute. A real blockchain, not just receipts.
- 1B params at int4 = ~500MB across accounts (raise account limit on rollup).
- Good for summaries, classification, simple chat, tool picking, spend approvals.

### Tier 3: frontier-size via GPU `sol_infer`
- Deterministic GPU kernels (custom kernels, pinned drivers, canonical reduction orders) so verification becomes a byte-equality check.
- Sampled re-execution by staked verifiers + slashing.

### Routing
Small decisions run fully on-chain, big thinking goes to GPUs. Users never notice.

## Determinism: the hard problem and why it's solvable now

- GPU non-determinism comes from floating-point non-associativity in reductions (matmul, attention, norm).
- EigenAI: bit-exact on fixed GPU architectures; one honest replica detects fraud.
- Newer research: bit-exact re-computation across different NVIDIA GPUs via software emulation.
- VeriLLM: verification at ~1% of inference cost.

## Other trust options considered

- **Optimistic inference:** receipt + bond + challenge, bisect to one step, re-run on chain. (Chosen core pattern.)
- **ZK proofs (zkML):** strongest, slow/expensive today. Phase 2+.
- **Task-sized on-chain judge:** tiny classifier that approves/blocks spends above a threshold. Fits current SLM design after int + fusion work.
- **Inference receipts only:** hashed (model, input, output) per call. ~90% of trust story at ~1% of cost. Ship first.

## Picks so far
- Receipts now, on-chain judge as a later feature
- Optimistic inference + task-sized judge
- Tier 1 as headline, Tier 2 as product, Tier 3 for heavy tasks
- Optional: reach out to SLM team as verification arm (cheap side bet)
