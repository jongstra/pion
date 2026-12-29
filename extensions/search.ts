import { compactTool } from './tool-output.ts';
import { toolDetails } from './tool-status.ts';
import { createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { search, searchDenies } from '../lib/search.mjs';
import { listInSandbox } from '../lib/sandbox-files.mjs';
import { matchesDeniedPath } from '../lib/guard.mjs';
import { resolveToolPath } from '../lib/paths.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';
import { LISTING_TRUNCATED } from '../lib/tool-notices.mjs';

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();
  for (const [kind, definition] of [['grep', createGrepToolDefinition(cwd)], ['find', createFindToolDefinition(cwd)]] as const) {
    pi.registerTool({
      ...compactTool(definition),
      description: kind === 'grep' ? 'Search file contents. Returns paths, line numbers and matching lines. Respects .gitignore.' :
        'Find paths by glob, relative to the search directory. Respects .gitignore.',
      async execute(_id, params, signal, _update, ctx) {
        requireSandbox();
        const { text, ...status } = await search(kind, params, ctx.cwd, signal);
        return { content: [{ type: 'text', text }], details: toolDetails({ search: status }) };
      },
    });
  }
  pi.registerTool({
    ...compactTool(createLsToolDefinition(cwd)),
    description: 'List sorted entries, including hidden names. Directories end in /.',
    async execute(_id, params, signal, _update, ctx) {
      requireSandbox(); signal?.throwIfAborted();
      const root = resolveToolPath(params.path || '.', ctx.cwd), denies = searchDenies(ctx.cwd);
      if (matchesDeniedPath(root, ctx.cwd, denies)) throw new Error('Pion: listing path denied by policy');
      const names = await listInSandbox(root, ctx.cwd, signal);
      const roots = new Map<string, string[]>();
      const limit = Math.max(1, Math.min(2000, Math.floor(params.limit ?? 500)));
      const maxBytes = 50 * 1024 - Buffer.byteLength(LISTING_TRUNCATED);
      const lines: string[] = [];
      let bytes = 0, truncated = false;
      // Stop at the first visible entry that won't fit. A hidden entry
      // consumes no space and must never trigger the truncation notice.
      for (const line of names.sort()) {
        try { if (matchesDeniedPath(join(root, line), ctx.cwd, denies, roots)) continue; }
        catch { continue; }
        const size = Buffer.byteLength(line) + (lines.length ? 1 : 0);
        if (lines.length >= limit || bytes + size > maxBytes) { truncated = true; break; }
        lines.push(line); bytes += size;
      }
      const text = lines.join('\n') + (truncated ? LISTING_TRUNCATED : '') || '(empty)';
      return { content: [{ type: 'text', text }], details: toolDetails({ search: { truncated } }) };
    },
  });
}
