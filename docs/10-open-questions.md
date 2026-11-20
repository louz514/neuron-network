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
- [ ] Actual CU per int8 multiply-add on Solana (drives Tier 1 numbers)
- [ ] Txs per token and seconds per token for an 8M-param model
- [ ] Rent cost for weight accounts
- [ ] Tier 2 tokens/sec with a native CPU matmul syscall

## Next-step menu
- Fork SLM and prototype Tier 1 (TinyStories-class model) on local validator with measured numbers
- Spec OpenHermit `packages/solana` against the real code
- Prototype: agent wallet + receipt hook on Solana devnet
- Spec Tier 2 matmul syscall and rollup config
- Pay-per-verified-task flow (escrow, verification, payout)
- Business dashboard mockup (agents, budgets, receipts, spend)
- Product brief + pitch deck
- Launch narrative and first X thread
