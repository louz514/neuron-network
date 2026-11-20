/** Off-chain mirror of programs/neuron_settlement's checkpoint chain. */
import { createHash } from "crypto";

export const SETTLEMENT_CHAIN_DOMAIN = Buffer.from("neuron-settlement-chain-v1");

export interface CheckpointHeader {
  slot: number | bigint;
  blockhash: Buffer;
  stateRoot: Buffer;
}

/** Mirrors `state::next_chain` in the program. */
export function nextSettlementChain(prev: Buffer, c: CheckpointHeader): Buffer {
  const slot = Buffer.alloc(8);
  slot.writeBigUInt64LE(BigInt(c.slot));
  return createHash("sha256")
    .update(SETTLEMENT_CHAIN_DOMAIN)
    .update(prev)
    .update(slot)
    .update(c.blockhash)
    .update(c.stateRoot)
    .digest();
}

export const SETTLEMENT_REWIND_DOMAIN = Buffer.from("neuron-settlement-rewind-v1");

/** Mirrors `state::rewind_chain`: an admin rewind back to checkpoint `c`. */
export function rewindSettlementChain(prev: Buffer, c: CheckpointHeader): Buffer {
  const slot = Buffer.alloc(8);
  slot.writeBigUInt64LE(BigInt(c.slot));
  return createHash("sha256")
    .update(SETTLEMENT_REWIND_DOMAIN)
    .update(prev)
    .update(slot)
    .update(c.blockhash)
    .update(c.stateRoot)
    .digest();
}

/** One entry of settlement history: a CheckpointPosted, or a Rewound (`rewind: true`). */
export type SettlementRecord = CheckpointHeader & { rewind?: boolean };

/** Replay CheckpointPosted and Rewound events in order; must equal RollupState.chain. */
export const replaySettlementChain = (records: SettlementRecord[]): Buffer =>
  records.reduce<Buffer>(
    (chain, r) => (r.rewind ? rewindSettlementChain(chain, r) : nextSettlementChain(chain, r)),
    Buffer.alloc(32)
  );
