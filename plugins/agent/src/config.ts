import { Keypair, PublicKey } from "@solana/web3.js";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { PAYMENT_RAILS, PaymentRailId } from "./rail";

/** Price of one call to a tool, paid from the assistant's allowance. */
export interface ToolPrice {
  /** In token units, as a decimal string: "0.02" = 2 cents of USDC. Must be > 0. */
  price: string;
  /** Wallet that gets paid (its token account is created if needed). */
  payTo: string;
}

export interface AgentConfig {
  /** Owner wallet of the assistant's allowance and receipt log. */
  owner: string;
  /** Path to the assistant's session keypair (Solana CLI JSON format). Holds no SOL. */
  sessionKeypair: string;
}

export interface NeuronPluginConfig {
  /**
   * Solana RPC endpoint; use a private one (Helius, Triton, ...). `${ENV_VAR}` is
   * expanded, so the key never has to be in the file:
   *   "https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}"
   */
  rpcUrl: string;
  /** Extra HTTP headers for providers that authenticate by header; `${ENV_VAR}` is expanded. */
  rpcHeaders?: Record<string, string>;
  /** Pays transaction fees (and new token-account rent) so session keys never need SOL. */
  feePayerKeypair: string;
  /** Where batch files are written. Default ~/.neuron/receipts. */
  receiptsDir?: string;
  batch?: {
    /** Post when this many receipts are queued. Integer 1..1024, default 32. */
    maxReceipts?: number;
    /** Post at most this long after the first queued receipt. Default 10s, min 100ms. */
    maxDelayMs?: number;
  };
  /** How long a fetched allowance (pause flag, budget) is reused. Default 3000. 0 = always fetch. */
  allowanceCacheMs?: number;
  /** Give up on an allowance fetch after this long and use the last known state. Default 2000. */
  allowanceFetchTimeoutMs?: number;
  /**
   * If the allowance can't be read for this long (or ever), every tool is blocked,
   * because the plugin can no longer tell whether the owner pressed Pause. Default 300000.
   */
  maxStalenessMs?: number;
  /** How long a tool call waits for its payment to confirm before giving up for now. Default 30000. */
  confirmTimeoutMs?: number;
  /** Shown in messages. Default "$" (for USDC). */
  currencySymbol?: string;
  /** Agent id -> Neuron accounts. Agents not listed are ignored. */
  agents: Record<string, AgentConfig>;
  /** Tool name -> price. Unlisted tools are free (but still blocked while paused). */
  tools?: Record<string, ToolPrice>;
  /** Override program ids (defaults come from the bundled IDLs). */
  programs?: { allowance?: string; receipts?: string };
  /**
   * How priced tools are paid. "allowance" (the default and only rail today): a public
   * USDC transfer from the neuron_allowance vault. A private rail is planned.
   */
  paymentRail?: PaymentRailId;
}

export const CONFIG_ENV = "NEURON_NETWORK_CONFIG";
export const DEFAULT_CONFIG_PATH = "~/.neuron/network.json";

export const expandHome = (p: string): string =>
  p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;

/** Replace `${NAME}` with process.env.NAME. A missing variable is an error that names it (never a value). */
export function expandEnv(value: string, where: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = process.env[name];
    if (v === undefined || v === "") throw new Error(`${where} uses \${${name}}, but ${name} is not set`);
    return v;
  });
}

export interface ResolvedRpc {
  url: string;
  headers: Record<string, string>;
}

