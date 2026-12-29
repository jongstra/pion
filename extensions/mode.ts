import { parseArgs, type ExtensionAPI, type ExtensionContext, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { resolve } from 'node:path';
import { audit } from '../lib/audit.mjs';
import { visible } from '../lib/display.mjs';
import { ceiling } from '../lib/live-network.mjs';
import { present, projectStatePath } from '../lib/paths.mjs';
import { withProfileLock } from '../lib/profile-lock.mjs';
import { sandboxState } from '../lib/sandbox-state.mjs';
import { applyMode, effectiveAccess, preferences, openModeAllowed, repoStateNotice, type Access } from '../lib/mode.mjs';
import { baseProfile } from '../lib/profiles.mjs';
import { matchesSession, sensitiveMarker as marker, sensitiveValue, strictMarker } from '../lib/session-folder.mjs';
import { secretStatus, sensitiveSession, sessionRestrictions } from '../lib/session-options.mjs';
import { registerGitRemote } from './git-remote.ts';

const network = {
  closed: "Only hosts on your organization's list. No web search.",
  restricted: 'Curated and approved hosts, plus web search.',
  open: 'Public internet, search and page fetching. Highest risk of data leaks.',
};
const quick = {
  daily: 'Daily network and Git with approval',
  sensitive: 'Keep this chat Closed with Git off',
  'sensitive strict': 'Also block keys and protected settings',
  more: 'Network, Git, Daily defaults or new chat',
};
const actions = {
  ...quick,
  'sensitive new': 'Sensitive · start a separate chat',
  'git ask': 'Ask before authenticated fetch or push',
  'git off': 'Turn off Git authentication and revoke push access',
  ...network,
  'daily restricted': 'Make Restricted your Daily default',
  'daily open': 'Make Open your Daily default',
};
const choices = Object.entries(actions).map(([value, description]) => ({ value, label: value, description }));
const presets = choices.filter(item => Object.hasOwn(quick, item.value));
const changedTranscript = 'Session file changed or disappeared. Close other copies and reopen the chat with pion --resume.';
const hasTurn = (entries: SessionEntry[]) =>
  entries.some(e => e.type === 'message' && (e.message.role === 'user' || e.message.role === 'assistant'));
function marked(ctx: ExtensionContext) {
  const entries = ctx.sessionManager?.getEntries() ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const value = sensitiveValue(entries[i]);
    if (value !== undefined) return value;
  }
  return false as const;
}

function currentTranscript(ctx: ExtensionContext) {
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile();
  if (!file) return true;
  const opened = sandboxState.openedSession;
  const saved = opened?.file === file && opened.id === manager.getSessionId() && opened.saved || hasTurn(manager.getEntries());
  return saved ? matchesSession(file, manager.getSessionId(), marked(ctx)) : !present(file);
}

// Confirm outside the lock. Recheck the chat and update its settings
// together, using the same project lock as applyMode.
function withCurrentChat(ctx: ExtensionContext, change: () => void) {
  return withProfileLock(projectStatePath(ctx.cwd, 'pion.json'), () => {
    if (!currentTranscript(ctx)) return false;
    change();
    return true;
  });
}

function apply(ctx: ExtensionContext, mode?: Access['mode'], options?: Parameters<typeof applyMode>[3]) {
  if (applyMode(ctx.cwd, mode, undefined, options).corrupt)
    ctx.ui.notify('This project’s sandbox.json did not parse and was rebuilt. Re-add any domains or paths you added by hand.', 'warning');
}

