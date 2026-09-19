import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { writeKey, writeRefusal } from '../lib/write-guard.mjs';

export default function (pi: ExtensionAPI) {
  const seen = new Map<string, string>();
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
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
      // Read results are limited to 50 KiB by Pi; never read a huge file just
      // to establish visibility. Own successful writes may be larger.
      if (event.toolName === 'read' && statSync(key).size > 51200) return;
      const actual = readFileSync(key, 'utf8');
      const shown = event.toolName === 'write' ? input.content :
        event.content.every(c => c.type === 'text') ? event.content.map(c => c.type === 'text' ? c.text : '').join('') : undefined;
      // Exact equality rejects both upstream truncation and Pion's budget trim.
      if (shown === actual) seen.set(key, hash(actual));
    } catch { /* unreadable/changed file remains unapproved */ }
  });
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'write') return;
    const path = pathOf(event.input);
    if (!path) return;
    const key = writeKey(path, ctx.cwd);
    if (!existsSync(key)) return;
    try {
      if (seen.has(key) && seen.get(key) === hash(readFileSync(key, 'utf8'))) return;
    } catch { /* fail closed */ }
    return { block: true, reason: writeRefusal(path) };
  });
}
