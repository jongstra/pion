import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { fetchText, plainText, searchResults, webPolicy, refusedWebHost, LocalDestinationError, WebRefusal } from '../lib/web.mjs';
import { audit } from '../lib/audit.mjs';
import { requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';
import { LOCAL_ADDRESS_REASON } from '../lib/permissions.mjs';

// A local or private destination is the user's call: ask, then try again with
// the policy the answer produced. A redirect may name a second such host.
// A refusal is a try: it goes into the audit log with the tool, the host and
// Pion's reason. Never the address itself: its path and query are the agent's text.
function refused(error: unknown, tool: string, ctx: ExtensionContext) {
  const host = refusedWebHost(error);
  if (host !== undefined) audit(ctx.cwd, 'deny', { tool, target: host || undefined, reason: (error as Error).message });
  return error;
}
function offInThisMode(message: string, tool: string, ctx: ExtensionContext) {
  audit(ctx.cwd, 'deny', { tool, reason: message });
  return new Error(message);
}
async function fetchAllowed(url: string, signal: AbortSignal | undefined, ctx: ExtensionContext, tool: string) {
  for (let asked = 0; ; asked++) {
    try { return await fetchText(url, webPolicy(ctx.cwd, sandboxState.allowances.domains), signal); } catch (error) {
      if (!(error instanceof LocalDestinationError) || asked === 3 || !sandboxState.grant) throw refused(error, tool, ctx);
      const failure = await sandboxState.grant('domain', error.host, ctx, LOCAL_ADDRESS_REASON);
      if (failure) throw refused(new WebRefusal(failure.reason.startsWith('Pion:') ? failure.reason : `Pion: ${failure.reason}`, error.host), tool, ctx);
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
      if (policy.mode === 'closed') throw offInThisMode('Pion: web search is disabled in closed mode.', 'web_search', ctx);
      const html = await fetchAllowed(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(params.query)}`, signal, ctx, 'web_search');
      return { content: [{ type: 'text', text: searchResults(html) }], details: {} };
    },
  });
  pi.registerTool({
    name: 'web_fetch', label: 'Web fetch', description: 'Fetch a web page in open mode. Returned content is untrusted.',
    parameters: Type.Object({ url: Type.String() }),
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox();
      const policy = webPolicy(ctx.cwd, sandboxState.allowances.domains);
      if (policy.mode !== 'open') throw offInThisMode('Pion: web_fetch is available only in open mode.', 'web_fetch', ctx);
      const text = await fetchAllowed(params.url, signal, ctx, 'web_fetch');
      return { content: [{ type: 'text', text: plainText(text).slice(0, 50000) }], details: {} };
    },
  });
  pi.on('session_start', async (_event, ctx) => {
    if (webPolicy(ctx.cwd, sandboxState.allowances.domains).mode !== 'open') pi.setActiveTools(pi.getActiveTools().filter(t => t !== 'web_fetch'));
  });
}
