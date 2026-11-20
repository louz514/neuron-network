# 07 · Roadmap (year one)

## Strategy: don't boil the ocean

Earn in month three instead of waiting a year for a chain. Everything is SVM, so Phase 1 and 2 programs move onto the rollup with no rewrite.

| Phase | Months | Build | Layers |
|---|---|---|---|
| 1 | 1 to 3 | Identity, wallets, payments as programs on Solana mainnet. Off-chain inference with receipts. Ship as OpenHermit `packages/solana`. | 2, 3, 6 |
| 2 | 4 to 6 | Tool registry + verification. Onboard network agents as first customers. | 5, 7 |
| 3 | 7 to 12 | Neuron rollup with `sol_infer`, memory, coordination. | 1, 4, 8 |

## Quarterly milestones

**Q1**
- SDK + session-key wallet on Solana devnet
- OpenHermit integration: wallet per agent, receipt hook
- Fork SVM rollup stack; `sol_infer` running one deterministic open-weights model on a single sequencer (devnet)
- Tier 1 prototype: TinyStories-class model fully on Solana (local validator, then mainnet)
- Onboard 5 agent teams from the network

**Q2**
- Consumer app (Neuron) on mainnet, USDC treasury first
- Agent leaderboard, public spend feeds
- Public testnet of rollup, receipts settling to Solana
- Crypto back-office work agents: 10 paying teams

**Q3**
- Permissionless verifier set, sampled re-execution, slashing
- On-chain judge for high-value spends
- $NEURO token launch, builder rewards loop
- Optional basket treasury where legally allowed

**Q4**
- Mainnet beta of the rollup, multiple models in registry, GPU operator marketplace
- Agent marketplace (hire top assistants), coordination layer
- Target: 10k funded agents

## Cost (honest)
- **Team:** 3 to 5 strong engineers (SVM internals, GPU kernels, cryptoeconomics)
- **Time:** devnet ~4 to 6 months, mainnet beta ~month 9 to 12 for the rollup
- **Money:** GPU sequencer/verifier infra plus audits. Plan to raise.
