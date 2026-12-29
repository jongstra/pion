import { compactTool } from './tool-output.ts';
import { createBashToolDefinition, type BashOperations, type ExtensionAPI, type ExtensionContext, type ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { startSandbox, stopSandbox, requireSandbox, sandboxState, type Refusal } from '../lib/sandbox-state.mjs';
import { runSandboxed, SandboxTimeoutError } from '../lib/sandbox-exec.mjs';
import { effectivePolicy } from '../lib/policy.mjs';
import { InvalidPolicyError } from '../lib/settings.mjs';
import { admitRule, endLaunch, rememberNetwork } from '../lib/live-network.mjs';
import { addException, clearTemporaryGrants, grantRule, permissionScopes, type UserException } from '../lib/exceptions.mjs';
import { insideRoots, isWithin, onDisk, resolveToolPath } from '../lib/paths.mjs';
import { matchesDeniedPath, EXCLUDED_TOOLS, WRITE_TOOLS } from '../lib/guard.mjs';
import { registerChanges } from './changes.ts';
import { domainMatches } from '../lib/web.mjs';
import { allowedDomains, extractDomainsFromCommand, homeContentRules, localPortsAllowed, lookBefore, sameLook, writeRoots } from '../lib/sandbox-policy.mjs';
import { scanSandbox, scanWhileTyping } from '../lib/sandbox-scan.mjs';
import { blockedHomeReads, mayHaveBlockedRead, pathsInCommand, protectedTarget } from '../lib/home-content.mjs';
import { commandHostNeeds, promptPermission, promptLocalPorts, policyDenial, LOCAL_ADDRESS_REASON, BLOCKED_ADDRESS, CACHE_FOLDER_REASON, RUNNING_COMMAND_REASON, HOME_CONTENT_REASON, HOME_CONTENT_OUTPUT_REASON } from '../lib/permissions.mjs';
import { addressClass, canonicalHost, ipLiteral } from '../lib/address.mjs';
import { cannotBeShown, fewNotices, isHostSyntax, shown, textPrefix, visible } from '../lib/display.mjs';
import { writeDenies } from '../lib/authorize.mjs';
import { blockedCacheWrite, prepareCacheFolder } from '../lib/cache-offer.mjs';
import { audit } from '../lib/audit.mjs';
import { nestedRepositoryMessage, nestedRepositoryWatch } from '../lib/nested-repositories.mjs';
import { foldersMessage } from '../lib/project-folders.mjs';
import { registerSandboxCommands } from './sandbox-commands.ts';
import { homedir } from 'node:os';
import { statSync } from 'node:fs';

/** Messages shown at one refresh. */
const MAX_NOTICES = 8;
const noticeLine = (message: string) => textPrefix(visible(message.replaceAll('\n', '\\n')), 340);
const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };
/** What a tool printed, as text. */
const outputOf = (event: ToolResultEvent) => event.content.map(part => part.type === 'text' ? part.text : '').join('\n');
/** A tool's result with a line from Pion below it, for the agent. */
const withNote = (event: ToolResultEvent, text: string) => ({ content: [...event.content, { type: 'text' as const, text: `\n[Pion: ${text}]` }] });

