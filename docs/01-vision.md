# 01 · Vision

## Origin

We started from two directions and merged them:

- **"Compute is gas"** (inspired by nvdachain.com): users fund AI agents, agents earn or spend autonomously, and compute is the unit of value.
- **Agent session-key wallet**: a wallet that gives agents scoped spending limits, sold to every agent team on Solana.

On their own, one is a story with no product and the other is a product with no story. Together they are one product with two sides. That grew into a full agentic layer on Solana: Neuron Network.

## The product

Users fund AI assistants from a treasury. Each assistant gets a scoped session key: budget, allowed actions, rate limits and a kill switch. Assistants pay per call for inference, data, trades and tools, and can also earn. Every action produces a verifiable receipt.

**Two sides, one engine**
- **Consumer app (Neuron):** "Hire an assistant, give it an allowance, watch it work." Live feed of spend, earnings and results. The viral side.
- **Developer SDK (Neuron Network):** identity, session keys, spending policies, per-call payments, receipts and verifiable inference that any agent team drops in. The side that pays the bills.

## How it makes money

1. Small fee on every agent payment through the rails
2. Fee per verified task (work agents)
3. SDK / enterprise tiers for teams running agent fleets
4. Take rate on the tool registry and agent-hiring marketplace
5. Spread on treasury deposits (if a basket treasury is used, subject to compliance)
6. $NEURO token: gas for inference, bonds for operators/verifiers, stake for reputation, fee discounts, governance

## Why it wins

- Today, agents on Solana are bots with a private key on someone's server, calling a closed API with no proof of anything. Neuron Network turns them into accountable on-chain actors.
- One SDK for identity, wallet, memory, tools and inference creates network lock-in.
- Agents make thousands of tiny payments. Solana fees are fractions of a cent with near-instant confirmation, so a 3-cent task is viable here and not on most chains.
- OpenHermit already exists as an agent runtime (we've forked and renamed it Neuron Agent), so we build the on-chain layer, not a framework from scratch.

## Design principle

**Make all the complex stuff simple.** Normal people see dollars, allowances, rules, a Pause button and verified checkmarks. Never seed phrases, gas or tokens unless they opt into advanced mode. See [05-user-flow.md](05-user-flow.md).
