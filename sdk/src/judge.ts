/**
 * Client side of the spend judge (programs/neuron_allowance, `ask_judge`).
 *
 * The allowance program starts the judge's session and reads its answer. A client does
 * three things around that: makes the empty session account in the same transaction as
 * `askJudge`, sends the steps that run the model (anyone can), and reads the session to
 * see when the answer is in so `settleJudged` can be sent.
 */
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";

/** The neuron_llm program, which stores the judge and works out its answers. */
export const LLM_PROGRAM_ID = new PublicKey(
  "BfH35VV5cSVsxqU16YJLJQSvSKQjygY5X12Hn8Me5yMt"
);

/** The judge's categories, in the order its pieces use (llm/core/src/judge.rs). */
export const JUDGE_CATEGORIES = [
  "travel",
  "food",
  "groceries",
  "shopping",
  "bills",
  "software",
  "transport",
  "health",
  "home",
  "education",
  "gifts",
  "events",
] as const;
export type JudgeCategory = (typeof JUDGE_CATEGORIES)[number];

/** Every category, as `setJudge` takes them. */
export const ALL_JUDGE_CATEGORIES = (1 << JUDGE_CATEGORIES.length) - 1;

/** The `categories` argument of `setJudge` for a list of categories. */
export function judgeCategoryMask(
  categories: readonly JudgeCategory[]
): number {
  return categories.reduce(
    (mask, c) => mask | (1 << JUDGE_CATEGORIES.indexOf(c)),
    0
  );
}

/** A prompt is BOS, three facts, the reason's pieces and the end piece. */
const PROMPT_OVERHEAD = 5;
/** The longest prompt the judge reads. */
export const JUDGE_MAX_PROMPT = 62;
/** The most pieces a reason can have. */
export const JUDGE_MAX_WORDS = JUDGE_MAX_PROMPT - PROMPT_OVERHEAD;

const VERDICTS: Record<number, JudgeVerdictName> = {
  259: "approve",
  260: "ask",
  261: "block",
};
export type JudgeVerdictName = "approve" | "ask" | "block";

/** The parts of a judge's settings a client needs. */
export interface JudgeConfig {
  dim: number;
  layers: number;
  heads: number;
  kvHeads: number;
  vocab: number;
  context: number;
}

// A model account: a 96-byte header, then the model, whose own header holds its settings.
const MODEL_ACCOUNT_HEADER = 96;
// A session account: its authority's key, then the session (a 96-byte header, the working
// vector, the pieces, the cache).
const SESSION_PREFIX = 32;
const SESSION_HEADER = 96;
const align8 = (n: number) => (n + 7) & ~7;

/** Reads a judge's settings from its model account. Throws unless it is a locked model. */
export function readJudgeConfig(modelAccount: Buffer): JudgeConfig {
  if (
    modelAccount.length <= MODEL_ACCOUNT_HEADER ||
    modelAccount.subarray(0, 4).toString("latin1") !== "NMDL"
  ) {
    throw new Error("not a model account");
  }
  if (modelAccount.readUInt32LE(4) !== 1)
    throw new Error("the model is not locked yet");
  const m = modelAccount.subarray(MODEL_ACCOUNT_HEADER);
  return {
    dim: m.readUInt32LE(4),
    layers: m.readUInt32LE(12),
    heads: m.readUInt32LE(16),
    kvHeads: m.readUInt32LE(20),
    vocab: m.readUInt32LE(24),
    context: m.readUInt32LE(28),
  };
}

/** Where a session keeps its pieces (an offset into the account). */
function piecesOffset(cfg: JudgeConfig): number {
  return SESSION_PREFIX + align8(SESSION_HEADER + cfg.dim * 4);
}

/**
 * The size of the session account for a request whose reason has `words` pieces. The
 * program starts the session with room for the prompt, the verdict and one more piece, and
 * the model program wants the account to be exactly this big.
 */
export function judgeSessionSpace(cfg: JudgeConfig, words: number): number {
  if (words < 0 || words > JUDGE_MAX_WORDS)
    throw new Error(`a reason has at most ${JUDGE_MAX_WORDS} pieces`);
  const maxSeq = words + PROMPT_OVERHEAD + 2;
  const cache = align8(piecesOffset(cfg) - SESSION_PREFIX + maxSeq * 2);
  const headSize = cfg.dim / cfg.heads;
  const perLayer = align8(cfg.kvHeads * maxSeq * (2 * headSize + 12));
  return SESSION_PREFIX + cache + cfg.layers * perLayer;
}

/**
 * Makes the empty session account. It must go in the same transaction as `askJudge`,
 * before it: an empty session left on chain could be started by anyone.
 */
export function createJudgeSessionIx(
  payer: PublicKey,
  session: PublicKey,
  space: number,
  lamports: number
): TransactionInstruction {
  return SystemProgram.createAccount({
    fromPubkey: payer,
    newAccountPubkey: session,
    lamports,
    space,
    programId: LLM_PROGRAM_ID,
  });
}

/** Compute to ask for with each step, and with `askJudge`. */
export const JUDGE_STEP_COMPUTE_UNITS = 1_400_000;
export const ASK_JUDGE_COMPUTE_UNITS = 400_000;

/**
 * One step of the judge: the model does as much work as fits in a transaction. Anyone can
 * send these, and the answer is the same whoever does. `nonce` only keeps transactions
 * distinct. Returns the compute budget instruction and the step.
 */
export function judgeStepIxs(
  session: PublicKey,
  judge: PublicKey,
  nonce: number
): TransactionInstruction[] {
  const data = Buffer.alloc(11);
  data.writeUInt8(4, 0); // Step
  data.writeUInt16LE(0xffff, 1); // as many units as fit
  data.writeUInt32LE(0, 3); // the default compute budget
  data.writeUInt32LE(nonce >>> 0, 7);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({
      units: JUDGE_STEP_COMPUTE_UNITS,
    }),
    new TransactionInstruction({
      programId: LLM_PROGRAM_ID,
      keys: [
        { pubkey: session, isSigner: false, isWritable: true },
        { pubkey: judge, isSigner: false, isWritable: false },
      ],
      data,
    }),
  ];
}

/** What a judge session holds right now. */
export interface JudgeSessionState {
  /** The allowance that started it. */
  authority: PublicKey;
  /** The judge it runs. */
  judge: PublicKey;
  promptLength: number;
  /** Every piece so far, the prompt first. */
  pieces: number[];
  /** The judge's answer, or null while it hasn't written one. `settleJudged` works from then on. */
  verdict: JudgeVerdictName | null;
}

/** Reads a judge session account. */
export function readJudgeSession(
  sessionAccount: Buffer,
  cfg: JudgeConfig
): JudgeSessionState {
  const body = sessionAccount.subarray(SESSION_PREFIX);
  if (
    body.length < SESSION_HEADER ||
    body.subarray(0, 4).toString("latin1") !== "NSS1"
  ) {
    throw new Error("not a started session");
  }
  const count = body.readUInt32LE(16);
  const promptLength = body.readUInt32LE(20);
  const at = piecesOffset(cfg);
  const pieces: number[] = [];
  for (let i = 0; i < count; i++)
    pieces.push(sessionAccount.readUInt16LE(at + 2 * i));
  // Any piece that isn't a verdict means ask, as in the program.
  const verdict =
    count > promptLength ? VERDICTS[pieces[promptLength]] ?? "ask" : null;
  return {
    authority: new PublicKey(sessionAccount.subarray(0, SESSION_PREFIX)),
    judge: new PublicKey(body.subarray(64, 96)),
    promptLength,
    pieces,
    verdict,
  };
}
