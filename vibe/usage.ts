import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { AcpConnection, spawnTransport } from "./acp.ts";
import { VIBE_PROVIDER } from "./provider.ts";
import { findVibeAcp, prepareLaunch, profileVersion } from "./setup.ts";
import pkg from "../package.json" with { type: "json" };

// ACP's account view also has a key preview. Never log, cache or forward the raw view.
interface Account {
  status: string;
  plan?: { kind: string; name: string; title?: string } | null;
  budget?: {
    usagePercentage: number;
    resetAt?: string | null;
    paygEnabled: boolean;
    windows?: { name: string; usagePercentage: number; resetsAt?: string | null }[];
  } | null;
}

function limit(windowId: "monthly" | "weekly", used: number, reset: string | null | undefined, payg: boolean): UsageLimit {
  const resetsAt = typeof reset === "string" ? Date.parse(reset) : NaN;
  const remaining = Math.max(0, 100 - used);
  return {
    id: `${VIBE_PROVIDER}:${windowId}`,
    label: `Vibe ${windowId} budget`,
    scope: { provider: VIBE_PROVIDER, windowId },
    window: { id: windowId, label: windowId === "monthly" ? "Monthly" : "Weekly", ...(resetsAt > 0 ? { resetsAt } : {}) },
    amount: { unit: "percent", used, limit: 100, remaining, usedFraction: used / 100, remainingFraction: remaining / 100 },
    status: used >= 100 && !payg ? "exhausted" : used >= 80 ? "warning" : "ok",
    notes: [`Pay-as-you-go overage: ${payg ? "enabled" : "disabled"}`],
  };
}

/** Missing billing permissions do not invalidate a working Vibe login. */
export function accountReport(account: Account): UsageReport | null {
  if (account.status === "missing_key" || account.status === "unauthorized") {
    throw new Error("Sign in to Mistral Vibe with `vibe`, then reload omp.");
  }
  if (account.status !== "ready" || !account.plan) throw new Error("Vibe could not verify the account. Check `vibe` → /whoami.");
  if (account.plan.kind !== "chat") throw new Error("This Vibe login is not a Vibe subscription. Sign in with a Vibe account, not a console API key.");
  const budget = account.budget;
  if (!budget || !Number.isFinite(budget.usagePercentage) || budget.usagePercentage < 0) return null;
  const limits = [limit("monthly", budget.usagePercentage, budget.resetAt, budget.paygEnabled)];
  const week = budget.windows?.find(window => window.name === "week");
  if (week && Number.isFinite(week.usagePercentage) && week.usagePercentage >= 0) {
    limits.push(limit("weekly", week.usagePercentage, week.resetsAt, budget.paygEnabled));
  }
  const name = account.plan.title || account.plan.name;
  const planType = typeof name === "string" ? name.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]+/gu, " ").trim().slice(0, 48) : "";
  return { provider: VIBE_PROVIDER, fetchedAt: Date.now(), limits, ...(planType ? { metadata: { subscriptionPlan: planType } } : {}) };
}

export function statusText(report: UsageReport, now = Date.now()): string {
  const plan = report.metadata?.subscriptionPlan;
  const parts = [plan ? `Mistral Vibe · ${plan}` : "Mistral Vibe"];
  for (const item of report.limits) {
    parts.push(`${item.window?.label} ${Math.round(item.amount.used!)}%`);
    const reset = item.window?.resetsAt;
    if (reset && reset > now) {
      const minutes = Math.ceil((reset - now) / 60_000);
      const hours = Math.floor(minutes / 60);
      const duration = hours >= 24 ? `${Math.floor(hours / 24)}d${hours % 24}h` : hours ? `${hours}h${minutes % 60}m` : `${minutes}m`;
      parts.push(`resets ${duration}`);
    }
  }
  return parts.join(" · ");
}

async function readAccount(connection: AcpConnection, sessionId: string): Promise<UsageReport | null> {
  return accountReport(await connection.request<Account>("_account/read", { sessionId }));
}

/** A standalone `omp usage` has no running host. Open a tool-free session without ever sending a prompt. */
async function probe(signal: AbortSignal): Promise<UsageReport | null> {
  const binary = await findVibeAcp();
  if (!binary) return null;
  const { env } = await prepareLaunch(binary);
  const cwd = env.VIBE_HOME!;
  signal.throwIfAborted();
  const connection = new AcpConnection(spawnTransport(binary, { cwd, env }), {
    request: async () => ({ outcome: { outcome: "cancelled" } }),
    notification() {},
  });
  const close = () => connection.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    await connection.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: pkg.name, version: pkg.version } });
    const { sessionId } = await connection.request<{ sessionId: string }>("session/new", { cwd, mcpServers: [] });
    return await readAccount(connection, sessionId);
  } finally {
    signal.removeEventListener("abort", close);
    connection.close();
  }
}

export class VibeUsage implements UsageProvider {
  readonly id = VIBE_PROVIDER;
  readonly onDemandOnly = true;
  readonly retainLastGoodOnFailure = false;
  #session: { connection: AcpConnection; sessionId: string } | undefined;
  #controller = new AbortController();
  #pending: Promise<UsageReport | null> | undefined;
  report: UsageReport | null = null;

  constructor(readonly cacheVersion: number) {}

  // Validate the plan once on a new ACP session, never gate inference on its remaining budget.
  async attach(connection: AcpConnection, sessionId: string): Promise<void> {
    const timeout = setTimeout(() => connection.close(), 10_000);
    try {
      const report = await readAccount(connection, sessionId);
      if (this.cacheVersion !== profileVersion()) throw new Error("Vibe login changed. Reload omp to use the new account.");
      this.report = report;
      this.#session = { connection, sessionId };
    } finally {
      clearTimeout(timeout);
    }
  }

  async fetchUsage({ signal }: { signal?: AbortSignal | undefined }): Promise<UsageReport | null> {
    if (signal?.aborted || this.#controller.signal.aborted || profileVersion() !== this.cacheVersion) return null;
    if (this.#pending) return this.#pending;
    const session = this.#session;
    const signals = [this.#controller.signal, AbortSignal.timeout(10_000)];
    if (signal) signals.push(signal);
    const stop = AbortSignal.any(signals);
    // A slow dashboard refresh must not close a live inference connection.
    const query = session && !session.connection.closedReason ? readAccount(session.connection, session.sessionId) : probe(stop);
    const aborted = Promise.withResolvers<null>();
    const cancel = () => aborted.resolve(null);
    stop.addEventListener("abort", cancel, { once: true });
    this.#pending = Promise.race([query, aborted.promise]).catch(() => null).then(report => {
      if (profileVersion() !== this.cacheVersion || this.#controller.signal.aborted) return null;
      if (this.#session === session) this.report = report;
      return this.report;
    }).finally(() => {
      stop.removeEventListener("abort", cancel);
      this.#pending = undefined;
    });
    return this.#pending;
  }

  close(): void {
    this.#controller.abort();
    this.#session = undefined;
    this.report = null;
  }
}
