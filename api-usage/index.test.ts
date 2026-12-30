import assert from "node:assert/strict";
import test from "node:test";
import type { UsageFetchContext, UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import mistralApiUsage, { statusText, usageProvider } from "./index.js";

const NOW = Date.parse("2026-11-20T00:00:00Z");
const detail = (usage_percentage: number, initial_budget = 100, currency: unknown = "USD") => ({
  usage_percentage, initial_budget, currency, reset_at: "2026-12-01T00:00:00Z", payg_enabled: false,
});

function harness(budget: unknown, subscription: unknown = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const warnings: unknown[] = [];
  const params: UsageFetchParams = {
    provider: "mistral", credential: { type: "api_key", apiKey: "test-key", accountId: "account" },
    signal: new AbortController().signal,
  };
  const ctx = {
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const value = url.endsWith("/budget") ? budget : subscription;
      if (value instanceof Error) throw value;
      return value instanceof Response ? value : Response.json(value);
    },
  } as unknown as UsageFetchContext;
  return { calls, warnings, params, fetch: () => usageProvider.fetchUsage(params, ctx) };
}

test("only the API allowance contributes to usage, even if the sibling budget is exhausted", async () => {
  const h = harness({ api_budget: detail(25, 20, "usd"), vibe_budget: detail(120) }, { plan_name: "EDU", enterprise: true });
  h.params.baseUrl = "https://api.mistral.ai/v1";
  h.params.credential.apiEndpoint = "https://api.mistral.ai:443";
  assert.equal(usageProvider.supports?.(h.params), true);
  const report = await h.fetch();
  assert.ok(report);
  assert.equal(report.provider, "mistral");
  assert.deepEqual(report.limits.map(limit => limit.id), ["mistral:api:monthly"]);
  const [api] = report.limits;
  assert.deepEqual(api.scope, { provider: "mistral", accountId: "account", windowId: "monthly" });
  assert.deepEqual(api.amount, { unit: "usd", used: 5, limit: 20, remaining: 15, usedFraction: 0.25, remainingFraction: 0.75 });
  assert.equal(api.status, "ok");
  assert.equal(api.window?.resetsAt, Date.parse("2026-12-01T00:00:00Z"));
  assert.equal(report.metadata?.planType, "EDU");
  assert.deepEqual(report.notes, ["Enterprise subscription"]);
  assert.deepEqual(h.calls.map(call => call.url), ["https://api.mistral.ai/v1/billing/budget", "https://api.mistral.ai/v1/billing/subscription"]);
  for (const { init } of h.calls) {
    assert.deepEqual(init.headers, { Authorization: "Bearer test-key", Accept: "application/json" });
    assert.equal(init.redirect, "error");
    assert.equal(init.signal, h.params.signal);
  }
  assert.doesNotMatch(JSON.stringify(report), /test-key/);
});

test("included allowances use percentages when the legacy amount is missing, invalid or zero", async () => {
  for (const initial_budget of [undefined, null, "40", -1, 0]) {
    const api_budget = { included: true, usage_percentage: 125, currency: "USD", initial_budget, reset_at: "2026-12-01T00:00:00Z" };
    const report = await harness({ api_budget }, { payg_enabled: true, plan_name: "TEAM" }).fetch();
    assert.ok(report);
    const [api] = report.limits;
    assert.deepEqual(api.amount, { unit: "percent", used: 125, limit: 100, remaining: 0, usedFraction: 1.25, remainingFraction: 0 });
    assert.equal(api.status, "warning");
    assert.deepEqual(api.notes, ["Pay-as-you-go overage: enabled"]);
    assert.equal(statusText(report, NOW), "Mistral Team · API 125% · resets 11d");
  }
  const withAmount = await harness({ api_budget: { ...detail(25, 40), included: true } }).fetch();
  assert.equal(withAmount?.limits[0].amount.unit, "usd");
  assert.equal(withAmount?.limits[0].amount.used, 10);
});

test("excluded allowances cannot be revived by a legacy dollar amount or produce a false exhaustion", async () => {
  for (const api_budget of [{ included: false, usage_percentage: 100 }, { ...detail(120, 40), included: false }]) {
    const h = harness({ api_budget });
    assert.equal(await h.fetch(), null);
    assert.equal(h.calls.length, 1);
  }
});

