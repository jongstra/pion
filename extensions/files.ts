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
  pi.registerTool({ ...createReadToolDefinition(cwd), async execute(id, params, signal, update, ctx) {
    requireSandbox();
    // Pi hands its own read tool this setting; a replacement has to ask for it.
    const autoResizeImages = readJson(join(agentDirectory(), 'settings.json'), {})?.images?.autoResize !== false;
    return createReadToolDefinition(ctx.cwd, { autoResizeImages, operations: readOperations(ctx.cwd, signal) }).execute(id, params, signal, update, ctx);
  } });
  // pi's preview of an edit reads the file outside the sandbox, before anyone
  // checked the path. The result shows the same difference.
  const edit = createEditToolDefinition(cwd);
  pi.registerTool({ ...edit, renderCall: (args, theme, context) => edit.renderCall!(args, theme, { ...context, argsComplete: false }), async execute(id, params, signal, update, ctx) {
    requireSandbox();
    return createEditToolDefinition(ctx.cwd, { operations: editOperations(ctx.cwd, signal) }).execute(id, params, signal, update, ctx);
  } });
  pi.registerTool({ ...createWriteToolDefinition(cwd), async execute(id, params, signal, update, ctx) {
    requireSandbox();
    return createWriteToolDefinition(ctx.cwd, { operations: writeOperations(ctx.cwd) }).execute(id, params, signal, update, ctx);
  } });
}
