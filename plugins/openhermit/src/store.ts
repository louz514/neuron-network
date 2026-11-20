/**
 * Local files under <dir>/<agent>/:
 *   NNNNNNNN.json           private record of a posted batch (salts, signatures). Never publish.
 *   NNNNNNNN.receipts.json  the publishable batch: canonical receipts, sha256 = on-chain data_hash
 *   pending-*.json          receipts that couldn't be posted (re-post or audit later)
 *   payments/<sig>.json     write-ahead journal of payments not yet confirmed
 * Batch files are written once ("wx"): an existing file is never overwritten.
 */
import { randomBytes } from "crypto";
import { mkdir, readFile, readdir, unlink, writeFile } from "fs/promises";
import { join } from "path";
import { BatchFile, PaymentReceipt, Receipt, publishableBatch } from "../../../sdk/src";
import { expandHome } from "./config";

export interface QueuedReceipt {
  receipt: Receipt;
  /** Hex salt that opens the receipt's hashes. */
  salt: string;
  /** For payment receipts: the spend transaction signature. */
  paymentSignature?: string;
}

export interface PendingPayment {
  signature: string;
  lastValidBlockHeight: number;
  receipt: PaymentReceipt;
  salt: string;
  createdAt: number;
}

const pad = (n: number) => String(n).padStart(8, "0");

export class BatchStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = expandHome(dir);
  }

  agentDir(agent: string): string {
    return join(this.dir, encodeURIComponent(agent));
  }

  /** Write a posted batch. Idempotent for the same batch; refuses to overwrite a different one. */
  async write(file: BatchFile): Promise<string> {
    const dir = this.agentDir(file.agent);
    await mkdir(dir, { recursive: true });
    const metaPath = join(dir, `${pad(file.batchIndex)}.json`);
    await writeOnce(metaPath, JSON.stringify(file, null, 2), (existing) => {
      const prior = JSON.parse(existing) as BatchFile;
      return prior.root === file.root;
    });
    await writeOnce(join(dir, `${pad(file.batchIndex)}.receipts.json`), publishableBatch(file), (existing) => existing === publishableBatch(file));
    return metaPath;
  }

  async writePending(agent: string, entries: QueuedReceipt[]): Promise<string> {
    const dir = this.agentDir(agent);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `pending-${Date.now()}-${randomBytes(3).toString("hex")}.json`);
    await writeFile(path, JSON.stringify({ version: 1, agent, entries }, null, 2), { flag: "wx" });
    return path;
  }

  async journalPayment(agent: string, p: PendingPayment): Promise<void> {
    const dir = join(this.agentDir(agent), "payments");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${p.signature}.json`), JSON.stringify(p, null, 2));
  }

  async resolvePayment(agent: string, signature: string): Promise<void> {
    await unlink(join(this.agentDir(agent), "payments", `${signature}.json`)).catch(() => undefined);
  }

  async pendingPayments(agent: string): Promise<PendingPayment[]> {
    const dir = join(this.agentDir(agent), "payments");
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const out: PendingPayment[] = [];
    for (const n of names.filter((n) => n.endsWith(".json"))) {
      try {
        out.push(JSON.parse(await readFile(join(dir, n), "utf8")) as PendingPayment);
      } catch {
        // Unreadable journal entry: leave it for a human.
      }
    }
    return out;
  }

  async read(agent: string, batchIndex: number): Promise<BatchFile> {
    return JSON.parse(await readFile(join(this.agentDir(agent), `${pad(batchIndex)}.json`), "utf8")) as BatchFile;
  }

  /** All posted batch records for an agent, oldest first. */
  async list(agent: string): Promise<BatchFile[]> {
    let names: string[];
    try {
      names = await readdir(this.agentDir(agent));
    } catch {
      return [];
    }
    const batches = names.filter((n) => /^\d{8}\.json$/.test(n)).sort();
    return Promise.all(batches.map(async (n) => JSON.parse(await readFile(join(this.agentDir(agent), n), "utf8")) as BatchFile));
  }
}

/** Create `path` with `content`; if it exists, accept it only when `same(existing)` holds. */
async function writeOnce(path: string, content: string, same: (existing: string) => boolean): Promise<void> {
  try {
    await writeFile(path, content, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const existing = await readFile(path, "utf8");
    if (!same(existing)) {
      const conflict = path.replace(/\.json$/, `.conflict-${Date.now()}.json`);
      await writeFile(conflict, content, { flag: "wx" });
      throw new Error(`${path} already holds a different batch; wrote ${conflict} instead`);
    }
  }
}
