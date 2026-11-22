# 10 · Open questions and next steps

## Decisions still open
- [ ] Tagline (A, B, C or D in [08-naming.md](08-naming.md))
- [ ] $NEURO ticker conflict check + trademark search for "Neuron Network"
- [ ] Rollup framework choice (fork Agave vs existing SVM rollup stack)
- [ ] Which open-weights model(s) for Tier 2 and Tier 3
- [ ] Treasury: USDC only, or compute-linked / stock basket later (compliance: tokenized stocks restricted in Canada and US)
- [ ] Onramp partner (card to USDC)
- [ ] Three launch verticals and a first partner for each
- [ ] Reach out to SLM team? (verification arm / acqui-hire)
- [ ] Team plan and raise

## Assumptions to validate with benchmarks
- [x] Actual CU per int8 multiply-add on Solana: ~23 CU naive (rollup/README.md); ~4.25 CU with the packed kernel in `llm/core` (disassembly, 2026-11-20)
- [x] Txs per token: measured for the v0 model (stories260K, 512 vocab) on the real SVM: 1.91 tx/token in plain bytecode, 0.25 on the rollup with `sol_infer_attn_i8` and `sol_infer_classify_i8` (0.27 before the classifier syscall) (`rollup/sequencer/tests/llm.rs`, 2026-11-21). Step transactions don't name a position, so many can land in one block: on mainnet a session is capped by the 12M CU per-account block limit (~5 tokens per block); on the rollup, `npm run llm:live` streams ~230–370 tokens/s from a live node with full blocks. Seconds per token on mainnet still to measure
- [ ] Txs per token for an 8M-param model (attention cost now dominates long stories; optimize before scaling)
- [x] Rent cost for weight accounts: ~2.19 SOL for the 313,751-byte v0 model, ~1.0 SOL per 256-token session (see site/docs/llm.html). CloseSession returns a session's deposit and CloseModel an unfinished upload's (`llm/close.cjs`); a finalized model's deposit stays locked. On devnet since 2026-11-22
- [ ] Tier 2 tokens/sec with a native CPU matmul syscall

## Next-step menu
- Fork SLM and prototype Tier 1 (TinyStories-class model) on local validator with measured numbers
- Spec the Neuron Agent integration against the real code
- Prototype: agent wallet + receipt hook on Solana devnet
- Spec Tier 2 matmul syscall and rollup config
- Pay-per-verified-task flow (escrow, verification, payout)
- Business dashboard mockup (agents, budgets, receipts, spend)
- Product brief + pitch deck
- Launch narrative and first X thread
