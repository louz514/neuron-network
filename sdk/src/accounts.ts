/**
 * Program ids, addresses and program clients for the Neuron programs.
 * IDLs live in sdk/idl (refresh with `npm run sync-idl` after `anchor build`).
 */
import { AnchorProvider, Program } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { createHash } from "crypto";
import allowanceIdl from "../idl/neuron_allowance.json";
import bridgeIdl from "../idl/neuron_bridge.json";
import checkIdl from "../idl/neuron_check.json";
import receiptsIdl from "../idl/neuron_receipts.json";
import settlementIdl from "../idl/neuron_settlement.json";
import type { NeuronAllowance } from "../idl/neuron_allowance";
import type { NeuronBridge } from "../idl/neuron_bridge";
import type { NeuronCheck } from "../idl/neuron_check";
import type { NeuronReceipts } from "../idl/neuron_receipts";
import type { NeuronSettlement } from "../idl/neuron_settlement";

export type { NeuronAllowance, NeuronBridge, NeuronCheck, NeuronReceipts, NeuronSettlement };

export const ALLOWANCE_PROGRAM_ID = new PublicKey(allowanceIdl.address);
export const RECEIPTS_PROGRAM_ID = new PublicKey(receiptsIdl.address);
export const SETTLEMENT_PROGRAM_ID = new PublicKey(settlementIdl.address);
export const BRIDGE_PROGRAM_ID = new PublicKey(bridgeIdl.address);
export const CHECK_PROGRAM_ID = new PublicKey(checkIdl.address);

/** Stable 32-byte assistant id shared by its allowance and receipt log. */
export const agentIdFor = (runtimeAgentId: string): Buffer =>
  createHash("sha256").update(`neuron:${runtimeAgentId}`).digest();

const pda = (programId: PublicKey, ...seeds: Buffer[]) =>
  PublicKey.findProgramAddressSync(seeds, programId)[0];

export const allowancePda = (owner: PublicKey, agentId: Uint8Array, programId = ALLOWANCE_PROGRAM_ID) =>
  pda(programId, Buffer.from("allowance"), owner.toBuffer(), Buffer.from(agentId));

export const payeePda = (allowance: PublicKey, payee: PublicKey, programId = ALLOWANCE_PROGRAM_ID) =>
  pda(programId, Buffer.from("payee"), allowance.toBuffer(), payee.toBuffer());

export const requestPda = (allowance: PublicKey, id: number | bigint, programId = ALLOWANCE_PROGRAM_ID) => {
  const le = Buffer.alloc(8);
  le.writeBigUInt64LE(BigInt(id));
  return pda(programId, Buffer.from("request"), allowance.toBuffer(), le);
};

export const receiptLogPda = (owner: PublicKey, agentId: Uint8Array, programId = RECEIPTS_PROGRAM_ID) =>
  pda(programId, Buffer.from("receipts"), owner.toBuffer(), Buffer.from(agentId));

/** A wallet's rules for the check: ["rules", wallet]. */
export const rulesPda = (wallet: PublicKey, programId = CHECK_PROGRAM_ID) =>
  pda(programId, Buffer.from("rules"), wallet.toBuffer());

/** Settlement state for one Neuron rollup: ["rollup", chain_id u64 LE]. */
export const rollupStatePda = (chainId: number | bigint, programId = SETTLEMENT_PROGRAM_ID) => {
  const le = Buffer.alloc(8);
  le.writeBigUInt64LE(BigInt(chainId));
  return pda(programId, Buffer.from("rollup"), le);
};

export const vaultAddress =(mint: PublicKey, allowance: PublicKey, tokenProgram = TOKEN_PROGRAM_ID) =>
  getAssociatedTokenAddressSync(mint, allowance, true, tokenProgram);

export const allowanceProgram = (provider: AnchorProvider, programId?: PublicKey) =>
  new Program<NeuronAllowance>(
    { ...(allowanceIdl as unknown as NeuronAllowance), ...(programId ? { address: programId.toBase58() } : {}) },
    provider
  );

export const receiptsProgram = (provider: AnchorProvider, programId?: PublicKey) =>
  new Program<NeuronReceipts>(
    { ...(receiptsIdl as unknown as NeuronReceipts), ...(programId ? { address: programId.toBase58() } : {}) },
    provider
  );

export const settlementProgram = (provider: AnchorProvider, programId?: PublicKey) =>
  new Program<NeuronSettlement>(
    { ...(settlementIdl as unknown as NeuronSettlement), ...(programId ? { address: programId.toBase58() } : {}) },
    provider
  );

/** The bridge program, on Solana or (with a provider for the rollup's RPC) on the rollup. */
export const bridgeProgram = (provider: AnchorProvider, programId?: PublicKey) =>
  new Program<NeuronBridge>(
    { ...(bridgeIdl as unknown as NeuronBridge), ...(programId ? { address: programId.toBase58() } : {}) },
    provider
  );

export const checkProgram = (provider: AnchorProvider, programId?: PublicKey) =>
  new Program<NeuronCheck>(
    { ...(checkIdl as unknown as NeuronCheck), ...(programId ? { address: programId.toBase58() } : {}) },
    provider
  );
