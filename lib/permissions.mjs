import { join } from 'node:path';
import { agentDirectory } from './paths.mjs';
import { domainMatches } from './web.mjs';
import { matchesPattern } from './sandbox-policy.mjs';

/** Native Pi dialogs keep permission UI small. Cancellation and timeout deny access.
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 * @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx
 * @param {'domain'|'read'|'write'} kind @param {string} target
 * @returns {Promise<{action: 'abort'|'session'|'project'|'global', value: string}>} */
export async function promptPermission(pi, ctx, kind, target) {
  const abort = { action: /** @type {const} */ ('abort'), value: target };
  if (!ctx.hasUI) return abort;
  pi.events.emit('request-attention', { message: 'Sandbox permission required' });
  const opts = { signal: AbortSignal.timeout(600_000) };
  let value = target;
  for (;;) {
    const choice = await ctx.ui.select(`Allow ${kind}: ${value}`, [
      'Abort', 'Allow for this session', 'Allow for this project', 'Allow for all projects', 'Edit rule',
    ], opts);
    if (opts.signal.aborted || !choice || choice === 'Abort') return abort;
    if (choice === 'Edit rule') {
      const edited = (await ctx.ui.input('Permission rule', value, opts))?.trim();
      if (!edited || opts.signal.aborted) return abort;
      try {
        const matches = kind === 'domain' ? domainMatches(target, edited.toLowerCase())
          : matchesPattern(target, [edited], ctx.cwd);
        if (!matches) throw new Error('Rule must match the blocked target.');
        value = edited;
      } catch { ctx.ui.notify('Rule must match the blocked target and name a valid path or domain.', 'error'); }
      continue;
    }
    const action = choice === 'Allow for this session' ? 'session'
      : choice === 'Allow for this project' ? 'project' : choice === 'Allow for all projects' ? 'global' : 'abort';
    if (action === 'abort') return abort;
    if (action !== 'session') {
      const file = join(action === 'global' ? agentDirectory() : join(ctx.cwd, '.pi'), 'sandbox.json');
      if (!await ctx.ui.confirm('Save permission?', `Allow ${kind}: ${value}\nSave to ${file}`, opts) || opts.signal.aborted) return abort;
    }
    return { action, value };
  }
}