/** The RPC endpoint with env vars expanded. Validated as an http(s) URL. */
export function resolveRpc(config: Pick<NeuronPluginConfig, "rpcUrl" | "rpcHeaders">): ResolvedRpc {
  const url = expandEnv(config.rpcUrl, "rpcUrl");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("rpcUrl is not a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("rpcUrl must be http(s)");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(config.rpcHeaders ?? {})) headers[k] = expandEnv(v, `rpcHeaders.${k}`);
  return { url, headers };
}

/**
 * A function that scrubs RPC credentials from text before it is logged or shown
 * to the assistant (web3.js transport errors quote the full URL, key included).
 */
export function rpcRedactor(rpc: ResolvedRpc): (text: string) => string {
  const secrets = new Set<string>();
  try {
    const u = new URL(rpc.url);
    if (u.username) secrets.add(decodeURIComponent(u.username));
    if (u.password) secrets.add(decodeURIComponent(u.password));
    for (const v of u.searchParams.values()) if (v.length >= 6) secrets.add(v);
    for (const seg of u.pathname.split("/")) if (seg.length >= 16) secrets.add(decodeURIComponent(seg));
    if (u.search.length > 1) secrets.add(u.search.slice(1));
  } catch {
    // resolveRpc already validated it
  }
  for (const v of Object.values(rpc.headers)) if (v.length >= 6) secrets.add(v);
  const list = [...secrets].sort((a, b) => b.length - a.length);
  return (text: string) => {
    let out = String(text);
    for (const s of list) out = out.split(s).join("***");
    // Belt and braces for key-shaped query params from any URL.
    return out.replace(/((?:api[-_]?key|token|access[-_]?token|key)=)[^&\s"'#]+/gi, "$1***");
  };
}

/** Own-property lookup, so "toString" or "constructor" never match Object.prototype. */
export const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
  record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

export function readKeypair(path: string): Keypair {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(expandHome(path), "utf8"));
  } catch (e) {
    // Never echo the parser's message: it quotes part of the file (key bytes).
    const code = (e as NodeJS.ErrnoException)?.code;
    throw new Error(code ? `can't read keypair file ${path} (${code})` : `${path} is not valid JSON`);
  }
  if (!Array.isArray(raw) || raw.length !== 64 || !raw.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new Error(`${path} is not a Solana keypair file`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

const isPubkey = (s: unknown) => {
  if (typeof s !== "string") return false;
  try {
    new PublicKey(s);
    return true;
  } catch {
    return false;
  }
};

const intIn = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

export function validateConfig(value: unknown): NeuronPluginConfig {
  const errors: string[] = [];
  const c = value as Partial<NeuronPluginConfig> | null;
  if (typeof c !== "object" || c === null) throw new Error("Neuron config must be a JSON object");
  if (typeof c.rpcUrl !== "string" || !/^(https?:\/\/|\$\{)/.test(c.rpcUrl)) errors.push("rpcUrl must be an http(s) URL (env vars like ${HELIUS_RPC_URL} allowed)");
  for (const [k, v] of Object.entries(c.rpcHeaders ?? {})) if (typeof v !== "string") errors.push(`rpcHeaders.${k} must be a string`);
  if (typeof c.feePayerKeypair !== "string" || !c.feePayerKeypair) errors.push("feePayerKeypair is required");
  if (typeof c.agents !== "object" || c.agents === null) errors.push("agents must be an object");
  for (const [id, a] of Object.entries(c.agents ?? {})) {
    if (!isPubkey(a?.owner)) errors.push(`agents.${id}.owner must be a public key`);
    if (typeof a?.sessionKeypair !== "string") errors.push(`agents.${id}.sessionKeypair is required`);
  }
  for (const [name, t] of Object.entries(c.tools ?? {})) {
    if (typeof t?.price !== "string" || !/^\d+(\.\d+)?$/.test(t.price) || !/[1-9]/.test(t.price)) {
      errors.push(`tools.${name}.price must be a decimal string greater than zero, like "0.02"`);
    }
    if (!isPubkey(t?.payTo)) errors.push(`tools.${name}.payTo must be a public key`);
  }
  if (c.batch?.maxReceipts !== undefined && !intIn(c.batch.maxReceipts, 1, 1024)) errors.push("batch.maxReceipts must be an integer 1..1024");
  if (c.batch?.maxDelayMs !== undefined && !intIn(c.batch.maxDelayMs, 100, 3_600_000)) errors.push("batch.maxDelayMs must be 100..3600000");
  for (const k of ["allowanceCacheMs", "allowanceFetchTimeoutMs", "maxStalenessMs", "confirmTimeoutMs"] as const) {
    if (c[k] !== undefined && !intIn(c[k], 0, 3_600_000)) errors.push(`${k} must be an integer 0..3600000`);
  }
  for (const [k, v] of Object.entries(c.programs ?? {})) if (v !== undefined && !isPubkey(v)) errors.push(`programs.${k} must be a public key`);
  if (c.paymentRail !== undefined && !(PAYMENT_RAILS as readonly unknown[]).includes(c.paymentRail)) {
    errors.push(`paymentRail must be one of: ${PAYMENT_RAILS.map((r) => `"${r}"`).join(", ")}`);
  }
  if (errors.length) throw new Error(`Invalid Neuron config: ${errors.join("; ")}`);
  return c as NeuronPluginConfig;
}

/**
 * Load from an explicit path, else $NEURON_NETWORK_CONFIG, else ~/.neuron/network.json.
 * Returns null only when no path was given and the default file doesn't exist.
 */
export function loadConfig(path?: string): NeuronPluginConfig | null {
  const explicit = path ?? process.env[CONFIG_ENV];
  const file = expandHome(explicit ?? DEFAULT_CONFIG_PATH);
  if (!explicit && !existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`can't read Neuron config ${file}: ${(e as NodeJS.ErrnoException)?.code ?? "invalid JSON"}`);
  }
  return validateConfig(parsed);
}
