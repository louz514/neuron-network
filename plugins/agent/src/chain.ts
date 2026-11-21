/**
 * One assistant's view of Solana: its allowance, its receipt log, its session key.
 *
 * Transactions are built and signed here (so the signature is known before
 * sending) and confirmed by polling signature status, never by websocket, so this
 * works against any RPC. Every send ends in exactly one outcome:
 *   confirmed: landed and succeeded
 *   failed:    definitely did not take effect (rejected by the RPC, or landed with an error)
 *   unknown:   sent, not yet settled; `settle` keeps polling until it lands or its blockhash expires
 */
import { AnchorError, AnchorProvider, BN, IdlAccounts, LangErrorCode, Program, Wallet, utils } from "@coral-xyz/anchor";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  PublicKey,
  SendTransactionError,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  Batch,
  NeuronAllowance,
  NeuronReceipts,
  agentIdFor,
  allowancePda,
  allowanceProgram,
  payeePda,
  receiptLogPda,
  receiptsProgram,
} from "../../../sdk/src";
import { AgentConfig, NeuronPluginConfig, readKeypair, resolveRpc } from "./config";

export type AllowanceState = IdlAccounts<NeuronAllowance>["allowance"];
export type LogState = IdlAccounts<NeuronReceipts>["receiptLog"];

export type SettledOutcome =
  | { status: "confirmed"; signature: string }
  | { status: "failed"; signature: string; error: unknown; code?: string }
  /** The blockhash expired with the transaction never seen: it can no longer land. */
  | { status: "expired"; signature: string }
  /** Gave up polling (RPC unreachable for too long). Reconcile later by signature. */
  | { status: "undetermined"; signature: string };

export type SendOutcome =
  | { status: "confirmed"; signature: string }
  | { status: "failed"; signature?: string; error: unknown; code?: string }
  | { status: "unknown"; signature: string; lastValidBlockHeight: number; settle: Promise<SettledOutcome> };

export interface MintInfo {
  decimals: number;
  tokenProgram: PublicKey;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Anchor built-in error codes, inverted (2001 -> "ConstraintHasOne"). */
const LANG_ERROR_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(LangErrorCode).map(([name, code]) => [code as number, name])
);

export class AgentChain {
  readonly agentId: Buffer;
  readonly agentIdHex: string;
  readonly owner: PublicKey;
  readonly allowance: PublicKey;
  readonly log: PublicKey;
  readonly session: Keypair;
  readonly feePayer: Keypair;
  readonly connection: Connection;
  private readonly allowanceProgram: Program<NeuronAllowance>;
  private readonly receiptsProgram: Program<NeuronReceipts>;
  private readonly mints = new Map<string, MintInfo>();
  private readonly confirmTimeoutMs: number;
  private readonly pollMs = 500;
  /** Stop polling an unsettled transaction after this long (RPC down). */
  private readonly maxPollMs = 3 * 60_000;

  constructor(readonly runtimeAgentId: string, config: NeuronPluginConfig, agent: AgentConfig) {
    const rpc = resolveRpc(config);
    this.connection = new Connection(rpc.url, { commitment: "confirmed", httpHeaders: rpc.headers });
    this.feePayer = readKeypair(config.feePayerKeypair);
    this.session = readKeypair(agent.sessionKeypair);
    const provider = new AnchorProvider(this.connection, new Wallet(this.feePayer), {
      commitment: "confirmed",
      preflightCommitment: "confirmed",
    });
    const ids = config.programs ?? {};
    this.allowanceProgram = allowanceProgram(provider, ids.allowance ? new PublicKey(ids.allowance) : undefined);
    this.receiptsProgram = receiptsProgram(provider, ids.receipts ? new PublicKey(ids.receipts) : undefined);
    this.confirmTimeoutMs = config.confirmTimeoutMs ?? 30_000;

    this.owner = new PublicKey(agent.owner);
    this.agentId = agentIdFor(runtimeAgentId);
    this.agentIdHex = this.agentId.toString("hex");
    this.allowance = allowancePda(this.owner, this.agentId, this.allowanceProgram.programId);
    this.log = receiptLogPda(this.owner, this.agentId, this.receiptsProgram.programId);
  }

