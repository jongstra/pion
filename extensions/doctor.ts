import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { diagnostics, formatDiagnostics } from '../lib/doctor.mjs';
import { selectedModel } from '../lib/provider-models.mjs';
export default function (pi: ExtensionAPI) {
  pi.registerCommand('doctor', {
    description: 'Check sandbox, models and permissions: /doctor [--json]',
    handler: async (args, ctx) => {
      if (args.trim() && args.trim() !== '--json') { ctx.ui.notify('Usage: /doctor [--json]', 'error'); return; }
      const model = selectedModel(ctx.model);
      const tokens = (label: string, n: unknown) => typeof n === 'number' && n > 0 ? ` · ${label} ${n.toLocaleString('en-US')} tokens` : '';
      const activeModel = model
        ? `${model.provider}/${model.id}${tokens('context', model.contextWindow)}${tokens('longest reply', model.maxTokens)}`
        : 'none selected: check endpoint results below, then use /model';
      const report = { ...await diagnostics(ctx.cwd), activeModel, loadedTools: pi.getActiveTools() };
      ctx.ui.notify(args.trim() ? JSON.stringify(report, null, 2) : formatDiagnostics(report), 'info');
    },
  });
}
