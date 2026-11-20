# 09 · Research and sources

## Inspiration projects

### NVDA CHAIN (https://nvdachain.com/)
- "AI-native L3 rollup" on the Arbitrum stack, 250 ms blocks, EVM-equivalent. Tagline: "Compute is gas."
- Executes on NVDA CHAIN, settles to Robinhood Chain (Ethereum L2), final on Ethereum. BoLD fraud proofs day one; Phase 2 GPU ZK proving.
- Native gas = Robinhood NVDA Stock Token. Fees quoted in USD compute units, converted via keeper every 5 min. Chainlink in market hours, Uniswap TWAP otherwise. ERC-4337 paymasters for USDC.
- Features: scoped rate-limited agent session keys, per-call agent micropayments.
- Gaps: no revenue/token distribution described, no named team, Discord/GitHub "STANDBY," no usage metrics.
- **Note:** Stock Tokens unavailable to US persons and restricted in Canada, UK, Switzerland.
- What we took: compute-is-gas, USD-priced compute units, agent session keys, fraud-proof rollup pattern.

### SLM (https://github.com/chatslm-io/solana-language-model)
See [03-llm-on-solana.md](03-llm-on-solana.md).

### OpenHermit (https://github.com/HCF-STUDIOS/openhermit)
See [04-openhermit-integration.md](04-openhermit-integration.md).

## Determinism and verifiable inference research
- EigenAI: Deterministic Inference, Verifiable Results: https://arxiv.org/abs/2602.00182
- VeriLLM: publicly verifiable decentralized inference (~1% verification cost): https://arxiv.org/abs/2509.24257
- Bit-Exact AI Inference Verification Without Performance Tradeoffs: https://arxiv.org/abs/2606.00279
- LLM-42: scheduling-based deterministic inference: https://arxiv.org/abs/2601.17768
- Vosti: verifying deterministic LLM inference: https://arxiv.org/abs/2609.38981

## SVM rollups / runtime limits
- MagicBlock Ephemeral Rollups runtime limits (1.4M CU/tx, 64KB tx, 10MiB accounts): https://docs.magicblock.gg/pages/ephemeral-rollups-ers/introduction/runtime-limits

## Ecosystem context
- Solana Foundation on agentic internet (15M on-chain agent payments, Mar 2026): https://www.coindesk.com/business/2026/03/25/solana-bets-on-ai-agents-foundation-says-network-is-becoming-core-infrastructure-for-agentic-internet
- Solana Foundation "Agent Skills" toolkit (Apr 2026): https://beincrypto.com/solana-foundation-launches-toolkit-for-ai-agents
- Alchemy, How to build Solana AI agents in 2026: https://www.alchemy.com/blog/how-to-build-solana-ai-agents-in-2026

## Naming conflict sources
- Synapse Protocol (SYN): https://coinmarketcap.com/cmc-ai/synapse-2/what-is/
- Synaptik: https://synaptik.gitbook.io/synaptik/basics/overview
- Neuron (NRN) / ArenaX: https://www.mexc.com/tokens/NRN
