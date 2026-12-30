/** The `mistral-vibe` omp provider, through the official vibe-acp. */
import * as fs from "node:fs";
import * as path from "node:path";
import { type AssistantMessageEventStream, type Context, createAssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ProviderConfigInput } from "@oh-my-pi/pi-coding-agent";
import { type LineTransport, spawnTransport } from "./acp.ts";
import { VIBE_API, VibeHost, type VibeHostOptions, type VibeLaunch } from "./host.ts";
import { McpBridge } from "./mcp-bridge.ts";
import { findVibeAcp, installDisabled, installVibe, prepareLaunch, type SetupNotifier, stateDir, userVibeHome } from "./setup.ts";

export const VIBE_PROVIDER = "mistral-vibe";
const DEFAULT_MAX_TOKENS = 32_768;
const CATALOG_AGE_SECONDS = 30 * 86_400;
/** How long a prewarmed vibe-acp waits for its first prompt before it stops. */
const SPARE_MS = 3 * 60_000;

export interface VibeModel {
  id: string;
  name: string;
  /** Thinking levels the model offers in Vibe, least to most. */
  thinking: readonly string[];
  off?: string;
  image: boolean;
  contextWindow: number;
  maxTokens?: number;
}

/** Used until Vibe has written a usable roster for the signed-in plan. */
const VIBE_MODELS: readonly VibeModel[] = [
  { id: "mistral-large-4-0", name: "Mistral Large 4 (Vibe)", thinking: ["low", "medium", "high"], image: true, contextWindow: 1_048_576 },
  { id: "zai-glm-5-3", name: "GLM 5.3 (Vibe)", thinking: ["low", "high", "max"], image: false, contextWindow: 1_048_576 },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash (Vibe)", thinking: ["low", "high", "max"], image: true, contextWindow: 1_048_576 },
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash (Vibe)", thinking: ["low", "high", "max"], off: "none", image: true, contextWindow: 1_048_576 },
];

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function tokenLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function catalogModels(rows: unknown[]): VibeModel[] {
  const models = new Map<string, VibeModel>();
  const variants = new Map<string, unknown[]>();
  for (const value of rows) {
    const row = record(value);
    const { id, max_context_length: contextWindow, max_output_tokens: maxTokens } = row;
    const capabilities = record(row.capabilities);
    if (typeof id !== "string" || !id.trim() || !tokenLimit(contextWindow)) continue;
    if (capabilities.completion_chat !== true || capabilities.function_calling !== true) continue;
    const { reasoning } = record(row.parameters);
    const levels = Array.isArray(reasoning) ? reasoning : [];
    const label = typeof row.label === "string" ? row.label.trim().replace(/\s*\(Mistral Hosted\)$/i, "") : "";
    models.set(id, {
      id,
      name: `${label || id} (Vibe)`,
      thinking: STANDARD_EFFORTS.filter(level => levels.includes(level)),
      ...(levels.includes("none") ? { off: "none" } : {}),
      image: capabilities.vision === true,
      contextWindow,
      ...(tokenLimit(maxTokens) ? { maxTokens } : {}),
    });
    if (Array.isArray(row.aliases) && row.aliases.length) variants.set(id, row.aliases);
  }
  // Prefer a canonical id over a plan variant, but only if the canonical model is usable.
  for (const [id, aliases] of variants) {
    if (aliases.some(alias => typeof alias === "string" && alias !== id && models.has(alias))) models.delete(id);
  }
  return [...models.values()];
}

interface CatalogEntry {
  principal: string;
  at: number;
  rows: unknown[];
}

/** Undefined means missing; null means the file cannot identify one default-domain principal. */
function readVibeCatalog(home: string): CatalogEntry | null | undefined {
  let cache: Record<string, unknown>;
  try {
    cache = record(JSON.parse(fs.readFileSync(path.join(home, "model_catalog_cache.json"), "utf8")));
  } catch {
    return undefined;
  }
  const keys = Object.keys(cache).filter(key => key.trim() && !key.includes("@"));
  if (keys.length !== 1) return null;
  const principal = keys[0];
  const { stored_at_timestamp: at, payload } = record(cache[principal]);
  const { models } = record(payload);
  if (typeof at !== "number" || !Number.isFinite(at) || !Array.isArray(models)) return null;
  return { principal, at, rows: models };
}