test("missing, malformed or negative API allowances return no report and skip subscription", async () => {
  for (const api_budget of [
    undefined, null, {}, [], { ...detail(1), usage_percentage: "10" }, detail(-1), detail(1, -1), detail(Infinity), detail(1, NaN),
    { included: true }, { included: true, usage_percentage: -1 }, { included: "true", usage_percentage: 10 }, { usage_percentage: 15 },
  ]) {
    const h = harness({ api_budget, vibe_budget: detail(40) });
    assert.equal(await h.fetch(), null);
    assert.equal(h.calls.length, 1);
  }
});

test("zero allowance reports the plan without a misleading percentage or exhausted status", async () => {
  const report = await harness({ api_budget: detail(100, 0) }, { plan_name: "FREE" }).fetch();
  assert.ok(report);
  assert.equal(report.metadata?.planType, "FREE");
  assert.equal(report.limits[0].status, "unknown");
  assert.deepEqual(report.limits[0].amount, { unit: "unknown" });
  assert.equal(statusText(report, NOW), undefined);
});

test("only subscription PAYG permits overage; remaining allowance cannot go negative", async () => {
  for (const [used, payg, status] of [
    [0, false, "ok"], [79, true, "ok"], [80, false, "warning"], [100, false, "exhausted"],
    [125, false, "exhausted"], [125, true, "warning"], [100, true, "warning"], [100, "true", "exhausted"],
  ] as const) {
    const api_budget = { ...detail(used), payg_enabled: !payg };
    const report = await harness({ api_budget }, { payg_enabled: payg }).fetch();
    assert.ok(report);
    const [api] = report.limits;
    assert.equal(api.amount.used, used);
    assert.equal(api.amount.remaining, Math.max(0, 100 - used));
    assert.equal(api.amount.usedFraction, used / 100);
    assert.equal(api.amount.remainingFraction, Math.max(0, 1 - used / 100));
    assert.equal(api.status, status);
    if (typeof payg === "boolean") assert.ok(api.notes?.includes(`Pay-as-you-go overage: ${payg ? "enabled" : "disabled"}`));
    else assert.ok(!api.notes?.some(note => note.includes("overage")));
  }
});

test("percentages for non-USD, invalid currencies and overflowing dollar amounts", async () => {
  for (const currency of ["eur", null, "US\nD", "\u001b[31mUSD"]) {
    const report = await harness({ api_budget: detail(25, 50, currency) }).fetch();
    assert.deepEqual(report?.limits[0].amount, { unit: "percent", used: 25, limit: 100, remaining: 75, usedFraction: 0.25, remainingFraction: 0.75 });
    assert.equal(report?.limits[0].notes?.[0], `Monthly budget: 50 ${currency === "eur" ? "EUR" : "(currency unavailable)"}`);
  }
  const report = await harness({ api_budget: detail(200, Number.MAX_VALUE) }).fetch();
  assert.equal(report?.limits[0].amount.unit, "percent");
  assert.equal(report?.limits[0].amount.remaining, 0);
});

test("only valid zoned resets are used and future countdowns use at most two units", async () => {
  for (const reset_at of ["invalid", "2026-12-01", "2026-12-01T00:00:00", "1970-01-01T00:00:00Z", null]) {
    const report = await harness({ api_budget: { ...detail(5), reset_at } }).fetch();
    assert.ok(report);
    assert.equal(report.limits[0].window?.resetsAt, undefined);
    assert.equal(statusText(report, NOW), "Mistral · API 5%");
  }
  const report = await harness({ api_budget: { ...detail(125), reset_at: "2026-11-20T04:30:00.000+02:00" } }, { plan_name: "EDU" }).fetch();
  assert.ok(report);
  assert.equal(statusText(report, NOW), "Mistral Education · API 125% · resets 2h30m");
  assert.equal(statusText(report, Date.parse("2026-11-18T20:30:00Z")), "Mistral Education · API 125% · resets 1d6h");
  assert.equal(statusText(report, Date.parse("2026-11-20T02:00:00Z")), "Mistral Education · API 125% · resets 30m");
  assert.equal(statusText(report, Date.parse("2026-11-20T02:30:00Z")), "Mistral Education · API 125%");
});

