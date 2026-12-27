import { toolRows } from './tool-output.ts';
import { taskState, toolDetails } from './tool-status.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { isContextOverflow, isRetryableAssistantError, retryDelayMs, type Message, type ToolCall } from '@earendil-works/pi-ai';
import { getAgentDir, type ExtensionAPI, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { DEFAULT_SUBAGENTS, MAX_SUBAGENTS, loadEndpoints, saveMaxSubagents } from '../lib/endpoints.mjs';
import { REVIEW_TOOLS, WORK_TOOLS } from '../lib/guard.mjs';
import { projectInstructions } from '../lib/project-instructions.mjs';
import { selectedModel } from '../lib/provider-models.mjs';
import { providerState, type Subagents } from '../lib/provider-state.mjs';
import { readBudget } from '../lib/read-guard.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';
import { isOutOfMemory, providerOptions, retryPolicy, subagentHistory, workerSlots } from '../lib/subagent.mjs';
import { maxCalls, maxTurns, runWorker, type Report } from './subagent-worker.ts';

// Reports share the parent's context, so a larger batch gets shorter ones.
const minTasks = 8, maxReportChars = 16000, maxBatchChars = 48000, minReportChars = 500;
const text = (text: string) => ({ type: 'text' as const, text });

// A batch shares the model's retry policy and memory limit. Every request,
// including a retry, passes through the session's registry and sandbox check.
function modelRequests(pi: ExtensionAPI, ctx: ExtensionToolContext, model: NonNullable<ExtensionToolContext['model']>,
  server: Subagents, slots: ReturnType<typeof workerSlots>, signal?: AbortSignal) {
  const settings = pi.getSettings();
  const options = providerOptions(settings), retry = retryPolicy(settings);
  return async (messages: Message[]) => {
    for (let attempt = 1; ;) {
      signal?.throwIfAborted();
      requireSandbox();
      const started = slots.running;
      // Workers bypass Pi's main conversation filter. Respect the same image
      // block here, even if it changed after the worker read an image.
      const requestModel = model.input?.includes('image') && pi.getSettings().images?.blockImages
        ? { ...model, input: ['text' as const] } : model;
      const reply = await ctx.modelRegistry.streamSimple(requestModel, { messages }, {
        ...options, signal, reasoning: ctx.thinkingLevel === 'off' ? undefined : ctx.thinkingLevel,
      }).result();
      pi.appendUsage({ kind: 'subagent', provider: reply.provider, model: reply.model, usage: reply.usage });
      signal?.throwIfAborted();
      if (isOutOfMemory(reply)) {
        // Alone it would fail again. Otherwise let others finish first, and do not count this as
        // a retry. Workers that fail together saw the same crowd, so they halve the limit once.
        const crowd = Math.max(started, slots.running);
        if (crowd < 2) return reply;
        const most = slots.halve(crowd);
        if (most < (server.lowered ?? server.most)) {
          server.lowered = most;
          ctx.ui.notify(`Pion: ${model.provider} ran out of memory. Subagents now run ${most === 1 ? 'one' : most} at a time, for this session only. To make this permanent: /subagents ${most}`, 'warning');
        }
        await slots.requeue();
        continue;
      }
      if (attempt > retry.maxRetries || isContextOverflow(reply) || !isRetryableAssistantError(reply)) return reply;
      await sleep(retryDelayMs(retry, attempt++), undefined, { signal });
    }
  };
}

// Requests overlap, but permission dialogs and sandbox refreshes must stay
// in order. A failure goes back to its own worker and leaves the queue usable.
function toolQueue(ctx: ExtensionToolContext, signal?: AbortSignal) {
  let queue = Promise.resolve();
  return (history: Message[], call: ToolCall) => {
    const next = queue.then(() => {
      signal?.throwIfAborted();
      return subagentHistory.run(history, () => ctx.executeTool(call.name, call.arguments, { signal }));
    });
    queue = next.then(() => {}, () => {});
    return next;
  };
}

async function schedule(tasks: string[], editing: boolean, slots: ReturnType<typeof workerSlots>,
  run: (task: string, index: number) => Promise<Report>) {
  let halted = false;
  return Promise.all(tasks.map(async (task, index): Promise<Report> => {
    await slots.take();
    try {
      if (halted) return { error: 'Not started, since an earlier task did not finish.', skipped: true };
      const report: Report = await run(task, index).catch(() => ({ error: 'Subagent request failed.' }));
      // Work tasks edit the same files. Never build on a half-finished change.
      if (editing && (report.error || report.stopped)) halted = true;
      return report;
    } finally {
      slots.release();
    }
  }));
}

function formatReports(reports: Report[], editing: boolean) {
  const content = reports.map((report, index) => {
    const caution = editing && !report.skipped ? ' Check for partial changes before retrying.' : '';
    const early = report.stopped ? '[Stopped early. The task may be unfinished.]\n' : '';
    return text(`Task ${index + 1}: ${early}${report.answer ?? (report.skipped ? '' : 'Failed. ') + report.error + caution}`);
  });
  // The read guard preserves this first block even when no details fit.
  const tasks = reports.map(taskState);
  if (reports.length > 1) {
    content.unshift(text(tasks.map((state, i) => `Task ${i + 1} ${state}`).join(', ') + '\n'));
  }
  return { content, details: toolDetails({ tasks }), isError: reports.some(r => r.error) };
}

export default function (pi: ExtensionAPI) {
  // Like every other endpoint setting, read once at start. provider.ts reports an invalid file.
  const endpoints = loadEndpoints(getAgentDir(), () => {});
  const maxTasks = Math.max(minTasks, ...endpoints.map(e => e.maxSubagents ?? 0));
  // Shared with /doctor. A new session loads this again and forgets what was lowered.
  const servers = providerState.subagents;
  for (const e of endpoints) servers.set(e.id, { most: e.maxSubagents ?? DEFAULT_SUBAGENTS, source: e.maxSubagents ? 'models.json' : 'default' });

  pi.registerCommand('subagents', {
    description: `Show or set how many read-only subagents run at once: /subagents [1-${MAX_SUBAGENTS}]`,
    getArgumentCompletions: (prefix: string) => [
      { value: '1', label: '1', description: 'one at a time, needs the least memory' },
      { value: String(DEFAULT_SUBAGENTS), label: String(DEFAULT_SUBAGENTS), description: "Pion's default" },
      { value: '8', label: '8', description: 'for a server with plenty of memory' },
      { value: String(MAX_SUBAGENTS), label: String(MAX_SUBAGENTS), description: 'the most Pion allows' },
    ].filter(c => c.value.startsWith(prefix)),
    handler: async (args, ctx) => {
      const id = selectedModel(ctx.model)?.provider, server = id && servers.get(id);
      if (!server) return ctx.ui.notify('Select a model first with /model. The number is set per model server.', 'error');
      const wanted = args.trim(), count = Number(wanted);
      if (!wanted) {
        const { most, lowered, source } = server;
        return ctx.ui.notify((lowered ? `${id} runs up to ${lowered} read-only subagents at once, lowered from ${most} because it ran out of memory. Use /subagents ${most} to try ${most} again.`
          : `${id} runs up to ${most} read-only subagents at once (${source === 'default' ? "Pion's default" : 'set by you'}). Use /subagents <1-${MAX_SUBAGENTS}> to change it.`) +
          ' Tasks that edit always run one after another.', 'info');
      }
      if (!/^\d+$/.test(wanted) || count < 1 || count > MAX_SUBAGENTS) return ctx.ui.notify(`Choose a number from 1 to ${MAX_SUBAGENTS}: /subagents <number>`, 'error');
      const raised = count > (server.lowered ?? server.most), saved = saveMaxSubagents(getAgentDir(), id, count);
      servers.set(id, { most: count, source: saved ? 'models.json' : server.source });
      ctx.ui.notify([
        `${id} now runs up to ${count} read-only subagents at once.`,
        saved ? 'Saved in models.json for later sessions.' : `This session only: models.json could not be changed. Add "maxSubagents": ${count} to ${id} there to keep it.`,
        raised && 'Each needs room for its own context in the server\'s memory. If the server reports it has run out, Pion lowers the number.',
        count > maxTasks && `One call can hold more than ${maxTasks} tasks after you restart Pion.`,
      ].filter(Boolean).join(' '), saved ? 'info' : 'warning');
    },
  });
  pi.registerTool({
    ...toolRows('subagent'),
    name: 'subagent', label: 'Subagent', exposure: 'model-only', executionMode: 'sequential',
    promptSnippet: 'Delegate read-only tasks in parallel or edits and commands in work mode.',
    description: `Workers share project instructions, cannot see this chat or delegate, and have the same reply limit as you. Reasoning and reply must fit remaining context. Each gets up to ${maxTurns} turns and ${maxCalls} tool calls. Reports in task order, up to ${maxReportChars} characters each, ${maxBatchChars} total, less if context is tight.`,
    parameters: Type.Object({
      tasks: Type.Array(Type.String({ minLength: 1, maxLength: 8000 }), { minItems: 1, maxItems: maxTasks }),
      mode: Type.Optional(Type.String({ enum: ['read', 'work'], description: 'read (default) allows parallel inspection. work runs edits and commands in order in the same project, stopping at an unfinished task.' })),
    }),
    async execute(_id, { tasks, mode }, signal, onUpdate, ctx) {
      requireSandbox();
      if (tasks.some(task => !task.trim())) throw new Error('Give each subagent a task.');
      const model = selectedModel(ctx.model);
      if (!model) throw new Error('No active model for subagents.');
      const editing = mode === 'work';
      const server: Subagents = servers.get(model.provider) ?? { most: DEFAULT_SUBAGENTS, source: 'default' };
      const slots = workerSlots(editing ? 1 : server.lowered ?? server.most);
      const active = pi.getActiveTools(), allowed = editing ? WORK_TOOLS : REVIEW_TOOLS;
      const tools = ctx.tools.filter(t => active.includes(t.name) && allowed.includes(t.name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }));
      const toolNames = tools.map(t => t.name), registered = pi.getAllTools().map(t => t.name);
      const instructions = projectInstructions(ctx.sessionManager.buildSessionProjection().messages);
      // Leave the parent half its free room, so its budget never cuts whole reports off the end.
      const usage = ctx.getContextUsage();
      const room = usage?.contextWindow ? readBudget(usage.tokens, usage.contextWindow) / 2 * 3.5 : Infinity;
      const reportChars = Math.max(minReportChars, Math.floor(Math.min(maxReportChars, Math.min(maxBatchChars, room) / tasks.length)));
      const prompt = [
        'You are a Pion subagent. Complete only the assigned task. Use the available tools as needed. Report paths, changes, checks and blockers.',
        'Working directory: ' + ctx.cwd, instructions,
      ].join('\n\n');

      const batch = {
        prompt, tools, toolNames, registered, reportChars, contextWindow: model.contextWindow, ui: ctx.ui,
        ask: modelRequests(pi, ctx, model, server, slots, signal), execute: toolQueue(ctx, signal),
      };
      const reports = await schedule(tasks, editing, slots, (task, index) => runWorker(batch, task, turn => {
        onUpdate?.({ content: [text(`Task ${index + 1} of ${tasks.length}, turn ${turn}`)], details: {} });
      }));
      signal?.throwIfAborted();
      return formatReports(reports, editing);
    },
  });
}