/** Only compare timestamps for the same login. A newer managed cache may belong to a previous login. */
export function loadModels(env: NodeJS.ProcessEnv = process.env): readonly VibeModel[] {
  const user = readVibeCatalog(userVibeHome(env));
  if (user === null) return VIBE_MODELS;
  const managed = readVibeCatalog(path.join(stateDir(env), "home"));
  const entry = !user || (managed?.principal === user.principal && managed.at > user.at) ? managed : user;
  const now = Date.now() / 1000;
  if (!entry || entry.at < now - CATALOG_AGE_SECONDS || entry.at > now) return VIBE_MODELS;
  const models = catalogModels(entry.rows);
  return models.length ? models : VIBE_MODELS;
}

type ModelInput = NonNullable<ProviderConfigInput["models"]>[number];

export function modelInputs(models: readonly VibeModel[]): ModelInput[] {
  return models.map(model => {
    // omp displays a token-price equivalent, not a charge against the Vibe allowance.
    // Never borrow a different model's rate card or output limit.
    const equivalent = getBundledModel("mistral", model.id);
    const limit = model.maxTokens ?? equivalent?.maxTokens;
    const efforts = STANDARD_EFFORTS.filter(level => model.thinking.includes(level));
    return {
      id: model.id,
      name: model.name,
      api: VIBE_API,
      reasoning: efforts.length > 0,
      ...(efforts.length ? { thinking: { mode: "effort" as const, efforts } } : {}),
      input: model.image ? ["text", "image"] : ["text"],
      supportsTools: true,
      cost: equivalent?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow,
      maxTokens: Math.min(model.contextWindow, tokenLimit(limit) ? limit : DEFAULT_MAX_TOKENS),
    };
  });
}

/** The Vibe thinking value nearest to omp's effort; undefined keeps Vibe's default. */
export function vibeThinking(models: readonly VibeModel[], modelId: string, options: Pick<SimpleStreamOptions, "reasoning" | "disableReasoning"> | undefined): string | undefined {
  const model = models.find(candidate => candidate.id === modelId);
  if (!model) return undefined;
  if (options?.disableReasoning) return model.off ?? model.thinking[0];
  const wanted = options?.reasoning;
  if (!wanted || !model.thinking.length) return undefined;
  const rank = STANDARD_EFFORTS.findIndex(level => level === wanted);
  if (rank < 0) return undefined;
  let best: string | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const [index, level] of STANDARD_EFFORTS.entries()) {
    const gap = Math.abs(index - rank);
    if (gap < distance && model.thinking.includes(level)) {
      best = level;
      distance = gap;
    }
  }
  return best;
}

interface VibeProviderOptions extends Pick<VibeHostOptions, "clientVersion" | "onSession" | "transport"> {
  notify: SetupNotifier;
  models?: readonly VibeModel[];
  launch?: VibeHostOptions["launch"];
}

interface Spare {
  transport: LineTransport;
  cwd: string;
  timer: NodeJS.Timeout;
}

export class VibeProvider {
  readonly #options: VibeProviderOptions;
  readonly #models: readonly VibeModel[];
  readonly #hosts = new Set<VibeHost>();
  #spare: Spare | undefined;
  #prewarming: { cwd: string } | undefined;
  #binary: string | undefined;
  #installing: Promise<string | undefined> | undefined;
  #installFailed = false;
  #bridge: Promise<McpBridge> | undefined;

  constructor(options: VibeProviderOptions) {
    this.#options = options;
    this.#models = options.models ?? VIBE_MODELS;
  }

