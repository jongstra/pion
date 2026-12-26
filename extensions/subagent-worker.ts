// One task's conversation. The batch supplies the authorized model and tool
// calls, and shares no messages between workers.
import { isContextOverflow, type AssistantMessage, type Message, type Tool, type ToolCall } from '@earendil-works/pi-ai';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { visible } from '../lib/display.mjs';
import { estimateContextTokens } from '../lib/pi-tools.mjs';
import { budgetedExcerpt, outputBudget, readBudget } from '../lib/read-guard.mjs';
import { isOutOfMemory } from '../lib/subagent.mjs';
import { MAX_DOUBLED_TURNS, assistantText, isDoubledName, looksLikeAttemptedToolCall, repairMessage, withRetryNote } from '../lib/tool-call-repair.mjs';

// These stop a worker that is stuck. Its context window limits normal work.
export const maxTurns = 50, maxCalls = 200;
const maxInvalidTurns = 3;
// Tokens a worker keeps free for its report. With less than minRoom on top,
// another tool result would not fit, so it reports instead.
const reportTokens = 6000, minRoom = 1000;
const text = (text: string) => ({ type: 'text' as const, text });

/** A worker that stopped at a limit still reports, but its task may be unfinished. */
export type Report = { answer?: string, error?: string, stopped?: string, skipped?: boolean };

/** The server's own words help the parent decide what to do next. */
function modelError({ stopReason, errorMessage }: { stopReason: string, errorMessage?: string }) {
  const detail = visible((errorMessage ?? '').replace(/\s+/g, ' ').trim()).slice(0, 300);
  return `Model stopped (${stopReason})${detail && ': ' + detail}.`;
}

type Batch = {
  prompt: string, tools: Tool[], toolNames: string[], registered: string[],
  contextWindow: number, reportChars: number, ui: ExtensionToolContext['ui'],
  ask: (messages: Message[]) => Promise<AssistantMessage>,
  execute: (history: Message[], call: ToolCall) => ReturnType<ExtensionToolContext['executeTool']>,
};

// Keep one budget across all calls in this reply. The overwrite guard must
// see only completed turns, even for a write following a read in this reply.
async function executeCalls(batch: Batch, messages: Message[], reply: AssistantMessage, calls: ToolCall[], problems: (string | undefined)[]) {
  const { tokens } = estimateContextTokens([...messages, reply]);
  const budget = outputBudget({ tokens, contextWindow: batch.contextWindow }, batch.ui, calls.length, reportTokens);
  const results: Message[] = [];
  for (const [i, call] of calls.entries()) {
    const problem = problems[i];
    const { result, isError } = problem
      ? { result: { content: [text(problem)], details: undefined }, isError: true }
      : await batch.execute(messages, call);
    const content = budget(result.content, isError, call.name, result.details) ?? result.content;
    results.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content, isError, timestamp: Date.now() });
  }
  messages.push(reply, ...results);
}

function omitLatestResults(messages: Message[]) {
  for (let i = messages.length - 1; i > 0; i--) {
    const message = messages[i];
    if (message.role !== 'toolResult') break;
    messages[i] = { ...message, content: [text(budgetedExcerpt('', 0, message.isError))] };
  }
}

export async function runWorker(batch: Batch, task: string, update: (turn: number) => void): Promise<Report> {
  const { prompt, tools, contextWindow, reportChars, toolNames, registered } = batch;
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

  const finish = (answer: string): Report => ({
    answer: answer.length > reportChars ? answer.slice(0, reportChars) + '\n[Report truncated]' : answer, stopped,
  });

  // A report ends the task. Otherwise keep going with the updated messages,
  // either to do more work or to make the one last request for a report.
  async function accept(reply: AssistantMessage): Promise<Report | undefined> {
    const noMemory = isOutOfMemory(reply);
    if (noMemory || isContextOverflow(reply)) {
      // Retry once without the newest results, even if the report itself overflowed.
      if (omitted) return { error: modelError(reply) };
      omitted = true;
      stopped = undefined;
      omitLatestResults(messages);
      return wrapUp(noMemory ? "the limit of the server's memory" : 'the end of your context window', modelError(reply));
    }
    if (reply.stopReason === 'length') {
      const partial = stopped && assistantText(reply).trim();
      if (partial) return finish(partial);
      return wrapUp('your reply or context limit', 'Worker reached its reply or context limit. Split the task into smaller parts.');
    }
    if (reply.stopReason !== 'stop' && reply.stopReason !== 'toolUse') return { error: modelError(reply) };

    const calls = reply.content.filter(c => c.type === 'toolCall'), answer = assistantText(reply).trim();
    if (!calls.length && looksLikeAttemptedToolCall(answer, toolNames)) {
      if (repaired || stopped) return wrapUp('the limit for malformed tool calls', 'Worker returned a tool call as plain text.');
      repaired = true;
      doubled = 0;
      messages.push(reply, { role: 'user', content: repairMessage(), timestamp: Date.now() });
      return;
    }
    if (!calls.length || stopped) return answer ? finish(answer) : wrapUp('an empty reply', 'No final report.');
    if (calls.length > remaining) return wrapUp('your tool call limit', 'Worker reached its tool call limit.');
    if (calls.every(call => isDoubledName(call.name, toolNames, registered))) {
      // Retry without the failed reply, which some models would copy. Nothing ran.
      if (++doubled < MAX_DOUBLED_TURNS) return;
      return wrapUp('the limit for invalid tool names', 'Worker kept using invalid doubled tool names.');
    }

    doubled = 0;
    const problems = calls.map(call => !toolNames.includes(call.name) ? `Tool ${call.name} is not available. Use one of: ${toolNames.join(', ')}.`
      : call.argumentsError && `Invalid arguments for tool ${call.name}: ${call.argumentsError}`);
    invalid = problems.every(Boolean) ? invalid + 1 : 0;
    if (invalid >= maxInvalidTurns) return wrapUp('the limit for invalid tool calls', 'Worker kept making invalid tool calls.');
    if (!invalid) {
      ran = true;
      repaired = false;
    }
    remaining -= calls.length;
    await executeCalls(batch, messages, reply, calls, problems);
  }

  for (let turn = 1; turn <= maxTurns; turn++) {
    update(turn);
    if (!stopped && ran) {
      if (turn === maxTurns) wrapUp('your request limit', '');
      else if (!remaining) wrapUp('your tool call limit', '');
      else if (readBudget(estimateContextTokens(messages).tokens, contextWindow, reportTokens) < minRoom) wrapUp('the end of your context window', '');
    }
    const reply = await batch.ask(doubled ? [withRetryNote(system), ...messages.slice(1)] : messages);
    const report = await accept(reply);
    if (report) return report;
  }
  return { error: 'Worker reached its request limit without a report.' };
}
