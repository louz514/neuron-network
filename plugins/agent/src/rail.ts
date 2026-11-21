/**
 * Payment rails: how a priced tool call actually gets paid.
 *
 * The guard owns the rules the assistant sees (Pause, the ask-first threshold, the
 * period budget), credits, the write-ahead journal and the payment receipt. It talks
 * to the money only through a PaymentRail, so the payment step can be swapped
 * without touching any of that.
 *
 * Today there is one rail, "allowance": a public SPL transfer from the assistant's
 * neuron_allowance vault, signed by its session key, with every rule enforced again
 * by the program. A private rail (for example a program-owned Privacy Ring balance,
 * with the same rules proven in a circuit) implements the same interface: it reads
 * the same AllowanceView from its own state and reports the same outcomes and codes.
 */
import { PublicKey } from "@solana/web3.js";
import type { AllowanceState, MintInfo, SendOutcome, SettledOutcome } from "./chain";

export const PAYMENT_RAILS = ["allowance"] as const;
export type PaymentRailId = (typeof PAYMENT_RAILS)[number];

/** Everything the guard needs to know about an allowance, wherever it lives. */
export interface AllowanceView {
  paused: boolean;
  /** Session key allowed to spend (base58). */
  agent: string;
  /** Token being spent (base58 mint) and its decimals. */
  mint: string;
  decimals: number;
  /** All amounts in the token's base units. */
  periodLimit: bigint;
  periodSeconds: bigint;
  /** Unix seconds. */
  periodStart: bigint;
  spentInPeriod: bigint;
  approvalThreshold: bigint;
  /** The rail's own copy of what it read; the guard hands it back to `pay` untouched. */
  readonly raw: unknown;
}

/**
 * Failure codes a rail reports in SendOutcome.code; the guard turns each into a
 * message for the assistant. Anything else is shown as "failed (<code>)".
 */
export type PaymentFailureCode =
  | "Paused"
  | "NeedsApproval"
  | "OverPeriodLimit"
  | "PayeeNotAllowed"
  | "InsufficientTokenFunds"
  | "FeePayerOutOfSol"
  | "AgentKeyReplaced"
  | "ZeroAmount"
  | "Network"
  | "Expired"
  | "BlockhashNotFound"
  | "JournalFailed";

export interface PayRequest {
  view: AllowanceView;
  /** Base units. */
  amount: bigint;
  /** The payment receipt's 32-byte leaf, recorded with the payment on chain. */
  memo: Buffer;
  /** Wallet being paid (base58). */
  payTo: string;
  /** Write-ahead journal: runs after signing, before sending. If it throws, nothing is sent. */
  beforeSend?: (signature: string, lastValidBlockHeight: number) => Promise<void>;
}

export interface PaymentRail {
  readonly id: string;
  /** null when the owner hasn't set up an allowance for this assistant. */
  read(): Promise<AllowanceView | null>;
  /** Where a payment to `payTo` lands; recorded in the payment receipt. */
  destinationFor(view: AllowanceView, payTo: string): Promise<string>;
  /** Pay once. Every call ends in exactly one SendOutcome; failures carry a PaymentFailureCode where known. */
  pay(request: PayRequest): Promise<SendOutcome>;
  /** Look up an earlier payment by signature (journal recovery at startup). */
  checkPayment(signature: string, lastValidBlockHeight: number): Promise<SettledOutcome>;
}

/** What the allowance rail needs from the chain (AgentChain; fakes in tests). */
export interface AllowanceRailChain {
  fetchAllowance(): Promise<AllowanceState | null>;
  mintInfo(mint: PublicKey): Promise<MintInfo>;
  destinationFor(state: AllowanceState, payTo: PublicKey): Promise<PublicKey>;
  spend(
    state: AllowanceState,
    amount: bigint,
    memo: Buffer,
    payTo: PublicKey,
    beforeSend?: (signature: string, lastValidBlockHeight: number) => Promise<void>
  ): Promise<SendOutcome>;
  checkSignature(signature: string, lastValidBlockHeight: number): Promise<SettledOutcome>;
}

const big = (bn: { toString(): string }) => BigInt(bn.toString());

/** neuron_allowance / Anchor error names -> rail failure codes. */
const ALLOWANCE_CODES: Record<string, PaymentFailureCode> = {
  ConstraintHasOne: "AgentKeyReplaced", // the allowance's agent isn't this session key
  AccountNotInitialized: "PayeeNotAllowed", // no payee entry for this wallet
};

/** The public rail: an SPL transfer from the neuron_allowance vault. */
export class AllowanceRail implements PaymentRail {
  readonly id = "allowance";

  constructor(private readonly chain: AllowanceRailChain) {}

  async read(): Promise<AllowanceView | null> {
    const state = await this.chain.fetchAllowance();
    if (!state) return null;
    const { decimals } = await this.chain.mintInfo(state.mint);
    return {
      paused: state.paused,
      agent: state.agent.toBase58(),
      mint: state.mint.toBase58(),
      decimals,
      periodLimit: big(state.periodLimit),
      periodSeconds: big(state.periodSeconds),
      periodStart: big(state.periodStart),
      spentInPeriod: big(state.spentInPeriod),
      approvalThreshold: big(state.approvalThreshold),
      raw: state,
    };
  }

  async destinationFor(view: AllowanceView, payTo: string): Promise<string> {
    return (await this.chain.destinationFor(view.raw as AllowanceState, new PublicKey(payTo))).toBase58();
  }

  async pay({ view, amount, memo, payTo, beforeSend }: PayRequest): Promise<SendOutcome> {
    const outcome = await this.chain.spend(view.raw as AllowanceState, amount, memo, new PublicKey(payTo), beforeSend);
    if (outcome.status === "failed" && outcome.code && ALLOWANCE_CODES[outcome.code]) {
      return { ...outcome, code: ALLOWANCE_CODES[outcome.code] };
    }
    return outcome;
  }

  checkPayment(signature: string, lastValidBlockHeight: number): Promise<SettledOutcome> {
    return this.chain.checkSignature(signature, lastValidBlockHeight);
  }
}

export function createRail(id: PaymentRailId, chain: AllowanceRailChain): PaymentRail {
  switch (id) {
    case "allowance":
      return new AllowanceRail(chain);
  }
}
