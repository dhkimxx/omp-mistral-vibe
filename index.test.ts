import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Model, NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ProviderConfigInput } from "@oh-my-pi/pi-coding-agent";
import mistralVibe from "./index.ts";
import { AcpConnection } from "./vibe/acp.ts";
import { prepareLaunch, profileVersion } from "./vibe/setup.ts";
import { accountReport, statusText, VibeUsage } from "./vibe/usage.ts";

const plan = { kind: "chat", name: "INDIVIDUAL", title: "Pro" };
const budget = { usagePercentage: 23.5, paygEnabled: false, resetAt: "2027-01-01T00:00:00Z" };
const account = { status: "ready", plan, budget, apiKey: { preview: "sensitive" } };

test("ACP reports only Vibe, preserving monthly and weekly percentages without inventing dollars", () => {
  const report = accountReport({ ...account, budget: { ...budget, windows: [{ name: "week", usagePercentage: 80, resetsAt: null }] } });
  assert.ok(report);
  assert.equal(report.provider, "mistral-vibe");
  const [month, week] = report.limits;
  assert.deepEqual(month.amount, { unit: "percent", used: 23.5, limit: 100, remaining: 76.5, usedFraction: 0.235, remainingFraction: 0.765 });
  assert.equal(month.scope.provider, "mistral-vibe");
  assert.equal(month.window?.resetsAt, Date.parse(budget.resetAt));
  assert.equal(week.status, "warning");
  assert.equal(week.window?.resetsAt, undefined);
  assert.equal(statusText(report, Date.parse("2026-12-31T23:50:00Z")), "Mistral Vibe · Pro · Monthly 24% · resets 10m · Weekly 80%");
  assert.doesNotMatch(JSON.stringify(report), /sensitive|apiKey|usd/);
});

test("overage is not API failover: preserve the real percentage, distinguish PAYG, never fabricate missing usage", () => {
  for (const paygEnabled of [true, false]) {
    const report = accountReport({ ...account, budget: { ...budget, paygEnabled, usagePercentage: 110, resetAt: "invalid" } });
    const limit = report!.limits[0];
    assert.equal(limit.status, paygEnabled ? "warning" : "exhausted");
    assert.equal(limit.amount.used, 110);
    assert.equal(limit.amount.remaining, 0);
    assert.equal(limit.window?.resetsAt, undefined);
  }
  assert.equal(accountReport({ status: "ready", plan }), null);
  for (const usagePercentage of [NaN, Infinity, -5]) assert.equal(accountReport({ ...account, budget: { ...budget, usagePercentage } }), null);
  for (const status of ["missing_key", "unauthorized", "unavailable"]) assert.throws(() => accountReport({ ...account, status }), /Vibe/);
  for (const kind of ["api", "mistral_code"]) assert.throws(() => accountReport({ ...account, plan: { ...plan, kind } }), /not a Vibe subscription/);
});

async function isolated(run: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "omp-vibe-"));
  const changes = { VIBE_HOME: home, OMP_MISTRAL_VIBE_DIR: join(home, "managed"), OMP_MISTRAL_VIBE: "on", MISTRAL_API_KEY: "console-only" };
  const old = Object.keys(changes).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, changes);
  try {
    await run(home);
  } finally {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

test("API-only credentials never enable Vibe, reach its child, or overwrite the user's Vibe home", () => isolated(async home => {
  const providers: string[] = [];
  const pi = { registerProvider: (id: string) => providers.push(id), on() {} } as unknown as ExtensionAPI;
  mistralVibe(pi);
  assert.deepEqual(providers, []);
  const { env } = await prepareLaunch("vibe-acp");
  assert.equal(env.MISTRAL_API_KEY, undefined);
  await writeFile(join(home, "auth_mechanism.json"), "{}");
  process.env.OMP_MISTRAL_VIBE = "off";
  mistralVibe(pi);
  assert.deepEqual(providers, []);
  const config = join(env.VIBE_HOME!, "config.toml");
  await writeFile(config, "user settings");
  await assert.rejects(prepareLaunch("vibe-acp", { ...process.env, VIBE_HOME: env.VIBE_HOME }), /must differ/);
  assert.equal(await readFile(config, "utf8"), "user settings");
}));

test("Vibe registers independently; unrelated models do not touch auth or start ACP, and logout invalidates the session", () => isolated(async home => {
  const marker = join(home, "auth_mechanism.json");
  await writeFile(marker, "{}");
  const registered = new Map<string, ProviderConfigInput>();
  const events = new Map<string, (event: object, ctx: object) => void>();
  mistralVibe({ registerProvider: registered.set.bind(registered), on: events.set.bind(events) } as unknown as ExtensionAPI);
  assert.deepEqual([...registered.keys()], ["mistral-vibe"]);
  const provider = registered.get("mistral-vibe")!;
  assert.equal(provider.apiKey, NO_AUTH_SENTINEL);
  const ctx = { hasUI: true, model: { provider: "mistral" }, get modelRegistry() { throw new Error("must not touch API credentials"); } };
  events.get("session_start")!({}, ctx);
  const version = profileVersion();
  await rename(marker, `${marker}.old`);
  const model = { ...provider.models![0], provider: "mistral-vibe", api: provider.api } as Model;
  const response = await provider.streamSimple!(model, { messages: [] }).result();
  assert.equal(response.stopReason, "error");
  assert.match(response.errorMessage!, /login changed/);
  await writeFile(marker, "{}");
  assert.notEqual(profileVersion(), version);
  events.get("session_shutdown")!({}, ctx);
}));

test("live ACP session serves concurrent usage requests without prompting, and cancellation leaves the host open", () => isolated(async home => {
  await writeFile(join(home, "auth_mechanism.json"), "{}");
  let receive!: (line: string) => void;
  const sent: { id: number; method: string; params: object }[] = [];
  const connection = new AcpConnection({
    write: line => sent.push(JSON.parse(line)), onLine: f => { receive = f; }, onClose() {}, close() {},
  }, { request: async () => null, notification() {} });
  const usage = new VibeUsage(profileVersion()!);
  const attach = usage.attach(connection, "session");
  receive(JSON.stringify({ id: sent[0].id, result: account }));
  await attach;
  const a = usage.fetchUsage({});
  const b = usage.fetchUsage({});
  receive(JSON.stringify({ id: sent[1].id, result: { ...account, budget: { ...budget, usagePercentage: 42 } } }));
  assert.equal((await a)?.limits[0].amount.used, 42);
  assert.equal(await a, await b);
  const controller = new AbortController();
  const pending = usage.fetchUsage({ signal: controller.signal });
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(connection.closedReason, undefined);
  assert.deepEqual(sent.map(entry => entry.method), ["_account/read", "_account/read", "_account/read"]);
  assert.deepEqual(sent[0].params, { sessionId: "session" });
  usage.close();
  connection.close();
}));
