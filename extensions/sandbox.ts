import { createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { startSandbox, stopSandbox, requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';
import { runSandboxed } from '../lib/sandbox-exec.mjs';
import { effectivePolicy, saveGrant, revokeGrant } from '../lib/policy.mjs';
import { resolveToolPath } from '../lib/paths.mjs';
import { matchesDeniedPath, EXCLUDED_TOOLS } from '../lib/guard.mjs';
import { domainMatches } from '../lib/web.mjs';
import { buildRuntimeConfig, matchesPattern, extractDomainsFromCommand } from '../lib/sandbox-policy.mjs';
import { promptPermission, formatPermissions, policyDenial, permissionScopes, LOCAL_ADDRESS_REASON, BLOCKED_ADDRESS } from '../lib/permissions.mjs';
import { addressClass, ipLiteral, shellHostVerdict } from '../lib/address.mjs';

export default function (pi: ExtensionAPI) {
  const allowances = sandboxState.allowances;
  const refresh = async (ctx: ExtensionContext) => {
    ctx.ui.setStatus('sandbox', 'sandbox checking');
    try {
      const runtime = buildRuntimeConfig(effectivePolicy(ctx.cwd), allowances, ctx.cwd,
        { onNotice: (message: string) => ctx.ui.notify(message, 'warning') });
      await startSandbox(runtime, ctx.cwd);
      ctx.ui.setStatus('sandbox', 'sandbox on');
    } catch (error) {
      sandboxState.ready = false;
      sandboxState.failure = error instanceof Error ? error.message : String(error);
      ctx.ui.setStatus('sandbox', 'sandbox unavailable — /doctor');
      throw error;
    }
  };
  const bash = createBashToolDefinition(process.cwd(), { operations: { exec: runSandboxed }, shellPath: '/bin/bash' });
  pi.registerTool({ ...bash, execute(...args) { requireSandbox(); return bash.execute(...args); } });
  pi.on('session_start', async (_event, ctx) => {
    await refresh(ctx);
  });
  pi.on('session_shutdown', stopSandbox);
  pi.on('user_bash', async () => sandboxState.ready
    ? { operations: { exec: runSandboxed } }
    : { result: { output: `Pion: sandbox unavailable. ${sandboxState.failure}`, exitCode: 1, cancelled: false, truncated: false } });

  // A failure returns an actionable reason; a successful grant reports its scope.
  async function grant(kind: 'domain' | 'read' | 'write', target: string, ctx: ExtensionContext, reason?: string) {
    const config = effectivePolicy(ctx.cwd);
    const denied = kind === 'domain'
      ? config.network.deniedDomains.some(p => domainMatches(target, p))
      : matchesDeniedPath(target, ctx.cwd, kind === 'read' ? config.filesystem.denyRead : config.filesystem.denyWrite);
    if (denied) return policyDenial(kind, target);
    const literal = kind === 'domain' ? ipLiteral(target) : undefined;
    if (literal && addressClass(literal) === 'blocked') return `${target} ${BLOCKED_ADDRESS}`;
    if (kind === 'domain' && config.mode === 'closed') {
      return `Network access to "${target}" is blocked by closed mode, which allows only organization domains. Domain exceptions are suspended. Use /mode restricted before requesting an exception.`;
    }
    if (kind === 'domain' && target === '*' && config.mode !== 'open') return 'Allowing all domains requires /mode open and its confirmation.';
    if (!ctx.hasUI) return `Permission required for ${kind} "${target}", but no interactive UI is available. Run Pion interactively to review /sandbox-allow ${kind} ${target}, then retry.`;
    const choice = await promptPermission(pi, ctx, kind, target, reason);
    if (choice.action === 'abort') return `Permission for ${kind} "${target}" was not approved (declined, cancelled or timed out). No exception was added.`;
    // A broad human grant never removes a deny; the runtime checks denies first.
    const value = kind === 'domain' ? choice.value.toLowerCase() : resolveToolPath(choice.value, ctx.cwd);
    if (kind === 'domain' && value === '*' && config.mode !== 'open') {
      return 'Allowing all domains requires /mode open and its confirmation. No exception was added.';
    }
    if (choice.action !== 'session') saveGrant(ctx.cwd, choice.action, kind, value);
    const entries = kind === 'domain' ? allowances.domains : kind === 'read' ? allowances.readPaths : allowances.writePaths;
    if (choice.action === 'session' && !entries.includes(value)) entries.push(value);
    await refresh(ctx);
    ctx.ui.notify(`Allowed ${kind}: ${value}\nApplies to ${permissionScopes[choice.action]}. Explicit denials still apply.`, 'info');
  }

  // Web tools run in their own extension; they ask for a local host through here.
  sandboxState.grantDomain = (host, ctx, reason) => grant('domain', host, ctx, reason);

  pi.on('tool_call', async (event, ctx) => {
    try {
      requireSandbox();
      if (EXCLUDED_TOOLS.includes(event.toolName)) throw new Error(`Tool "${event.toolName}" is disabled by Pion policy. Permission exceptions cannot enable it.`);
      const config = effectivePolicy(ctx.cwd);
      if (event.toolName === 'bash') {
        for (const domain of extractDomainsFromCommand(String(event.input.command))) {
          if (config.network.deniedDomains.some(p => domainMatches(domain, p))) throw new Error(policyDenial('domain', domain));
          const allowed = [...config.network.allowedDomains, ...(config.mode === 'closed' ? [] : allowances.domains)];
          if (!allowed.some(p => domainMatches(domain, p))) {
            const failure = await grant('domain', domain, ctx);
            if (failure) throw new Error(failure);
          } else if (allowed.includes('*')) {
            // Open mode's wildcard covers public hosts only.
            const verdict = await shellHostVerdict(domain, allowed.some(p => p !== '*' && domainMatches(domain, p)));
            if (verdict === 'blocked') throw new Error(`${domain} ${BLOCKED_ADDRESS}`);
            if (verdict === 'ask') {
              const failure = await grant('domain', domain, ctx, LOCAL_ADDRESS_REASON);
              if (failure) throw new Error(failure);
            }
          }
        }
      }
      if (['read', 'write', 'edit', 'grep', 'find', 'ls'].includes(event.toolName)) {
        const input = event.input as { path?: unknown };
        const path = resolveToolPath(typeof input.path === 'string' ? input.path : '.', ctx.cwd);
        const writing = event.toolName === 'write' || event.toolName === 'edit';
        const denies = writing ? config.filesystem.denyWrite : config.filesystem.denyRead;
        if (matchesDeniedPath(path, ctx.cwd, denies)) throw new Error(policyDenial(writing ? 'write' : 'read', path));
        const allowed = writing ? [...config.filesystem.allowWrite, ...allowances.writePaths]
          : [...config.filesystem.allowRead, ...config.filesystem.allowWrite, ...allowances.readPaths, ...allowances.writePaths];
        if (!matchesPattern(path, allowed, ctx.cwd)) {
          const failure = await grant(writing ? 'write' : 'read', path, ctx);
          if (failure) throw new Error(failure);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { block: true, reason: message.startsWith('Pion:') ? message : `Pion: ${message}` };
    }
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
    await refresh(ctx); ctx.ui.notify('Sandbox ready — wrapped startup command passed.', 'info');
  } });
  pi.registerCommand('sandbox-allow', { description: 'Grant domain, read or write access', handler: async (args, ctx) => {
    const [kind, ...parts] = args.trim().split(/\s+/);
    if (!['domain', 'read', 'write'].includes(kind) || !parts.length) {
      ctx.ui.notify('Usage: /sandbox-allow <domain|read|write> <target>', 'error'); return;
    }
    const target = kind === 'domain' ? parts.join(' ').toLowerCase() : resolveToolPath(parts.join(' '), ctx.cwd);
    const failure = await grant(kind as 'domain' | 'read' | 'write', target, ctx, 'Review an additional permission rule. Existing grants remain.');
    if (failure) ctx.ui.notify(failure, 'warning');
  } });
}
