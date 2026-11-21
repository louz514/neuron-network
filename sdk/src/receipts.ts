/**
 * Receipts: the off-chain half of programs/neuron_receipts.
 *
 * A receipt is a small JSON record of one model call or tool call. Its leaf is
 * sha256(0x00 || canonical JSON). Leaves are batched into a Merkle tree whose
 * root is posted on chain; every batch also advances a hash chain stored in the
 * assistant's ReceiptLog. All hashing here must match programs/neuron_receipts/src/merkle.rs.
 */
import { createHash, createHmac, randomBytes } from "crypto";

export const LEAF_PREFIX = 0x00;
export const NODE_PREFIX = 0x01;
export const CHAIN_DOMAIN = Buffer.from("neuron-receipts-chain-v1");
export const RECENT_BATCHES = 8;

const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

/**
 * Deterministic JSON: object keys sorted, no whitespace, `undefined` fields
 * dropped. Matches RFC 8785 (JCS) for plain JSON data.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`canonicalJson: non-finite number ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const fields = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return `{${fields.join(",")}}`;
  }
  throw new Error(`canonicalJson: unsupported type ${typeof value}`);
}

/** sha256 of canonical JSON, hex. For public values; see `saltedHashJson` for private ones. */
export const hashJson = (value: unknown): string =>
  sha256(Buffer.from(canonicalJson(value), "utf8")).toString("hex");

/**
 * Commitment to a private value (prompt, output, tool args/result): HMAC-SHA256
 * keyed by a random per-receipt salt. Without the salt, short or guessable values
 * (yes/no, a PIN, "Porter") can't be recovered from a published receipt by trying
 * candidates. Keep salts private; reveal one only to prove that receipt's contents.
 */
export const saltedHashJson = (salt: Buffer, value: unknown): string =>
  createHmac("sha256", salt).update(canonicalJson(value), "utf8").digest("hex");

export const newSalt = (): Buffer => randomBytes(16);

interface ReceiptBase {
  v: 1;
  /** Hex of the 32-byte agent_id shared with the allowance and receipt log. */
  agentId: string;
  /** Runtime call id (Neuron Agent's callId / toolCallId). */
  callId: string;
  /** Unix milliseconds. */
  startedAt: number;
  completedAt: number;
}

export interface ModelCallReceipt extends ReceiptBase {
  kind: "model";
  provider: string;
  model: string;
  /** hashJson of exactly what was sent (system prompt, messages, tools). */
  requestHash: string;
  /** hashJson of the final assistant message. */
  outputHash: string;
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  stopReason?: string;
}

export interface ToolCallReceipt extends ReceiptBase {
  kind: "tool";
  tool: string;
  argsHash: string;
  resultHash: string;
  ok: boolean;
  /** Set when the call was paid from an allowance. */
  payment?: { amount: string; mint: string; destination: string };
}

/**
 * A payment made from an allowance before a paid tool ran. Its leaf hash is the
 * on-chain `memo` of the `spend`, so the payment line links straight to proof.
 * Shares `callId` with the tool call it paid for.
 */
export interface PaymentReceipt extends ReceiptBase {
  kind: "payment";
  tool: string;
  argsHash: string;
  /** Base units, as a decimal string. */
  amount: string;
  mint: string;
  /** Token account that received the payment. */
  destination: string;
}

export type Receipt = ModelCallReceipt | ToolCallReceipt | PaymentReceipt;

export const receiptLeaf = (receipt: Receipt): Buffer =>
  sha256(Buffer.from([LEAF_PREFIX]), Buffer.from(canonicalJson(receipt), "utf8"));

export const hashNode = (left: Buffer, right: Buffer): Buffer =>
  sha256(Buffer.from([NODE_PREFIX]), left, right);

/** All tree levels, leaves first. An odd last node is promoted unchanged. */
export function merkleLevels(leaves: Buffer[]): Buffer[][] {
  if (leaves.length === 0) throw new Error("merkleLevels: no leaves");
  const levels: Buffer[][] = [leaves];
  while (levels[levels.length - 1].length > 1) {
    const prev = levels[levels.length - 1];
    const next: Buffer[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(i + 1 < prev.length ? hashNode(prev[i], prev[i + 1]) : prev[i]);
    }
    levels.push(next);
  }
  return levels;
}

export const merkleRoot = (leaves: Buffer[]): Buffer => {
  const levels = merkleLevels(leaves);
  return levels[levels.length - 1][0];
};

export function merkleProof(leaves: Buffer[], index: number): Buffer[] {
  if (index < 0 || index >= leaves.length) throw new Error("merkleProof: index out of range");
  const proof: Buffer[] = [];
  let i = index;
  for (const level of merkleLevels(leaves).slice(0, -1)) {
    const sibling = i ^ 1;
    if (sibling < level.length) proof.push(level[sibling]);
    i = Math.floor(i / 2);
  }
  return proof;
}

/** Mirrors `merkle::verify_proof` in the program. */
export function verifyMerkleProof(
  leaf: Buffer,
  index: number,
  leafCount: number,
  proof: Buffer[],
  root: Buffer
): boolean {
  // The program uses u32: reject anything a u32 can't be (negative, fractional).
  if (!Number.isInteger(index) || !Number.isInteger(leafCount)) return false;
  if (leafCount <= 0 || index < 0 || index >= leafCount || proof.length > 32) return false;
  let node = leaf;
  let used = 0;
  let count = leafCount;
  while (count > 1) {
    if (index % 2 === 1) {
      if (used >= proof.length) return false;
      node = hashNode(proof[used++], node);
    } else if (index + 1 < count) {
      if (used >= proof.length) return false;
      node = hashNode(node, proof[used++]);
    }
    index = Math.floor(index / 2);
    count = Math.ceil(count / 2);
  }
  return used === proof.length && node.equals(root);
}

