// Pion adapted little-coder's write guard (Apache-2.0, see NOTICE) to
// check the active conversation and the file version before overwriting.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { readRealFile, resolveToolPath, statRealFile, toolPath } from '../lib/paths.mjs';
import { subagentHistory } from '../lib/subagent.mjs';
import { fileVersion, writeHistory, writeRefusal } from '../lib/write-guard.mjs';

// A whole-file write may replace content the model has seen or was warned
// about in an earlier turn. Only the current conversation counts.
export default function (pi: ExtensionAPI) {
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'write') return;
    const path = toolPath(event.input);
    if (!path) return;
    let version: string | undefined;
    try {
      // guard.ts has checked the path and hands over where the file really is. It
      // is not resolved a second time: a command that keeps running can put a
      // link on the way by now, and what lies behind it was never checked. So a
      // path that is not its own real path is refused, and the file is only ever
      // opened at that path itself, with no link followed.
      if (resolveToolPath(path, ctx.cwd) !== path) return { block: true, reason: `Pion: write refused: "${path}" is no longer where it was checked. Try again.` };
      if (!existsSync(path)) return;
      // Preserve case. On a case-sensitive filesystem A.md and a.md are distinct.
      const same = (other: string) => { try { return resolveToolPath(other, ctx.cwd) === path; } catch { return false; } };
      // Some providers omit call IDs, so pi can omit parentToolCallId even for a worker.
      const messages = subagentHistory.getStore() ??
        (event.parentToolCallId === undefined ? ctx.sessionManager.buildSessionProjection().messages : []);
      const history = writeHistory(messages, same, event.toolCallId);
      // These reads are outside the sandbox, of a path the model chose, and only
      // ever of as many bytes as the model already has: exactly the size of a
      // content it has seen, and only to compare with it.
      for (const content of history.contents) {
        const expected = Buffer.from(content);
        if (readRealFile(path, { size: expected.length })?.equals(expected)) return;
      }
      // Of the file itself only its size and time, and only of a regular file:
      // anything else in its place (a pipe, a folder) stays refused.
      const { size, mtimeMs } = statRealFile(path);
      version = fileVersion(size, mtimeMs);
      if (history.toldOf(version)) return;
    } catch { version = undefined; /* fail closed: refused, and not to be passed by asking again */ }
    return { block: true, reason: writeRefusal(path, version) };
  });
}
