import { createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { startSandbox, stopSandbox, requireSandbox, sandboxState } from '../lib/sandbox-state.mjs';
import { runSandboxed } from '../lib/sandbox-exec.mjs';
import { effectivePolicy, saveGrant, revokeGrant, setLocalPorts } from '../lib/policy.mjs';
import { normalizeToolPath, onDisk, resolveToolPath } from '../lib/paths.mjs';
import { matchesDeniedPath, canonicalKey, EXCLUDED_TOOLS } from '../lib/guard.mjs';
import { domainMatches } from '../lib/web.mjs';
import { buildRuntimeConfig, extractDomainsFromCommand, heldState, homeContentRules, insideRoots, localPortsAllowed, projectRepositories, writeRoots } from '../lib/sandbox-policy.mjs';
import { blockedHomeReads, pathsInCommand, protectedTarget } from '../lib/home-content.mjs';
import { promptPermission, promptLocalPorts, userExceptions, formatPermissions, policyDenial, permissionScopes, LOCAL_ADDRESS_REASON, BLOCKED_ADDRESS, CACHE_FOLDER_REASON, RUNNING_COMMAND_REASON, HOME_CONTENT_REASON, HOME_CONTENT_OUTPUT_REASON } from '../lib/permissions.mjs';
import { addressClass, canonicalHost, canonicalRule, ipLiteral, isLoopbackHost, loopbackNeeds, shellHostVerdict } from '../lib/address.mjs';
import { cannotBeShown, isHostSyntax, shown, visible } from '../lib/display.mjs';
import { writeDenies } from '../lib/authorize.mjs';
import { blockedCacheWrite, prepareCacheFolder } from '../lib/cache-offer.mjs';
import { audit } from '../lib/audit.mjs';
import { nestedRepositoryMessage, nestedRepositoryWatch } from '../lib/nested-repositories.mjs';
import { classifyTarget } from '../lib/allow-target.mjs';
import { addFolder, checkFolder, folderAccess, folderNote, listedFolders, parseProjectAdd, projectFolders, removeFolder, tidyList, unquoted } from '../lib/project-folders.mjs';
import { homedir } from 'node:os';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Messages shown at one refresh. */
const MAX_NOTICES = 8;
const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

export default function (pi: ExtensionAPI) {
  const allowances = sandboxState.allowances;
  const refresh = async (ctx: ExtensionContext) => {
    ctx.ui.setStatus('sandbox', 'sandbox checking');
    try {
      // Before the rules are built: what appears in between is seen next time.
      const config = effectivePolicy(ctx.cwd);
      closedHome = homeContentRules(config, allowances, ctx.cwd).rules.join('\0');
      held = heldState(config, allowances, ctx.cwd);
      const notices = new Set<string>();
      const runtime = buildRuntimeConfig(config, allowances, ctx.cwd, { repositories: sandboxState.repositories ??= projectRepositories(ctx.cwd), onNotice: (message: string) => { notices.add(message); } });
      // Once each, and a few at a time: a command can bring about hundreds
      // before every next one, and bury the one that matters.
      const fresh = [...notices].filter(message => !noticed.has(message));
      for (const message of fresh) noticed.add(message);
      for (const message of fresh.slice(0, MAX_NOTICES)) ctx.ui.notify(visible(message), 'warning');
      if (fresh.length > MAX_NOTICES) ctx.ui.notify(`Pion: ${fresh.length - MAX_NOTICES} more messages like these. Every folder they are about is closed to commands.`, 'warning');
      await startSandbox(runtime, ctx.cwd);
      ctx.ui.setStatus('sandbox', 'sandbox on');
      watched = [...new Set([...runtime.git?.safeDirectories ?? [], ...sandboxState.repositories.found])];
      nestedRepositories(ctx);
    } catch (error) {
      sandboxState.ready = false;
      sandboxState.failure = error instanceof Error ? error.message : String(error);
      ctx.ui.setStatus('sandbox', 'sandbox unavailable: /doctor');
      throw error;
    }
  };
  // Says which repositories lie in another one that git looks into, once each
  // per session and again when one comes back, and returns what is new.
  const nestedRepositories = (ctx: ExtensionContext) => {
    const now = new Set(nested(watched).map(one => nestedRepositoryMessage(one, ctx.cwd)));
    const fresh = [...now].filter(message => !named.has(message));
    named = now;
    const said = fresh.slice(0, MAX_NOTICES);
    if (fresh.length > MAX_NOTICES) said.push(`Pion: ${fresh.length - MAX_NOTICES} more messages like these, about other git repositories inside yours.`);
    for (const message of said) ctx.ui.notify(message, 'warning');
    return said;
  };
  const bash = createBashToolDefinition(process.cwd(), { operations: { exec: runSandboxed }, shellPath: '/bin/bash' });
  pi.registerTool({ ...bash, execute(...args) { requireSandbox(); return bash.execute(...args); } });
  // Cache folders and hosts the user declined: asked once per session, not per command.
  const refusedCaches = new Set<string>();
  let closedHome = '', held = '';
  const noticed = new Set<string>();
  let nested = nestedRepositoryWatch(process.platform);
  let watched: string[] = [], named = new Set<string>();
  const refusedReads = new Set<string>();
  const refusedHosts = new Set<string>();
  // The session a running command belongs to: where a question about it goes.
  let live: ExtensionContext | undefined;
  pi.on('session_start', async (_event, ctx) => {
    live = ctx;
    refusedCaches.clear();
    noticed.clear();
    refusedReads.clear();
    refusedHosts.clear();
    // Listed again for each session: what the agent cloned in the last one counts from here on.
    sandboxState.repositories = undefined;
    nested = nestedRepositoryWatch(process.platform);
    named = new Set();
    await refresh(ctx);
  });
  pi.on('session_shutdown', stopSandbox);
  pi.on('user_bash', async (_event, ctx) => {
    live = ctx;
    return sandboxState.ready
      ? { operations: { exec: async (...args: Parameters<typeof runSandboxed>) => { try { return await runSandboxed(...args); } finally { nestedRepositories(ctx); } } } }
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
      return `Network access to "${target}" is blocked by closed mode, which allows only hosts you listed yourself. Domain exceptions are suspended. Use /mode restricted before requesting an exception.`;
    }
    if (kind === 'domain' && target === '*' && config.mode !== 'open') return 'Allowing all domains requires /mode open and its confirmation.';
    if (!ctx.hasUI) return `Permission required for ${kind} "${target}", but no interactive UI is available. Run Pion interactively to review /sandbox-allow ${kind} ${target}, then retry.`;
    const choice = await promptPermission(pi, ctx, kind, target, reason);
    if (choice.action === 'abort') audit(ctx.cwd, 'declined', { kind, target });
    if (choice.action === 'abort') return `Permission for ${kind} "${target}" was not approved (declined, cancelled or timed out). No exception was added.`;
    // A broad human grant never removes a deny; the runtime checks denies first.
    const value = kind === 'domain' ? canonicalRule(choice.value) : resolveToolPath(choice.value, ctx.cwd);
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
      // What appeared in the home folder since the last listing is closed too,
      // and a folder that got a closed file since is held in place.
      if (homeContentRules(config, allowances, ctx.cwd).rules.join('\0') !== closedHome ||
          (event.toolName === 'bash' && heldState(config, allowances, ctx.cwd) !== held)) {
        await refresh(ctx);
        requireSandbox();
      }
      if (event.toolName === 'bash') {
        // One name per host: `Example.com.` in a command is example.com in the question and in the rule.
        for (const domain of new Set(extractDomainsFromCommand(String(event.input.command)).map(canonicalHost))) {
          if (config.network.deniedDomains.some(p => domainMatches(domain, p))) throw new Error(policyDenial('domain', domain));
          // A command that talks to this machine connects directly, not through
          // the proxy, so a domain rule cannot open it. macOS: that takes local
          // ports (refused in closed mode). Linux: nothing, it has its own loopback.
          const needs = isLoopbackHost(domain) ? loopbackNeeds(process.platform) : 'domain-rule';
          if (needs === 'nothing') continue;
          if (needs === 'local-ports') {
            const failure = await grantLocalPorts(ctx, `A command wants to reach ${shown(domain)}, a port on this machine.`);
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
  // After every tool: a file tool can add what a command left out.
  pi.on('tool_result', (event, ctx) => {
    const said = nestedRepositories(ctx);
    if (!said.length) return;
    const text = [...said.map(message => message.replace(/^Pion: /, '')), "Don't add a git repository to another one. Tell the user about this message."].join('\n');
    return { content: [...event.content, { type: 'text' as const, text: `\n[Pion: ${text}]` }] };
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
    const added = addedFolders(ctx);
    ctx.ui.notify((added ? `Added folders:\n${added}\n` : '') + formatPermissions(ctx.cwd, allowances), 'info');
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
    // A link to nowhere lies there by now: the grant is taken back by its name.
    const named = (path: string) => { try { return resolveToolPath(path, ctx.cwd); } catch { return normalizeToolPath(path, ctx.cwd); } };
    const value = kind === 'domain' ? canonicalRule(parts.join(' ')) : named(parts.join(' '));
    if (scope === 'session') {
      const key = kind === 'domain' ? 'domains' : kind === 'read' ? 'readPaths' : 'writePaths';
      allowances[key] = allowances[key].filter(entry => entry !== value);
    } else revokeGrant(ctx.cwd, scope as 'project' | 'global', kind as 'domain' | 'read' | 'write', kind === 'domain' ? value : parts.join(' '));
    if (scope === 'project' && kind !== 'domain') tidyList(ctx.cwd);
    audit(ctx.cwd, 'revoke', { kind, target: value, scope });
    await refresh(ctx);
    ctx.ui.notify('Exception removed. Base policy and other scopes still apply; use /sandbox to inspect. Restart other sessions to apply this change.', 'info');
  } });
  // The short forms: Pion works out what is meant, the questions stay the same.
  type Exception = ReturnType<typeof userExceptions>[number];
  const inScope = { session: 'this session', project: 'this project', global: 'all projects' } as const;
  const ofKind = { domain: 'website', read: 'read', write: 'write', secret: 'secret file', local: 'local ports' } as const;
  const described = ({ scope, kind, value }: Exception, cwd: string, show = shown) =>
    `${ofKind[kind]}  ${kind === 'local' ? '' : show(value) + ' '}(${inScope[scope]}${scope === 'project' && listedFolders(cwd).includes(value) ? ', added folder' : ''})`;
  const pick = async (ctx: ExtensionContext, title: string, options: string[]) => {
    const opts = { signal: AbortSignal.timeout(600_000) };
    const choice = await ctx.ui.select(title, options, opts);
    return opts.signal.aborted || !choice || choice === 'Abort' ? undefined : choice;
  };
  const unchanged = (ctx: ExtensionContext) => ctx.ui.notify('Nothing was changed.', 'info');
  const noPerson = (ctx: ExtensionContext, command: string) => ctx.ui.notify(`/${command} needs an interactive session: it asks you first.`, 'error');
  pi.registerCommand('allow', { description: 'Allow a website or a path: /allow <target>', handler: async (args, ctx) => {
    if (!args.trim()) {
      const lines = userExceptions(ctx.cwd, allowances).map(exception => `  ${described(exception, ctx.cwd, visible)}`);
      ctx.ui.notify(lines.length ? `You allowed:\n${lines.join('\n')}\nTake one back with /revoke. /sandbox shows every rule.`
        : 'You allowed nothing beyond the standard rules. Add something with /allow <website or path>', 'info');
      return;
    }
    const target = classifyTarget(args, path => existsSync(normalizeToolPath(path, ctx.cwd)));
    if (!target) { ctx.ui.notify('Usage: /allow <website or path>, for example /allow example.com or /allow ~/Documents/specs', 'error'); return; }
    if ('local' in target) {
      const failure = await grantLocalPorts(ctx, 'You asked for local ports with /allow local.');
      if (failure) ctx.ui.notify(failure, 'warning');
      else ctx.ui.notify('Local ports are allowed. See /allow.', 'info');
      return;
    }
    let { domain, path } = target;
    if (domain !== undefined && path !== undefined) {
      if (!ctx.hasUI) { noPerson(ctx, 'allow'); return; }
      const website = `Website: ${shown(domain)}`, file = `Path: ${shown(resolveToolPath(path, ctx.cwd))}`;
      const choice = await pick(ctx, 'What do you want to allow?', ['Abort', website, file]);
      if (!choice) { unchanged(ctx); return; }
      if (choice === website) path = undefined; else domain = undefined;
    }
    const config = effectivePolicy(ctx.cwd);
    if (domain !== undefined) {
      const host = domain;
      const allowed = [...config.network.allowedDomains, ...(config.mode === 'closed' ? [] : allowances.domains)];
      if (!config.network.deniedDomains.some(p => domainMatches(host, p)) && allowed.some(p => (p !== '*' || host === '*') && domainMatches(host, p))) {
        ctx.ui.notify(`${visible(host)} is already allowed.`, 'info'); return;
      }
      const failure = await grant('domain', host, ctx, 'You asked for this with /allow.');
      if (failure) ctx.ui.notify(failure, 'warning');
      return;
    }
    const file = resolveToolPath(path!, ctx.cwd);
    const now = folderAccess(file, ctx.cwd, allowances);
    const already = () => ctx.ui.notify(`${visible(file)} is already allowed (${inWords[now!]}).`, 'info');
    if (now === 'write') { already(); return; }
    if (matchesDeniedPath(file, ctx.cwd, config.filesystem.denyRead)) { ctx.ui.notify(policyDenial(target.access ?? 'read', file), 'warning'); return; }
    let access = target.access;
    if (!access) {
      if (!ctx.hasUI) { noPerson(ctx, 'allow'); return; }
      if (cannotBeShown(file)) { ctx.ui.notify('This path holds control or text-direction characters, so it cannot be put to you. Rename it.', 'warning'); return; }
      const choice = await pick(ctx, `What may the agent do with this?\n${shown(file)}`, ['Abort', 'Read only', 'Read and change']);
      if (!choice) { unchanged(ctx); return; }
      access = choice === 'Read and change' ? 'write' : 'read';
    }
    if (access === now) { already(); return; }
    const failure = await grant(access, file, ctx, 'You asked for this with /allow.');
    if (failure) { ctx.ui.notify(failure, 'warning'); return; }
    if (access === 'write' && existsSync(join(file, '.git')) && !listedFolders(ctx.cwd).includes(file)) {
      ctx.ui.notify(`If you work in this folder: /project-add ${visible(file)} also tells the agent about it.`, 'info');
    }
  } });
  async function revoke(exceptions: Exception[], ctx: ExtensionContext) {
    for (const { scope, kind, value } of exceptions) {
      if (kind === 'secret') allowances.secretPaths = (allowances.secretPaths ?? []).filter(key => key !== value);
      else if (kind === 'local') { if (scope === 'session') allowances.localPorts = false; else setLocalPorts(ctx.cwd, false); }
      else if (scope === 'session') {
        const key = kind === 'domain' ? 'domains' : kind === 'read' ? 'readPaths' : 'writePaths';
        allowances[key] = allowances[key].filter(entry => entry !== value);
      } else revokeGrant(ctx.cwd, scope, kind, value);
      audit(ctx.cwd, 'revoke', { kind, target: value, scope });
    }
    tidyList(ctx.cwd);
    await refresh(ctx);
    ctx.ui.notify(exceptions.map(({ scope, kind, value }) => `Removed ${kind === 'local' ? 'local ports' : `${kind} ${visible(value)}`} (${inScope[scope]}).`).join('\n') +
      '\nThe standard rules and your other exceptions stay. Restart other sessions to apply this there.', 'info');
  }
  pi.registerCommand('revoke', { description: 'Take back something you allowed: /revoke [target]',
    getArgumentCompletions: (prefix: string) => [...new Set(userExceptions(live?.cwd ?? process.cwd(), allowances).filter(({ kind }) => kind !== 'secret').map(({ value }) => value))]
      .filter(value => value.startsWith(prefix)).map(value => ({ value, label: visible(value) })),
    handler: async (args, ctx) => {
      let found = userExceptions(ctx.cwd, allowances);
      if (args.trim()) {
        const target = classifyTarget(args, () => true);
        const spell = (path: string) => [() => normalizeToolPath(path, ctx.cwd), () => resolveToolPath(path, ctx.cwd)].flatMap(spelled => { try { return [spelled().replace(/(.)\/+$/, '$1')]; } catch { return []; } });
        const paths = target && 'path' in target && target.path !== undefined ? spell(target.path) : [];
        found = found.filter(({ kind, value }) => {
          if (!target) return false;
          if ('local' in target) return kind === 'local';
          if (kind === 'domain') return canonicalRule(value) === target.domain;
          if (kind === 'local' || (target.access && kind !== target.access)) return false;
          return paths.includes(normalizeToolPath(kind === 'secret' ? value.slice(value.indexOf(':') + 1) : value, ctx.cwd));
        });
      }
      if (!found.length) { ctx.ui.notify(args.trim() ? `Nothing you allowed matches ${visible(args.trim())}. /allow lists it; /sandbox shows every rule.` : 'You allowed nothing beyond the standard rules.', 'info'); return; }
      let chosen = found;
      if (!args.trim() || found.length > 1) {
        if (!ctx.hasUI) { noPerson(ctx, 'revoke'); return; }
        const options = found.map(exception => described(exception, ctx.cwd));
        const all = args.trim() ? ['All of them'] : [];
        const choice = await pick(ctx, 'What do you want to take back?', ['Abort', ...options, ...all]);
        if (!choice) { unchanged(ctx); return; }
        if (choice !== 'All of them') chosen = [found[options.indexOf(choice)]];
      }
      await revoke(chosen, ctx);
    } });
  // A second folder to work in: one grant for this project, and the agent is told.
  const inWords = { read: 'read only', write: 'read and change', gone: 'not there, or a link now', closed: 'closed by a rule now' } as const;
  const addedFolders = (ctx: ExtensionContext) => projectFolders(ctx.cwd, allowances).map(({ path, access }) => `  ${visible(path)} (${inWords[access]})`).join('\n');
  const stillAllowed = (path: string, than: 'read' | undefined, ctx: ExtensionContext) => {
    const access = folderAccess(path, ctx.cwd, allowances);
    return access && access !== than ? `\nBut another rule still allows it (${inWords[access]}): see /sandbox.` : '';
  };
  pi.registerCommand('project-add', { description: 'Work in another folder too: /project-add [--read] <folder>', handler: async (args, ctx) => {
    if (!args.trim()) {
      const added = addedFolders(ctx);
      ctx.ui.notify(added ? `Added folders:\n${added}\nRemove with /project-remove <folder>` : 'No folders added to this project. Add one with /project-add <folder>', 'info');
      return;
    }
    const parsed = parseProjectAdd(args);
    if (!parsed) { ctx.ui.notify('Usage: /project-add <folder>, or /project-add --read <folder> for reading only', 'error'); return; }
    const { access, named } = parsed;
    const checked = checkFolder(named, access, ctx.cwd);
    if ('reason' in checked) { ctx.ui.notify(visible(checked.reason), 'warning'); return; }
    const { path } = checked;
    const known = projectFolders(ctx.cwd, allowances).find(folder => folder.path === path);
    if (known?.access === access) { ctx.ui.notify(`${visible(path)} is already added (${inWords[access]}).`, 'info'); return; }
    if (!ctx.hasUI) { ctx.ui.notify('/project-add needs an interactive session: it asks you first.', 'error'); return; }
    const opts = { signal: AbortSignal.timeout(600_000) };
    const allowed = access === 'read' ? 'The agent may read everything in it, except .env files and other closed files.'
      : 'The agent may read and change everything in it, except git hooks, git config, .env files and other closed files.';
    if (!await ctx.ui.confirm('Add this folder?', `${shown(path)}\n${allowed}\nFor this project, also in future sessions.\nRemove with /project-remove`, opts) || opts.signal.aborted) {
      audit(ctx.cwd, 'declined', { kind: access, target: path });
      ctx.ui.notify('Nothing was changed.', 'info'); return;
    }
    // While the question stood, a command may have put a link there.
    const again = checkFolder(path, access, ctx.cwd);
    if ('reason' in again || again.path !== path) { ctx.ui.notify(`${visible(path)} is no longer the folder you were asked about. Nothing was changed.`, 'warning'); return; }
    addFolder(ctx.cwd, path, access);
    await refresh(ctx);
    ctx.ui.notify(`Added ${visible(path)} (${inWords[access]}).${access === 'read' ? stillAllowed(path, 'read', ctx) : ''}`, 'info');
  } });
  pi.registerCommand('project-remove', { description: 'Stop working in an added folder',
    getArgumentCompletions: (prefix: string) => listedFolders(live?.cwd ?? process.cwd()).filter(path => path.startsWith(prefix)).map(path => ({ value: path, label: visible(path) })),
    handler: async (args, ctx) => {
      const named = unquoted(args);
      if (!named) { ctx.ui.notify('Usage: /project-remove <folder>. /project-add lists them.', 'error'); return; }
      const path = removeFolder(ctx.cwd, named);
      if (!path) { ctx.ui.notify(`${visible(named)} is not an added folder. /project-add lists them.`, 'warning'); return; }
      await refresh(ctx);
      ctx.ui.notify(`Removed ${visible(path)}.${stillAllowed(path, undefined, ctx)}`, 'info');
    } });
  pi.on('before_agent_start', (event, ctx) => {
    const note = folderNote(ctx.cwd, allowances);
    if (note) event.systemPromptOptions.sections.added_folders = note;
  });
  pi.registerCommand('sandbox-enable', { description: 'Retry sandbox initialization', handler: async (_args, ctx) => {
    await refresh(ctx); ctx.ui.notify('Sandbox ready: wrapped startup command passed.', 'info');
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
    const target = kind === 'domain' ? canonicalRule(parts.join(' ')) : resolveToolPath(parts.join(' '), ctx.cwd);
    const failure = await grant(kind as 'domain' | 'read' | 'write', target, ctx, 'Review an additional permission rule. Existing grants remain.');
    if (failure) ctx.ui.notify(failure, 'warning');
  } });
}