export default function (pi: ExtensionAPI) {
  const beforeChange = registerChanges(pi);
  const allowances = sandboxState.allowances;
  // Cache folders and hosts the user declined: asked once per session, not per command.
  const refusedCaches = new Set<string>();
  // What the running rules were made from: a later look is compared with it.
  type Scan = ReturnType<typeof scanSandbox>;
  let observed: Scan['observed'] | undefined;
  let slowTree = false;
  const noticed = new Set<string>();
  let nested = nestedRepositoryWatch(process.platform);
  let watched: string[] = [], named = new Set<string>();
  const refusedReads = new Set<string>();
  const refusedHosts = new Set<string>();
  // The session a running command belongs to: where a question about it goes.
  let live: ExtensionContext | undefined;
  type Policy = ReturnType<typeof effectivePolicy>;
  // Undefined on a new chat. A failed check leaves null and a blocked
  // footer so even the first successful retry restores access and tools.
  let applied: { network: string, files: string, gitAuth: Policy['gitAuth'] } | undefined | null;
  let chat = 0;
  const networkKey = (config: Policy) => JSON.stringify([
    config.mode, config.network, allowances.domains, allowances.localPorts,
  ]);
  const fileKey = (config: Policy) => JSON.stringify([
    config.filesystem, config.protectHome, config.homeToolFolders, config.readGrants, config.strictSecrets,
    allowances.readPaths, allowances.writePaths,
  ]);
  function needsRefresh(config: Policy, ctx: ExtensionContext) {
    if (!applied || networkKey(config) !== applied.network || fileKey(config) !== applied.files) return true;
    // Git authentication uses the private transport. A Git-only toggle
    // must revoke the approval without cancelling a pending file edit.
    if (config.gitAuth !== applied.gitAuth) {
      rememberNetwork(ctx.cwd, config);
      applied.gitAuth = config.gitAuth;
      sandboxState.syncAccess?.(ctx);
    }
    return false;
  }
  const unavailable = (ctx: ExtensionContext, error: unknown) => {
    applied = null;
    sandboxState.ready = sandboxState.wildcard = false;
    sandboxState.limitations = [];
    sandboxState.scanSummary = undefined;
    sandboxState.failure = error instanceof Error ? error.message : String(error);
    sandboxState.invalidPolicy = error instanceof InvalidPolicyError;
    sandboxState.syncAccess?.(ctx);
    ctx.ui.setStatus('sandbox', 'sandbox unavailable: /doctor');
  };
  const refresh = async (ctx: ExtensionContext, startup = false, current?: { config: Policy, look?: Scan['observed'], scan?: Scan }) => {
    ctx.ui.setStatus('sandbox', 'sandbox checking');
    try {
      const started = performance.now();
      const config = current?.config ?? effectivePolicy(ctx.cwd);
      const next = { network: networkKey(config), files: fileKey(config), gitAuth: config.gitAuth };
      rememberNetwork(ctx.cwd, config);
      const scan = current?.scan ?? (startup && ctx.hasUI
        ? await scanWhileTyping(config, allowances, ctx.cwd)
        : scanSandbox(config, allowances, ctx.cwd, sandboxState.repositories, current?.look));
      if (!current) slowTree = performance.now() - started > 150;
      observed = scan.observed;
      sandboxState.repositories ??= scan.repositories;
      const { runtime, notices, staysOpen, summary } = scan;
      // Once each, and a few at a time, with what stays open first (fewNotices).
      const fresh = [...notices].filter(message => !noticed.has(message));
      for (const message of fresh) noticed.add(message);
      if (ctx.hasUI) {
        for (const message of fewNotices(fresh, staysOpen, MAX_NOTICES)) ctx.ui.notify(noticeLine(message), 'warning');
        const notes = summary.notes.filter(note => !noticed.has(note));
        for (const note of notes) noticed.add(note);
        if (notes.length) ctx.ui.notify(`${notes.join('\n\n')} See /doctor for details.`, 'warning');
      } else if (fresh.some(message => staysOpen.has(message))) {
        // Keep machine-readable stdout intact and private path names out of logs.
        console.error('Warning: Pion sandbox limited. Some paths may remain exposed to commands. Run /doctor in an interactive session for details.');
      }
      // The toast is shown once. The status and /doctor reflect every refresh,
      // even when a warning was already shown in this session.
      const limitations = fewNotices([...staysOpen], staysOpen, MAX_NOTICES).map(noticeLine);
      const prepared = performance.now();
      await startSandbox(runtime, ctx.cwd, limitations);
      // A broken policy can interrupt the mode hook before it records
      // this chat's restrictions. Finish that work before reporting success.
      sandboxState.saveSensitive?.(ctx);
      sandboxState.scanSummary = summary;
      if (startup) {
        const ready = performance.now();
        sandboxState.startup = { readyMs: Math.round(ready), rulesMs: Math.round(prepared - started), sandboxMs: Math.round(ready - prepared) };
      }
      // Changing only file access must not rebuild the web tool list.
      const changed = applied ? next.network !== applied.network || next.gitAuth !== applied.gitAuth : applied === null;
      applied = next;
      if (changed) sandboxState.syncAccess?.(ctx);
      ctx.ui.setStatus('sandbox', limitations.length ? 'sandbox limited · /doctor' : config.strictSecrets ? 'sandbox on · strict secrets' : 'sandbox on');
      watched = [...new Set([...runtime.git?.safeDirectories ?? [], ...sandboxState.repositories.found])];
      nestedRepositories(ctx);
    } catch (error) {
      unavailable(ctx, error);
      throw error;
    }
  };
  // A policy read failure disables the applied rules until an explicit retry.
  function currentPolicy(ctx: ExtensionContext) {
    try { return effectivePolicy(ctx.cwd); }
    catch (error) { unavailable(ctx, error); throw error; }
  }
  // Compare the applied rules and exceptions even if the mode did not change.
  function checkNetwork() {
    if (!live || !sandboxState.ready) return;
    const config = currentPolicy(live);
    if (needsRefresh(config, live)) return refresh(live);
  }

  // User shell commands and model calls must see the same current rules.
  // A full macOS look is consumed by this refresh only, never a later call.
  async function checkBefore(ctx: ExtensionContext, command: boolean, signal?: AbortSignal) {
    requireSandbox();
    signal?.throwIfAborted();
    const config = currentPolicy(ctx);
    let scan: Scan | undefined;
    const started = performance.now();
    if (command && ctx.hasUI && process.platform === 'darwin' && (slowTree || observed?.held.timedOut || observed?.home.scope === 'project')) {
      const prior = applied, session = chat, key = JSON.stringify([config, allowances]);
      scan = await scanWhileTyping(config, allowances, ctx.cwd, sandboxState.repositories, signal);
      signal?.throwIfAborted();
      requireSandbox();
      if (session !== chat || prior !== applied || key !== JSON.stringify([currentPolicy(ctx), allowances]))
        throw new Error('Sandbox settings changed during the check. Retry the command.');
    }
    const look = scan?.observed ?? lookBefore(command, config, allowances, ctx.cwd);
    if (command) slowTree = performance.now() - started > 150;
    if (needsRefresh(config, ctx) || !observed || !sameLook(look, observed)) {
      await refresh(ctx, false, { config, look: look.held ? look : undefined, scan });
      signal?.throwIfAborted();
      requireSandbox();
      return { config, home: observed!.home };
    }
    return { config, home: look.home };
  }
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
  const bash = (exec: BashOperations['exec'] = runSandboxed) => createBashToolDefinition(process.cwd(), {
    operations: { exec }, shellPath: '/bin/bash', exposeSessionEnvironment: false,
  });
  pi.registerTool({
    ...compactTool(bash()),
    description: 'Run bash in the working directory. Keeps the last 2000 lines or 50 KB of stdout and stderr, saving longer logs to a temporary file.',
    promptSnippet: 'Run shell commands',
    execute(...args) {
      requireSandbox();
      // Keep the first bytes from this sandboxed command. Never reopen the
      // output file or use structuredContent.output, which pi may read from it.
      const start = Buffer.alloc(4000);
      let used = 0;
      const tool = bash((command, cwd, options) => runSandboxed(command, cwd, {
        ...options,
        onData(chunk) {
          if (used < start.length) used += chunk.copy(start, used);
          options.onData(chunk);
        },
      }).catch(error => {
        // Pi attaches its bounded output to this specific BashOperations error.
        if (error instanceof SandboxTimeoutError) throw new Error(`timeout:${error.seconds}`, { cause: error });
        throw error;
      }));
      return tool.execute(...args).then(result => {
        const info = result.details?.truncation;
        if (result.isError && info?.truncated) {
          // Pi can count a final newline in totalBytes but omit it from the tail.
          const omitted = Math.max(0, info.totalBytes - info.outputBytes - 1);
          const prefix = new TextDecoder().decode(start.subarray(0, Math.min(used, omitted)), { stream: true });
          // Byte offsets are unreliable after a decoding error. Only save
          // clean text, and let the shared budget decide whether it fits.
          if (prefix && !prefix.includes('\uFFFD')) {
            Object.defineProperty(result.details, 'commandStart', { value: prefix });
          }
        }
        return result;
      });
    },
  });
  pi.on('session_start', async (event, ctx) => {
    if (event.reason === 'new' || event.reason === 'resume' || event.reason === 'fork' || live && live.cwd !== ctx.cwd)
      clearTemporaryGrants(allowances);
    chat++;
    pendingHosts.clear();
    live = ctx;
    applied = undefined;
    sandboxState.checkNetwork = checkNetwork;
    refusedCaches.clear();
    noticed.clear();
    refusedReads.clear();
    refusedHosts.clear();
    // Listed again for each session: what the agent cloned in the last one counts from here on.
    sandboxState.repositories = undefined;
    nested = nestedRepositoryWatch(process.platform);
    named = new Set();
    await refresh(ctx, event.reason === 'startup');
  });
  pi.on('session_shutdown', async event => {
    if (event.reason === 'quit') endLaunch();
    chat++;
    live = undefined;
    sandboxState.checkNetwork = undefined;
    clearTemporaryGrants(allowances);
    await stopSandbox();
  });
  pi.on('user_bash', (_event, ctx) => {
    live = ctx;
    if (!sandboxState.ready)
      return { result: { output: `Pion: sandbox unavailable. ${sandboxState.failure}`, exitCode: 1, cancelled: false, truncated: false } };
    const session = chat;
    // Let Pi show and cancel the command while it waits for the sandbox and /changes.
    const exec: BashOperations['exec'] = async (command, cwd, options) => {
      const current = () => {
        options.signal?.throwIfAborted();
        if (session !== chat || cwd !== ctx.cwd) throw new Error('Pion: session changed. Retry the command.');
        requireSandbox();
      };
      try {
        current();
        await checkBefore(ctx, true, options.signal);
        current();
        await beforeChange(ctx);
        current();
      } catch (error) {
        if (options.signal?.aborted) throw error;
        options.onData(Buffer.from(error instanceof Error ? error.message : String(error)));
        return { exitCode: 1 };
      }
      try { return await runSandboxed(command, cwd, options); }
      finally { if (session === chat) nestedRepositories(ctx); }
    };
    return { operations: { exec } };
  });

  // Why an exception is not given, and whether a person said so: only that is remembered.
  const notGiven = (reason: string, byUser = false): Refusal => ({ reason, byUser });
  // A refusal carries an actionable reason; a successful grant reports its scope.
  async function grant(kind: 'domain' | 'read' | 'write', target: string, ctx: ExtensionContext, reason?: string): Promise<Refusal | undefined> {
    if (kind !== 'domain') {
      try { target = grantRule(kind, target, ctx.cwd); }
      catch { return notGiven('The path cannot be resolved. Review it and try again.'); }
    }
    // What a question cannot show is not asked: the user would not see what they allow.
    if (kind === 'domain' ? !isHostSyntax(target) : cannotBeShown(target)) {
      return notGiven(kind === 'domain' ? 'This host name is not valid; only plain host names and addresses can be allowed.'
        : 'This path holds control or text-direction characters, so it cannot be put to the user. Rename it, or work with it inside the project.');
    }
    const config = currentPolicy(ctx);
    const denied = kind === 'domain'
      ? config.network.deniedDomains.some(p => domainMatches(target, p))
      : matchesDeniedPath(target, ctx.cwd, kind === 'read' ? config.filesystem.denyRead : writeDenies(config.filesystem));
    if (denied) return notGiven(policyDenial(kind, target));
    const literal = kind === 'domain' ? ipLiteral(target) : undefined;
    if (literal && addressClass(literal) === 'blocked') return notGiven(`${target} ${BLOCKED_ADDRESS}`);
    if (kind === 'domain' && config.mode === 'closed') {
      return notGiven(`Network access to "${target}" is blocked by closed mode, which allows only hosts you listed yourself. Domain exceptions are suspended. Use /mode restricted before requesting an exception.`);
    }
    if (kind === 'domain' && target === '*' && config.mode !== 'open') return notGiven('Allowing all domains requires /mode open and its confirmation.');
    if (!ctx.hasUI) return notGiven(`Permission required for ${kind} "${target}", but no interactive UI is available. Run Pion interactively to review /sandbox-allow ${kind} ${target}, then retry.`);
    const asked = chat;
    const choice = await promptPermission(pi, ctx, kind, target, reason, allowances);
    if (choice.action === 'abort') {
      audit(ctx.cwd, 'declined', { kind, target });
      return notGiven(`Permission for ${kind} "${target}" was not approved (declined, cancelled or timed out). No exception was added.`, true);
    }
    if (chat !== asked) return notGiven('The chat changed during approval. Ask again.');
    await checkNetwork();
    const now = currentPolicy(ctx);
    if (kind === 'domain' && (now.mode === 'closed' || now.network.deniedDomains.some(p => domainMatches(target, p))))
      return notGiven('Network permissions changed during approval. Ask again.');
    // A broad human grant never removes a deny; the runtime checks denies first.
    const value = kind === 'domain' ? grantRule(kind, choice.value, ctx.cwd) : choice.value;
    if (kind === 'domain' && value === '*' && now.mode !== 'open') {
      return notGiven('Allowing all domains requires /mode open and its confirmation. No exception was added.');
    }
    return applyGrant(ctx, { scope: choice.action, kind, value });
  }

  // Local ports are one yes-or-no for the whole machine, not a rule per host.
  // macOS only: on Linux the sandbox has its own loopback and the runtime
  // ignores the switch, so a grant there would promise nothing.
  async function grantLocalPorts(ctx: ExtensionContext, why: string): Promise<Refusal | undefined> {
    const config = currentPolicy(ctx);
    if (process.platform !== 'darwin') return notGiven('Local ports cannot be granted on this platform: the sandbox has its own loopback. A server started inside a command is reachable within that command; services on the host are not.');
    if (config.mode === 'closed') return notGiven('Local ports are not available in closed mode. Use /mode restricted before requesting them.');
    if (localPortsAllowed(config, allowances)) return undefined;
    if (!ctx.hasUI) return notGiven('Permission required for local ports, but no interactive UI is available. Run Pion interactively and use /sandbox-allow local, then retry.');
    const asked = chat;
    const choice = await promptLocalPorts(pi, ctx, why);
    if (choice === 'abort') {
      audit(ctx.cwd, 'declined', { kind: 'local', scope: undefined });
      return notGiven('Permission for local ports was not approved (declined, cancelled or timed out). Nothing was changed.', true);
    }
    if (chat !== asked) return notGiven('The chat changed during approval. Ask again.');
    await checkNetwork();
    if (currentPolicy(ctx).mode === 'closed') return notGiven('Network permissions changed during approval. Ask again.');
    return applyGrant(ctx, { scope: choice, kind: 'local', value: 'local' });
  }

  async function applyGrant(ctx: ExtensionContext, exception: UserException): Promise<Refusal | undefined> {
    try { addException(ctx.cwd, allowances, exception); }
    catch (error) { return notGiven(error instanceof Error ? error.message : String(error)); }
    admitRule(ctx.cwd, exception);
    const { kind, scope, value } = exception;
    audit(ctx.cwd, 'grant', { kind, target: kind === 'local' ? undefined : value, scope });
    await refresh(ctx);
    const notice = kind === 'local'
      ? `Allowed local ports for ${permissionScopes[scope]}.\nRemove with /sandbox-revoke ${scope} local`
      : `Allowed ${kind}: ${visible(value)}\nApplies to ${permissionScopes[scope]}. Explicit denials still apply.`;
    ctx.ui.notify(notice, 'info');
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
  async function askAboutHost(host: string, reason?: string): Promise<HostAnswer> {
    const refuse = (reason: string) => ({ allow: false as const, reason });
    const ctx = live;
    if (!ctx) return refuse('host is not on the allow list');
    const config = currentPolicy(ctx);
    // Granted while this request waited in line.
    const allowed = allowedDomains(config, allowances);
    if (allowed.some(p => p !== '*' && domainMatches(host, p))) return true;
    if (refusedHosts.has(host)) return refuse(`${host} was declined earlier in this session; the user can allow it with /sandbox-allow domain ${host}`);
    const failure = await grant('domain', host, ctx, reason);
    if (!failure) return true;
    // Only a person's no is remembered: a rule, the mode and a session without UI can change.
    if (failure.byUser) refusedHosts.add(host);
    return refuse(failure.reason);
  }
  function requestHost(name: string, reason?: string) {
    let answer = pendingHosts.get(name);
    if (!answer) {
      const asked = chat;
      answer = hostQuestions.then(() => chat === asked ? askAboutHost(name, reason) : { allow: false as const, reason: 'The chat changed.' }).catch(error => ({ allow: false as const, reason: error instanceof Error ? error.message : String(error) }));
      hostQuestions = answer;
      pendingHosts.set(name, answer);
      void answer.finally(() => { if (pendingHosts.get(name) === answer) pendingHosts.delete(name); });
    }
    return answer;
  }
  sandboxState.ask = (host, isPrivate) => requestHost(canonicalHost(host), isPrivate ? LOCAL_ADDRESS_REASON : RUNNING_COMMAND_REASON);

  pi.on('tool_call', async (event, ctx) => {
    live = ctx;
    try {
      requireSandbox();
      if (EXCLUDED_TOOLS.includes(event.toolName)) throw new Error(`Tool "${event.toolName}" is disabled by Pion policy. Permission exceptions cannot enable it.`);
      const { config, home } = await checkBefore(ctx, event.toolName === 'bash', ctx.signal);
      if (event.toolName === 'bash') {
        // One name per host: `Example.com.` in a command is example.com in the question and in the rule.
        for (const domain of new Set(extractDomainsFromCommand(String(event.input.command)).map(canonicalHost))) {
          const needs = await commandHostNeeds(domain, config, allowances, process.platform);
          if (needs.need === 'refusal') throw new Error(needs.reason);
          const failure = needs.need === 'local-ports' ? await grantLocalPorts(ctx, `A command wants to reach ${shown(domain)}, a port on this machine.`)
            : needs.need === 'domain' ? await requestHost(domain, needs.reason) : undefined;
          if (failure && failure !== true) throw new Error(failure.reason);
        }
        // With home content protected, a command that names a folder it may
        // not read gets the question first. Without it the command would see
        // a refusal on macOS and, on Linux, a folder that looks empty.
        if (config.protectHome) {
          const denies = home.denies;
          const granted: string[] = [];
          for (const named of pathsInCommand(String(event.input.command), homedir(), ctx.cwd)) {
            let target: string | undefined;
            try { target = protectedTarget(onDisk(resolveToolPath(named, ctx.cwd)), denies, isFolder); } catch { continue; }
            if (!target || granted.some(folder => isWithin(target!, folder))) continue;
            const failure = await grant('read', target, ctx, HOME_CONTENT_REASON);
            if (failure) throw new Error(failure.reason);
            granted.push(target);
          }
        }
      }
      if (event.toolName === 'bash' || WRITE_TOOLS.includes(event.toolName)) await beforeChange(ctx);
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
    if (event.toolName !== 'bash' || refusedReads.size >= 3) return;
    try {
      const output = outputOf(event);
      if (!mayHaveBlockedRead(output)) return;
      const config = currentPolicy(ctx);
      if (!config.protectHome) return;
      const denies = homeContentRules(config, allowances, ctx.cwd).denies;
      const real = (path: string) => { try { return onDisk(resolveToolPath(path, ctx.cwd)); } catch { return undefined; } };
      // One question per command: the next run shows what is still missing. A
      // no counts for the whole closed entry, and after three Pion stops
      // offering: the output is the agent's to write.
      const entry = (folder: string) => denies.find(denied => isWithin(folder, denied)) ?? folder;
      let target: string | undefined, failure: Refusal | undefined;
      for (const folder of blockedHomeReads(output, homedir(), ctx.cwd, denies, real, isFolder).filter(folder => !refusedReads.has(entry(folder)))) {
        const refusal = await grant('read', folder, ctx, HOME_CONTENT_OUTPUT_REASON);
        // A rule's no puts no question, so the next folder gets its turn. The agent is told of the first.
        if (refusal && !refusal.byUser) { target ??= folder; failure ??= refusal; continue; }
        target = folder; failure = refusal;
        break;
      }
      if (!target) return;
      // Only a person's no is remembered.
      if (failure?.byUser) refusedReads.add(entry(target));
      const text = failure?.reason ?? `the user allowed reading ${visible(target)}. Run the command again.`;
      return withNote(event, text);
    } catch { /* an offer is a convenience: never change a result because it failed */ }
  });
  // After every tool: a file tool can add what a command left out.
  pi.on('tool_result', (event, ctx) => {
    const said = nestedRepositories(ctx);
    if (!said.length) return;
    const text = [...said.map(message => message.replace(/^Pion: /, '')), "Don't add a git repository to another one. Tell the user about this message."].join('\n');
    return withNote(event, text);
  });
  // A cache folder is a write grant like any other, but a command cannot ask
  // while it runs. When its output shows that a cache folder refused a write,
  // offer that one folder and tell the agent what the user decided.
  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName !== 'bash') return;
    try {
      const output = outputOf(event);
      const blocked = blockedCacheWrite(output, homedir(), process.platform);
      if (!blocked || refusedCaches.has(blocked.folder)) return;
      const config = currentPolicy(ctx);
      const { filesystem } = config;
      // A deny rule explains the refusal: there is nothing to offer.
      if (matchesDeniedPath(blocked.path, ctx.cwd, writeDenies(filesystem))) return;
      if (insideRoots(resolveToolPath(blocked.folder, ctx.cwd), writeRoots(config, allowances, ctx.cwd).roots)) {
        return prepareCacheFolder(blocked.folder) ? withNote(event, `${blocked.folder} is allowed and now exists. Run the command again.`) : undefined;
      }
      const failure = await grant('write', blocked.folder, ctx, CACHE_FOLDER_REASON);
      if (failure) {
        refusedCaches.add(blocked.folder);
        return withNote(event, `${failure.reason} To go on without it, point the tool's cache at a folder inside the project or /tmp.`);
      }
      prepareCacheFolder(blocked.folder);
      return withNote(event, `the user allowed writing to ${blocked.folder}. Run the command again.`);
    } catch { /* an offer is a convenience: never change a result because it failed */ }
  });
  registerSandboxCommands(pi, { getCwd: () => live?.cwd ?? process.cwd(), refresh, grant, grantLocalPorts });

  // The added folders, in a message at the end of the conversation and never in
  // the system prompt (foldersMessage): when the agent starts on a prompt, and
  // after a compaction, which may sum up what it heard in the middle of its work.
  // Then without a turn of its own: steered, the note would be answered by the
  // model as if it were a prompt, when the compaction comes at the end of a run.
  pi.on('before_agent_start', async (_event, ctx) => {
    await checkNetwork();
    const message = foldersMessage(ctx.sessionManager.buildContextEntries(), ctx.cwd, allowances);
    if (message) return { message };
  });
  pi.on('session_compact', (_event, ctx) => {
    const message = foldersMessage(ctx.sessionManager.buildContextEntries(), ctx.cwd, allowances);
    if (message) pi.sendMessage(message, { triggerTurn: false });
  });
}
