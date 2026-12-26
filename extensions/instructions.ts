import { getReadmePath, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { instructionsReminder, instructionsUpdate, takesLaterPrompt } from '../lib/project-instructions.mjs';

// AGENTS.md and CLAUDE.md that changed since the conversation began: the
// prompt keeps the instructions it has, and the agent is told of the new ones
// in a message (instructionsUpdate). pi would write them into the prompt, the
// beginning of every request, and a model server that keeps what it has read
// would read the whole conversation again. This is the one place in Pion that
// names pi's prompt options, and it only hands them on.
export default function (pi: ExtensionAPI) {
  /** What the last run found, while the prompt holds other instructions than pi loaded. */
  let apart: ReturnType<typeof instructionsUpdate>['apart'];
  pi.on('before_agent_start', (event, ctx) => {
    const { message, notice, apart: found } = instructionsUpdate(ctx.sessionManager.buildSessionProjection().messages,
      event.systemPromptOptions, () => event.systemPrompt, takesLaterPrompt(ctx.model), getReadmePath());
    apart = found;
    if (!message) return;
    if (notice) ctx.ui.notify(notice, 'info');
    return { message };
  });
  // A compaction may sum up the message in the middle of the agent's work.
  // Without a turn of its own, as for the added folders (sandbox.ts).
  pi.on('session_compact', (_event, ctx) => {
    const message = apart && instructionsReminder(ctx.sessionManager.buildSessionProjection().messages, apart);
    if (message) pi.sendMessage(message, { triggerTurn: false });
  });
}
