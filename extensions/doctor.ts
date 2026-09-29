import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { diagnostics, formatDiagnostics } from '../lib/doctor.mjs';
export default function (pi: ExtensionAPI) {
  pi.registerCommand('doctor', {
    description: 'Check sandbox, models and permissions: /doctor [--json]',
    handler: async (args, ctx) => {
      if (args.trim() && args.trim() !== '--json') { ctx.ui.notify('Usage: /doctor [--json]', 'error'); return; }
      const report = { ...await diagnostics(ctx.cwd), activeModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : 'none selected — check endpoint results below, then use /model', loadedTools: pi.getActiveTools() };
      ctx.ui.notify(args.trim() ? JSON.stringify(report, null, 2) : formatDiagnostics(report), 'info');
    },
  });
}