  // ----- reads -----

  /** null when the owner hasn't created an allowance for this assistant. */
  fetchAllowance(): Promise<AllowanceState | null> {
    return this.allowanceProgram.account.allowance.fetchNullable(this.allowance);
  }

  fetchLog(): Promise<LogState | null> {
    return this.receiptsProgram.account.receiptLog.fetchNullable(this.log);
  }

  async mintInfo(mint: PublicKey): Promise<MintInfo> {
    const key = mint.toBase58();
    let info = this.mints.get(key);
    if (!info) {
      const account = await this.connection.getAccountInfo(mint);
      if (!account) throw new Error(`mint ${key} not found`);
      const parsed = await getMint(this.connection, mint, "confirmed", account.owner);
      info = { decimals: parsed.decimals, tokenProgram: account.owner };
      this.mints.set(key, info);
    }
    return info;
  }

  /** Token account that receives a payment to `payTo` (its ATA for the allowance mint). */
  async destinationFor(state: AllowanceState, payTo: PublicKey): Promise<PublicKey> {
    const { tokenProgram } = await this.mintInfo(state.mint);
    return getAssociatedTokenAddressSync(state.mint, payTo, true, tokenProgram);
  }

  // ----- writes -----

  /**
   * Pay `amount` from the allowance with the session key. Creates the payee's token
   * account if needed. `beforeSend` runs after signing and before sending (the
   * write-ahead journal); if it throws, nothing is sent.
   */
  async spend(
    state: AllowanceState,
    amount: bigint,
    memo: Buffer,
    payTo: PublicKey,
    beforeSend?: (signature: string, lastValidBlockHeight: number) => Promise<void>
  ): Promise<SendOutcome> {
    const { tokenProgram } = await this.mintInfo(state.mint);
    const destination = getAssociatedTokenAddressSync(state.mint, payTo, true, tokenProgram);
    const spendIx = await this.allowanceProgram.methods
      .spend(new BN(amount.toString()), Array.from(memo))
      .accountsPartial({
        agent: this.session.publicKey,
        allowance: this.allowance,
        mint: state.mint,
        vault: state.vault,
        destination,
        payeeEntry: state.restrictPayees ? payeePda(this.allowance, payTo, this.allowanceProgram.programId) : null,
        tokenProgram,
      })
      .instruction();
    const createAta = createAssociatedTokenAccountIdempotentInstruction(
      this.feePayer.publicKey,
      destination,
      payTo,
      state.mint,
      tokenProgram
    );
    return this.send([createAta, spendIx], [this.session], beforeSend);
  }

  /** Post one batch root at exactly `expectedIndex` (the program rejects anything else). */
  async postBatch(batch: Batch, expectedIndex: number): Promise<SendOutcome> {
    const ix = await this.receiptsProgram.methods
      .postBatch(
        new BN(expectedIndex),
        Array.from(batch.root),
        batch.leafCount,
        new BN(batch.firstAt),
        new BN(batch.lastAt),
        Array.from(batch.dataHash)
      )
      .accountsPartial({ authority: this.session.publicKey, log: this.log })
      .instruction();
    return this.send([ix], [this.session]);
  }

  /** Re-check a signature later (e.g. at startup for a journaled payment). */
  checkSignature(signature: string, lastValidBlockHeight: number): Promise<SettledOutcome> {
    return this.pollUntilSettled(signature, lastValidBlockHeight, 30_000);
  }

