import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AuthStorage, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadEndpoints, providerKeyEnv } from "../lib/endpoints.mjs";
import { parseModelList } from "../lib/provider-models.mjs";

function modelEntry(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  };
}

// One GET <baseUrl>/models with a short timeout. Returns [] on any failure so
// an unreachable endpoint (e.g. an unconfigured placeholder) registers with no
// models rather than blocking startup.
async function discoverModels(baseUrl: string, key: string | undefined): Promise<string[]> {
  try {
    const headers: Record<string, string> = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(3000) });
    if (res.ok) return parseModelList(await res.json());
  } catch {
    // unreachable at startup — provider registers empty, appears once it's up
  }
  return [];
}

export default async function (pi: ExtensionAPI) {
  // Endpoints come from ~/.pion/agent/models.json — one provider per baseUrl.
  // Models are discovered per endpoint (pi has no native discovery). Keys come
  // from auth.json under the matching provider id, or a <ID>_API_KEY env var.
  const endpoints = loadEndpoints(getAgentDir());
  const auth = AuthStorage.create();

  for (const { id, baseUrl } of endpoints) {
    const keyEnv = providerKeyEnv(id);
    let key = process.env[keyEnv];
    if (!key) {
      key = await auth.getApiKey(id).catch(() => undefined);
    }

    const models = (await discoverModels(baseUrl, key)).map(modelEntry);

    // registerProvider requires apiKey only when models are present; the env
    // ref is a placeholder — auth.json[id] takes precedence at request time.
    pi.registerProvider(id, {
      name: id,
      baseUrl,
      apiKey: `$${keyEnv}`,
      api: "openai-completions",
      models,
    });
  }
}
