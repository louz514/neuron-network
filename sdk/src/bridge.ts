/**
 * Bridge: the off-chain half of programs/neuron_bridge.
 *
 * Solana → rollup: `depositInstructions` locks tokens in the bridge's vault on
 * Solana; the rollup node's relayer mints the same amount of the wrapped token on
 * the rollup once the deposit is finalized.
 *
 * Rollup → Solana: `rollupWithdrawInstruction` burns wrapped tokens on the rollup
 * and writes a withdrawal record. Once a settlement checkpoint containing it is past
 * its challenge window, `finalizeWithdrawalInstructions` fetches an account proof
 * from the rollup node (`getAccountProof`) and builds the Solana transaction that
 * pays it out. Anyone can finalize; the tokens always go to the recipient.
 *
 * All hashing here must match programs/neuron_bridge/src/state/mod.rs (and the
 * rollup's state root, rollup/sequencer/src/state_root.rs).
 */
import { BN, Program } from "@coral-xyz/anchor";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { createHash } from "crypto";
import { BRIDGE_PROGRAM_ID, NeuronBridge, NeuronSettlement, rollupStatePda, SETTLEMENT_PROGRAM_ID } from "./accounts";
import { verifyMerkleProof } from "./receipts";

export const DEPOSIT_DOMAIN = Buffer.from("neuron-bridge-deposit-v1");
export const WITHDRAWAL_DOMAIN = Buffer.from("neuron-bridge-withdrawal-v1");
/** The rollup state root's leaf domain (rollup/sequencer/src/state_root.rs). */
export const ACCOUNT_DOMAIN = Buffer.from("neuron-account-v1");

type Int = number | bigint | BN;
const big = (n: Int): bigint => (BN.isBN(n) ? BigInt(n.toString()) : BigInt(n));
const u64 = (n: Int) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(big(n));
  return b;
};
const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};
const pda = (programId: PublicKey, ...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId);

// ---------------- addresses ----------------

/** The Solana bridge for one rollup: ["bridge", chain_id]. */
export const bridgePda = (chainId: Int, programId = BRIDGE_PROGRAM_ID) =>
  pda(programId, Buffer.from("bridge"), u64(chainId))[0];
export const bridgeAssetPda = (bridge: PublicKey, mint: PublicKey, programId = BRIDGE_PROGRAM_ID) =>
  pda(programId, Buffer.from("asset"), bridge.toBuffer(), mint.toBuffer())[0];
export const bridgeVaultPda = (bridge: PublicKey, mint: PublicKey, programId = BRIDGE_PROGRAM_ID) =>
  pda(programId, Buffer.from("vault"), bridge.toBuffer(), mint.toBuffer())[0];
export const depositPda = (bridge: PublicKey, index: Int, programId = BRIDGE_PROGRAM_ID) =>
  pda(programId, Buffer.from("deposit"), bridge.toBuffer(), u64(index))[0];
export const claimPda = (bridge: PublicKey, withdrawalHash: Uint8Array, programId = BRIDGE_PROGRAM_ID) =>
  pda(programId, Buffer.from("claim"), bridge.toBuffer(), Buffer.from(withdrawalHash))[0];

/** The rollup's half: ["rollup-bridge", chain_id] (on the rollup). */
export const rollupBridgePda = (chainId: Int, programId = BRIDGE_PROGRAM_ID) =>
  pda(programId, Buffer.from("rollup-bridge"), u64(chainId))[0];
/** The wrapped token on the rollup for a Solana mint. */
export const wrappedMintPda = (rollupBridge: PublicKey, mint: PublicKey, programId = BRIDGE_PROGRAM_ID) =>
  pda(programId, Buffer.from("wrapped"), rollupBridge.toBuffer(), mint.toBuffer())[0];
/** A withdrawal record on the rollup, and its bump. */
export const withdrawalPda = (chainId: Int, index: Int, programId = BRIDGE_PROGRAM_ID): [PublicKey, number] =>
  pda(programId, Buffer.from("withdrawal"), u64(chainId), u64(index));

// ---------------- hashing ----------------

export interface DepositFields {
  index: Int;
  depositor: PublicKey;
  recipient: PublicKey;
  mint: PublicKey;
  amount: Int;
  decimals: number;
}

/** Mirrors `next_deposit_chain`: both chains fold every deposit into this. */
export const nextDepositChain = (prev: Uint8Array, d: DepositFields): Buffer =>
  sha256(
    DEPOSIT_DOMAIN,
    prev,
    u64(d.index),
    d.depositor.toBuffer(),
    d.recipient.toBuffer(),
    d.mint.toBuffer(),
    u64(d.amount),
    Buffer.from([d.decimals])
  );

