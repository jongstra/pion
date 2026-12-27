// Modified by Pion from little-coder's read guard (Apache-2.0, see NOTICE).
// Charge results at message_end in call order, sharing a budget per turn.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { outputBudget } from '../lib/read-guard.mjs';
import { imageOmitted, toolDetails } from './tool-status.ts';

export default function (pi: ExtensionAPI) {
  let budget: ReturnType<typeof outputBudget> | undefined;
  let calls = 0;
  pi.on('turn_start', () => { budget = undefined; calls = 0; });
  // pi emits results in call order here, after the sandbox has inspected the
  // full diagnostics and before saving the message. Nested tools only emit
  // tool_result, so workers charge their own budgets.
  pi.on('message_end', ({ message }, ctx) => {
    if (message.role === 'assistant') calls = message.content.filter(c => c.type === 'toolCall').length;
    if (message.role !== 'toolResult') return;
    budget ??= outputBudget(ctx.getContextUsage(), ctx.ui, calls);
    const content = budget(message.content, message.isError, message.toolName, message.details);
    if (content && message.toolName === 'read' && message.content.some(c => c.type === 'image')) {
      imageOmitted(message.content);
      const original = typeof message.details === 'object' ? message.details : undefined;
      const details = { ...original, ...toolDetails({ imageOmitted: true }) };
      return { message: { ...message, content, details } };
    }
    if (content) return { message: { ...message, content } };
  });
}