function info(ctx: ExtensionContext, current: ReturnType<typeof effectiveAccess>, git: string) {
  const hosts = baseProfile('closed').network.allowedDomains.map(visible).join(', ') || 'none';
  const model = ctx.model && URL.parse(ctx.model.baseUrl)?.origin;
  const saved = preferences(ctx.cwd);
  const different = saved.mode !== current.mode || saved.gitAuth.toUpperCase() !== git;
  const heading = `${current.sensitive ? 'Sensitive chat · ' : ''}Network ${current.mode.toUpperCase()} · Git ${git}\n` +
    (different ? `Saved project · Network ${saved.mode} · Git ${saved.gitAuth.toUpperCase()}\n` : '') +
    `${secretStatus(sessionRestrictions().strictSecrets)}\n`;
  if (ctx.hasUI) return heading +
    `Closed allows only organization hosts (${hosts}).\n` +
    `Model outside the sandbox · ${model || 'no endpoint selected'}\n` +
    'Your model receives prompts and tool results in every mode.';
  return heading + `${network[current.mode]}\n` +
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
  pi.on('session_start', ({ reason }, ctx) => {
    // Pi delays writing even an explicit --session file until the first
    // turn. A later /new, /fork or /resume owns its own path and name.
    const file = ctx.sessionManager?.getSessionFile?.(), id = ctx.sessionManager?.getSessionId?.();
    const previous = sandboxState.openedSession;
    const reload = reason === 'reload' && previous?.id === id && previous?.file === file;
    const opened = reload ? previous : file ? { id, file, saved: present(file), startup: reason === 'startup' } : undefined;
    sandboxState.openedSession = opened;
    const name = process.env.PION_PENDING_NAME;
    delete process.env.PION_PENDING_NAME;
    if (name && reason === 'startup' && !opened?.saved) pi.setSessionName(name);
    // /fork and /clone copy only the selected ancestry. Keep the stronger
    // restriction even when the branch predates its marker. Other chats
    // start from their own history. On startup the launcher supplies only
    // the restarting chat's lock, never an inherited shell value.
    const locked = marked(ctx);
    const parent = reason === 'fork' || reason === 'startup' || reload ? process.env.PION_SENSITIVE_SESSION : undefined;
    const restriction = parent === 'strict' ? parent : locked || (parent === '1' ? parent : undefined);
    if (restriction) process.env.PION_SENSITIVE_SESSION = restriction;
    else delete process.env.PION_SENSITIVE_SESSION;
    // Stage only missing markers before reading policy. A failed startup
    // can then complete this exact chat on /sandbox-enable. Read the
    // markers again on retry in case only the first append succeeded.
    const strict = sessionRestrictions().strictSecrets;
    sandboxState.saveSensitive = sensitiveSession() && (!locked || strict && locked !== 'strict') ? active => {
      const manager = active.sessionManager;
      if (manager.getSessionId() !== id || manager.getSessionFile() !== file ||
          !withCurrentChat(active, () => rememberSensitive(marked(active), strict))) throw new Error(changedTranscript);
      sandboxState.saveSensitive = undefined;
    } : undefined;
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
      sandboxState.saveSensitive?.(ctx);
      ctx.ui.notify(info(ctx, current, gitLabel(ctx, current)), 'info');
    }
    git.sync(ctx);
    status(ctx);
  });
  pi.on('session_tree', (_event, ctx) => { git.sync(ctx); status(ctx); });
  pi.on('session_before_fork', (_event, ctx) => {
    if (currentTranscript(ctx)) return;
    ctx.ui.notify(changedTranscript, 'warning');
    return { cancel: true };
  });

  pi.registerCommand('mode', {
    description: 'Choose Daily, Sensitive or advanced access settings',
    getArgumentCompletions: prefix => prefix ? choices.filter(m => m.value.startsWith(prefix.toLowerCase())) : presets,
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
      const openAllowed = openModeAllowed(ctx.cwd);
      const dailyMode = openAllowed ? current.dailyMode : 'restricted';
      if (!target || target === 'more') {
        const summary = info(ctx, current, gitLabel(ctx, current));
        if (!ctx.hasUI) return ctx.ui.notify(summary, 'info');
        const main = new Map([
          [`Daily · Network ${dailyMode.toUpperCase()} · Git ${gitLabel(ctx, current, true)}`, 'daily'],
          ['Sensitive · Network CLOSED · Git OFF, even on resume', 'sensitive'],
        ]);
        if (!sessionRestrictions().strictSecrets)
          main.set('Sensitive + strict · Also block keys and protected build settings', 'sensitive strict');
        main.set('More… · Network, Git, Daily preference or a new chat', 'more');
        const more = new Map([['‹ Back to presets', ''], ['New Sensitive chat · Start with an empty history', 'sensitive new']]);
        if (git.branch()) more.set('Git · End push approval and ask again', 'git ask');
        if (current.gitAuth === 'ask') more.set('Git · Turn off and revoke approval', 'git off');
        else if (!git.unavailable(ctx) && current.gitAllowed && current.mode !== 'closed')
          more.set('Git · Ask before fetch or push', 'git ask');
        more.set('Network · Closed · Organization hosts only', 'closed');
        more.set('Network · Restricted · Approved hosts and web search', 'restricted');
        if (openAllowed) more.set('Network · Open · Public internet', 'open');
        if (current.dailyMode === 'open') more.set('Daily · Switch to Restricted and remember it', 'daily restricted');
        else if (openAllowed) more.set('Daily · Switch to Open and remember it', 'daily open');
        while (!target || target === 'more') {
          const menu = target ? more : main;
          const choice = await ctx.ui.select(summary, [...menu.keys()]);
          const selected = choice ? menu.get(choice) : undefined;
          if (selected === undefined) return;
          if (!await unchanged()) return stale();
          target = selected;
        }
      }
      if (!Object.hasOwn(actions, target)) return ctx.ui.notify('Unknown choice. Use /mode to see the options.', 'error');
      const daily = target.startsWith('daily'), sensitive = target.startsWith('sensitive'), fresh = target === 'sensitive new';
      const strict = target === 'sensitive strict';
      const preference = target === 'daily restricted' ? 'restricted' : target === 'daily open' ? 'open' : undefined;
      const mode = daily ? preference ?? dailyMode : sensitive ? 'closed'
        : target.startsWith('git ') ? current.mode : target as Access['mode'];
      const changedFile = () => ctx.ui.notify(`Mode unchanged. ${changedTranscript}`, 'warning');
      if (mode === 'open' && !openModeAllowed(ctx.cwd)) return ctx.ui.notify('Open mode is forbidden here by policy. See /sandbox.', 'error');
      if (target === 'git ask' && (mode === 'closed' || !current.gitAllowed))
        return ctx.ui.notify('Git Ask requires Restricted or Open and permission from policy. It is off in review mode.', 'error');
      if (target.startsWith('git ')) {
        // Git never changes the command sandbox. Revoke in place, including
        // in an unsaved conversation, without touching its network choice.
        const ask = target === 'git ask';
        const reason = git.unavailable(ctx);
        if (ask && reason) return ctx.ui.notify(`Git OFF · ${reason}. Start an interactive Pion session with git_remote enabled.`, 'warning');
        const updateGit = () => {
          git.reset();
          if (current.daily) process.env.PION_DAILY_GIT_OFF = ask ? '0' : '1';
          else if (!current.sensitive) apply(ctx, savedMode, { gitAuth: ask ? 'ask' : 'off', expected: savedProject });
          const limit = ceiling(ctx.cwd);
          if (limit) limit.gitAuth = ask ? 'ask' : 'off';
        };
        if (ask && current.gitAuth !== 'ask') {
          if (!await ctx.ui.confirm('Enable Git Ask?', 'The agent can request SSH fetches and pushes. Each needs your approval. ' +
              (current.daily ? 'This applies to this launch.' : 'This preference is saved for this project.'))) return;
          if (!await unchanged()) return stale();
          if (!withCurrentChat(ctx, updateGit)) return changedFile();
        } else updateGit();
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
          mode === savedMode && !git.branch()) {
        if (!currentTranscript(ctx)) return changedFile();
        return ctx.ui.notify(`Already in ${mode} mode · Git ${gitLabel(ctx, current)}`, 'info');
      }

      const file = ctx.sessionManager.getSessionFile();
      const saved = file && present(file) ? resolve(file) : undefined;
      const { noSession, session } = parseArgs(process.argv.slice(2));
      const keep = !fresh && !noSession;
      const opened = sandboxState.openedSession;
      const initial = opened?.file === file && opened?.id === chat ? opened : undefined;
      const selected = session && initial?.startup && !initial.saved ? initial.file : undefined;
      const entries = !saved || selected ? ctx.sessionManager.getEntries() : [];
      // Pi flushes on the first user or assistant message. A missing file
      // after that point is a lost transcript, never a new destination.
      const pending = keep && selected && !hasTurn(entries) ? resolve(selected) : undefined;
      if (!fresh && file && !saved && (initial?.saved || hasTurn(entries))) return changedFile();
      const dropsChat = !saved && entries.some(e => e.type === 'message' && e.message.role !== 'system');
      const restart = keep && saved ? 'Pion will try to resume your saved chat.' :
        pending ? 'Pion will keep your selected session file.' : 'A new chat starts.';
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

      const pendingName = !fresh && !saved ? ctx.sessionManager.getSessionName?.() : undefined;
      const protect = mode === 'closed' && (sensitive || current.sensitive);
      const strictChat = strict || !fresh && sessionRestrictions().strictSecrets;
      // Recheck after confirmation. Serialize the chat marker and the
      // project change so two Pion windows cannot both act on stale state.
      const applied = withProfileLock(projectStatePath(ctx.cwd, 'pion.json'), () => {
        if (!fresh && (ctx.sessionManager.getSessionFile() !== file ||
            file && (saved && !pending ? !matchesSession(saved, chat, locked) : present(file)))) return false;
        git.reset();
        apply(ctx, mode, {
          gitAuth, expected: savedProject, ...(preference && { dailyMode: preference }),
          saveChat() {
            if (!fresh && protect) rememberSensitive(locked, strictChat);
            if (mode !== 'closed' && locked) pi.appendEntry(marker, false);
          },
        });
        return true;
      });
      if (!applied) return changedFile();
      audit(ctx.cwd, 'mode', { from: current.mode, to: mode, gitAuth });
      if (mode === 'closed') ctx.ui.notify('Domain exceptions are suspended. /new starts a separate chat.', 'info');
      ctx.ui.notify(`Network ${mode.toUpperCase()} · Git ${gitAuth.toUpperCase()}. Restarting Pion. ${restart}`, 'info');
      // The launcher verifies this against a saved transcript after exit.
      // For pending chats it carries the lock until the first message.
      process.send?.({ type: 'pion:restart', cwd: ctx.cwd, sessionId: chat,
        sessionFile: keep ? saved ?? pending : undefined, ...(fresh && { fresh: true }),
        ...(pending && { pending: true }), ...(pendingName && { pendingName }),
        ...(strict && { strictSecrets: true }),
        ...(protect && { sensitive: strictChat ? 'strict' : '1' }) });
      ctx.shutdown();
    },
  });
}
