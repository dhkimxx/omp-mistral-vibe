import { createAssistantMessageEventStream, NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai";
import { finalize } from "@oh-my-pi/pi-ai/error";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import pkg from "./package.json" with { type: "json" };
import { VIBE_API } from "./vibe/host.ts";
import { loadModels, modelInputs, VIBE_PROVIDER, VibeProvider } from "./vibe/provider.ts";
import { profileVersion } from "./vibe/setup.ts";
import { StepWriter } from "./vibe/step-writer.ts";
import { statusText, VibeUsage } from "./vibe/usage.ts";

const STATUS = "mistral-vibe-usage";

export default function mistralVibe(pi: ExtensionAPI): void {
  if (/^(0|false|no|off)$/i.test(process.env.OMP_MISTRAL_VIBE?.trim() ?? "")) return;
  const version = profileVersion();
  // No sign-in marker: keep stale catalog entries out of /model and `omp usage`.
  if (version === undefined) return;

  let ui: ExtensionContext | undefined;
  const usage = new VibeUsage(version);
  const models = loadModels();
  const provider = new VibeProvider({
    models,
    clientVersion: pkg.version,
    notify: (message, type) => ui?.ui.notify(message, type),
    onSession: async (connection, sessionId) => {
      if (version !== profileVersion()) throw new Error("Vibe login changed. Reload omp to use the new account.");
      await usage.attach(connection, sessionId);
      publish();
    },
  });
  pi.registerProvider(VIBE_PROVIDER, {
    api: VIBE_API,
    baseUrl: "acp://vibe-acp",
    apiKey: NO_AUTH_SENTINEL,
    models: modelInputs(models),
    usage,
    streamSimple(model, context, options) {
      // Never resume a running agent after a logout or account switch.
      if (version !== profileVersion()) {
        provider.close();
        usage.close();
        const stream = createAssistantMessageEventStream();
        const writer = new StepWriter(model, stream);
        const error = new Error("Vibe login changed. Reload omp to use the new account.");
        void finalize(error, { api: model.api, provider: model.provider, model: model.id }).then(result => writer.fail(result));
        return stream;
      }
      return provider.streamSimple(model, context, options);
    },
  });

  let timer: ReturnType<typeof setInterval> | undefined;
  let nextRefresh = 0;
  function publish(): void {
    if (!ui) return;
    const active = ui.model?.provider === VIBE_PROVIDER && version === profileVersion();
    ui.ui.setStatus(STATUS, active && usage.report ? statusText(usage.report) : undefined);
    if (!active) {
      clearInterval(timer);
      timer = undefined;
      ui = undefined;
    }
  }
  function update(): void {
    publish();
    if (!ui || Date.now() < nextRefresh) return;
    nextRefresh = Date.now() + 60_000;
    if (usage.report && Date.now() - usage.report.fetchedAt < 5 * 60_000) return;
    void usage.fetchUsage({}).then(publish);
  }
  function onActivity(_event: unknown, ctx: ExtensionContext): void {
    if (!ctx.hasUI || (!ui && ctx.model?.provider !== VIBE_PROVIDER)) return;
    ui = ctx;
    if (!timer) {
      timer = setInterval(update, 60_000);
      timer.unref();
    }
    update();
  }
  pi.on("session_start", (event, ctx) => {
    if (ctx.hasUI && ctx.model?.provider === VIBE_PROVIDER) {
      // Give the first prompt a chance to provide the account view. Don't start a second ACP at startup.
      nextRefresh = Date.now() + 30_000;
      void provider.prewarm(ctx.cwd);
    }
    onActivity(event, ctx);
  });
  pi.on("session_switch", onActivity);
  pi.on("agent_start", onActivity);
  pi.on("agent_end", onActivity);
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    timer = undefined;
    ui?.ui.setStatus(STATUS, undefined);
    ui = undefined;
    usage.close();
    provider.close();
  });
}
