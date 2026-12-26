import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { normalizeForFuzzyMatch, normalizeToLF } from '../lib/pi-tools.mjs';
import { editOperations, readOperations, writeOperations } from '../lib/sandbox-files.mjs';
import { agentDirectory } from '../lib/paths.mjs';
import { readJson } from '../lib/settings.mjs';
import { visible } from '../lib/display.mjs';
import { approvedWrites } from '../lib/write-guard.mjs';
import { requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';

// Pi already rejected this edit. Add locations from its sandboxed snapshot only.
function locateDuplicates(error: unknown, edits: { oldText: string }[], snapshot?: Buffer) {
  if (!(error instanceof Error) || !snapshot || snapshot.length > 1024 * 1024) return;
  const match = /^Found (\d+) occurrences of (?:the text|edits\[(\d+)\]) in /.exec(error.message);
  if (!match) return;
  const count = Number(match[1]);
  if (count < 2 || count > 8) return;
  const oldText = edits[Number(match[2] ?? 0)]?.oldText;
  if (!oldText) return;
  // Match Pi's non-overlapping count, including its normalization of smart quotes.
  const needle = normalizeForFuzzyMatch(normalizeToLF(oldText));
  if (!needle) return;
  const text = normalizeForFuzzyMatch(normalizeToLF(snapshot.toString().replace(/^\uFEFF/, '')));
  const lines = [];
  let cursor = 0, line = 1;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
    if (lines.length === count) return;
    while (cursor < at) {
      if (text[cursor++] === '\n') line++;
    }
    lines.push(line);
  }
  if (lines.length === count) error.message += ' Match lines: ' + lines.join(', ') + '.';
}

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
      let snapshot: Buffer | undefined;
      const operations = editOperations(ctx.cwd, params.path, signal, data => { snapshot = data; });
      const tool = createEditToolDefinition(ctx.cwd, { operations });
      const result = await tool.execute(id, params, signal, update, ctx).catch(error => {
        locateDuplicates(error, params.edits, snapshot);
        throw error;
      }).finally(operations.close);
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
      const expected = approvedWrites.get(params);
      approvedWrites.delete(params);
      if (!expected || expected.path !== params.path) throw new Error('Write approval missing or path changed. Retry the tool call.');
      return createWriteToolDefinition(ctx.cwd, { operations: writeOperations(ctx.cwd, signal, expected) })
        .execute(id, params, signal, update, ctx);
    },
  });
}
