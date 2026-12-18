import { join } from "node:path";
import { shown } from "../lib/display.mjs";
import { providerStatus } from "../lib/provider-state.mjs";
import { readJson } from "../lib/settings.mjs";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { resolveConfigValue } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir, parseArgs, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, loadEndpoints, providerKeyEnv } from "../lib/endpoints.mjs";
import { mergeContextWindows, nativeModelsUrl, parseModelList, selectedModel } from "../lib/provider-models.mjs";

type Endpoint = ReturnType<typeof loadEndpoints>[number];
type DiscoveredModel = ReturnType<typeof parseModelList>[number];

// Precedence for the metadata pi needs: explicit models.json override, then
// what the endpoint reported during discovery, then a conservative default.
function modelEntry(model: DiscoveredModel, endpoint: Endpoint) {
  return {
    id: model.id,
    name: model.id,
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: endpoint.contextWindow ?? model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: endpoint.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
}

// The API key stored for a provider in <agentDir>/auth.json, if it is a plain
// key. pi 0.80.8 stopped exporting AuthStorage and named readStoredCredential
// as the supported way to do a one-off auth.json read; it defaults to
// getAgentDir()/auth.json, which under pion is ~/.pion/agent. Non-api_key
// credentials (OAuth) are not something Pion's endpoints use, so they read as
// "no key" rather than being coerced into an Authorization header.
function storedApiKey(providerId: string): string | undefined {
  try {
    const cred = readStoredCredential(providerId);
    return cred?.type === "api_key" && cred.key ? resolveConfigValue(cred.key) : undefined;
  } catch {
    return undefined; // unreadable or malformed auth.json — discover unauthenticated
  }
}

// Keep failures distinct without exposing response bodies, keys or raw URLs.
// An unavailable endpoint registers empty without blocking other providers.
async function fetchModels(url: string, key: string | undefined): Promise<{
  models: DiscoveredModel[]; status: string; action?: string;
}> {
  try {
    const headers: Record<string, string> = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!res.ok) return {
      models: [], status: `${res.status === 401 || res.status === 403 ? 'authentication rejected' : 'discovery failed'} (HTTP ${res.status})`,
      action: res.status === 401 || res.status === 403
        ? 'Check this provider’s credentials in auth.json or its API-key environment variable, then restart Pion.'
        : 'Check the endpoint URL in models.json and the server’s /models route, then restart Pion.',
    };
    const body = await res.json();
    const models = parseModelList(body);
    if (!Array.isArray(body?.data) || body.data.length > 0 && !models.length) throw new SyntaxError('Invalid model list');
    return models.length ? { models, status: 'available' } : {
      models, status: 'no models returned', action: 'Load or enable a model on this server, then restart Pion.',
    };
  } catch (error) {
    if (error instanceof SyntaxError) return {
      models: [], status: 'invalid model list', action: 'Check that this endpoint serves an OpenAI-compatible /models response, then restart Pion.',
    };
    return {
      models: [], status: error instanceof Error && error.name === 'TimeoutError' ? 'discovery timed out' : 'endpoint unreachable',
      action: 'Check that the server is running, the URL in models.json is correct, and any required VPN is connected; then restart Pion.',
    };
  }
}

// Model discovery for one endpoint: the OpenAI-compat /models list, enriched
// with real context lengths from LM Studio's native /api/v0/models when the
// server exposes it (/v1/models omits them; other servers 404 harmlessly).
async function discoverModels(baseUrl: string, key: string | undefined) {
  const nativeUrl = nativeModelsUrl(baseUrl);
  const [v1, native] = await Promise.all([
    fetchModels(`${baseUrl}/models`, key),
    nativeUrl ? fetchModels(nativeUrl, key) : null,
  ]);
  // The optional metadata route must not hide the primary discovery outcome.
  return { ...v1, models: mergeContextWindows(v1.models, native?.models ?? []) };
}

export default async function (pi: ExtensionAPI) {
  // Let pi choose the model. Only a fresh session using the saved default
  // can fall back silently. Pi reports failures to restore a session itself.
  pi.on("session_start", ({ reason }, ctx) => {
    if (reason !== "startup" && reason !== "new") return;
    const { defaultProvider, defaultModel } = readJson(join(getAgentDir(), "settings.json"), {}) ?? {};
    if (typeof defaultProvider !== "string" || !defaultProvider || typeof defaultModel !== "string" || !defaultModel) return;
    const active = selectedModel(ctx.model);
    if (active?.provider === defaultProvider && active.id === defaultModel) return;
    const args = parseArgs(process.argv.slice(2));
    if (args.model || (args.models && ctx.scopedModels.length) || ctx.sessionManager.buildSessionProjection().messages.length) return;

    const fallback = active
      ? `Using ${shown(active.provider)}/${shown(active.id)} for this session.`
      : "No model is available. Run /doctor to check the endpoints.";
    const key = KeybindingsManager.create().getKeys("app.models.save")[0]?.replace(/\b\w/g, c => c.toUpperCase());
    const hint = key
      ? `Open /model, highlight a model and press ${shown(key)} to save it as the default.`
      : "Set defaultProvider and defaultModel in your Pion settings.json.";
    const warning = `Default model ${shown(defaultProvider)}/${shown(defaultModel)} is unavailable. ${fallback}\n${hint}`;
    if (ctx.hasUI) ctx.ui.notify(warning, "warning");
    else console.error(`Warning: ${warning}`);
  });

  // Endpoints come from ~/.pion/agent/models.json — one provider per baseUrl.
  // Models are discovered per endpoint (pi has no native discovery). Keys come
  // from auth.json under the matching provider id, or a <ID>_API_KEY env var.
  const endpoints = loadEndpoints(getAgentDir());

  // Discover all endpoints in parallel: one unreachable endpoint costs the
  // whole startup at most one timeout, not one per endpoint.
  const discovered = await Promise.all(
    endpoints.map(async (endpoint) => {
      const key = storedApiKey(endpoint.id) ?? process.env[providerKeyEnv(endpoint.id)];
      const { models, status, action } = await discoverModels(endpoint.baseUrl, key);
      providerStatus.set(endpoint.id, { status, models: models.length, ...(action ? { action } : {}) });
      return {
        endpoint,
        keyEnv: providerKeyEnv(endpoint.id),
        models,
      };
    }),
  );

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
