import { createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { startSandbox, stopSandbox, requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';
import { runSandboxed } from '../lib/sandbox-exec.mjs';
import { effectivePolicy, saveGrant, revokeGrant } from '../lib/policy.mjs';
import { resolveToolPath } from '../lib/paths.mjs';
import { matchesDeniedPath, EXCLUDED_TOOLS } from '../lib/guard.mjs';
import { domainMatches } from '../lib/web.mjs';
import { buildRuntimeConfig, matchesPattern, extractDomainsFromCommand } from '../lib/sandbox-policy.mjs';
import { promptPermission, formatPermissions } from '../lib/permissions.mjs';

export default function (pi: ExtensionAPI) {
  const allowances: import('../lib/sandbox-policy.mjs').SessionAllowances = { domains: [], readPaths: [], writePaths: [] };
  const refresh = async (ctx: ExtensionContext) => {
    try { await startSandbox(buildRuntimeConfig(effectivePolicy(ctx.cwd), allowances, ctx.cwd)); }
    catch (error) { sandboxState.ready = false; sandboxState.failure = String(error); throw error; }
  };
  const bash = createBashToolDefinition(process.cwd(), { operations: { exec: runSandboxed }, shellPath: '/bin/bash' });
  pi.registerTool({ ...bash, execute(...args) { requireSandbox(); return bash.execute(...args); } });
  pi.on('session_start', async (_event, ctx) => {
    await refresh(ctx);
    ctx.ui.setStatus('sandbox', 'sandbox on');
  });
  pi.on('session_shutdown', stopSandbox);
  pi.on('user_bash', async () => sandboxState.ready
    ? { operations: { exec: runSandboxed } }
    : { result: { output: 'Pion: sandbox unavailable.', exitCode: 1, cancelled: false, truncated: false } });

  async function grant(kind: 'domain' | 'read' | 'write', target: string, ctx: ExtensionContext) {
    const config = effectivePolicy(ctx.cwd);
    if (kind === 'domain' && config.mode === 'closed') {
      ctx.ui.notify('Closed mode allows only organization domains. Use /mode restricted to request an exception.', 'warning');
      return false;
    }
    const denied = kind === 'domain'
      ? config.network.deniedDomains.some(p => domainMatches(target, p))
      : matchesDeniedPath(target, ctx.cwd, kind === 'read' ? config.filesystem.denyRead : config.filesystem.denyWrite);
    if (denied) return false;
    const choice = await promptPermission(pi, ctx, kind, target);
    if (choice.action === 'abort') return false;
    // A broad human grant never removes a deny; the runtime checks denies first.
    const value = kind === 'domain' ? choice.value.toLowerCase() : resolveToolPath(choice.value, ctx.cwd);
    if (kind === 'domain' && value === '*' && config.mode !== 'open') {
      ctx.ui.notify('Use /mode open to allow all domains.', 'warning');
      return false;
    }
    if (choice.action !== 'session') saveGrant(ctx.cwd, choice.action, kind, value);
    const entries = kind === 'domain' ? allowances.domains : kind === 'read' ? allowances.readPaths : allowances.writePaths;
    if (choice.action === 'session' && !entries.includes(value)) entries.push(value);
    await refresh(ctx);
    return true;
  }

  pi.on('tool_call', async (event, ctx) => {
    try {
      requireSandbox();
      if (EXCLUDED_TOOLS.includes(event.toolName)) throw new Error('Tool excluded by Pion policy');
      const config = effectivePolicy(ctx.cwd);
      if (event.toolName === 'bash') {
        for (const domain of extractDomainsFromCommand(String(event.input.command))) {
          if (config.network.deniedDomains.some(p => domainMatches(domain, p))) throw new Error('Domain denied by policy');
          const allowed = [...config.network.allowedDomains, ...(config.mode === 'closed' ? [] : allowances.domains)];
          if (!allowed.some(p => domainMatches(domain, p)) && !await grant('domain', domain, ctx)) {
            throw new Error('Network access was not granted');
          }
        }
      }
      if (['read', 'write', 'edit', 'grep', 'find', 'ls'].includes(event.toolName)) {
        const input = event.input as { path?: unknown };
        const path = resolveToolPath(typeof input.path === 'string' ? input.path : '.', ctx.cwd);
        const writing = event.toolName === 'write' || event.toolName === 'edit';
        const denies = writing ? config.filesystem.denyWrite : config.filesystem.denyRead;
        if (matchesDeniedPath(path, ctx.cwd, denies)) throw new Error('File access denied by policy');
        const allowed = writing ? [...config.filesystem.allowWrite, ...allowances.writePaths]
          : [...config.filesystem.allowRead, ...config.filesystem.allowWrite, ...allowances.readPaths, ...allowances.writePaths];
        if (!matchesPattern(path, allowed, ctx.cwd) && !await grant(writing ? 'write' : 'read', path, ctx)) throw new Error('File access was not granted');
      }
    } catch (error) { return { block: true, reason: `Pion: ${String(error)}` }; }
  });
  pi.registerCommand('sandbox', { description: 'Show effective sandbox policy', handler: async (_args, ctx) => {
    ctx.ui.notify(formatPermissions(ctx.cwd, allowances), 'info');
  } });
  pi.registerCommand('sandbox-revoke', { description: 'Remove a session, project or global exception', handler: async (args, ctx) => {
    const [scope, kind, ...parts] = args.trim().split(/\s+/);
    if (!['session', 'project', 'global'].includes(scope) || !['domain', 'read', 'write'].includes(kind) || !parts.length) {
      ctx.ui.notify('Usage: /sandbox-revoke <session|project|global> <domain|read|write> <rule>', 'error'); return;
    }
    const value = kind === 'domain' ? parts.join(' ').toLowerCase() : resolveToolPath(parts.join(' '), ctx.cwd);
    if (scope === 'session') {
      const key = kind === 'domain' ? 'domains' : kind === 'read' ? 'readPaths' : 'writePaths';
      allowances[key] = allowances[key].filter(entry => entry !== value);
    } else revokeGrant(ctx.cwd, scope as 'project' | 'global', kind as 'domain' | 'read' | 'write', parts.join(' '));
    await refresh(ctx);
    ctx.ui.notify('Exception removed. Base policy and other scopes still apply; use /sandbox to inspect. Restart other sessions to apply this change.', 'info');
  } });
  pi.registerCommand('sandbox-enable', { description: 'Retry sandbox initialization', handler: async (_args, ctx) => {
    await refresh(ctx); ctx.ui.notify('Sandbox ready', 'info');
  } });
  pi.registerCommand('sandbox-allow', { description: 'Grant domain, read or write access', handler: async (args, ctx) => {
    const [kind, ...parts] = args.trim().split(/\s+/);
    if (!['domain', 'read', 'write'].includes(kind) || !parts.length) {
      ctx.ui.notify('Usage: /sandbox-allow <domain|read|write> <target>', 'error'); return;
    }
    const target = kind === 'domain' ? parts.join(' ').toLowerCase() : resolveToolPath(parts.join(' '), ctx.cwd);
    const ok = await grant(kind as 'domain' | 'read' | 'write', target, ctx);
    ctx.ui.notify(ok ? 'Access granted' : 'Access denied or cancelled', ok ? 'info' : 'warning');
  } });
}
