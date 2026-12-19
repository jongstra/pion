import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { outputBudget } from '../lib/read-guard.mjs';

export default function (pi: ExtensionAPI) {
  let budget: ReturnType<typeof outputBudget> | undefined;
  pi.on('turn_start', () => { budget = undefined; });
  // pi emits results in call order here, after the sandbox has inspected the
  // full diagnostics and before saving the message. Nested tools only emit
  // tool_result, so workers charge their own budgets.
  pi.on('message_end', ({ message }, ctx) => {
    if (message.role !== 'toolResult') return;
    budget ??= outputBudget(ctx.getContextUsage(), ctx.ui);
    const content = budget(message.content, message.isError);
    if (content) return { message: { ...message, content } };
  });
}
