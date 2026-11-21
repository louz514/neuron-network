/**
 * Turn Neuron Agent events into receipts. Prompts, outputs, tool args and results
 * are committed with a random per-receipt salt (HMAC), so a published receipt
 * reveals nothing guessable about them. The salt stays in the private batch record.
 */
import { ModelCallReceipt, PaymentReceipt, ToolCallReceipt, hashJson, saltedHashJson } from "../../../sdk/src";
import { ModelAfterPayload, ToolAfterPayload, ToolBeforePayload } from "./types";

/**
 * Reduce any runtime value to plain JSON (drops functions/undefined, Dates become
 * strings, bigints become strings) so hashing can't throw on odd runtime objects.
 */
export function plainValue(value: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(value === undefined ? null : value, (_k, v) => (typeof v === "bigint" ? v.toString() : v))
    );
  } catch {
    return { unhashable: String(value) };
  }
}

const commit = (salt: Buffer, value: unknown) => saltedHashJson(salt, plainValue(value));

/** Unsalted key for matching "the same call" (credits); never published. */
export const callKey = (toolName: string, args: unknown) => `${toolName}:${hashJson(plainValue(args))}`;

const parseTime = (iso: string | undefined, fallback: number) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : fallback;
};

const finiteOr = (n: unknown, fallback = 0) => (typeof n === "number" && Number.isFinite(n) ? n : fallback);

export function modelReceipt(p: ModelAfterPayload, agentIdHex: string, now: number, salt: Buffer): ModelCallReceipt {
  const completedAt = parseTime(p.completedAt, now);
  const startedAt = parseTime(p.startedAt, completedAt - finiteOr(p.durationMs));
  return {
    v: 1,
    kind: "model",
    agentId: agentIdHex,
    callId: p.callId ?? `${p.sessionId}:${p.turnIndex}:${startedAt}`,
    provider: p.provider ?? "unknown",
    model: p.modelId ?? "unknown",
    // Exactly what was sent, as reported by model.after.
    requestHash: commit(salt, { systemPrompt: p.systemPrompt ?? null, messages: p.messages ?? [], tools: p.tools ?? [] }),
    outputHash: commit(salt, p.output ?? null),
    ...(p.usage
      ? {
          usage: {
            input: finiteOr(p.usage.input),
            output: finiteOr(p.usage.output),
            ...(Number.isFinite(p.usage.cacheRead) ? { cacheRead: p.usage.cacheRead } : {}),
            ...(Number.isFinite(p.usage.cacheWrite) ? { cacheWrite: p.usage.cacheWrite } : {}),
          },
        }
      : {}),
    ...(p.stopReason ? { stopReason: String(p.stopReason) } : {}),
    startedAt,
    completedAt,
  };
}

export function toolReceipt(
  p: ToolAfterPayload,
  agentIdHex: string,
  now: number,
  salt: Buffer,
  payment?: ToolCallReceipt["payment"]
): ToolCallReceipt {
  return {
    v: 1,
    kind: "tool",
    agentId: agentIdHex,
    callId: p.toolCallId,
    tool: p.toolName,
    argsHash: commit(salt, p.args),
    resultHash: commit(salt, p.result),
    ok: p.ok,
    startedAt: now - Math.max(0, Math.round(finiteOr(p.durationMs))),
    completedAt: now,
    ...(payment ? { payment } : {}),
  };
}

export function paymentReceipt(
  p: ToolBeforePayload,
  agentIdHex: string,
  now: number,
  salt: Buffer,
  amount: bigint,
  mint: string,
  destination: string
): PaymentReceipt {
  return {
    v: 1,
    kind: "payment",
    agentId: agentIdHex,
    callId: p.toolCallId,
    tool: p.toolName,
    argsHash: commit(salt, p.args),
    amount: amount.toString(),
    mint,
    destination,
    startedAt: now,
    completedAt: now,
  };
}
