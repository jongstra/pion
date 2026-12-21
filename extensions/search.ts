import { createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { search, searchDenies } from '../lib/search.mjs';
import { listInSandbox } from '../lib/sandbox-files.mjs';
import { matchesDeniedPath } from '../lib/guard.mjs';
import { resolveToolPath } from '../lib/paths.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();
  for (const [kind, definition] of [['grep', createGrepToolDefinition(cwd)], ['find', createFindToolDefinition(cwd)]] as const) {
    pi.registerTool({
      ...definition,
      description: kind === 'grep' ? 'Search file contents. Returns paths, line numbers and matching lines. Respects .gitignore.' :
        'Find paths by glob, relative to the search directory. Respects .gitignore.',
      async execute(_id, params, signal, _update, ctx) {
        requireSandbox();
        return { content: [{ type: 'text', text: await search(kind, params, ctx.cwd, signal) }], details: {} };
      },
    });
  }
  pi.registerTool({
    ...createLsToolDefinition(cwd),
    description: 'List sorted entries, including hidden names. Directories end in /.',
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox(); signal?.throwIfAborted();
      const root = resolveToolPath(params.path || '.', ctx.cwd), denies = searchDenies(ctx.cwd);
      if (matchesDeniedPath(root, ctx.cwd, denies)) throw new Error('Pion: listing path denied by policy');
      const names = await listInSandbox(root, ctx.cwd, signal);
      const roots = new Map<string, string[]>();
      const entries = names.filter(name => {
        try { return !matchesDeniedPath(join(root, name), ctx.cwd, denies, roots); } catch { return false; }
      }).sort();
      const limit = Math.max(1, Math.min(2000, Math.floor(params.limit ?? 500)));
      const notice = '\n[Pion: listing truncated; narrow the path or raise the entry limit.]';
      const lines: string[] = [];
      let bytes = 0, truncated = entries.length > limit;
      for (const line of entries.slice(0, limit)) {
        const size = Buffer.byteLength(line) + (lines.length ? 1 : 0);
        // Keep complete UTF-8 names and reserve room for the truncation notice.
        if (bytes + size > 50 * 1024 - Buffer.byteLength(notice)) { truncated = true; break; }
        lines.push(line); bytes += size;
      }
      return { content: [{ type: 'text', text: lines.join('\n') + (truncated ? notice : '') || '(empty)' }], details: {} };
    },
  });
}