  /** Find vibe-acp, installing it once in the background when it is missing. */
  async ensureInstalled(): Promise<string | undefined> {
    if (this.#binary) return this.#binary;
    const found = await findVibeAcp();
    if (found) return this.#binary = found;
    if (this.#installFailed || installDisabled()) return undefined;
    this.#installing ??= installVibe(this.#options.notify).then(binary => {
      if (binary) this.#binary = binary;
      else this.#installFailed = true;
      return binary;
    }).finally(() => {
      this.#installing = undefined;
    });
    return this.#installing;
  }

  async #launch(): Promise<VibeLaunch> {
    if (this.#options.launch) return this.#options.launch();
    const binary = await this.ensureInstalled();
    if (!binary) {
      throw new Error("Mistral Vibe (vibe-acp) is not installed. Run `uv tool install mistral-vibe`, then sign in once with `vibe`.");
    }
    return prepareLaunch(binary);
  }

  /** Start at most one spare on request. Shutdown or a first prompt can overtake setup. */
  async prewarm(cwd: string): Promise<void> {
    if (this.#spare || this.#prewarming) return;
    const pending = this.#prewarming = { cwd };
    try {
      const launch = await this.#launch();
      if (this.#prewarming !== pending) return;
      const transport = this.#options.transport ? this.#options.transport(launch, cwd) : spawnTransport(launch.binary, { cwd, env: launch.env });
      const spare: Spare = { transport, cwd, timer: setTimeout(() => this.#dropSpare(spare), SPARE_MS) };
      spare.timer.unref?.();
      this.#spare = spare;
      transport.onClose(() => {
        clearTimeout(spare.timer);
        if (this.#spare === spare) this.#spare = undefined;
      });
    } catch {
      // Not installed or not launchable: the first prompt reports why.
    } finally {
      if (this.#prewarming === pending) this.#prewarming = undefined;
    }
  }

  #dropSpare(spare: Spare): void {
    clearTimeout(spare.timer);
    if (this.#spare === spare) this.#spare = undefined;
    spare.transport.close();
  }

  #takeSpare(cwd: string): LineTransport | undefined {
    if (this.#prewarming?.cwd === cwd) this.#prewarming = undefined;
    const spare = this.#spare;
    if (!spare || spare.cwd !== cwd) return undefined;
    this.#spare = undefined;
    clearTimeout(spare.timer);
    return spare.transport;
  }

  #bridgeFor(): Promise<McpBridge> {
    if (!this.#bridge) {
      const starting = McpBridge.start();
      this.#bridge = starting;
      void starting.catch(() => {
        if (this.#bridge === starting) this.#bridge = undefined;
      });
    }
    return this.#bridge;
  }

  #closeBridge(): void {
    void this.#bridge?.then(bridge => bridge.close(), () => undefined);
    this.#bridge = undefined;
  }

  streamSimple(model: Model, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const state = options?.providerSessionState;
    const sessionId = options?.sessionId;
    const key = state && sessionId ? `${VIBE_PROVIDER}:${sessionId}` : undefined;
    const existing = key && state?.get(key);
    if (existing instanceof VibeHost && !existing.closed) {
      existing.stream(model, context, options, stream);
      return stream;
    }
    const host = new VibeHost({
      launch: () => this.#launch(),
      bridge: () => this.#bridgeFor(),
      thinking: (modelId, opts) => vibeThinking(this.#models, modelId, opts),
      clientVersion: this.#options.clientVersion,
      ...(this.#options.transport ? { transport: this.#options.transport } : {}),
      ...(this.#options.onSession ? { onSession: this.#options.onSession } : {}),
      spare: cwd => this.#takeSpare(cwd),
      ...(sessionId && state ? { sessionId } : { ephemeral: true }),
      onClose: () => {
        if (key && state?.get(key) === host) state.delete(key);
        this.#hosts.delete(host);
        if (!this.#hosts.size) this.#closeBridge();
      },
    });
    this.#hosts.add(host);
    if (key) state?.set(key, host);
    host.stream(model, context, options, stream);
    return stream;
  }

  close(): void {
    this.#prewarming = undefined;
    if (this.#spare) this.#dropSpare(this.#spare);
    for (const host of this.#hosts) host.close();
  }
}
