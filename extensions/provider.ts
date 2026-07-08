import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AuthStorage, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadEndpoints, providerKeyEnv } from "../lib/endpoints.mjs";
import { mergeContextWindows, nativeModelsUrl, parseModelList } from "../lib/provider-models.mjs";

type Endpoint = ReturnType<typeof loadEndpoints>[number];
type DiscoveredModel = ReturnType<typeof parseModelList>[number];

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 8192;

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

// One GET with a short timeout. Returns null on any failure so an unreachable
// endpoint (e.g. an unconfigured placeholder) registers with no models rather
// than blocking startup.
async function fetchJson(url: string, key: string | undefined): Promise<unknown> {
  try {
    const headers: Record<string, string> = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
    if (res.ok) return await res.json();
  } catch {
    // unreachable at startup — provider registers empty, appears once it's up
  }
  return null;
}

// Model discovery for one endpoint: the OpenAI-compat /models list, enriched
// with real context lengths from LM Studio's native /api/v0/models when the
// server exposes it (/v1/models omits them; other servers 404 harmlessly).
async function discoverModels(baseUrl: string, key: string | undefined): Promise<DiscoveredModel[]> {
  const nativeUrl = nativeModelsUrl(baseUrl);
  const [v1, native] = await Promise.all([
    fetchJson(`${baseUrl}/models`, key),
    nativeUrl ? fetchJson(nativeUrl, key) : null,
  ]);
  return mergeContextWindows(parseModelList(v1), parseModelList(native));
}

export default async function (pi: ExtensionAPI) {
  // Endpoints come from ~/.pion/agent/models.json — one provider per baseUrl.
  // Models are discovered per endpoint (pi has no native discovery). Keys come
  // from auth.json under the matching provider id, or a <ID>_API_KEY env var.
  const endpoints = loadEndpoints(getAgentDir());
  const auth = AuthStorage.create();

  // Discover all endpoints in parallel: one unreachable endpoint costs the
  // whole startup at most one timeout, not one per endpoint.
  const discovered = await Promise.all(
    endpoints.map(async (endpoint) => {
      const keyEnv = providerKeyEnv(endpoint.id);
      let key = process.env[keyEnv];
      if (!key) {
        key = await auth.getApiKey(endpoint.id).catch(() => undefined);
      }
      return { endpoint, keyEnv, models: await discoverModels(endpoint.baseUrl, key) };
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