/** A rollup `Withdrawal` account's fields. */
export interface WithdrawalRecord {
  index: Int;
  sender: PublicKey;
  recipient: PublicKey;
  /** The Solana mint. */
  mint: PublicKey;
  amount: Int;
  slot: Int;
  bump: number;
}

/** Mirrors `withdrawal_hash`: what the claim marker is derived from. */
export const withdrawalHash = (chainId: Int, w: WithdrawalRecord): Buffer =>
  sha256(
    WITHDRAWAL_DOMAIN,
    u64(chainId),
    u64(w.index),
    w.sender.toBuffer(),
    w.recipient.toBuffer(),
    w.mint.toBuffer(),
    u64(w.amount),
    u64(w.slot)
  );

/** The account data the rollup side writes: Anchor discriminator + fields. */
export const encodeWithdrawalAccount = (w: WithdrawalRecord): Buffer =>
  Buffer.concat([
    sha256(Buffer.from("account:Withdrawal")).subarray(0, 8),
    u64(w.index),
    w.sender.toBuffer(),
    w.recipient.toBuffer(),
    w.mint.toBuffer(),
    u64(w.amount),
    u64(w.slot),
    Buffer.from([w.bump]),
  ]);

/** Mirrors `account_leaf` / the rollup's `account_hash`: one leaf of its state root. */
export const accountLeaf = (pubkey: PublicKey, lamports: Int, owner: PublicKey, executable: boolean, data: Uint8Array) =>
  sha256(ACCOUNT_DOMAIN, pubkey.toBuffer(), u64(lamports), owner.toBuffer(), Buffer.from([executable ? 1 : 0]), u64(data.length), data);

// ---------------- the rollup node ----------------

export interface AccountProof {
  slot: number;
  stateRoot: Buffer;
  leaf: Buffer;
  leafIndex: number;
  leafCount: number;
  proof: Buffer[];
  account: { lamports: number; owner: PublicKey; executable: boolean; data: Buffer };
}

