# sdk

TypeScript clients for the Solana programs in [`programs/`](../programs). The tests, the agent plugin and the bridge's end-to-end test import it from `sdk/src`. It isn't published to npm.

| File | What it does |
|---|---|
| `src/accounts.ts` | Program ids, addresses and a client for each program |
| `src/allowance.ts` | The allowance rules again in TypeScript, for checking a spend before sending it and for showing what's left. The program decides |
| `src/receipts.ts` | The off-chain half of `neuron_receipts`: receipts, batches (Merkle trees), proofs and the hash chain over all batches |
| `src/settlement.ts` | The checkpoint chain of `neuron_settlement`, computed off chain |
| `src/bridge.ts` | The off-chain half of `neuron_bridge`: deposit instructions, withdrawal records and their proofs |
| `src/events.ts` | Reads the events `neuron_allowance` emits |
| `src/judge.ts` | The client side of the allowance's judge: the size of a session account, the step instruction anyone can send, and reading a session to see the answer |
| `src/check.ts` | The client side of `neuron_check`: `withCheck` puts the check's two steps around a list of instructions, and refuses one whose priority fee could be more than the wallet's rules still let leave |
| `src/money.ts` | Dollars to base units and back, with no floating point |
| `src/index.ts` | Exports all of the above |
| `idl/` | Each program's interface file and types, copied from `target/` by `npm run sync-idl`. Don't edit these by hand |

```ts
import { receiptLeaf, cpiEventsOf } from "../sdk/src";
```

After changing a program, run `anchor build` and then `npm run sync-idl`. `anchor test` does both.
