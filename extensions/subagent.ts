import { setTimeout as sleep } from 'node:timers/promises';
import { isContextOverflow, isRetryableAssistantError, retryDelayMs, type Message } from '@earendil-works/pi-ai';
import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { estimateContextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';
import { Type } from 'typebox';
import { visible } from '../lib/display.mjs';
import { DEFAULT_SUBAGENTS, MAX_SUBAGENTS, loadEndpoints, saveMaxSubagents } from '../lib/endpoints.mjs';
import { projectInstructions } from '../lib/project-instructions.mjs';
import { selectedModel } from '../lib/provider-models.mjs';
import { providerState, type Subagents } from '../lib/provider-state.mjs';
import { budgetedExcerpt, outputBudget, readBudget } from '../lib/read-guard.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';
import { isOutOfMemory, providerOptions, retryPolicy, subagentHistory, workerSlots } from '../lib/subagent.mjs';
import { MAX_DOUBLED_TURNS, assistantText, isDoubledName, looksLikeAttemptedToolCall, repairMessage, withRetryNote } from '../lib/tool-call-repair.mjs';

const read = ['read', 'grep', 'find', 'ls'];
const work = [...read, 'edit', 'write', 'bash'];
// These stop a worker that is stuck. Its context window limits normal work.
const maxTurns = 50, maxCalls = 200, maxInvalidTurns = 3;
// Tokens a worker keeps free for its report. With less than minRoom on top,
// another tool result would not fit, so it reports instead.
const reportTokens = 6000, minRoom = 1000;
// Reports share the parent's context, so a larger batch gets shorter ones.
const minTasks = 8, maxReportChars = 16000, maxBatchChars = 48000, minReportChars = 500;
const text = (text: string) => ({ type: 'text' as const, text });

/** A worker that stopped at a limit still reports, but its task may be unfinished. */
type Report = { answer?: string, error?: string, stopped?: string, skipped?: boolean };

/** The server's own words help the parent decide what to do next. */
function modelError({ stopReason, errorMessage }: { stopReason: string, errorMessage?: string }) {
  const detail = visible((errorMessage ?? '').replace(/\s+/g, ' ').trim()).slice(0, 300);
  return `Model stopped (${stopReason})${detail && ': ' + detail}.`;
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
    name: 'subagent', label: 'Subagent', exposure: 'model-only', executionMode: 'sequential',
    promptSnippet: 'Delegate independent read-only tasks or use work mode for tasks that edit files and run commands, one after another.',
    description: `Delegate focused tasks to workers with fresh contexts and the same per-reply limit as you. Each reply, including reasoning, must fit the worker's remaining context. Workers share the project and its instructions, cannot see this chat or delegate further, and have up to ${maxTurns} turns and ${maxCalls} tool calls each. Reports return in task order, up to ${maxReportChars} characters each and ${maxBatchChars} together, or less when your context is nearly full.`,
    parameters: Type.Object({
      tasks: Type.Array(Type.String({ minLength: 1, maxLength: 8000 }), { minItems: 1, maxItems: maxTasks }),
      mode: Type.Optional(Type.String({ enum: ['read', 'work'], description: 'read (default) for read-only tasks, which can overlap. work for tasks that may edit files and run commands. They run in order in the same project, and an unfinished task skips the rest.' })),
    }),
    async execute(_id, { tasks, mode }, signal, onUpdate, ctx) {
      requireSandbox();
      if (tasks.some(task => !task.trim())) throw new Error('Give each subagent a task.');
      const model = selectedModel(ctx.model);
      if (!model) throw new Error('No active model for subagents.');
      const settings = pi.getSettings();
      const options = providerOptions(settings), retry = retryPolicy(settings);
      const server: Subagents = servers.get(model.provider) ?? { most: DEFAULT_SUBAGENTS, source: 'default' };
      const slots = workerSlots(mode === 'work' ? 1 : server.lowered ?? server.most);
      const active = pi.getActiveTools(), allowed = mode === 'work' ? work : read;
      const tools = ctx.tools.filter(t => active.includes(t.name) && allowed.includes(t.name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }));
      const toolNames = tools.map(t => t.name), registered = pi.getAllTools().map(t => t.name);
      const instructions = projectInstructions(ctx.sessionManager.buildSessionProjection().messages);
      // Leave the parent half its free room, so its budget never cuts whole reports off the end.
      const usage = ctx.getContextUsage();
      const room = usage?.contextWindow ? readBudget(usage.tokens, usage.contextWindow) / 2 * 3.5 : Infinity;
      const reportChars = Math.max(minReportChars, Math.floor(Math.min(maxReportChars, Math.min(maxBatchChars, room) / tasks.length)));
      const clip = (answer: string) => answer.length > reportChars ? answer.slice(0, reportChars) + '\n[Report truncated]' : answer;
      const prompt = [
        'You are a Pion subagent. Complete only the assigned task. Use the available tools as needed. Report paths, changes, checks and blockers.',
        'Working directory: ' + ctx.cwd, instructions,
      ].join('\n\n');

      // Model requests can overlap. Keep permission dialogs and sandbox refreshes in order.
      let queue = Promise.resolve();
      const run = async (task: string, index: number): Promise<Report> => {
        const system = { role: 'system' as const, content: prompt, toolsAdded: tools, timestamp: Date.now() };
        // The length differs per batch. Keep it out of the system prompt, which servers can reuse.
        const messages: Message[] = [
          system,
          { role: 'user', content: `${task}\n\nReport in at most ${reportChars} characters.`, timestamp: Date.now() },
        ];
        let remaining = maxCalls, ran = false, repaired = false, omitted = false, doubled = 0, invalid = 0;
        let stopped: string | undefined;
        // Ask for a report with what the worker has. If no tool ran there is nothing
        // to report, and a second problem ends the task: both return the error.
        const wrapUp = (reason: string, error: string): Report | undefined => {
          const last = messages.at(-1)!;
          if (stopped || !ran) return { error };
          stopped = reason;
          doubled = 0;
          // Part of the last message: some chat templates reject a user message after tool results.
          const note = `\n\n[Pion: you reached ${reason}. This is your last reply. Do not call tools. Report what you found or changed and what is left to do.]`;
          messages[messages.length - 1] = { ...last, content: typeof last.content === 'string' ? last.content + note : [...last.content, text(note)] } as Message;
        };
        const ask = async () => {
          for (let attempt = 1; ;) {
            signal?.throwIfAborted();
            requireSandbox();
            const started = slots.running;
            const reply = await ctx.modelRegistry.streamSimple(model, { messages: doubled ? [withRetryNote(system), ...messages.slice(1)] : messages }, {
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

        for (let turn = 1; turn <= maxTurns; turn++) {
          onUpdate?.({ content: [text(`Task ${index + 1} of ${tasks.length}, turn ${turn}`)], details: {} });
          if (!stopped) {
            const { tokens } = estimateContextTokens(messages);
            if (turn === maxTurns) wrapUp('your request limit', '');
            else if (!remaining) wrapUp('your tool call limit', '');
            else if (readBudget(tokens, model.contextWindow, reportTokens) < minRoom) wrapUp('the end of your context window', '');
          }
          const reply = await ask();
          let failed: Report | undefined;
          const noMemory = isOutOfMemory(reply);
          if (noMemory || isContextOverflow(reply)) {
            // The estimate was too low, or the server has less room than the model. Ask once
            // more without the newest results, even if this was the request for a report.
            if (omitted) return { error: modelError(reply) };
            omitted = true;
            stopped = undefined;
            for (let i = messages.length - 1; i > 0; i--) {
              const message = messages[i];
              if (message.role !== 'toolResult') break;
              messages[i] = { ...message, content: [text(budgetedExcerpt('', 0, message.isError))] };
            }
            failed = wrapUp(noMemory ? 'the limit of the server\'s memory' : 'the end of your context window', modelError(reply));
          } else if (reply.stopReason === 'length') {
            const partial = stopped && assistantText(reply).trim();
            if (partial) return { answer: clip(partial), stopped };
            failed = wrapUp('your reply or context limit', 'Worker reached its reply or context limit. Split the task into smaller parts.');
          } else if (reply.stopReason !== 'stop' && reply.stopReason !== 'toolUse') return { error: modelError(reply) };
          else {
            const calls = reply.content.filter(c => c.type === 'toolCall'), answer = assistantText(reply).trim();
            if (!calls.length && looksLikeAttemptedToolCall(answer, toolNames)) {
              if (!repaired && !stopped) {
                repaired = true;
                doubled = 0;
                messages.push(reply, { role: 'user', content: repairMessage(), timestamp: Date.now() });
                continue;
              }
              failed = wrapUp('the limit for malformed tool calls', 'Worker returned a tool call as plain text.');
            } else if (!calls.length || stopped) {
              if (answer) return { answer: clip(answer), stopped };
              failed = wrapUp('an empty reply', 'No final report.');
            } else if (calls.length > remaining) {
              failed = wrapUp('your tool call limit', 'Worker reached its tool call limit.');
            } else if (calls.every(call => isDoubledName(call.name, toolNames, registered))) {
              // Ask again without the failed reply, which some models would copy. Nothing ran.
              if (++doubled < MAX_DOUBLED_TURNS) continue;
              failed = wrapUp('the limit for invalid tool names', 'Worker kept using invalid doubled tool names.');
            } else {
              doubled = 0;
              const problems = calls.map(call => !toolNames.includes(call.name) ? `Tool ${call.name} is not available. Use one of: ${toolNames.join(', ')}.`
                : call.argumentsError && `Invalid arguments for tool ${call.name}: ${call.argumentsError}`);
              invalid = problems.every(Boolean) ? invalid + 1 : 0;
              if (invalid < maxInvalidTurns) {
                if (!invalid) repaired = false;
                remaining -= calls.length;
                const results: Message[] = [];
                const { tokens } = estimateContextTokens([...messages, reply]);
                const budget = outputBudget({ tokens, contextWindow: model.contextWindow }, ctx.ui, calls.length, reportTokens);
                for (const [i, call] of calls.entries()) {
                  let result: Awaited<ReturnType<typeof ctx.executeTool>>['result'], isError = true;
                  if (problems[i]) result = { content: [text(problems[i])], details: undefined };
                  else {
                    const next = queue.then(() => {
                      signal?.throwIfAborted();
                      return subagentHistory.run(messages, () => ctx.executeTool(call.name, call.arguments, { signal }));
                    });
                    queue = next.then(() => {}, () => {});
                    ran = true;
                    ({ result, isError } = await next);
                  }
                  const content = budget(result.content, isError, call.name, result.details) ?? result.content;
                  results.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content, isError, timestamp: Date.now() });
                }
                // No read or refusal in this batch was visible when the model issued its writes.
                messages.push(reply, ...results);
                continue;
              }
              failed = wrapUp('the limit for invalid tool calls', 'Worker kept making invalid tool calls.');
            }
          }
          if (failed) return failed;
        }
        return { error: 'Worker reached its request limit without a report.' };
      };
      let halted = false;
      const reports = await Promise.all(tasks.map(async (task, index): Promise<Report> => {
        await slots.take();
        const report: Report = halted ? { error: 'Not started, since an earlier task did not finish.', skipped: true }
          : await run(task, index).catch(() => ({ error: 'Subagent request failed.' }));
        // Work tasks edit the same files. Never build on a half-finished change.
        if (mode === 'work' && (report.error || report.stopped)) halted = true;
        slots.release();
        return report;
      }));
      signal?.throwIfAborted();
      const content = reports.map((report, index) => {
        const caution = mode === 'work' && !report.skipped ? ' Check for partial changes before retrying.' : '';
        const early = report.stopped ? '[Stopped early. The task may be unfinished.]\n' : '';
        return text(`Task ${index + 1}: ${early}${report.answer ?? (report.skipped ? '' : 'Failed. ') + report.error + caution}`);
      });
      // The read guard preserves this first block even when no details fit.
      if (reports.length > 1) {
        content.unshift(text(reports.map((r, i) => `Task ${i + 1} ${r.skipped ? 'skipped' : r.error ? 'failed' : r.stopped ? 'stopped early' : 'OK'}`).join(', ') + '\n'));
      }
      return { content, details: {}, isError: reports.some(r => r.error) };
    },
  });
}
