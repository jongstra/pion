import { sessionRestrictions } from '../lib/session-options.mjs';
import { join } from "node:path";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { shown } from "../lib/display.mjs";
import { providerState } from "../lib/provider-state.mjs";
import { readJson } from "../lib/settings.mjs";
import { KeybindingsManager } from "../lib/pi-session.mjs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, parseArgs } from "@earendil-works/pi-coding-agent";
import { loadEndpoints, providerKeyEnv } from "../lib/endpoints.mjs";
import { configuredModel, discoverModels, modelEntry, modelName, selectedModel } from "../lib/provider-models.mjs";
import { glimmerDate, withGlimmerDate } from "../lib/glimmer-date.mjs";
import { storedApiKey } from "../lib/pi-credentials.mjs";

// Local servers can spend minutes reading a long chat. Time the main turn
// without polling the server, looking at the payload or touching the prompt.
function showModelWait(pi: ExtensionAPI) {
  let clear: (() => void) | undefined;
  const stop = () => { clear?.(); clear = undefined; };
  pi.on("turn_start", ({ timestamp }, ctx) => {
    stop();
    if (ctx.mode !== "tui") return;
    let visible = false;
    const timer = setInterval(() => {
      const seconds = Math.floor((Date.now() - timestamp) / 1000);
      if (seconds < 5) return;
      const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      ctx.ui.setWorkingMessage(`Waiting for model · ${time}`);
      visible = true;
    }, 1000);
    timer.unref?.();
    // Drop the per-token listener as soon as the model starts responding.
    const unsubscribe = pi.on("message_update", ({ assistantMessageEvent: event }) => {
      if (event.type === "start" || event.type === "text_start" || event.type === "thinking_start") return;
      if ("delta" in event && !event.delta) return;
      stop();
    });
    clear = () => {
      clearInterval(timer);
      unsubscribe();
      if (visible) ctx.ui.setWorkingMessage();
    };
  });
  pi.on("turn_end", stop);
  pi.on("agent_end", stop);
  pi.on("session_shutdown", stop);
}

function defaultProblem(preferred: NonNullable<ReturnType<typeof configuredModel>>,
  source: Awaited<ReturnType<typeof discoverModels>> | undefined, ctx: ExtensionContext) {
  if (!source) return "The default provider was missing from models.json at startup.";
  if (!source.models.length) return `Startup discovery reported “${source.status}” for the default provider.`;
  if (!source.models.some(m => m.id === preferred.id)) return "The provider did not list the exact default model ID at startup. Check the ID in /model.";
  if (!ctx.modelRegistry.find(preferred.provider, preferred.id)) return "The provider listed the default, but it was missing from Pion’s allowed models. Check enabledModels in settings.json.";
  return "The provider listed the default, but pi could not select it. Check the model scope and credentials.";
}

