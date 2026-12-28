import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { diagnostics, formatDiagnostics } from '../lib/doctor.mjs';
import { InvalidPolicyError } from '../lib/settings.mjs';
import { visible } from '../lib/display.mjs';
export default function (pi: ExtensionAPI) {
  pi.registerCommand('doctor', {
    description: 'Check sandbox, models and permissions: /doctor [--json]',
    handler: async (args, ctx) => {
      if (args.trim() && args.trim() !== '--json') { ctx.ui.notify('Usage: /doctor [--json]', 'error'); return; }
      const { sandboxState } = await import('../lib/sandbox-state.mjs');
      try { await sandboxState.checkNetwork?.(); } catch { /* Include the failure in the report. */ }
      try {
        const report = { ...await diagnostics(ctx.cwd, ctx), gitStatus: sandboxState.gitStatus?.(ctx), loadedTools: pi.getActiveTools() };
        report.webTools = report.webTools.filter(name => report.loadedTools.includes(name));
        ctx.ui.notify(args.trim() ? JSON.stringify(report, null, 2) : formatDiagnostics(report), 'info');
      } catch (error) {
        // A broken policy precludes a trustworthy permissions report.
        if (!(error instanceof InvalidPolicyError)) throw error;
        const sandbox = `unavailable: ${error.message}`;
        ctx.ui.notify(args.trim() ? JSON.stringify({ sandbox }) : visible(error.message), 'error');
      }
    },
  });
}
