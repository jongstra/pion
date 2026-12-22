import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { editOperations, readOperations, writeOperations } from '../lib/sandbox-files.mjs';
import { agentDirectory } from '../lib/paths.mjs';
import { readJson } from '../lib/settings.mjs';
import { visible } from '../lib/display.mjs';
import { requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';

// Pi's read, write and edit tools, with their files opened inside the command
// sandbox (lib/sandbox-files.mjs). Whether a call may happen at all is
// guard.ts's decision, and it has already been made here.
export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();
  // lib/context-files.mjs decides before the interface is up; the user hears it here.
  pi.on('session_start', async (_event, ctx) => {
    const refused = sandboxState.refusedContext?.splice(0) ?? [];
    for (const { path, target } of refused) ctx.ui.notify(visible(`Pion did not load ${path}${target && target !== path ? `: it is a link to ${target}` : ''}, which the agent may not read.`).replace(/\n/g, ' '), 'warning');
  });
  pi.registerTool({
    ...createReadToolDefinition(cwd),
    description: 'Read text or images. Page through long files with offset and limit (up to 2000 lines or 50 KB per read).',
    async execute(id, params, signal, update, ctx) {
      requireSandbox();
      // Pi hands its own read tool this setting; a replacement has to ask for it.
      const autoResizeImages = readJson(join(agentDirectory(), 'settings.json'), {})?.images?.autoResize !== false;
      return createReadToolDefinition(ctx.cwd, { autoResizeImages, operations: readOperations(ctx.cwd, params.path, signal) }).execute(id, params, signal, update, ctx);
    },
  });
  // pi's preview of an edit reads the file outside the sandbox, before anyone
  // checked the path. The result shows the same difference.
  const edit = createEditToolDefinition(cwd);
  pi.registerTool({
    ...edit,
    description: 'Replace unique, non-overlapping text in one file. Match each oldText against the original.',
    promptSnippet: 'Replace exact text in a file',
    promptGuidelines: ['Batch edits per file. Keep matches short and unique. Merge nearby changes.'],
    renderCall: (args, theme, context) => edit.renderCall!(args, theme, { ...context, argsComplete: false }),
    async execute(id, params, signal, update, ctx) {
      requireSandbox();
      const tool = createEditToolDefinition(ctx.cwd, { operations: editOperations(ctx.cwd, params.path, signal) });
      const result = await tool.execute(id, params, signal, update, ctx);
      // Give the model the location without exposing surrounding lines from the UI diff.
      const line = result.details?.firstChangedLine;
      if (result.isError || !line) return result;
      return { ...result, content: [...result.content, { type: 'text' as const, text: 'First changed line: ' + line + '.' }] };
    },
  });
  pi.registerTool({
    ...createWriteToolDefinition(cwd),
    description: 'Create or replace a whole file, creating parent directories as needed.',
    async execute(id, params, signal, update, ctx) {
      requireSandbox();
      return createWriteToolDefinition(ctx.cwd, { operations: writeOperations(ctx.cwd) }).execute(id, params, signal, update, ctx);
    },
  });
}