export default async function (pi: ExtensionAPI) {
  showModelWait(pi);
  // pi 1.10 omits length stops and context errors before a recovery attempt.
  // When there is nothing to compact, print mode sees no reply and exits 0.
  // Only restore an omission still at the end after all retries. Keep the
  // original stop reason so pi reports the failure and exits nonzero.
  pi.on("agent_before_settle", ({ context, entries }, { mode }) => {
    if (mode !== "print") return;
    const edit = context.contextEntries.at(-1)?.sourceEntry;
    if (edit?.type !== "context_edit" || edit.replacement !== null) return;
    const reply = context.contextEntries.at(-2)?.sourceEntry;
    if (reply?.type !== "message" || reply.id !== edit.targetId || reply.message.role !== "assistant") return;
    if (reply.message.stopReason !== "length" && !isContextOverflow(reply.message)) return;
    const content = reply.message.content.filter(block => block.type === "text");
    return { entries: [...entries, { type: "context_edit", targetId: reply.id, replacement: { content } }] };
  });

  // Record why pi made the choice while we still have the discovery results.
  // A later /model choice must not inherit the startup fallback's explanation.
  pi.on("model_select", () => { providerState.selection = undefined; });
  pi.on("session_start", ({ reason }, ctx) => {
    if (reason === "reload") return; // Reload keeps the current model.
    const preferred = configuredModel(readJson(join(getAgentDir(), "settings.json"), null));
    const model = selectedModel(ctx.model);
    const saved = modelName(preferred), active = modelName(model);
    providerState.selection = { saved, active };
    if (!preferred || active === saved) return;
    const choice = providerState.selection;
    const args = parseArgs(process.argv.slice(2));
    const history = ctx.sessionManager.buildSessionProjection();
    const restore = history.messages.length ? history.model : null;
    if (args.model) choice.reason = "The --model option selected this model.";
    else if (restore && restore.provider === model?.provider && restore.modelId === model.id)
      choice.reason = "Pion restored the model saved in this session.";
    else if (!history.messages.length && args.models && ctx.scopedModels.length)
      choice.reason = "The --models option limited the choice for this session.";
    if (choice.reason) return;
    choice.fallback = !!active;
    choice.reason = defaultProblem(preferred, discovered.find(d => d.endpoint.id === preferred.provider), ctx);
    if (restore) choice.reason = `Pion could not restore ${shown(`${restore.provider}/${restore.modelId}`)}. ${choice.reason}`;
    // Pi already warns about failed restores.
    if (history.messages.length || reason === "resume" || reason === "fork") return;

    const fallback = active
      ? `Using ${active} for this session.`
      : "No model is available. Run /doctor to check the endpoints, or pion setup in a terminal to choose a model server.";
    const key = KeybindingsManager.create().getKeys("app.models.save")[0]?.replace(/\b\w/g, c => c.toUpperCase());
    const hint = key
      ? `Open /model, highlight a model and press ${shown(key)} to save it as the default.`
      : "Set defaultProvider and defaultModel in your Pion settings.json.";
    const warning = `Default model ${saved} is unavailable. ${fallback}\n${choice.reason}\n${hint}`;
    if (ctx.hasUI) ctx.ui.notify(warning, "warning");
    else console.error(`Warning: ${warning}`);
  });

  // Endpoints come from ~/.pion/agent/models.json — one provider per baseUrl.
  // Models are discovered per endpoint (pi has no native discovery). Keys come
  // from auth.json under the matching provider id, or a <ID>_API_KEY env var.
  const { onlyProvider: only, onlyModel: pinned } = sessionRestrictions();
  providerState.endpoints.clear();
  const endpoints = loadEndpoints(getAgentDir()).filter(endpoint => {
    if (!only || endpoint.id === only) return true;
    providerState.endpoints.set(endpoint.id, { status: 'skipped by --only-provider', models: 0 });
    return false;
  });

  // Discover all endpoints in parallel: one unreachable endpoint costs the
  // whole startup at most one timeout, not one per endpoint.
  const started = performance.now();
  const discovered = await Promise.all(
    endpoints.map(async (endpoint) => {
      const key = storedApiKey(getAgentDir(), endpoint.id) ?? process.env[providerKeyEnv(endpoint.id)];
      const { models, status, action } = await discoverModels(endpoint, key);
      providerState.endpoints.set(endpoint.id, { status, models: models.length, ...(action ? { action } : {}) });
      return {
        endpoint,
        status,
        keyEnv: providerKeyEnv(endpoint.id),
        models,
      };
    }),
  );

  providerState.discoveryMs ??= Math.round(performance.now() - started);

  // Only servers advertising oMLX Glimmer receive this template option.
  // Read the active projection once per user turn, never for every tool call.
  const dated = new Set(discovered.flatMap(({ endpoint, models }) =>
    models.filter(m => m.glimmerDate).map(m => JSON.stringify([endpoint.id, m.id]))));
  if (dated.size) {
    let current: { provider: string, model: string, anchor: string } | undefined;
    pi.on('before_agent_start', (_event, ctx) => {
      current = undefined;
      if (!ctx.model || !dated.has(JSON.stringify([ctx.model.provider, ctx.model.id]))) return;
      const { anchor, message, record } = glimmerDate(ctx.sessionManager.buildContextEntries());
      current = { provider: ctx.model.provider, model: ctx.model.id, anchor };
      if (record) pi.appendEntry(record.tag, record.data);
      if (message) return { message };
    });
    pi.on('before_provider_request', ({ payload }, ctx) => {
      if (current && current.provider === ctx.model?.provider && current.model === ctx.model.id)
        return withGlimmerDate(payload, current.model, current.anchor);
    });
    pi.on('session_start', () => { current = undefined; });
  }

  // Pi can stop before session_start when an explicit --model is missing.
  // Explain the restriction before its generic login advice.
  if (only && pinned && !discovered.some(d => d.models.some(m => m.id === pinned))) {
    const requested = modelName({ provider: only, id: pinned });
    console.error(`Pion: --only-provider requires the exact model ${requested}. It was not listed. Check the server and use --list-models with the same provider.`);
  }

  // Register in models.json file order so the picker is stable.
  for (const { endpoint, keyEnv, models } of discovered) {
    // registerProvider requires apiKey only when models are present; the env
    // ref is a placeholder — auth.json[id] takes precedence at request time.
    pi.registerProvider(endpoint.id, {
      name: endpoint.id,
      baseUrl: endpoint.baseUrl,
      apiKey: `$${keyEnv}`,
      api: "openai-completions",
      models: models.map((m) => modelEntry(m, endpoint)),
    });
  }
}
