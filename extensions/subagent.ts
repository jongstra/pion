import type { Message } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { estimateContextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';
import { Type } from 'typebox';
import { projectInstructions } from '../lib/project-instructions.mjs';
import { selectedModel } from '../lib/provider-models.mjs';
import { outputBudget } from '../lib/read-guard.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';
import { providerOptions, subagentHistory } from '../lib/subagent.mjs';
import { MAX_DOUBLED_TURNS, assistantText, isDoubledName, looksLikeAttemptedToolCall, repairMessage, withRetryNote } from '../lib/tool-call-repair.mjs';

const read = ['read', 'grep', 'find', 'ls'];
const work = [...read, 'edit', 'write', 'bash'];
// These stop a worker that is stuck. Its context window limits normal work.
const maxTurns = 50, maxCalls = 200, maxReportChars = 16000;
const lastTurn = 'This is your last reply. Do not call tools. Report what you found or changed and what is left to do.';
const text = (text: string) => ({ type: 'text' as const, text });

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'subagent', label: 'Subagent', exposure: 'model-only', executionMode: 'sequential',
    promptSnippet: 'Delegate independent read-only tasks in parallel or use work mode to edit files and run commands.',
    description: `Delegate focused tasks to workers with fresh contexts and the same per-reply limit as you. Each reply, including reasoning, must fit the worker's remaining context. Workers share the project and its instructions, cannot see this chat or delegate further, and have up to ${maxTurns} turns and ${maxCalls} tool calls each. Reports return in task order, up to ${maxReportChars} characters each.`,
    parameters: Type.Object({
      tasks: Type.Array(Type.String({ minLength: 1, maxLength: 8000 }), { minItems: 1, maxItems: 3 }),
      mode: Type.Optional(Type.String({ enum: ['read', 'work'], description: 'read (default) for parallel read-only tasks. work for one task that may edit files and run commands.' })),
    }),
    async execute(_id, { tasks, mode }, signal, onUpdate, ctx) {
      requireSandbox();
      if (tasks.some(task => !task.trim())) throw new Error('Give each subagent a task.');
      if (mode === 'work' && tasks.length !== 1) throw new Error('Delegate one work task at a time.');
      const model = selectedModel(ctx.model);
      if (!model) throw new Error('No active model for subagents.');
      const options = providerOptions(pi.getSettings());
      const active = pi.getActiveTools(), allowed = mode === 'work' ? work : read;
      const tools = ctx.tools.filter(t => active.includes(t.name) && allowed.includes(t.name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }));
      const toolNames = tools.map(t => t.name), registered = pi.getAllTools().map(t => t.name);
      const instructions = projectInstructions(ctx.sessionManager.buildSessionProjection().messages);
      const prompt = [
        `You are a Pion subagent. Complete only the assigned task. Use the available tools as needed. Report paths, changes, checks and blockers in at most ${maxReportChars} characters.`,
        'Working directory: ' + ctx.cwd, instructions,
      ].join('\n\n');

      // Model requests can overlap. Keep permission dialogs and sandbox refreshes in order.
      let queue = Promise.resolve();
      const run = async (task: string, index: number) => {
        const system = { role: 'system' as const, content: prompt, toolsAdded: tools, timestamp: Date.now() };
        const messages: Message[] = [
          system,
          { role: 'user', content: task, timestamp: Date.now() },
        ];
        let remaining = maxCalls, repaired = false, doubled = 0;
        for (let turn = 1; turn <= maxTurns; turn++) {
          signal?.throwIfAborted();
          requireSandbox();
          onUpdate?.({ content: [text(`Task ${index + 1} of ${tasks.length}, turn ${turn}`)], details: {} });
          // Without this, a worker that runs out of turns loses its findings.
          if (turn === maxTurns) messages.push({ role: 'user', content: lastTurn, timestamp: Date.now() });
          const reply = await ctx.modelRegistry.streamSimple(model, { messages: doubled ? [withRetryNote(system), ...messages.slice(1)] : messages }, {
            ...options, signal, reasoning: ctx.thinkingLevel === 'off' ? undefined : ctx.thinkingLevel,
          }).result();
          pi.appendUsage({ kind: 'subagent', provider: reply.provider, model: reply.model, usage: reply.usage });
          signal?.throwIfAborted();
          if (reply.stopReason === 'length') return { error: 'Worker reached its reply or context limit. Split the task into smaller parts.' };
          if (reply.stopReason !== 'stop' && reply.stopReason !== 'toolUse') return { error: 'Model stopped (' + reply.stopReason + ').' };
          const calls = reply.content.filter(c => c.type === 'toolCall');
          if (!calls.length) {
            const answer = assistantText(reply).trim();
            if (looksLikeAttemptedToolCall(answer, toolNames)) {
              if (repaired || turn === maxTurns) return { error: 'Worker returned a tool call as plain text.' };
              repaired = true;
              doubled = 0;
              messages.push(reply, { role: 'user', content: repairMessage(), timestamp: Date.now() });
              continue;
            }
            if (!answer || reply.stopReason !== 'stop') return { error: 'No final report.' };
            return { answer: answer.length > maxReportChars ? answer.slice(0, maxReportChars) + '\n[Report truncated]' : answer };
          }
          if (turn === maxTurns || calls.length > remaining) break;
          // Ask again without the failed reply, which some models would copy. Nothing ran.
          doubled = calls.every(call => isDoubledName(call.name, toolNames, registered)) ? doubled + 1 : 0;
          if (doubled === MAX_DOUBLED_TURNS) return { error: 'Worker kept using invalid doubled tool names.' };
          if (doubled) continue;
          remaining -= calls.length;
          const results: Message[] = [];
          if (calls.some(call => call.argumentsError || !toolNames.includes(call.name))) return { error: 'Invalid or unavailable tool call.' };
          const { tokens } = estimateContextTokens([...messages, reply]);
          const budget = outputBudget({ tokens, contextWindow: model.contextWindow }, ctx.ui, calls.length);
          for (const call of calls) {
            const next = queue.then(() => {
              signal?.throwIfAborted();
              return subagentHistory.run(messages, () => ctx.executeTool(call.name, call.arguments, { signal }));
            });
            queue = next.then(() => {}, () => {});
            const { result, isError } = await next;
            const content = budget(result.content, isError, call.name, result.details) ?? result.content;
            results.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content, isError, timestamp: Date.now() });
          }
          // No read or refusal in this batch was visible when the model issued its writes.
          messages.push(reply, ...results);
        }
        return { error: 'Subagent reached its turn or tool limit.' };
      };
      const results = await Promise.allSettled(tasks.map(run));
      signal?.throwIfAborted();
      const reports = results.map(result => result.status === 'fulfilled' ? result.value : { error: 'Subagent request failed.' });
      const content = reports.map((report, index) => {
        const caution = mode === 'work' ? ' Check for partial changes before retrying.' : '';
        return text(`Task ${index + 1}: ${report.answer ?? 'Failed. ' + report.error + caution}`);
      });
      // The read guard preserves this first block even when no details fit.
      if (reports.length > 1) {
        content.unshift(text(reports.map((r, i) => `Task ${i + 1} ${r.error ? 'failed' : 'OK'}`).join(', ') + '\n'));
      }
      return { content, details: {}, isError: reports.some(r => r.error) };
    },
  });
}
