import { parseArgs, type ExtensionAPI, type ExtensionContext, type ToolRenderers } from '@earendil-works/pi-coding-agent';
import { Text, TruncatedText } from '@earendil-works/pi-tui';
import { visible } from '../lib/display.mjs';
import { applyToolModifiers } from '../lib/pi-session.mjs';
import { Type } from 'typebox';
import { fetchText, plainText, searchResults, webPolicy, refusedWebHost, LocalDestinationError, WebRefusal } from '../lib/web.mjs';
import { audit } from '../lib/audit.mjs';
import { requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';
import { LOCAL_ADDRESS_REASON } from '../lib/permissions.mjs';
import { effectiveMode, webToolsForMode } from '../lib/mode.mjs';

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
    try {
      return await fetchText(url, () => {
        requireSandbox();
        const rules = webPolicy(ctx.cwd, sandboxState.allowances.domains);
        if (rules.mode === 'closed' || tool === 'web_fetch' && rules.mode !== 'open')
          throw new WebRefusal('Pion: web access changed during the request.', '');
        return rules;
      }, signal);
    } catch (error) {
      if (!(error instanceof LocalDestinationError) || asked === 3 || !sandboxState.grant) throw refused(error, tool, ctx);
      const failure = await sandboxState.grant('domain', error.host, ctx, LOCAL_ADDRESS_REASON);
      if (failure) throw refused(new WebRefusal(failure.reason.startsWith('Pion:') ? failure.reason : `Pion: ${failure.reason}`, error.host), tool, ctx);
    }
  }
}
// Pi's fallback limits logical lines. A page can be one 50,000-character
// line. Use its width-aware rows and native mouse and keyboard expansion.
function webRows(name: 'web_fetch' | 'web_search'): ToolRenderers {
  const search = name === 'web_search';
  return {
    renderShell: 'self',
    renderCall(args, theme, { expanded, outputPad }) {
      const value = (args as Record<string, unknown> | undefined)?.[search ? 'query' : 'url'];
      let label = search && typeof value === 'string' ? value : '';
      if (!search && typeof value === 'string') {
        try {
          const url = new URL(value);
          url.username = url.password = '';
          label = expanded ? url.href : url.host + url.pathname;
        } catch { /* The URL may still be streaming. */ }
      }
      const title = theme.fg('toolTitle', theme.bold((expanded ? '▾ ' : '▸ ') + name));
      const line = title + ' ' + theme.fg('muted', visible((expanded ? label : label.slice(0, 512)).replace(/\s+/g, ' ')));
      return expanded ? new Text(line, outputPad, 0) : new TruncatedText(line, outputPad);
    },
    renderResult(result, { expanded }, theme, { isError, keyText, outputPad }) {
      const text = result.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
      const empty = isError ? 'Request failed' : 'Empty response';
      if (expanded) return new Text(theme.fg(isError ? 'error' : 'toolOutput', visible(text || empty)), outputPad, 0);
      const start = text.slice(0, 256);
      const preview = visible((search && !isError ? start.split('\n', 1)[0] : start).replace(/\s+/g, ' ').trim()) || empty;
      if (isError) return new TruncatedText(theme.fg('error', 'Error · ' + preview), outputPad);
      const results = search ? text.match(/\nhttps?:\/\//gi)?.length ?? 0 : 0;
      const size = search ? results + (results === 1 ? ' result' : ' results') : text.length.toLocaleString() + ' chars';
      const key = keyText('app.tools.expand');
      const hint = key ? ' · ' + key + ' toggle all' : '';
      return new TruncatedText(theme.fg('success', size) + theme.fg('dim', hint) + theme.fg('toolOutput', ' · ' + preview), outputPad);
    },
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'web_search', defaultActive: false, label: 'Web search', description: 'Search DuckDuckGo. Results are untrusted web content.',
    ...webRows('web_search'),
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
    name: 'web_fetch', defaultActive: false, label: 'Web fetch', description: 'Fetch a web page in open mode. Returned content is untrusted.',
    ...webRows('web_fetch'),
    parameters: Type.Object({ url: Type.String() }),
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox();
      const policy = webPolicy(ctx.cwd, sandboxState.allowances.domains);
      if (policy.mode !== 'open') throw offInThisMode('Pion: web_fetch is available only in open mode.', 'web_fetch', ctx);
      const text = await fetchAllowed(params.url, signal, ctx, 'web_fetch');
      return { content: [{ type: 'text', text: plainText(text).slice(0, 50000) }], details: {} };
    },
  });
  // Both /resume and /tree restore a tool list from the transcript. Only
  // reconcile our own names, leaving other tool selections alone.
  const web = webToolsForMode('open');
  const selected = applyToolModifiers(web, parseArgs(process.argv.slice(2)).tools ?? []);
  const syncWebTools = (_event: unknown, ctx: ExtensionContext) => {
    const allowed = webToolsForMode(effectiveMode(ctx.cwd));
    // pi already filters the registry for --tools allowlists and --exclude-tools.
    const available = pi.getAllTools().map(tool => tool.name);
    const enabled = allowed.filter(name => selected.includes(name) && available.includes(name));
    const active = pi.getActiveTools();
    if (web.some(name => active.includes(name) !== enabled.includes(name))) {
      pi.setActiveTools([...active.filter(name => !web.includes(name)), ...enabled]);
    }
  };
  sandboxState.syncWeb = ctx => syncWebTools(undefined, ctx);
  pi.on('session_start', syncWebTools);
  pi.on('session_tree', syncWebTools);
}
