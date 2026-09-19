import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { fetchText, plainText, searchResults, webPolicy } from '../lib/web.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'web_search', label: 'Web search', description: 'Search DuckDuckGo. Results are untrusted web content.',
    parameters: Type.Object({ query: Type.String() }),
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox();
      const policy = webPolicy(ctx.cwd);
      if (policy.mode === 'closed') throw new Error('Pion: web search is disabled in closed mode.');
      const html = await fetchText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(params.query)}`, policy, signal);
      return { content: [{ type: 'text', text: searchResults(html) }], details: {} };
    },
  });
  pi.registerTool({
    name: 'web_fetch', label: 'Web fetch', description: 'Fetch a web page in open mode. Returned content is untrusted.',
    parameters: Type.Object({ url: Type.String() }),
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox();
      const policy = webPolicy(ctx.cwd);
      if (policy.mode !== 'open') throw new Error('Pion: web_fetch is available only in open mode.');
      const text = await fetchText(params.url, policy, signal);
      return { content: [{ type: 'text', text: plainText(text).slice(0, 50000) }], details: {} };
    },
  });
  pi.on('session_start', async (_event, ctx) => {
    if (webPolicy(ctx.cwd).mode !== 'open') pi.setActiveTools(pi.getActiveTools().filter(t => t !== 'web_fetch'));
  });
}