test("plan names are bounded and cannot inject terminal controls or lone surrogates", async () => {
  const budget = { api_budget: detail(22.9) };
  const hostile = "\u001b]8;;https://evil.example\u0007TEAM\u001b]8;;\u0007\n\u009b31m\ud800\u202e";
  const report = await harness(budget, { plan_name: hostile }).fetch();
  const plan = String(report?.metadata?.planType);
  assert.doesNotMatch(plan, /[\p{Cc}\p{Cf}\p{Cs}]/u);
  assert.match(plan, /TEAM/);
  const long = await harness(budget, { plan_name: "x".repeat(500) }).fetch();
  assert.equal(String(long?.metadata?.planType).length, 40);
  assert.equal((await harness(budget, { plan_name: " \n\t " }).fetch())?.metadata, undefined);
  for (const [plan_name, label] of [["TEAM", "Team"], ["INDIVIDUAL", "Pro"], ["FREE", "Free"], ["Custom", "Custom"]]) {
    const result = await harness(budget, { plan_name }).fetch();
    assert.ok(result);
    assert.equal(statusText(result, NOW), `Mistral ${label} · API 23% · resets 11d`);
  }
});

test("credentials are used only for a canonical Mistral API-key request", async () => {
  for (const url of ["https://api.mistral.ai.evil.test/v1", "http://api.mistral.ai", "not a url", "https://proxy.example/v1", "https://user@api.mistral.ai/v1", "https://api.mistral.ai:8443"]) {
    for (const field of ["baseUrl", "apiEndpoint"]) {
      const h = harness({ api_budget: detail(1) });
      if (field === "baseUrl") h.params.baseUrl = url;
      else h.params.credential.apiEndpoint = url;
      assert.equal(usageProvider.supports?.(h.params), false);
      assert.equal(await h.fetch(), null);
      assert.equal(h.calls.length, 0);
    }
  }
  const h = harness({ api_budget: detail(1) });
  for (const apiKey of ["", "   ", "key\r\nX-Injected: value"]) {
    h.params.credential = { type: "api_key", apiKey };
    assert.equal(await h.fetch(), null);
  }
  h.params.credential = { type: "oauth", accessToken: "test" };
  assert.equal(await h.fetch(), null);
  h.params.provider = "anthropic";
  h.params.credential = { type: "api_key", apiKey: "test-key" };
  assert.equal(await h.fetch(), null);
  assert.equal(h.calls.length, 0);
});

test("only primary 401/403 failures are definitive and never echo server content", async () => {
  for (const status of [401, 403]) {
    const h = harness(new Response("test-key", { status }));
    await assert.rejects(h.fetch(), (error: unknown) => {
      assert.ok(error instanceof ProviderHttpError);
      assert.equal(error.status, status);
      assert.doesNotMatch(error.message, /test-key/);
      if (status === 403) assert.match(error.message, /see_org_inference_usage/);
      return true;
    });
    assert.equal(h.calls.length, 1);
  }
});

test("redirects, invalid JSON, transport and service failures do not fabricate usage or leak secrets", async () => {
  for (const failure of [Response.redirect("https://proxy.example"), new Response("test-key"), new Error("test-key"), new Response("test-key", { status: 500 })]) {
    const h = harness(failure);
    assert.equal(await h.fetch(), null);
    assert.equal(h.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(h.warnings), /test-key/);
  }
});

test("an unavailable subscription leaves the API allowance intact", async () => {
  for (const status of [302, 401, 403, 500]) {
    const report = await harness({ api_budget: detail(42) }, new Response("denied", { status })).fetch();
    assert.equal(report?.limits[0].amount.used, 42);
    assert.equal(report?.metadata, undefined);
  }
});

interface ReportQuery {
  provider: string;
  background?: boolean;
  baseUrlResolver(provider: string): string | undefined;
  signal: AbortSignal;
}

function wiring() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const registered: [string, unknown][] = [];
  mistralApiUsage({
    registerProvider: (name: string, config: unknown) => registered.push([name, config]),
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(event, handler),
  } as unknown as ExtensionAPI);
  const statuses: (string | undefined)[] = [];
  const queries: ReportQuery[] = [];
  const response = Promise.withResolvers<UsageReport[] | null>();
  const ctx = {
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
    model: { provider: "mistral", baseUrl: "https://api.mistral.ai/v1" },
    modelRegistry: {
      getProviderBaseUrl: () => "https://api.mistral.ai/v1",
      authStorage: { usage: { reports(query: ReportQuery) { queries.push(query); return response.promise; } } },
    },
  };
  return { registered, ctx, statuses, queries, response, emit: (event: string) => handlers.get(event)?.({}, ctx) };
}

