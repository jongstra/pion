import { createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { startSandbox, stopSandbox, requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';
import { runSandboxed } from '../lib/sandbox-exec.mjs';
import { effectivePolicy, saveGrant, revokeGrant, setLocalPorts } from '../lib/policy.mjs';
import { onDisk, resolveToolPath } from '../lib/paths.mjs';
import { matchesDeniedPath, canonicalKey, EXCLUDED_TOOLS } from '../lib/guard.mjs';
import { domainMatches } from '../lib/web.mjs';
import { buildRuntimeConfig, extractDomainsFromCommand, homeContentRules, insideRoots, localPortsAllowed, writeRoots } from '../lib/sandbox-policy.mjs';
import { blockedHomeReads, pathsInCommand, protectedTarget } from '../lib/home-content.mjs';
import { promptPermission, promptLocalPorts, formatPermissions, policyDenial, permissionScopes, LOCAL_ADDRESS_REASON, BLOCKED_ADDRESS, CACHE_FOLDER_REASON, RUNNING_COMMAND_REASON, HOME_CONTENT_REASON, HOME_CONTENT_OUTPUT_REASON } from '../lib/permissions.mjs';
import { addressClass, ipLiteral, isLoopbackHost, loopbackNeeds, shellHostVerdict } from '../lib/address.mjs';
import { cannotBeShown, isHostSyntax, visible } from '../lib/display.mjs';
import { writeDenies } from '../lib/authorize.mjs';
import { blockedCacheWrite, prepareCacheFolder } from '../lib/cache-offer.mjs';
import { audit } from '../lib/audit.mjs';
import { homedir } from 'node:os';
import { statSync } from 'node:fs';

const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

export default function (pi: ExtensionAPI) {
  const allowances = sandboxState.allowances;
  const refresh = async (ctx: ExtensionContext) => {
    ctx.ui.setStatus('sandbox', 'sandbox checking');
    try {
      // Before the rules are built: what appears in between is seen next time.
      const config = effectivePolicy(ctx.cwd);
      closedHome = homeContentRules(config, allowances, ctx.cwd).rules.join('\0');
      const runtime = buildRuntimeConfig(config, allowances, ctx.cwd,
        { onNotice: (message: string) => ctx.ui.notify(visible(message), 'warning') });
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
  // Cache folders and hosts the user declined: asked once per session, not per command.
  const refusedCaches = new Set<string>();
  let closedHome = '';
  const refusedReads = new Set<string>();
  const refusedHosts = new Set<string>();
  // The session a running command belongs to: where a question about it goes.
  let live: ExtensionContext | undefined;
  pi.on('session_start', async (_event, ctx) => {
    live = ctx;
    refusedCaches.clear();
    refusedReads.clear();
    refusedHosts.clear();
    await refresh(ctx);
  });
  pi.on('session_shutdown', stopSandbox);
  pi.on('user_bash', async (_event, ctx) => {
    live = ctx;
    return sandboxState.ready
      ? { operations: { exec: runSandboxed } }
      : { result: { output: `Pion: sandbox unavailable. ${sandboxState.failure}`, exitCode: 1, cancelled: false, truncated: false } };
  });

  // A failure returns an actionable reason; a successful grant reports its scope.
  async function grant(kind: 'domain' | 'read' | 'write', target: string, ctx: ExtensionContext, reason?: string) {
    // What a question cannot show is not asked: the user would not see what they allow.
    if (kind === 'domain' ? !isHostSyntax(target) : cannotBeShown(target)) {
      return kind === 'domain' ? 'This host name is not valid; only plain host names and addresses can be allowed.'
        : 'This path holds control or text-direction characters, so it cannot be put to the user. Rename it, or work with it inside the project.';
    }
    const config = effectivePolicy(ctx.cwd);
    const denied = kind === 'domain'
      ? config.network.deniedDomains.some(p => domainMatches(target, p))
      : matchesDeniedPath(target, ctx.cwd, kind === 'read' ? config.filesystem.denyRead : writeDenies(config.filesystem));
    if (denied) return policyDenial(kind, target);
    const literal = kind === 'domain' ? ipLiteral(target) : undefined;
    if (literal && addressClass(literal) === 'blocked') return `${target} ${BLOCKED_ADDRESS}`;
    if (kind === 'domain' && config.mode === 'closed') {
      return `Network access to "${target}" is blocked by closed mode, which allows only organization domains. Domain exceptions are suspended. Use /mode restricted before requesting an exception.`;
    }
    if (kind === 'domain' && target === '*' && config.mode !== 'open') return 'Allowing all domains requires /mode open and its confirmation.';
    if (!ctx.hasUI) return `Permission required for ${kind} "${target}", but no interactive UI is available. Run Pion interactively to review /sandbox-allow ${kind} ${target}, then retry.`;
    const choice = await promptPermission(pi, ctx, kind, target, reason);
    if (choice.action === 'abort') audit(ctx.cwd, 'declined', { kind, target });
    if (choice.action === 'abort') return `Permission for ${kind} "${target}" was not approved (declined, cancelled or timed out). No exception was added.`;
    // A broad human grant never removes a deny; the runtime checks denies first.
    const value = kind === 'domain' ? choice.value.toLowerCase() : resolveToolPath(choice.value, ctx.cwd);
    if (kind === 'domain' && value === '*' && config.mode !== 'open') {
      return 'Allowing all domains requires /mode open and its confirmation. No exception was added.';
    }
    if (choice.action !== 'session') saveGrant(ctx.cwd, choice.action, kind, value);
    const entries = kind === 'domain' ? allowances.domains : kind === 'read' ? allowances.readPaths : allowances.writePaths;
    if (choice.action === 'session' && !entries.includes(value)) entries.push(value);
    audit(ctx.cwd, 'grant', { kind, target: value, scope: choice.action });
    await refresh(ctx);
    ctx.ui.notify(`Allowed ${kind}: ${visible(value)}\nApplies to ${permissionScopes[choice.action]}. Explicit denials still apply.`, 'info');
  }

  // Local ports are one yes-or-no for the whole machine, not a rule per host.
  // macOS only: on Linux the sandbox has its own loopback and the runtime
  // ignores the switch, so a grant there would promise nothing.
  async function grantLocalPorts(ctx: ExtensionContext, why: string) {
    const config = effectivePolicy(ctx.cwd);
    if (process.platform !== 'darwin') return 'Local ports cannot be granted on this platform: the sandbox has its own loopback. A server started inside a command is reachable within that command; services on the host are not.';
    if (config.mode === 'closed') return 'Local ports are not available in closed mode. Use /mode restricted before requesting them.';
    if (localPortsAllowed(config, allowances)) return undefined;
    if (!ctx.hasUI) return 'Permission required for local ports, but no interactive UI is available. Run Pion interactively and use /sandbox-allow local, then retry.';
    const choice = await promptLocalPorts(pi, ctx, why);
    audit(ctx.cwd, choice === 'abort' ? 'declined' : 'grant', { kind: 'local', scope: choice === 'abort' ? undefined : choice });
    if (choice === 'abort') return 'Permission for local ports was not approved (declined, cancelled or timed out). Nothing was changed.';
    if (choice === 'project') setLocalPorts(ctx.cwd, true); else allowances.localPorts = true;
    await refresh(ctx);
    ctx.ui.notify(`Allowed local ports for ${choice === 'project' ? permissionScopes.project : permissionScopes.session}.\nRemove with /sandbox-revoke ${choice} local`, 'info');
    return undefined;
  }

  // File tools (guard.ts) and web tools (web.ts) ask for a grant through here.
  sandboxState.grant = grant;

  // The proxy puts every host that no rule covers to Pion (sandbox-state.mjs).
  // With a person at the keyboard that becomes the usual domain question, at
  // the moment a running command needs the host, also when the command never
  // named it (a package install, a git fetch). One question per host, one at
  // a time; a host the user declined is not asked about again this session.
  type HostAnswer = true | { allow: false, reason: string };
  const pendingHosts = new Map<string, Promise<HostAnswer>>();
  let hostQuestions: Promise<unknown> = Promise.resolve();
  async function askAboutHost(host: string, isPrivate: boolean): Promise<HostAnswer> {
    const refuse = (reason: string) => ({ allow: false as const, reason });
    const ctx = live;
    if (!ctx) return refuse('host is not on the allow list');
    const config = effectivePolicy(ctx.cwd);
    // Granted while this request waited in line.
    const allowed = [...config.network.allowedDomains, ...(config.mode === 'closed' ? [] : allowances.domains)];
    if (allowed.some(p => p !== '*' && domainMatches(host, p))) return true;
    if (refusedHosts.has(host)) return refuse(`${host} was declined earlier in this session; the user can allow it with /sandbox-allow domain ${host}`);
    const failure = await grant('domain', host, ctx, isPrivate ? LOCAL_ADDRESS_REASON : RUNNING_COMMAND_REASON);
    if (!failure) return true;
    // Only a person's no is remembered: closed mode and a session without UI can change.
    if (ctx.hasUI && config.mode !== 'closed') refusedHosts.add(host);
    return refuse(failure);
  }
  sandboxState.ask = (host, isPrivate) => {
    const name = host.toLowerCase();
    let answer = pendingHosts.get(name);
    if (!answer) {
      answer = hostQuestions.then(() => askAboutHost(name, isPrivate)).catch(error => ({ allow: false as const, reason: error instanceof Error ? error.message : String(error) }));
      hostQuestions = answer;
      pendingHosts.set(name, answer);
      void answer.finally(() => pendingHosts.delete(name));
    }
    return answer;
  };

  pi.on('tool_call', async (event, ctx) => {
    live = ctx;
    try {
      requireSandbox();
      if (EXCLUDED_TOOLS.includes(event.toolName)) throw new Error(`Tool "${event.toolName}" is disabled by Pion policy. Permission exceptions cannot enable it.`);
      const config = effectivePolicy(ctx.cwd);
      // What appeared in the home folder since the last listing is closed too.
      if (homeContentRules(config, allowances, ctx.cwd).rules.join('\0') !== closedHome) {
        await refresh(ctx);
        requireSandbox();
      }
      if (event.toolName === 'bash') {
        for (const domain of extractDomainsFromCommand(String(event.input.command))) {
          if (config.network.deniedDomains.some(p => domainMatches(domain, p))) throw new Error(policyDenial('domain', domain));
          // A command that talks to this machine connects directly, not through
          // the proxy, so a domain rule cannot open it. macOS: that takes local
          // ports (refused in closed mode). Linux: nothing, it has its own loopback.
          const needs = isLoopbackHost(domain) ? loopbackNeeds(process.platform) : 'domain-rule';
          if (needs === 'nothing') continue;
          if (needs === 'local-ports') {
            const failure = await grantLocalPorts(ctx, `A command wants to reach ${domain}, a port on this machine.`);
            if (failure) throw new Error(failure);
            continue;
          }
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
        // With home content protected, a command that names a folder it may
        // not read gets the question first. Without it the command would see
        // a refusal on macOS and, on Linux, a folder that looks empty.
        if (config.protectHome) {
          const denies = homeContentRules(config, allowances, ctx.cwd).denies;
          const granted: string[] = [];
          for (const named of pathsInCommand(String(event.input.command), homedir(), ctx.cwd)) {
            let target: string | undefined;
            try { target = protectedTarget(onDisk(resolveToolPath(named, ctx.cwd)), denies, isFolder); } catch { continue; }
            if (!target || granted.some(folder => target === folder || target!.startsWith(folder + '/'))) continue;
            const failure = await grant('read', target, ctx, HOME_CONTENT_REASON);
            if (failure) throw new Error(failure);
            granted.push(target);
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The tool name and the refusal only: a command line may hold secrets.
      audit(ctx.cwd, 'deny', { tool: event.toolName, reason: message });
      return { block: true, reason: message.startsWith('Pion:') ? message : `Pion: ${message}` };
    }
  });
  // A program opens more than its command line names. When the output of a
  // command says it could not open something in a closed part of the home
  // folder, offer that folder, once, and tell the agent what the user decided.
  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName !== 'bash') return;
    try {
      const config = effectivePolicy(ctx.cwd);
      if (!config.protectHome) return;
      const output = event.content.map(part => part.type === 'text' ? part.text : '').join('\n');
      const denies = homeContentRules(config, allowances, ctx.cwd).denies;
      const real = (path: string) => { try { return onDisk(resolveToolPath(path, ctx.cwd)); } catch { return undefined; } };
      // One question per command: the next run shows what is still missing. A
      // no counts for the whole closed entry, and after three Pion stops
      // offering: the output is the agent's to write.
      const entry = (folder: string) => denies.find(denied => folder === denied || folder.startsWith(denied + '/')) ?? folder;
      if (refusedReads.size >= 3) return;
      const target = blockedHomeReads(output, homedir(), ctx.cwd, denies, real, isFolder).find(folder => !refusedReads.has(entry(folder)));
      if (!target) return;
      const failure = await grant('read', target, ctx, HOME_CONTENT_OUTPUT_REASON);
      // Only a person's no is remembered.
      if (failure && ctx.hasUI) refusedReads.add(entry(target));
      const text = failure ?? `the user allowed reading ${visible(target)}. Run the command again.`;
      return { content: [...event.content, { type: 'text' as const, text: `\n[Pion: ${text}]` }] };
    } catch { /* an offer is a convenience: never change a result because it failed */ }
  });
  // A cache folder is a write grant like any other, but a command cannot ask
  // while it runs. When its output shows that a cache folder refused a write,
  // offer that one folder and tell the agent what the user decided.
  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName !== 'bash') return;
    try {
      const output = event.content.map(part => part.type === 'text' ? part.text : '').join('\n');
      const blocked = blockedCacheWrite(output, homedir(), process.platform);
      if (!blocked || refusedCaches.has(blocked.folder)) return;
      const note = (text: string) => ({ content: [...event.content, { type: 'text' as const, text: `\n[Pion: ${text}]` }] });
      const config = effectivePolicy(ctx.cwd);
      const { filesystem } = config;
      // A deny rule explains the refusal: there is nothing to offer.
      if (matchesDeniedPath(blocked.path, ctx.cwd, writeDenies(filesystem))) return;
      if (insideRoots(resolveToolPath(blocked.folder, ctx.cwd), writeRoots(config, allowances, ctx.cwd).roots)) {
        return prepareCacheFolder(blocked.folder) ? note(`${blocked.folder} is allowed and now exists. Run the command again.`) : undefined;
      }
      const failure = await grant('write', blocked.folder, ctx, CACHE_FOLDER_REASON);
      if (failure) {
        refusedCaches.add(blocked.folder);
        return note(`${failure} To go on without it, point the tool's cache at a folder inside the project or /tmp.`);
      }
      prepareCacheFolder(blocked.folder);
      return note(`the user allowed writing to ${blocked.folder}. Run the command again.`);
    } catch { /* an offer is a convenience: never change a result because it failed */ }
  });
  pi.registerCommand('sandbox', { description: 'Show effective sandbox policy', handler: async (_args, ctx) => {
    ctx.ui.notify(formatPermissions(ctx.cwd, allowances), 'info');
  } });
  pi.registerCommand('sandbox-revoke', { description: 'Remove a session, project or global exception', handler: async (args, ctx) => {
    const [scope, kind, ...parts] = args.trim().split(/\s+/);
    if (kind === 'local' && !parts.length) {
      if (scope !== 'session' && scope !== 'project') { ctx.ui.notify('Usage: /sandbox-revoke <session|project> local', 'error'); return; }
      if (scope === 'session') allowances.localPorts = false; else setLocalPorts(ctx.cwd, false);
      audit(ctx.cwd, 'revoke', { kind: 'local', scope });
      await refresh(ctx);
      ctx.ui.notify('Local ports are no longer allowed in that scope. Use /sandbox to see what still applies.', 'info'); return;
    }
    if (kind === 'secret' && parts.length) {
      if (scope !== 'session') { ctx.ui.notify('Secret-file allowances exist for the session only: /sandbox-revoke session secret <path>', 'error'); return; }
      const file = canonicalKey(parts.join(' '), ctx.cwd);
      allowances.secretPaths = (allowances.secretPaths ?? []).filter(key => key.slice(key.indexOf(':') + 1) !== file);
      audit(ctx.cwd, 'revoke', { kind: 'secret', target: file, scope: 'session' });
      ctx.ui.notify('Secret-file allowance removed. Pion asks again the next time a tool needs the file.', 'info'); return;
    }
    if (!['session', 'project', 'global'].includes(scope) || !['domain', 'read', 'write'].includes(kind) || !parts.length) {
      ctx.ui.notify('Usage: /sandbox-revoke <session|project|global> <domain|read|write> <rule>, /sandbox-revoke session secret <path>, or /sandbox-revoke <session|project> local', 'error'); return;
    }
    const value = kind === 'domain' ? parts.join(' ').toLowerCase() : resolveToolPath(parts.join(' '), ctx.cwd);
    if (scope === 'session') {
      const key = kind === 'domain' ? 'domains' : kind === 'read' ? 'readPaths' : 'writePaths';
      allowances[key] = allowances[key].filter(entry => entry !== value);
    } else revokeGrant(ctx.cwd, scope as 'project' | 'global', kind as 'domain' | 'read' | 'write', parts.join(' '));
    audit(ctx.cwd, 'revoke', { kind, target: value, scope });
    await refresh(ctx);
    ctx.ui.notify('Exception removed. Base policy and other scopes still apply; use /sandbox to inspect. Restart other sessions to apply this change.', 'info');
  } });
  pi.registerCommand('sandbox-enable', { description: 'Retry sandbox initialization', handler: async (_args, ctx) => {
    await refresh(ctx); ctx.ui.notify('Sandbox ready — wrapped startup command passed.', 'info');
  } });
  pi.registerCommand('sandbox-allow', { description: 'Grant domain, read or write access', handler: async (args, ctx) => {
    const [kind, ...parts] = args.trim().split(/\s+/);
    if (kind === 'local' && !parts.length) {
      const failure = await grantLocalPorts(ctx, 'You asked for local ports with /sandbox-allow local.');
      if (failure) ctx.ui.notify(failure, 'warning');
      else if (localPortsAllowed(effectivePolicy(ctx.cwd), allowances)) ctx.ui.notify('Local ports are allowed. See /sandbox.', 'info');
      return;
    }
    if (!['domain', 'read', 'write'].includes(kind) || !parts.length) {
      ctx.ui.notify('Usage: /sandbox-allow <domain|read|write> <target>, or /sandbox-allow local', 'error'); return;
    }
    const target = kind === 'domain' ? parts.join(' ').toLowerCase() : resolveToolPath(parts.join(' '), ctx.cwd);
    const failure = await grant(kind as 'domain' | 'read' | 'write', target, ctx, 'Review an additional permission rule. Existing grants remain.');
    if (failure) ctx.ui.notify(failure, 'warning');
  } });
}
