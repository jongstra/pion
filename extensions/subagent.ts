import type { Message } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { projectInstructions } from '../lib/project-instructions.mjs';
import { selectedModel } from '../lib/provider-models.mjs';
import { trimmedOutput } from '../lib/read-guard.mjs';
import { requireSandbox } from '../lib/sandbox-state.mjs';
import { providerOptions, subagentHistory, workerContext } from '../lib/subagent.mjs';

const read = ['read', 'grep', 'find', 'ls'];
const work = [...read, 'edit', 'write', 'bash'];
const maxTurns = 12, maxCalls = 32;
const text = (text: string) => ({ type: 'text' as const, text });

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'subagent', label: 'Subagent', exposure: 'model-only', executionMode: 'sequential',
    promptSnippet: 'Delegate independent read-only tasks in parallel or use work mode to edit files and run commands.',
    description: 'Delegate self-contained tasks to fresh copies of the active model. They share the project and its instructions, but cannot see this chat or delegate further. Returns their reports in order.',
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
      const instructions = projectInstructions(ctx.sessionManager.buildSessionProjection().messages);
      const prompt = [
        'You are a Pion subagent. Complete only the assigned task. Use the available tools as needed. Report concise findings with paths, changes, checks and any blockers.',
        'Working directory: ' + ctx.cwd, instructions,
      ].join('\n\n');

      // Model requests can overlap. Keep permission dialogs and sandbox refreshes in order.
      let queue = Promise.resolve();
      const run = async (task: string, index: number) => {
        const messages: Message[] = [
          { role: 'system', content: prompt, toolsAdded: tools, timestamp: Date.now() },
          { role: 'user', content: task, timestamp: Date.now() },
        ];
        let remaining = maxCalls;
        for (let turn = 1; turn <= maxTurns; turn++) {
          signal?.throwIfAborted();
          requireSandbox();
          onUpdate?.({ content: [text(`Task ${index + 1} of ${tasks.length}, turn ${turn}`)], details: {} });
          const reply = await ctx.modelRegistry.streamSimple(model, { messages }, {
            ...options, signal, reasoning: ctx.thinkingLevel === 'off' ? undefined : ctx.thinkingLevel,
            maxTokens: Math.min(4096, model.maxTokens),
          }).result();
          pi.appendUsage({ kind: 'subagent', provider: reply.provider, model: reply.model, usage: reply.usage });
          signal?.throwIfAborted();
          if (reply.stopReason !== 'stop' && reply.stopReason !== 'toolUse') return { error: 'Model stopped (' + reply.stopReason + ').' };
          const calls = reply.content.filter(c => c.type === 'toolCall');
          if (!calls.length) {
            const answer = reply.content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
            if (!answer || reply.stopReason !== 'stop') return { error: 'No final report.' };
            return { answer: answer.length > 8000 ? answer.slice(0, 8000) + '\n[Report truncated]' : answer };
          }
          if (turn === maxTurns || calls.length > remaining) break;
          remaining -= calls.length;
          const results: Message[] = [];
          if (calls.some(call => call.argumentsError || !tools.some(t => t.name === call.name))) return { error: 'Invalid or unavailable tool call.' };
          for (const call of calls) {
            const next = queue.then(() => {
              signal?.throwIfAborted();
              return subagentHistory.run(messages, () => ctx.executeTool(call.name, call.arguments, { signal }));
            });
            queue = next.then(() => {}, () => {});
            const { result, isError } = await next;
            const usage = workerContext(messages, [reply, ...results], model.contextWindow);
            const content = trimmedOutput(result.content, usage, ctx.ui, isError) ?? result.content;
            results.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content, isError, timestamp: Date.now() });
          }
          // No read or refusal in this batch was visible when the model issued its writes.
          messages.push(reply, ...results);
        }
        return { error: 'Subagent reached its turn or tool limit.' };
      };
      const reports = await Promise.allSettled(tasks.map(run));
      signal?.throwIfAborted();
      const isError = reports.every(result => result.status === 'rejected' || result.value.error);
      const content = reports.map((result, index) => {
        const report = result.status === 'fulfilled' ? result.value : { error: 'Subagent request failed.' };
        const caution = mode === 'work' ? ' Check for partial changes before retrying.' : '';
        return text(`Task ${index + 1}: ${report.answer ?? 'Failed. ' + report.error + caution}`);
      });
      return { content, details: {}, isError };
    },
  });
}