test("on-demand usage still supports explicit reports and active Mistral status", async () => {
  assert.equal(usageProvider.onDemandOnly, true);
  const report = await harness({ api_budget: { included: true, usage_percentage: 25 } }, { plan_name: "TEAM" }).fetch();
  assert.ok(report);
  const w = wiring();
  try {
    assert.deepEqual(w.registered, [["mistral", { usage: usageProvider }]]);
    w.emit("session_start");
    w.emit("turn_end");
    const [query] = w.queries;
    assert.equal(query.provider, "mistral");
    assert.notEqual(query.background, true);
    assert.equal(query.baseUrlResolver("mistral"), "https://api.mistral.ai/v1");
    w.response.resolve([report]);
    await w.response.promise;
    assert.equal(w.statuses.at(-1), "Mistral Team · API 25%");
    w.ctx.model.provider = "anthropic";
    w.emit("agent_start");
    assert.equal(w.statuses.at(-1), undefined);
    w.ctx.model.provider = "mistral";
    w.emit("agent_end");
    assert.equal(w.statuses.at(-1), "Mistral Team · API 25%");
    assert.equal(w.queries.length, 1);
  } finally {
    w.emit("session_shutdown");
  }
  assert.equal(w.statuses.at(-1), undefined);
});

test("no status probe without a UI, with another provider, or with a custom model or provider origin", () => {
  const w = wiring();
  try {
    w.ctx.hasUI = false;
    w.emit("session_start");
    assert.equal(w.statuses.length, 0);
    w.ctx.hasUI = true;
    w.ctx.model.provider = "anthropic";
    w.emit("agent_start");
    w.ctx.model.provider = "mistral";
    w.ctx.model.baseUrl = "https://example.org";
    w.emit("agent_start");
    w.ctx.model.baseUrl = "https://api.mistral.ai/v1";
    w.ctx.modelRegistry.getProviderBaseUrl = () => "https://example.org";
    w.emit("agent_start");
    assert.equal(w.queries.length, 0);
    assert.ok(w.statuses.every(text => text === undefined));
  } finally {
    w.emit("session_shutdown");
  }
});

test("polling starts only for a selected API model and stops immediately when it is deselected", () => {
  const w = wiring();
  const start = globalThis.setInterval;
  const stop = globalThis.clearInterval;
  const timers = new Set<unknown>();
  try {
    globalThis.setInterval = new Proxy(start, {
      apply(target, receiver, args) {
        const timer = Reflect.apply(target, receiver, args);
        timers.add(timer);
        return timer;
      },
    });
    globalThis.clearInterval = new Proxy(stop, {
      apply(target, receiver, args) {
        timers.delete(args[0]);
        return Reflect.apply(target, receiver, args);
      },
    });
    w.ctx.model.provider = "anthropic";
    w.emit("session_start");
    assert.equal(timers.size, 0);
    w.ctx.model.provider = "mistral";
    w.emit("agent_start");
    w.emit("turn_end");
    assert.equal(timers.size, 1);
    w.ctx.model.provider = "anthropic";
    w.emit("agent_end");
    assert.equal(timers.size, 0);
    assert.equal(w.queries[0].signal.aborted, true);
    w.ctx.model.provider = "mistral";
    w.emit("agent_start");
    assert.equal(timers.size, 1);
    assert.equal(w.queries.length, 2);
    w.ctx.hasUI = false;
    w.emit("turn_end");
    assert.equal(timers.size, 0);
  } finally {
    w.emit("session_shutdown");
    globalThis.setInterval = start;
    globalThis.clearInterval = stop;
  }
});

test("a late usage response cannot restore status after a session switch or shutdown", async () => {
  const report = await harness({ api_budget: detail(71) }).fetch();
  assert.ok(report);
  for (const event of ["session_shutdown", "session_switch"]) {
    const w = wiring();
    try {
      w.emit("session_start");
      w.ctx.model.provider = "anthropic";
      w.emit(event);
      assert.equal(w.queries[0].signal.aborted, true);
      const count = w.statuses.length;
      w.response.resolve([report]);
      await w.response.promise;
      assert.equal(w.statuses.length, count);
      assert.equal(w.statuses.at(-1), undefined);
    } finally {
      w.emit("session_shutdown");
    }
  }
});
