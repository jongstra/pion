import { generateUnifiedPatch, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { isAbsolute, relative, resolve } from 'node:path';
import { baseline, changeReview, filePair, gitStatus, MAX_PATHS, type Baseline } from '../lib/changes.mjs';
import { cannotBeShown, visible } from '../lib/display.mjs';
import { WRITE_TOOLS } from '../lib/guard.mjs';
import { toolPath } from '../lib/paths.mjs';
import { reviewAccess } from '../lib/permission-overview.mjs';
import { unquoted } from '../lib/project-folders.mjs';
import { sandboxState } from '../lib/sandbox-state.mjs';

const tag = 'pion-changes';
type State = { id: string, cwd: string, touched: Set<string>, start?: Promise<Baseline | undefined> };

// A session tree shares one working tree. Consult only metadata, across
// branches, on first use. Never run a command taken from a saved entry.
function restore(ctx: ExtensionContext): State {
  const id = ctx.sessionManager.getSessionId(), cwd = ctx.cwd;
  const state: State = { id, cwd, touched: new Set() };
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === 'message' && entry.message.role === 'toolResult' &&
        ['bash', 'subagent', ...WRITE_TOOLS].includes(entry.message.toolName)) {
      state.start ??= Promise.resolve(undefined); // A session from before /changes.
    }
    if (entry.type !== 'custom' || entry.customType !== tag) continue;
    const data = entry.data as { id?: unknown, cwd?: unknown, path?: unknown, before?: Baseline } | undefined;
    if (data?.id !== id || data.cwd !== cwd) continue;
    if (typeof data.path === 'string') {
      if (state.touched.size < MAX_PATHS && data.path.length <= 4096 && isAbsolute(data.path)) state.touched.add(data.path);
    } else {
      const b = data.before;
      state.start = Promise.resolve(b && typeof b.head === 'string' && Array.isArray(b.dirty) &&
        b.dirty.length <= MAX_PATHS && b.dirty.every(name => typeof name === 'string') ? b : undefined);
    }
  }
  return state;
}

export function registerChanges(pi: ExtensionAPI) {
  let current: State | undefined;
  function session(ctx: ExtensionContext) {
    if (current?.cwd !== ctx.cwd || current.id !== ctx.sessionManager.getSessionId()) current = restore(ctx);
    return current;
  }
  function record({ id, cwd }: State, data: { path: string } | { before?: Baseline }) {
    try { pi.appendEntry(tag, { id, cwd, ...data }); } catch { /* Keep the live view if the session cannot be saved. */ }
  }
  const enabled = (ctx: ExtensionContext) => ctx.mode === 'tui' || Boolean(ctx.sessionManager?.getSessionFile?.());
  pi.on('tool_result', (event, ctx) => {
    if (event.isError || !WRITE_TOOLS.includes(event.toolName) || !enabled(ctx)) return;
    const path = toolPath(event.input);
    if (!path) return;
    const state = session(ctx), file = resolve(ctx.cwd, path);
    if (state.touched.has(file) || state.touched.size >= MAX_PATHS) return;
    state.touched.add(file);
    record(state, { path: file });
  });
  pi.registerCommand('changes', {
    description: 'Review edits, browse with /changes --all or compare one file with /changes <path>',
    async handler(args, ctx) {
      if (!sandboxState.ready) return ctx.ui.notify('Sandbox unavailable. See /doctor.', 'warning');
      const name = unquoted(args);
      if (args.trim() && !name) return ctx.ui.notify('Usage: /changes [--all | path]', 'warning');
      try {
        const state = session(ctx);
        const allowed = () => reviewAccess(ctx.cwd, sandboxState.allowances);
        let path: string;
        if (!name || args.trim() === '--all') {
          const before = await state.start;
          const now = await gitStatus(ctx.cwd);
          const { summary, files } = changeReview(ctx.cwd, state.touched, before, now, allowed());
          if (!name || !files.length || !ctx.hasUI) return ctx.ui.notify(summary, 'info');
          // Keep the exact authorized paths separate from their display strings.
          // Number the rows because different names can escape to the same text.
          const options = new Map(files.map((file, i) => [`${i + 1}. ${file.source} · ${file.label}`, file.path]));
          const title = now ? 'Session changes · Choose a file to compare with HEAD' : 'Recorded edits · Git status unavailable';
          const choice = await ctx.ui.select(title, [...options.keys()]);
          const selected = choice && options.get(choice);
          if (!selected) return;
          path = selected;
        } else path = resolve(ctx.cwd, name);
        const readable = () => pi.getActiveTools().includes('read') && !cannotBeShown(path) && allowed()(path);
        if (!readable()) return ctx.ui.notify('Read access is required. Check /permissions <path>.', 'warning');
        const now = await gitStatus(ctx.cwd, path);
        if (now === 'too-large') return ctx.ui.notify('Git summary too large. Name a single file to compare.', 'warning');
        if (!now) return ctx.ui.notify('Git status unavailable. Cannot compare this file.', 'warning');
        if (!now.files.has(relative(ctx.cwd, path))) return ctx.ui.notify('No listed Git change for this file.', 'warning');
        if (!readable()) return ctx.ui.notify('Read access changed. Check /permissions <path>.', 'warning');
        const { previous, current } = await filePair(ctx.cwd, path, now);
        if (!readable()) return ctx.ui.notify('Read access changed. Check /permissions <path>.', 'warning');
        if (previous === current) return ctx.ui.notify('No text difference from HEAD.', 'info');
        const patch = generateUnifiedPatch(relative(ctx.cwd, path), previous, current, 3);
        const text = visible(patch);
        const title = now.pointers?.has(relative(ctx.cwd, path)) ? 'Staged submodule against HEAD' : 'Working tree against HEAD · may include earlier edits';
        ctx.ui.notify(title + '\n' +
          (text.length > 12000 ? text.slice(0, 12000) + '\n… diff truncated' : text), 'info');
      } catch {
        ctx.ui.notify('Cannot show this comparison. Use a small, readable text file in the project.', 'warning');
      }
    },
  });
  return async (ctx: ExtensionContext) => {
    if (!enabled(ctx)) return;
    const state = session(ctx);
    // Concurrent tool calls must all wait for the same pre-edit snapshot.
    state.start ??= baseline(ctx.cwd).then(before => { record(state, { before }); return before; });
    await state.start;
  };
}
