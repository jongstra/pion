import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readRealFile } from '../lib/paths.mjs';
import { writeKey, writeRefusal } from '../lib/write-guard.mjs';

export default function (pi: ExtensionAPI) {
  const seen = new Map<string, { size: number, hash: string }>();
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  // These reads are outside the sandbox, of a path the model chose, and only
  // ever of as many bytes as the model already has.
  const pathOf = (input: unknown) => {
    const i = (input ?? {}) as { path?: unknown; file_path?: unknown };
    return typeof i.path === 'string' ? i.path : typeof i.file_path === 'string' ? i.file_path : undefined;
  };
  pi.on('session_start', async () => { seen.clear(); });
  pi.on('session_compact', async () => { seen.clear(); });
  pi.on('tool_result', async (event, ctx) => {
    if (!['read', 'write', 'edit'].includes(event.toolName)) return;
    const path = pathOf(event.input);
    if (!path) return;
    const key = writeKey(path, ctx.cwd);
    seen.delete(key);
    if (event.isError) return;
    const input = event.input as { offset?: number; limit?: number; content?: string };
    if (event.toolName === 'edit' || input.offset !== undefined || input.limit !== undefined) return;
    try {
      const shown = event.toolName === 'write' ? input.content :
        event.content.every(c => c.type === 'text') ? event.content.map(c => c.type === 'text' ? c.text : '').join('') : undefined;
      if (shown === undefined) return;
      const expected = Buffer.from(shown);
      // Exact equality rejects both upstream truncation and Pion's budget trim.
      if (readRealFile(key, { size: expected.length })?.equals(expected)) seen.set(key, { size: expected.length, hash: hash(expected) });
    } catch { /* unreadable/changed file remains unapproved */ }
  });
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'write') return;
    const path = pathOf(event.input);
    if (!path) return;
    const key = writeKey(path, ctx.cwd);
    if (!existsSync(key)) return;
    try {
      const known = seen.get(key);
      const bytes = known && readRealFile(key, { size: known.size });
      if (bytes && hash(bytes) === known.hash) return;
    } catch { /* fail closed */ }
    return { block: true, reason: writeRefusal(path) };
  });
}
