import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const ORIGIN = "https://api.mistral.ai";
const PROVIDER = "mistral";
const LIMIT_ID = "mistral:api:monthly";
const STATUS_KEY = "mistral-api-usage";
const REFRESH_MS = 5 * 60_000;
const TICK_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

interface BillingResponse {
  api_budget?: unknown;
  payg_enabled?: unknown;
  enterprise?: unknown;
  plan_name?: unknown;
}

function canonical(value: string | undefined): boolean {
  if (!value?.trim()) return true;
  try {
    const url = new URL(value);
    return url.origin === ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

function billingKey({ provider, credential, baseUrl }: UsageFetchParams): string | undefined {
  if (provider !== PROVIDER || credential.type !== "api_key" || !canonical(baseUrl) || !canonical(credential.apiEndpoint)) return;
  const key = credential.apiKey?.trim();
  return key && !/\p{Cc}/u.test(key) ? key : undefined;
}

async function getJson(endpoint: "budget" | "subscription", key: string, signal: AbortSignal | undefined, ctx: UsageFetchContext): Promise<BillingResponse | null> {
  try {
    const response = await ctx.fetch(`${ORIGIN}/v1/billing/${endpoint}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      if (endpoint === "budget" && (response.status === 401 || response.status === 403)) {
        throw new ProviderHttpError(response.status === 403
          ? "Mistral billing budget access forbidden; see_org_inference_usage permission may be required"
          : "Mistral billing budget authentication failed", response.status);
      }
      ctx.logger?.warn("Mistral billing request failed", { endpoint, status: response.status });
      return null;
    }
    const body: unknown = await response.json();
    return body !== null && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch (error) {
    if (error instanceof ProviderHttpError) throw error;
    // Neither transport errors nor upstream response bodies are safe to log.
    ctx.logger?.warn("Mistral billing request failed", { endpoint });
    return null;
  }
}

function planName(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ").trim();
  return text.match(/^.{1,40}/u)?.[0];
}

function resetTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : undefined;
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export const usageProvider: UsageProvider = {
  id: PROVIDER,
  cacheVersion: 2026123002,
  usesRequestKey: true,
  onDemandOnly: true,
  retainLastGoodOnFailure: false,
  supports: params => billingKey(params) !== undefined,
  async fetchUsage(params, ctx) {
    const key = billingKey(params);
    if (!key) return null;
    const data = (await getJson("budget", key, params.signal, ctx))?.api_budget;
    if (!data || typeof data !== "object" || !("usage_percentage" in data)) return null;
    const percentage = data.usage_percentage;
    if (!nonnegative(percentage)) return null;

    // Inclusion is authoritative. Older responses only supplied an allowance amount.
    const included = "included" in data ? data.included : undefined;
    if (included === false) return null;
    const legacy = "initial_budget" in data && nonnegative(data.initial_budget) ? data.initial_budget : undefined;
    if (included !== true && legacy === undefined) return null;
    const zeroAllowance = included !== true && legacy === 0;
    const budget = legacy === 0 ? undefined : legacy;

    const subscription = await getJson("subscription", key, params.signal, ctx);
    // The API budget's own payg_enabled defaults to false even on metered subscriptions.
    const payg = subscription?.payg_enabled;
    const code = "currency" in data ? data.currency : undefined;
    const currency = typeof code === "string" && /^[A-Za-z]{3}$/.test(code) ? code.toUpperCase() : undefined;
    const notes: string[] = [];
    if (budget !== undefined) notes.push(`Monthly budget: ${budget} ${currency ?? "(currency unavailable)"}`);
    if (typeof payg === "boolean") notes.push(`Pay-as-you-go overage: ${payg ? "enabled" : "disabled"}`);
    if (zeroAllowance) notes.push("Zero budget; percentage is not a usable allowance.");

    const usedFraction = percentage / 100;
    const usd = currency === "USD" && budget !== undefined && Number.isFinite(budget * usedFraction);
    const used = usd ? budget * usedFraction : percentage;
    const limit = usd ? budget : 100;
    const resetsAt = "reset_at" in data ? resetTimestamp(data.reset_at) : undefined;
    const accountId = params.credential.accountId;
    const api: UsageLimit = {
      id: LIMIT_ID,
      label: "API monthly budget",
      scope: { provider: PROVIDER, ...(accountId ? { accountId } : {}), windowId: "monthly" },
      window: { id: "monthly", label: "Monthly", ...(resetsAt !== undefined ? { resetsAt } : {}) },
      amount: zeroAllowance ? { unit: "unknown" } : {
        unit: usd ? "usd" : "percent", used, limit, remaining: Math.max(0, limit - used),
        usedFraction, remainingFraction: Math.max(0, 1 - usedFraction),
      },
      status: zeroAllowance ? "unknown" : percentage >= 100 && payg !== true ? "exhausted" : percentage >= 80 ? "warning" : "ok",
      ...(notes.length ? { notes } : {}),
    };
    const planType = planName(subscription?.plan_name);
    return {
      provider: PROVIDER,
      fetchedAt: Date.now(),
      limits: [api],
      ...(subscription?.enterprise === true ? { notes: ["Enterprise subscription"] } : {}),
      ...(planType ? { metadata: { planType } } : {}),
    };
  },
};

const PLAN_NAMES: Record<string, string> = { FREE: "Free", INDIVIDUAL: "Pro", EDU: "Education", TEAM: "Team" };

function compactDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return hours ? `${days}d${hours}h` : `${days}d`;
  if (hours) return rest ? `${hours}h${rest}m` : `${hours}h`;
  return `${rest}m`;
}

export function statusText(report: UsageReport, now: number): string | undefined {
  const limit = report.limits.find(candidate => candidate.id === LIMIT_ID);
  const fraction = limit?.amount.usedFraction;
  if (!limit || limit.amount.unit === "unknown" || fraction === undefined) return;
  const plan = planName(report.metadata?.planType);
  const head = plan ? `Mistral ${PLAN_NAMES[plan.toUpperCase()] ?? plan}` : "Mistral";
  const at = limit.window?.resetsAt;
  const reset = at !== undefined && at > now ? ` · resets ${compactDuration(at - now)}` : "";
  return `${head} · API ${Math.round(fraction * 100)}%${reset}`;
}

export default function mistralApiUsage(pi: ExtensionAPI): void {
  pi.registerProvider(PROVIDER, { usage: usageProvider });

  // Reuse omp's credential resolution, request coalescing and report cache for the status bar.
  let latest: ExtensionContext | undefined;
  let timer: NodeJS.Timeout | undefined;
  let pending: AbortController | undefined;
  let report: UsageReport | undefined;
  let nextFetchAt = 0;

  function stopPolling(): void {
    clearInterval(timer);
    timer = undefined;
    pending?.abort();
    pending = undefined;
    latest = undefined;
  }

  function publish(ctx: ExtensionContext): boolean {
    const active = ctx.hasUI && ctx.model?.provider === PROVIDER && canonical(ctx.model.baseUrl) && canonical(ctx.modelRegistry.getProviderBaseUrl(PROVIDER));
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, report && active ? statusText(report, Date.now()) : undefined);
    if (!active) stopPolling();
    return active;
  }

  async function refresh(ctx: ExtensionContext): Promise<void> {
    if (!publish(ctx)) return;
    latest = ctx;
    if (!timer) {
      timer = setInterval(() => { if (latest) void refresh(latest); }, TICK_MS);
      timer.unref();
    }
    if (pending || Date.now() < nextFetchAt) return;
    const request = new AbortController();
    pending = request;
    try {
      const reports = await ctx.modelRegistry.authStorage.usage.reports({
        provider: PROVIDER,
        baseUrlResolver: provider => ctx.modelRegistry.getProviderBaseUrl(provider),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (request.signal.aborted) return;
      report = reports?.find(candidate => candidate.provider === PROVIDER);
    } catch {
      if (request.signal.aborted) return;
      report = undefined;
    }
    pending = undefined;
    nextFetchAt = Date.now() + (report ? REFRESH_MS : TICK_MS);
    if (latest) publish(latest);
  }

  function reset(): void {
    stopPolling();
    report = undefined;
    nextFetchAt = 0;
  }

  const onActivity = (_event: unknown, ctx: ExtensionContext): void => { void refresh(ctx); };
  pi.on("session_start", onActivity);
  pi.on("session_switch", (_event, ctx) => { reset(); void refresh(ctx); });
  pi.on("agent_start", onActivity);
  pi.on("turn_end", onActivity);
  pi.on("agent_end", onActivity);
  pi.on("session_shutdown", (_event, ctx) => {
    reset();
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
