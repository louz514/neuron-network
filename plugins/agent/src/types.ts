/**
 * Structural copies of Neuron Agent's plugin API (apps/agent/src/plugins.ts and
 * events.ts in ~/neuron-agent). Replace with a published package when there is one.
 */

export interface ToolBeforePayload {
  agentId: string;
  sessionId: string;
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
}

export interface ToolAfterPayload extends ToolBeforePayload {
  result: unknown;
  durationMs: number;
  ok: boolean;
  error?: string;
}

export interface ModelUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelAfterPayload {
  agentId: string;
  sessionId: string;
  turnIndex: number;
  messages: unknown[];
  callId?: string;
  agentSessionId?: string;
  provider?: string;
  modelId?: string;
  api?: string;
  systemPrompt?: string;
  tools?: unknown[];
  startedAt?: string;
  output?: unknown;
  usage?: ModelUsage;
  stopReason?: string;
  errorMessage?: string;
  completedAt?: string;
  durationMs?: number;
}

export type VetoDecision<P> = { allow: true; payload?: P } | { allow: false; reason: string };

export interface EventHandlers {
  "tool.before@v1": (p: ToolBeforePayload) => VetoDecision<ToolBeforePayload> | Promise<VetoDecision<ToolBeforePayload>>;
  "tool.after@v1": (p: ToolAfterPayload) => void | Promise<void>;
  "model.after@v1": (p: ModelAfterPayload) => void | Promise<void>;
}

export type NeuronEvent = keyof EventHandlers;

export interface PluginContext {
  readonly agentId: string;
  readonly pluginKey: string;
  logger: (message: string) => void;
  on<E extends NeuronEvent>(event: E, handler: EventHandlers[E], options?: { priority?: number }): () => void;
}

export type PluginDispose = () => void | Promise<void>;

export interface PluginManifest {
  manifestVersion: 1;
  key: string;
  displayName: string;
  description: string;
  hooks: {
    events: NeuronEvent[];
    failureMode?: "skip" | "fail";
    register(ctx: PluginContext): void | PluginDispose | Promise<void | PluginDispose>;
  };
}