async function rollupRpc(url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body: any = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** The node's proof of `pubkey` in the state root of snapshot `slot` (newest if omitted). */
export async function getAccountProof(rollupRpcUrl: string, pubkey: PublicKey, slot?: number): Promise<AccountProof> {
  const r = await rollupRpc(rollupRpcUrl, "getAccountProof", [pubkey.toBase58(), slot === undefined ? {} : { slot }]);
  return {
    slot: r.slot,
    stateRoot: Buffer.from(r.stateRoot, "hex"),
    leaf: Buffer.from(r.leaf, "hex"),
    leafIndex: r.leafIndex,
    leafCount: r.leafCount,
    proof: r.proof.map((h: string) => Buffer.from(h, "hex")),
    account: {
      lamports: r.account.lamports,
      owner: new PublicKey(r.account.owner),
      executable: r.account.executable,
      data: Buffer.from(r.account.data[0], "base64"),
    },
  };
}

/** Slots (and roots) the node can prove against, oldest first. */
export async function getProofSnapshots(rollupRpcUrl: string): Promise<{ slot: number; stateRoot: Buffer }[]> {
  const r = await rollupRpc(rollupRpcUrl, "getProofSnapshots", []);
  return r.map((s: any) => ({ slot: s.slot, stateRoot: Buffer.from(s.stateRoot, "hex") }));
}

// ---------------- settlement ----------------

export interface SettledCheckpoint {
  slot: number;
  stateRoot: Buffer;
  postedAt: number;
}

type RollupStateAccount = Awaited<ReturnType<Program<NeuronSettlement>["account"]["rollupState"]["fetch"]>>;

/**
 * Checkpoints `verify_state_root` accepts now: posted, not invalidated, past the
 * challenge period, settlement not paused. Newest first.
 */
export function settledCheckpoints(state: RollupStateAccount, nowUnix: number): SettledCheckpoint[] {
  if (state.paused) return [];
  const period = state.challengePeriod.toNumber();
  return state.recent
    .filter((c) => c.postedAt.toNumber() !== 0 && !c.invalidated && c.postedAt.toNumber() + period <= nowUnix)
    .map((c) => ({ slot: c.slot.toNumber(), stateRoot: Buffer.from(c.stateRoot), postedAt: c.postedAt.toNumber() }))
    .sort((a, b) => b.slot - a.slot);
}

// ---------------- Solana → rollup ----------------

/**
 * Instructions that deposit `amount` (raw units) of `mint` for `recipient` on the
 * rollup. For SOL pass `NATIVE_MINT`: it is wrapped into the depositor's wSOL
 * account first. The deposit's index is read now; if another deposit lands first
 * the transaction fails (ConstraintSeeds) and can simply be rebuilt.
 */
export async function depositInstructions(
  program: Program<NeuronBridge>,
  opts: { chainId: Int; mint: PublicKey; amount: Int; depositor: PublicKey; recipient: PublicKey; depositorToken?: PublicKey }
): Promise<{ instructions: TransactionInstruction[]; deposit: PublicKey; index: bigint }> {
  const bridge = bridgePda(opts.chainId, program.programId);
  const state = await program.account.bridge.fetch(bridge);
  const index = BigInt(state.depositCount.toString());
  const deposit = depositPda(bridge, index, program.programId);
  const depositorToken = opts.depositorToken ?? getAssociatedTokenAddressSync(opts.mint, opts.depositor, true);
  const instructions: TransactionInstruction[] = [];
  if (opts.mint.equals(NATIVE_MINT) && !opts.depositorToken) {
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(opts.depositor, depositorToken, opts.depositor, NATIVE_MINT),
      SystemProgram.transfer({ fromPubkey: opts.depositor, toPubkey: depositorToken, lamports: big(opts.amount) }),
      createSyncNativeInstruction(depositorToken)
    );
  }
  instructions.push(
    await program.methods
      .deposit(new BN(big(opts.amount).toString()), opts.recipient)
      .accountsPartial({
        depositor: opts.depositor,
        bridge,
        asset: bridgeAssetPda(bridge, opts.mint, program.programId),
        depositorToken,
        vault: bridgeVaultPda(bridge, opts.mint, program.programId),
        deposit,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction()
  );
  return { instructions, deposit, index };
}

// ---------------- rollup → Solana ----------------

/**
 * On the rollup: burn `amount` of the wrapped `mint` (the Solana mint) and record a
 * withdrawal to `recipient` on Solana. `rollup` is the bridge program on a provider
 * for the rollup's RPC.
 */
export async function rollupWithdrawInstruction(
  rollup: Program<NeuronBridge>,
  opts: { chainId: Int; mint: PublicKey; amount: Int; sender: PublicKey; recipient: PublicKey; senderToken?: PublicKey }
): Promise<{ instruction: TransactionInstruction; withdrawal: PublicKey; index: bigint }> {
  const rollupBridge = rollupBridgePda(opts.chainId, rollup.programId);
  const state = await rollup.account.rollupBridge.fetch(rollupBridge);
  const index = BigInt(state.withdrawalCount.toString());
  const [withdrawal] = withdrawalPda(opts.chainId, index, rollup.programId);
  const wrappedMint = wrappedMintPda(rollupBridge, opts.mint, rollup.programId);
  const instruction = await rollup.methods
    .rollupWithdraw(opts.mint, new BN(big(opts.amount).toString()), opts.recipient)
    .accountsPartial({
      sender: opts.sender,
      rollupBridge,
      wrappedMint,
      senderToken: opts.senderToken ?? getAssociatedTokenAddressSync(wrappedMint, opts.sender, true),
      withdrawal,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  return { instruction, withdrawal, index };
}

/** `finalize_withdrawal`'s argument, from a withdrawal record and the node's proof of it. */
export function finalizeWithdrawalArgs(chainId: Int, w: WithdrawalRecord, p: { slot: number; stateRoot: Buffer; leafIndex: number; leafCount: number; proof: Buffer[]; lamports: Int }) {
  return {
    checkpointSlot: new BN(p.slot),
    stateRoot: Array.from(p.stateRoot),
    withdrawalHash: Array.from(withdrawalHash(chainId, w)),
    index: new BN(big(w.index).toString()),
    sender: w.sender,
    amount: new BN(big(w.amount).toString()),
    slot: new BN(big(w.slot).toString()),
    bump: w.bump,
    lamports: new BN(big(p.lamports).toString()),
    leafIndex: p.leafIndex,
    leafCount: p.leafCount,
    proof: p.proof.map((h) => Array.from(h)),
  };
}

/** `finalize_withdrawal`, with every account filled in. */
export async function finalizeWithdrawalInstruction(
  program: Program<NeuronBridge>,
  opts: { chainId: Int; payer: PublicKey; withdrawal: WithdrawalRecord; args: ReturnType<typeof finalizeWithdrawalArgs>; recipientToken?: PublicKey; settlementProgramId?: PublicKey }
): Promise<TransactionInstruction> {
  const bridge = bridgePda(opts.chainId, program.programId);
  const mint = opts.withdrawal.mint;
  return program.methods
    .finalizeWithdrawal(opts.args)
    .accountsPartial({
      payer: opts.payer,
      bridge,
      asset: bridgeAssetPda(bridge, mint, program.programId),
      vault: bridgeVaultPda(bridge, mint, program.programId),
      recipientToken: opts.recipientToken ?? getAssociatedTokenAddressSync(mint, opts.withdrawal.recipient, true),
      claim: claimPda(bridge, Buffer.from(opts.args.withdrawalHash), program.programId),
      rollup: rollupStatePda(big(opts.chainId), opts.settlementProgramId ?? SETTLEMENT_PROGRAM_ID),
      settlementProgram: opts.settlementProgramId ?? SETTLEMENT_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

/**
 * Everything to pay out rollup withdrawal `index` on Solana: finds the newest
 * settled checkpoint the rollup node can prove it against, checks the proof
 * locally, and returns the instructions (creating the recipient's token account
 * if needed). Throws, saying why, if no settled checkpoint contains it yet.
 */
export async function finalizeWithdrawalInstructions(opts: {
  /** The bridge program on Solana. */
  bridge: Program<NeuronBridge>;
  /** The settlement program on Solana. */
  settlement: Program<NeuronSettlement>;
  /** The bridge program on the rollup (a provider for the rollup's RPC). */
  rollup: Program<NeuronBridge>;
  rollupRpcUrl: string;
  chainId: Int;
  index: Int;
  payer: PublicKey;
  /** Unix seconds on Solana; defaults to the latest block's time. */
  now?: number;
}): Promise<{ instructions: TransactionInstruction[]; checkpointSlot: number; withdrawal: WithdrawalRecord }> {
  const chainId = big(opts.chainId);
  const [address] = withdrawalPda(chainId, opts.index, opts.rollup.programId);
  const w = await opts.rollup.account.withdrawal.fetch(address);
  const record: WithdrawalRecord = {
    index: w.index,
    sender: w.sender,
    recipient: w.recipient,
    mint: w.mint,
    amount: w.amount,
    slot: w.slot,
    bump: w.bump,
  };
  const state = await opts.settlement.account.rollupState.fetch(rollupStatePda(chainId, opts.settlement.programId));
  const connection = opts.bridge.provider.connection;
  const now = opts.now ?? (await connection.getBlockTime(await connection.getSlot())) ?? Math.floor(Date.now() / 1000);
  const candidates = settledCheckpoints(state, now).filter((c) => c.slot >= w.slot.toNumber());

  const data = encodeWithdrawalAccount(record);
  for (const c of candidates) {
    let proof: AccountProof;
    try {
      proof = await getAccountProof(opts.rollupRpcUrl, address, c.slot);
    } catch {
      continue; // the node has no snapshot for that slot
    }
    if (!proof.stateRoot.equals(c.stateRoot)) continue;
    const leaf = accountLeaf(address, proof.account.lamports, opts.rollup.programId, false, data);
    if (!leaf.equals(proof.leaf) || !verifyMerkleProof(leaf, proof.leafIndex, proof.leafCount, proof.proof, c.stateRoot)) {
      throw new Error(`the rollup node's proof of withdrawal ${opts.index} at slot ${c.slot} doesn't verify`);
    }
    const args = finalizeWithdrawalArgs(opts.chainId, record, { ...proof, slot: c.slot, lamports: proof.account.lamports });
    const recipientToken = getAssociatedTokenAddressSync(record.mint, record.recipient, true);
    return {
      checkpointSlot: c.slot,
      withdrawal: record,
      instructions: [
        createAssociatedTokenAccountIdempotentInstruction(opts.payer, recipientToken, record.recipient, record.mint),
        await finalizeWithdrawalInstruction(opts.bridge, {
          chainId: opts.chainId,
          payer: opts.payer,
          withdrawal: record,
          args,
          recipientToken,
          settlementProgramId: opts.settlement.programId,
        }),
      ],
    };
  }
  const period = state.challengePeriod.toNumber();
  throw new Error(
    `withdrawal ${opts.index} (rollup slot ${w.slot}) isn't in a settled checkpoint yet: ` +
      `latest checkpoint slot ${state.latestSlot}, challenge period ${period}s` +
      (state.paused ? ", settlement is paused" : "")
  );
}
