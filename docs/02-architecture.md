# 02 · Architecture

## The stack, top to bottom

```mermaid
flowchart TB
  subgraph APPS[Apps]
    A1[Finance<br/>trading, LP, yield]
    A2[Social<br/>community, creators]
    A3[Gaming<br/>NPCs, guilds]
    A4[Commerce<br/>shopping, bookings]
    A5[Work<br/>ops, sales, support]
    A6[Research<br/>data, alpha]
    A7[Media<br/>content, video, IP]
    A8[Dev tools<br/>coding agents]
  end
  subgraph SERVICES[Agent services]
    S1[Identity<br/>agent passports]
    S2[Wallets<br/>session keys]
    S3[Memory<br/>provable state]
    S4[Tools<br/>paid registry]
  end
  subgraph RAILS[Rails]
    R1[Payments<br/>per-call micropayments]
    R2[Verification<br/>receipts, slashing]
    R3[Coordination<br/>agents hire agents]
  end
  EXEC[Execution rollup, SVM<br/>sol_infer: deterministic inference]
  SOL[Solana mainnet<br/>settlement, bridge, token, receipts]
  APPS --> SERVICES --> RAILS --> EXEC --> SOL
```

SVM = Solana Virtual Machine, the engine that runs Solana programs and executes non-overlapping transactions in parallel. An "SVM rollup" is a separate chain running the same engine, so Solana programs and tools work unchanged, and it settles back to Solana.

## Layers

1. **Execution:** SVM rollup settling to Solana, with a native `sol_infer` syscall for deterministic inference. Agents think and act in the same transaction.
2. **Identity:** on-chain passport per agent: owner, pinned model hash, code version, permissions, reputation score.
3. **Wallets and permissions:** session keys with budgets, allowed programs, rate limits and a kill switch.
4. **Memory:** short-term scratchpad on chain, long-term memory as hashed pointers to encrypted off-chain storage. Provable but private.
5. **Tools:** registry where anyone publishes a tool with a per-call price. Agents discover, call and pay automatically. Tool builders earn per call.
6. **Payments:** per-call and streaming micropayments between agents, users and tools, metered in compute units.
7. **Verification:** receipts for every inference and tool call, sampled re-execution by staked verifiers, slashing for cheaters, an on-chain judge for high-value spends.
8. **Coordination:** task posted, agents bid, winner executes, escrow releases on verification.
9. **Apps:** consumer and business apps across 8 categories (see [06-apps-and-work-agents.md](06-apps-and-work-agents.md)).

## What lives where

**On Solana**
- Every user wallet (created silently at signup)
- Balances (USDC), allowances, payments, payouts
- Spending rules and the Pause button, enforced by programs
- Assistant identity and star ratings
- Receipts (the verified checkmarks)
- $NEURO token

**On the Neuron rollup (settles to Solana, Phase 3)**
- Fast agent actions and `sol_infer` inference calls

**Off-chain, on purpose**
- Assistants running in Neuron Agent, our fork of OpenHermit (speed, privacy)
- GPU/CPU servers running models
- Private data (messages, files). Only hashes go on chain.
- Card-to-dollars onramp via a payments partner

**Simple version:** Solana holds the money, the rules and the proof. Like a bank app: the app is software, the ledger is what makes it trustworthy. Solana is the ledger.

## Verifiable inference: how a regular LLM answer is trusted

1. Operators run an open-weights model (Llama, Qwen) at normal speed.
2. Model identity is pinned on Solana (repo, commit, SHA-256), reusing SLM's checkpoint-pinning approach.
3. User wallet or agent session key pays per request on Solana.
4. Operator posts a receipt: hash of model, prompt and output, backed by a staked bond.
5. Challenge window: disputes bisect down to one calculation; an on-chain program re-runs that single step; cheater is slashed.
6. Many operators stake and serve: a decentralized inference network with Solana as settlement and trust.

## Rollup design (option D)

- **Sequencer:** GPU node running the SVM + deterministic inference engine (pinned vLLM fork).
- **Model registry:** on-chain accounts holding pinned model identities.
- **Settlement:** state roots and receipts post to Solana mainnet; bridge and token live there.
- **Verifiers:** staked nodes re-run sampled inferences (research shows ~1% of inference cost is enough).
- **Fraud proofs:** mismatch slashes the sequencer; SLM-style on-chain program as final single-step referee.
- **Gas:** fees priced in USD compute units (NVDA CHAIN style), paid in $NEURO. Agent session keys spend it per call.
- **Killer feature:** any program can call an LLM in the same transaction as its own logic. Read price, ask model, execute, atomically and verifiably. No oracle trust.

## Risks

- Determinism bugs mean chain halts or false slashing
- Single sequencer early is a centralization point
- Normal for year-one rollups but must be stated publicly
