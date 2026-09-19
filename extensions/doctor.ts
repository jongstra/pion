import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { diagnostics } from '../lib/doctor.mjs';
export default function (pi: ExtensionAPI) {
  pi.registerCommand('doctor', {
    description: 'Show Pion versions, sandbox readiness, active model and effective grants',
    handler: async (_args, ctx) => {
      const report = diagnostics(ctx.cwd);
      ctx.ui.notify(JSON.stringify({ ...report, activeModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : 'none available — repair endpoint/authentication and restart', loadedTools: pi.getActiveTools() }, null, 2), 'info');
    },
  });
}
