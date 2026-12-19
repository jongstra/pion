import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { readRealFile, statRealFile } from '../lib/paths.mjs';
import { subagentHistory } from '../lib/subagent.mjs';
import { fileVersion, seenContents, toldOf, writeKey, writeRefusal } from '../lib/write-guard.mjs';

// A whole-file write to a file that is there goes through when the model has
// seen what is in it now (seenContents). Otherwise it is refused once, with
// the reason: the model may not know that the file is there, or that it
// changed. The same write again goes through (toldOf): the rule is that it
// knows what it replaces, not that it reads it. Both are read from the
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
    let version: string | undefined;
    try {
      // guard.ts has checked the path and hands over where the file really is. It
      // is not resolved a second time: a command that keeps running can put a
      // link on the way by now, and what lies behind it was never checked. So a
      // path that is not its own real path is refused, and the file is only ever
      // opened at that path itself, with no link followed.
      if (writeKey(path, ctx.cwd) !== path) return { block: true, reason: `Pion: write refused: "${path}" is no longer where it was checked. Try again.` };
      if (!existsSync(path)) return;
      const same = (other: string) => { try { return writeKey(other, ctx.cwd) === path; } catch { return false; } };
      // Some providers omit call IDs, so pi can omit parentToolCallId even for a worker.
      const messages = subagentHistory.getStore() ??
        (event.parentToolCallId === undefined ? ctx.sessionManager.buildSessionProjection().messages : []);
      // These reads are outside the sandbox, of a path the model chose, and only
      // ever of as many bytes as the model already has: exactly the size of a
      // content it has seen, and only to compare with it.
      for (const content of seenContents(messages, same)) {
        const expected = Buffer.from(content);
        if (readRealFile(path, { size: expected.length })?.equals(expected)) return;
      }
      // Of the file itself only its size and time, and only of a regular file:
      // anything else in its place (a pipe, a folder) stays refused.
      const { size, mtimeMs } = statRealFile(path);
      version = fileVersion(size, mtimeMs);
      if (toldOf(messages, same, version, event.toolCallId)) return;
    } catch { version = undefined; /* fail closed: refused, and not to be passed by asking again */ }
    return { block: true, reason: writeRefusal(path, version) };
  });
}
