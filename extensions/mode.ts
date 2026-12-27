import { parseArgs, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { audit } from '../lib/audit.mjs';
import { visible } from '../lib/display.mjs';
import { ceiling } from '../lib/live-network.mjs';
import { sandboxState } from '../lib/sandbox-state.mjs';
import { applyMode, effectiveAccess, preferences, openModeAllowed, repoStateNotice, type Access } from '../lib/mode.mjs';
import { baseProfile } from '../lib/profiles.mjs';
import { secretStatus, sessionRestrictions } from '../lib/session-options.mjs';
import { registerGitRemote } from './git-remote.ts';

const network = {
  closed: "Only hosts on your organization's list. No web search.",
  restricted: 'Curated and approved hosts, plus web search.',
  open: 'Public internet, search and page fetching. Highest risk of data leaks.',
};
const actions = {
  daily: 'Daily · preferred network and Git Ask',
  sensitive: 'Sensitive · Closed and Git Off',
  'sensitive strict': 'Sensitive + block protected build settings and project keys',
  'sensitive new': 'Sensitive · start a separate chat',
  'git ask': 'Ask before authenticated fetch or push',
  'git off': 'Turn off Git authentication and revoke push access',
  ...network,
  'daily restricted': 'Make Restricted your Daily default',
  'daily open': 'Make Open your Daily default',
};
const choices = Object.entries(actions).map(([value, description]) => ({ value, label: value, description }));
const marker = 'pion-sensitive';
const strictMarker = 'pion-sensitive-strict';
function marked(ctx: ExtensionContext) {
  const entry = ctx.sessionManager?.getEntries().findLast(e =>
    e.type === 'custom' && (e.customType === marker || e.customType === strictMarker && e.data === true));
  if (entry?.type !== 'custom' || entry.data !== true) return false;
  return entry.customType === strictMarker ? 'strict' : '1';
}

function apply(ctx: ExtensionContext, mode?: Access['mode'], options?: Parameters<typeof applyMode>[3]) {
  if (applyMode(ctx.cwd, mode, undefined, options).corrupt)
    ctx.ui.notify('This project’s sandbox.json did not parse and was rebuilt. Re-add any domains or paths you added by hand.', 'warning');
}

function info(ctx: ExtensionContext, current: Access, git: string) {
  const hosts = baseProfile('closed').network.allowedDomains.map(visible).join(', ') || 'none';
  const model = ctx.model && URL.parse(ctx.model.baseUrl)?.origin;
  const saved = preferences(ctx.cwd);
  return `Network ${current.mode} · Git ${git}\n` +
    `Saved project · Network ${saved.mode} · Git ${saved.gitAuth.toUpperCase()} · Daily ${saved.dailyMode}\n` +
    `${secretStatus(sessionRestrictions().strictSecrets)}\n${network[current.mode]}\n` +
    `Closed still allows organization hosts (${hosts}).\n` +
    `Pion sends prompts and tool results to your model in every mode.\n` +
    `Model requests (${model || 'no endpoint selected'}) run outside the command sandbox. See /sandbox for the rules.`;
}

export default function (pi: ExtensionAPI) {
  const git = registerGitRemote(pi, status);
  // Keep the original boolean entry so older releases also resume Closed.
  function rememberSensitive(locked: ReturnType<typeof marked>, strict: boolean) {
    if (!locked) pi.appendEntry(marker, true);
    if (strict && locked !== 'strict') pi.appendEntry(strictMarker, true);
  }
  function gitLabel(ctx: ExtensionContext, access = effectiveAccess(ctx.cwd), daily = false): string {
    if (sessionRestrictions().review) return 'OFF · review';
    if (!access.gitAllowed) return 'OFF · policy';
    if (!daily && access.gitAuth === 'off') return 'OFF';
    const reason = git.unavailable(ctx);
    if (reason) return `OFF · ${reason}`;
    if (!daily && git.pending()) return 'checking approval';
    return !daily && git.branch() ? `PUSH · origin/${git.branch()}` : 'ASK';
  }
  function status(ctx: ExtensionContext) {
    const current = effectiveAccess(ctx.cwd);
    const label = `Network ${current.mode.toUpperCase()} · Git ${gitLabel(ctx, current)}`;
    ctx.ui.setStatus('pion-mode', ctx.ui.theme.fg(current.mode === 'open' || git.branch() ? 'warning' : 'accent', label));
  }
  sandboxState.gitStatus = ctx => gitLabel(ctx);
  sandboxState.syncAccess = ctx => {
    if (!sandboxState.ready) {
      git.reset();
      ctx.ui.setStatus('pion-mode', 'Network blocked · Git OFF · /doctor');
      return;
    }
    git.sync(ctx);
    if (ctx.mode) sandboxState.syncWeb?.(ctx);
    status(ctx);
  };
  pi.on('session_start', (_event, ctx) => {
    // A transcript can only tighten access. The launcher clears this variable
    // on every restart. Re-evaluate it on in-process session changes too.
    const locked = marked(ctx);
    if (locked) process.env.PION_SENSITIVE_SESSION = locked;
    else delete process.env.PION_SENSITIVE_SESSION;
    const current = effectiveAccess(ctx.cwd);
    const saved = preferences(ctx.cwd).mode;
    const capped = saved === 'open' && !openModeAllowed(ctx.cwd);
    if (capped || current.daily && current.dailyMode === 'open' && !openModeAllowed(ctx.cwd))
      ctx.ui.notify('Open mode is forbidden by a policy file. Using Restricted for Open requests. See /sandbox.', 'warning');
    // Keep launch-only presets out of the saved project profile.
    apply(ctx);
    const notice = repoStateNotice(ctx.cwd);
    if (notice) ctx.ui.notify(notice, 'warning');
    if (current.sensitive) {
      rememberSensitive(locked, sessionRestrictions().strictSecrets);
      ctx.ui.notify(`Sensitive chat · ${info(ctx, current, gitLabel(ctx, current))}`, 'info');
    }
    git.sync(ctx);
    status(ctx);
  });
  pi.on('session_tree', (_event, ctx) => { git.sync(ctx); status(ctx); });

  pi.registerCommand('mode', {
    description: 'Choose Daily, Sensitive, strict secrets, command networking or Git authentication',
    getArgumentCompletions: prefix => choices.filter(m => m.value.startsWith(prefix)),
    handler: async (args, ctx) => {
      let target = args.trim().toLowerCase();
      await sandboxState.checkNetwork?.();
      const current = effectiveAccess(ctx.cwd);
      const savedProject = preferences(ctx.cwd);
      const savedMode = savedProject.mode;
      const chat = ctx.sessionManager?.getSessionId?.();
      const unchanged = async () => {
        await sandboxState.checkNetwork?.();
        return chat === ctx.sessionManager?.getSessionId?.() && JSON.stringify(savedProject) === JSON.stringify(preferences(ctx.cwd))
          && JSON.stringify(current) === JSON.stringify(effectiveAccess(ctx.cwd));
      };
      const stale = () => ctx.ui.notify('Permissions changed while you were choosing. Check /mode and try again.', 'warning');
      const dailyMode = openModeAllowed(ctx.cwd) ? current.dailyMode : 'restricted';
      if (!target) {
        const summary = info(ctx, current, gitLabel(ctx, current));
        if (!ctx.hasUI) return ctx.ui.notify(summary, 'info');
        const choices = new Map([
          [`Daily · Network ${dailyMode.toUpperCase()} · Git ${gitLabel(ctx, current, true)}`, 'daily'],
          ['Sensitive · Network CLOSED · Git OFF', 'sensitive'],
          ...(!sessionRestrictions().strictSecrets ? [['Sensitive + strict secrets · Block project keys and build settings', 'sensitive strict'] as const] : []),
          ['Sensitive · Start a fresh chat', 'sensitive new'],
          ...(git.branch() ? [['Git · End session approval and ask again', 'git ask'] as const] : []),
          ...(current.gitAuth === 'ask' ? [['Git · Turn off and revoke', 'git off'] as const]
            : !git.unavailable(ctx) && current.gitAllowed && current.mode !== 'closed' ? [['Git · Ask before fetch or push', 'git ask'] as const] : []),
          ...Object.keys(network).map(m => [`Network · ${m}`, m] as const),
          [current.dailyMode === 'open' ? 'Daily · Prefer Restricted' : 'Daily · Prefer Open', current.dailyMode === 'open' ? 'daily restricted' : 'daily open'],
        ]);
        const choice = await ctx.ui.select(summary, [...choices.keys()]);
        if (!choice) return;
        if (!await unchanged()) return stale();
        target = choices.get(choice) ?? '';
      }
      if (!Object.hasOwn(actions, target)) return ctx.ui.notify('Unknown choice. Use /mode to see the options.', 'error');
      const daily = target.startsWith('daily'), sensitive = target.startsWith('sensitive'), fresh = target === 'sensitive new';
      const strict = target === 'sensitive strict';
      const preference = target === 'daily restricted' ? 'restricted' : target === 'daily open' ? 'open' : undefined;
      const mode = daily ? preference ?? dailyMode : sensitive ? 'closed'
        : target.startsWith('git ') ? current.mode : target as Access['mode'];
      if (mode === 'open' && !openModeAllowed(ctx.cwd)) return ctx.ui.notify('Open mode is forbidden here by policy. See /sandbox.', 'error');
      if (target === 'git ask' && (mode === 'closed' || !current.gitAllowed))
        return ctx.ui.notify('Git Ask requires Restricted or Open and permission from policy. It is off in review mode.', 'error');
      if (target.startsWith('git ')) {
        // Git never changes the command sandbox. Revoke in place, including
        // in an unsaved conversation, without touching its network choice.
        const ask = target === 'git ask';
        const reason = git.unavailable(ctx);
        if (ask && reason) return ctx.ui.notify(`Git OFF · ${reason}. Start an interactive Pion session with git_remote enabled.`, 'warning');
        if (ask && current.gitAuth !== 'ask') {
          if (!await ctx.ui.confirm('Enable Git Ask?', 'The agent can request SSH fetches and pushes. Each needs your approval. ' +
              (current.daily ? 'This applies to this launch.' : 'This preference is saved for this project.'))) return;
          if (!await unchanged()) return stale();
        }
        git.reset();
        if (current.daily) process.env.PION_DAILY_GIT_OFF = ask ? '0' : '1';
        else if (!current.sensitive) apply(ctx, savedMode, { gitAuth: ask ? 'ask' : 'off', expected: savedProject });
        const limit = ceiling(ctx.cwd);
        if (limit) limit.gitAuth = ask ? 'ask' : 'off';
        await sandboxState.checkNetwork?.();
        audit(ctx.cwd, 'mode', { from: current.mode, to: current.mode, gitAuth: ask ? 'ask' : 'off' });
        git.sync(ctx);
        status(ctx);
        return ctx.ui.notify(`Git ${gitLabel(ctx)} · ${ask ? 'fetches and pushes require approval.' : 'push approval revoked.'}`, 'info');
      }
      const gitAuth = mode === 'closed' || !current.gitAllowed || ctx.mode && git.unavailable(ctx) ? 'off' : daily ? 'ask' : current.gitAuth;
      const locked = marked(ctx);
      if (mode === current.mode && gitAuth === current.gitAuth && !fresh && !current.daily &&
          (!preference || preference === current.dailyMode) && (!sensitive || locked) && (!strict || locked === 'strict') &&
          mode === savedMode && !git.branch())
        return ctx.ui.notify(`Already in ${mode} mode · Git ${gitLabel(ctx, current)}`, 'info');

      const file = ctx.sessionManager.getSessionFile();
      const saved = file && existsSync(file) ? resolve(file) : undefined;
      const dropsChat = !saved && ctx.sessionManager.getEntries().some(e => e.type === 'message' && e.message.role !== 'system');
      const noSession = parseArgs(process.argv.slice(2)).noSession;
      const restart = !fresh && saved && !noSession ? 'Pion will try to resume your saved chat.' : 'A new chat starts.';
      const warnings = [];
      if (strict && !sessionRestrictions().strictSecrets)
        warnings.push('Block protected build settings and project keys for this launch and when this Sensitive chat resumes. Private installs and certificate tests may fail.');
      if (locked === 'strict' && process.env.PION_STRICT_SECRETS !== '1' && (mode !== 'closed' || fresh))
        warnings.push('Leaving this Sensitive chat turns off strict secrets. Commands may read project keys.');
      const from = current.daily ? savedMode : current.mode;
      if (mode === 'open' && (from !== 'open' || current.mode !== 'open'))
        warnings.push('The agent can reach the public internet. An injected page could trick it into sending project data elsewhere. Private hosts still need permission. Denials and secret guards stay active.');
      if (mode === 'restricted' && (from === 'closed' || current.mode === 'closed'))
        warnings.push('Allow web search, curated hosts and saved domain exceptions. Other hosts need permission.');
      if (gitAuth === 'ask' && (current.gitAuth !== 'ask' || current.daily))
        warnings.push('Allow the agent to request authenticated fetches and pushes over SSH. Git needs a separate approval before connecting.');
      if (dropsChat) warnings.push('Restarting will discard this unsaved conversation.');
      if (saved && noSession) warnings.push("With --no-session, this saved chat won't reopen automatically.");
      if (warnings.length) {
        if (!ctx.hasUI) return ctx.ui.notify('Mode unchanged. Switching requires confirmation.\n' + warnings.join('\n'), 'warning');
        warnings.push(`Pion saves network and Git for this project and restarts. ${restart}`);
        if (saved && !fresh) warnings.push('Changing tools may make the model reprocess a long chat.');
        if (!await ctx.ui.confirm(`Network ${mode.toUpperCase()} · Git ${gitAuth.toUpperCase()}?`, warnings.join('\n\n'))) return;
        if (!await unchanged()) return stale();
      }

      git.reset();
      apply(ctx, mode, { gitAuth, expected: savedProject, ...(preference && { dailyMode: preference }) });
      if (!fresh && sensitive) rememberSensitive(locked, strict || sessionRestrictions().strictSecrets);
      if (mode !== 'closed' && locked) pi.appendEntry(marker, false);
      audit(ctx.cwd, 'mode', { from: current.mode, to: mode, gitAuth });
      if (mode === 'closed') ctx.ui.notify('Domain exceptions are suspended. /new starts a separate chat.', 'info');
      ctx.ui.notify(`Network ${mode.toUpperCase()} · Git ${gitAuth.toUpperCase()}. Restarting Pion. ${restart}`, 'info');
      process.send?.({ type: 'pion:restart', cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: noSession || fresh ? undefined : saved, ...(fresh && { fresh: true }),
        ...(strict && { strictSecrets: true }),
        // An empty chat has no transcript yet to carry the restriction.
        ...(sensitive && (fresh || !saved || noSession) && { sensitive: true }) });
      ctx.shutdown();
    },
  });
}
