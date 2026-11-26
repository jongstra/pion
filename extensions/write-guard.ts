import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { readRealFile } from '../lib/paths.mjs';
import { seenContents, writeKey, writeRefusal } from '../lib/write-guard.mjs';

// A whole-file write to a file that is there is refused unless the model has
// seen what is in it now (seenContents). What it has seen is read from the
// conversation at that moment: nothing is kept here, so a restart changes
// nothing, and what a compaction summed up no longer counts.
export default function (pi: ExtensionAPI) {
  const pathOf = (input: unknown) => {
    const i = (input ?? {}) as { path?: unknown; file_path?: unknown };
    return typeof i.path === 'string' ? i.path : typeof i.file_path === 'string' ? i.file_path : undefined;
  };
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'write') return;
    const path = pathOf(event.input);
    if (!path) return;
    const key = writeKey(path, ctx.cwd);
    if (!existsSync(key)) return;
    try {
      const same = (other: string) => { try { return writeKey(other, ctx.cwd) === key; } catch { return false; } };
      // These reads are outside the sandbox, of a path the model chose, and only
      // ever of as many bytes as the model already has: exactly the size of a
      // content it has seen, and only to compare with it.
      for (const content of seenContents(ctx.sessionManager.buildSessionProjection().messages, same)) {
        const expected = Buffer.from(content);
        if (readRealFile(key, { size: expected.length })?.equals(expected)) return;
      }
    } catch { /* fail closed */ }
    return { block: true, reason: writeRefusal(path) };
  });
}