export interface BatchHeader {
  root: Buffer;
  leafCount: number;
  /** Unix seconds. */
  firstAt: number;
  lastAt: number;
  /** sha256 of the published batch file (canonical JSON of the receipts). */
  dataHash: Buffer;
}

/** Mirrors `merkle::next_chain` in the program. */
export function nextChain(prev: Buffer, batchIndex: number | bigint, b: BatchHeader): Buffer {
  const index = Buffer.alloc(8);
  index.writeBigUInt64LE(BigInt(batchIndex));
  const count = Buffer.alloc(4);
  count.writeUInt32LE(b.leafCount);
  const first = Buffer.alloc(8);
  first.writeBigInt64LE(BigInt(b.firstAt));
  const last = Buffer.alloc(8);
  last.writeBigInt64LE(BigInt(b.lastAt));
  return sha256(CHAIN_DOMAIN, prev, index, b.root, count, first, last, b.dataHash);
}

export const RECEIPTS_GENESIS_DOMAIN = Buffer.from("neuron-receipts-genesis-v1");

/** Mirrors `merkle::genesis_chain`: a log's starting chain value (also in its LogCreated event). */
export function receiptsGenesisChain(log: Uint8Array, owner: Uint8Array, agentId: Uint8Array, slot: number | bigint): Buffer {
  const s = Buffer.alloc(8);
  s.writeBigUInt64LE(BigInt(slot));
  return sha256(RECEIPTS_GENESIS_DOMAIN, log, owner, agentId, s);
}

/**
 * Replay every batch in order from the log's genesis chain (from its LogCreated
 * event or `receiptsGenesisChain`); must equal the log's on-chain `chain`.
 */
export const replayChain = (batches: BatchHeader[], genesis: Buffer): Buffer =>
  batches.reduce<Buffer>((chain, b, i) => nextChain(chain, i, b), genesis);

export interface Batch extends BatchHeader {
  receipts: Receipt[];
  leaves: Buffer[];
  /** The exact bytes to publish (and whose sha256 is `dataHash`). */
  file: string;
}

export function buildBatch(receipts: Receipt[]): Batch {
  if (receipts.length === 0) throw new Error("buildBatch: no receipts");
  const leaves = receipts.map(receiptLeaf);
  const file = canonicalJson(receipts);
  return {
    receipts,
    leaves,
    file,
    root: merkleRoot(leaves),
    leafCount: leaves.length,
    firstAt: Math.floor(Math.min(...receipts.map((r) => r.startedAt)) / 1000),
    lastAt: Math.floor(Math.max(...receipts.map((r) => r.completedAt)) / 1000),
    dataHash: sha256(Buffer.from(file, "utf8")),
  };
}

/** Everything a viewer needs to check one receipt ("tap for proof"). */
export interface ReceiptProof {
  receipt: Receipt;
  batchIndex: number;
  leafIndex: number;
  leafCount: number;
  proof: Buffer[];
  root: Buffer;
}

export function proveReceipt(batch: Batch, batchIndex: number, leafIndex: number): ReceiptProof {
  return {
    receipt: batch.receipts[leafIndex],
    batchIndex,
    leafIndex,
    leafCount: batch.leafCount,
    proof: merkleProof(batch.leaves, leafIndex),
    root: batch.root,
  };
}

export const checkReceiptProof = (p: ReceiptProof): boolean =>
  verifyMerkleProof(receiptLeaf(p.receipt), p.leafIndex, p.leafCount, p.proof, p.root);

/**
 * The runtime's PRIVATE record of a posted batch: it includes the salts that open
 * each receipt's hashes. What gets published is `publishableBatch(file)`, the
 * canonical receipts JSON, whose sha256 is the on-chain `data_hash`.
 */
export interface BatchFile {
  version: 1;
  /** Runtime agent id (e.g. Neuron Agent's). */
  agent: string;
  /** Hex of the 32-byte agent_id. */
  agentId: string;
  /** ReceiptLog address. */
  log: string;
  batchIndex: number;
  /** post_batch transaction signature. */
  signature: string;
  root: string;
  leafCount: number;
  firstAt: number;
  lastAt: number;
  dataHash: string;
  receipts: Receipt[];
  /** Per-receipt salt (hex), aligned with `receipts`. Private: reveal one to prove that receipt's contents. */
  salts?: string[];
  /** spend transaction signature per paid callId. */
  payments: Record<string, string>;
}

/** The exact bytes to publish for a batch: sha256 of this equals `data_hash` on chain. */
export const publishableBatch = (file: Pick<BatchFile, "receipts">): string => canonicalJson(file.receipts);

/** Rebuild a batch from its file and check it matches the header it claims. */
export function batchFromFile(file: BatchFile): Batch {
  const batch = buildBatch(file.receipts);
  if (batch.root.toString("hex") !== file.root) throw new Error("batch file root does not match its receipts");
  if (batch.dataHash.toString("hex") !== file.dataHash) throw new Error("batch file dataHash does not match its receipts");
  if (batch.leafCount !== file.leafCount) throw new Error("batch file leafCount does not match its receipts");
  return batch;
}