  private async send(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    beforeSend?: (signature: string, lastValidBlockHeight: number) => Promise<void>
  ): Promise<SendOutcome> {
    let blockhash: string;
    let lastValidBlockHeight: number;
    try {
      ({ blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash("confirmed"));
    } catch (error) {
      return { status: "failed", error, code: "Network" }; // nothing was sent
    }
    const tx = new Transaction({ feePayer: this.feePayer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
    tx.sign(this.feePayer, ...signers);
    const signature = utils.bytes.bs58.encode(tx.signature!);

    if (beforeSend) {
      try {
        await beforeSend(signature, lastValidBlockHeight);
      } catch (error) {
        return { status: "failed", signature, error, code: "JournalFailed" }; // nothing was sent
      }
    }

    try {
      await this.connection.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed", maxRetries: 5 });
    } catch (error) {
      // The RPC answered with an error (preflight/simulation failure, bad blockhash, ...):
      // the transaction was not accepted, so it cannot land.
      if (error instanceof SendTransactionError) {
        return { status: "failed", signature, error, code: this.codeFromSendError(error) };
      }
      // A transport error: it may or may not have reached the cluster. Find out.
    }

    const settle = this.pollUntilSettled(signature, lastValidBlockHeight, this.maxPollMs);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.confirmTimeoutMs);
      timer.unref?.();
    });
    const first = await Promise.race([settle, timedOut]);
    if (timer) clearTimeout(timer);
    if (first === null || first.status === "undetermined") {
      return { status: "unknown", signature, lastValidBlockHeight, settle };
    }
    if (first.status === "expired") {
      return { status: "failed", signature, error: new Error("transaction expired before landing"), code: "Expired" };
    }
    return first;
  }

  private async pollUntilSettled(signature: string, lastValidBlockHeight: number, maxMs: number): Promise<SettledOutcome> {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      try {
        const { value } = await this.connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
        const status = value[0];
        if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
          return status.err
            ? { status: "failed", signature, error: status.err, code: this.codeFromTxError(status.err) }
            : { status: "confirmed", signature };
        }
        if (!status) {
          const height = await this.connection.getBlockHeight("confirmed");
          if (height > lastValidBlockHeight) {
            // One last look: it can't land after this point.
            const again = (await this.connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
            if (!again) return { status: "expired", signature };
            continue;
          }
        }
      } catch {
        // RPC unavailable: keep trying until the deadline.
      }
      await sleep(this.pollMs);
    }
    return { status: "undetermined", signature };
  }

  // ----- error codes -----

  private programErrorName(code: number): string | undefined {
    for (const program of [this.allowanceProgram, this.receiptsProgram]) {
      const e = program.idl.errors?.find((x) => x.code === code);
      if (e) return e.name;
    }
    return LANG_ERROR_NAMES[code];
  }

  private codeFromSendError(e: SendTransactionError): string | undefined {
    const logs = e.logs ?? [];
    const anchorError = AnchorError.parse(logs);
    if (anchorError) return anchorError.error.errorCode.code;
    const text = [e.message, ...logs].join("\n");
    if (/Program log: Error: insufficient funds/i.test(text)) return "InsufficientTokenFunds";
    if (/insufficient funds for fee|no record of a prior credit|insufficient lamports|InsufficientFundsForFee/i.test(text)) {
      return "FeePayerOutOfSol";
    }
    if (/Blockhash not found/i.test(text)) return "BlockhashNotFound";
    return undefined;
  }

  private codeFromTxError(err: unknown): string | undefined {
    const ie = (err as { InstructionError?: [number, unknown] })?.InstructionError;
    const custom = (ie?.[1] as { Custom?: number } | undefined)?.Custom;
    if (typeof custom === "number") {
      if (custom === 1) return "InsufficientTokenFunds"; // SPL Token's InsufficientFunds, surfaced through the CPI
      return this.programErrorName(custom);
    }
    if (err === "InsufficientFundsForFee" || err === "AccountNotFound") return "FeePayerOutOfSol";
    return typeof err === "string" ? err : undefined;
  }
}
