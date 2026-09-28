import { createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { search, searchDenies } from '../lib/search.mjs';
import { matchesDeniedPath } from '../lib/guard.mjs';
import { resolveToolPath } from '../lib/paths.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();
  for (const [kind, definition] of [['grep', createGrepToolDefinition(cwd)], ['find', createFindToolDefinition(cwd)]] as const) {
    pi.registerTool({ ...definition, async execute(_id, params, signal, _update, ctx) {
      requireSandbox();
      return { content: [{ type: 'text', text: await search(kind, params, ctx.cwd, signal) }], details: {} };
    } });
  }
  pi.registerTool({ ...createLsToolDefinition(cwd), async execute(_id, params, signal, _update, ctx) {
    requireSandbox(); signal?.throwIfAborted();
    const root = resolveToolPath(params.path || '.', ctx.cwd), denies = searchDenies(ctx.cwd);
    if (matchesDeniedPath(root, ctx.cwd, denies)) throw new Error('Pion: listing path denied by policy');
    const entries = (await readdir(root)).filter(name => {
      try { return !matchesDeniedPath(join(root, name), ctx.cwd, denies); } catch { return false; }
    }).sort();
    const limit = Math.max(1, Math.min(2000, params.limit ?? 500));
    const text = entries.slice(0, limit).join('\n').slice(0, 50000);
    return { content: [{ type: 'text', text: text + (entries.length > limit ? '\n[Listing truncated]' : '') || '(empty)' }], details: {} };
  } });
}
