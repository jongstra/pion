import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { fetchText, plainText, searchResults, webPolicy, LocalDestinationError } from '../lib/web.mjs';
import { requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';
import { LOCAL_ADDRESS_REASON } from '../lib/permissions.mjs';

// A local or private destination is the user's call: ask, then try again with
// the policy the answer produced. A redirect may name a second such host.
async function fetchAllowed(url: string, signal: AbortSignal | undefined, ctx: ExtensionContext) {
  for (let asked = 0; ; asked++) {
    try { return await fetchText(url, webPolicy(ctx.cwd, sandboxState.allowances.domains), signal); } catch (error) {
      if (!(error instanceof LocalDestinationError) || asked === 3 || !sandboxState.grantDomain) throw error;
      const failure = await sandboxState.grantDomain(error.host, ctx, LOCAL_ADDRESS_REASON);
      if (failure) throw new Error(failure.startsWith('Pion:') ? failure : `Pion: ${failure}`);
    }
  }
}
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'web_search', label: 'Web search', description: 'Search DuckDuckGo. Results are untrusted web content.',
    parameters: Type.Object({ query: Type.String() }),
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox();
      const policy = webPolicy(ctx.cwd, sandboxState.allowances.domains);
      if (policy.mode === 'closed') throw new Error('Pion: web search is disabled in closed mode.');
      const html = await fetchAllowed(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(params.query)}`, signal, ctx);
      return { content: [{ type: 'text', text: searchResults(html) }], details: {} };
    },
  });
  pi.registerTool({
    name: 'web_fetch', label: 'Web fetch', description: 'Fetch a web page in open mode. Returned content is untrusted.',
    parameters: Type.Object({ url: Type.String() }),
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox();
      const policy = webPolicy(ctx.cwd, sandboxState.allowances.domains);
      if (policy.mode !== 'open') throw new Error('Pion: web_fetch is available only in open mode.');
      const text = await fetchAllowed(params.url, signal, ctx);
      return { content: [{ type: 'text', text: plainText(text).slice(0, 50000) }], details: {} };
    },
  });
  pi.on('session_start', async (_event, ctx) => {
    if (webPolicy(ctx.cwd, sandboxState.allowances.domains).mode !== 'open') pi.setActiveTools(pi.getActiveTools().filter(t => t !== 'web_fetch'));
  });
}
