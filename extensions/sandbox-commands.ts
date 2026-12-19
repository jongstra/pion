import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalRule } from '../lib/address.mjs';
import { classifyTarget } from '../lib/allow-target.mjs';
import { audit } from '../lib/audit.mjs';
import { cannotBeShown, shown, visible } from '../lib/display.mjs';
import { grantRule, removeException, secretParts, userExceptions, type UserException as Exception } from '../lib/exceptions.mjs';
import { canonicalKey, matchesDeniedPath } from '../lib/guard.mjs';
import { normalizeToolPath, resolveToolPath } from '../lib/paths.mjs';
import { formatPermissions, policyDenial } from '../lib/permissions.mjs';
import { effectivePolicy } from '../lib/policy.mjs';
import { addFolder, checkFolder, folderAccess, listedFolders, parseProjectAdd, projectFolders, removeFolder, tidyList, unquoted } from '../lib/project-folders.mjs';
import { allowedDomains, localPortsAllowed } from '../lib/sandbox-policy.mjs';
import { sandboxState, type Grant, type Refusal } from '../lib/sandbox-state.mjs';
import { domainMatches } from '../lib/web.mjs';

// Registered by sandbox.ts. The commands and tool hooks use the same session and grant dialogs.
export function registerSandboxCommands(pi: ExtensionAPI, { getCwd, refresh, grant, grantLocalPorts }: {
  getCwd: () => string;
  refresh: (ctx: ExtensionContext) => Promise<void>;
  grant: Grant;
  grantLocalPorts: (ctx: ExtensionContext, why: string) => Promise<Refusal | undefined>;
}) {
  const allowances = sandboxState.allowances;
  pi.registerCommand('sandbox', { description: 'Show effective sandbox policy', handler: async (_args, ctx) => {
    const added = addedFolders(ctx);
    ctx.ui.notify((added ? `Added folders:\n${added}\n` : '') + formatPermissions(ctx.cwd, allowances), 'info');
  } });
  pi.registerCommand('sandbox-revoke', { description: 'Remove a session, project or global exception', handler: async (args, ctx) => {
    const [scope, kind, ...parts] = args.trim().split(/\s+/);
    const rule = parts.join(' ');
    if (kind === 'local' && !parts.length) {
      if (scope !== 'session' && scope !== 'project') { ctx.ui.notify('Usage: /sandbox-revoke <session|project> local', 'error'); return; }
      removeException(ctx.cwd, allowances, { scope, kind: 'local', value: 'local' });
      audit(ctx.cwd, 'revoke', { kind: 'local', scope });
      await refresh(ctx);
      ctx.ui.notify('Local ports are no longer allowed in that scope. Use /sandbox to see what still applies.', 'info'); return;
    }
    if (kind === 'secret' && parts.length) {
      if (scope !== 'session') { ctx.ui.notify('Secret-file allowances exist for the session only: /sandbox-revoke session secret <path>', 'error'); return; }
      const file = canonicalKey(rule, ctx.cwd);
      // For every tool that was allowed the file.
      for (const value of (allowances.secretPaths ?? []).filter(key => secretParts(key).file === file)) removeException(ctx.cwd, allowances, { scope: 'session', kind: 'secret', value });
      audit(ctx.cwd, 'revoke', { kind: 'secret', target: file, scope: 'session' });
      ctx.ui.notify('Secret-file allowance removed. Pion asks again the next time a tool needs the file.', 'info'); return;
    }
    if (!['session', 'project', 'global'].includes(scope) || !['domain', 'read', 'write'].includes(kind) || !parts.length) {
      ctx.ui.notify('Usage: /sandbox-revoke <session|project|global> <domain|read|write> <rule>, /sandbox-revoke session secret <path>, or /sandbox-revoke <session|project> local', 'error'); return;
    }
    const value = grantRule(kind, rule, ctx.cwd, false);
    // Keep the original spelling too when removing a saved path.
    removeException(ctx.cwd, allowances, { scope, kind, value: scope === 'session' || kind === 'domain' ? value : rule } as Exception);
    if (scope === 'project' && kind !== 'domain') tidyList(ctx.cwd);
    audit(ctx.cwd, 'revoke', { kind, target: value, scope });
    await refresh(ctx);
    ctx.ui.notify('Exception removed. Base policy and other scopes still apply; use /sandbox to inspect. Restart other sessions to apply this change.', 'info');
  } });
  // The short forms: Pion works out what is meant, the questions stay the same.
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
      if (failure) ctx.ui.notify(failure.reason, 'warning');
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
      const allowed = allowedDomains(config, allowances);
      if (!config.network.deniedDomains.some(p => domainMatches(host, p)) && allowed.some(p => (p !== '*' || host === '*') && domainMatches(host, p))) {
        ctx.ui.notify(`${visible(host)} is already allowed.`, 'info'); return;
      }
      const failure = await grant('domain', host, ctx, 'You asked for this with /allow.');
      if (failure) ctx.ui.notify(failure.reason, 'warning');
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
    if (failure) { ctx.ui.notify(failure.reason, 'warning'); return; }
    if (access === 'write' && existsSync(join(file, '.git')) && !listedFolders(ctx.cwd).includes(file)) {
      ctx.ui.notify(`If you work in this folder: /project-add ${visible(file)} also tells the agent about it.`, 'info');
    }
  } });
  async function revoke(exceptions: Exception[], ctx: ExtensionContext) {
    for (const exception of exceptions) {
      removeException(ctx.cwd, allowances, exception);
      audit(ctx.cwd, 'revoke', { kind: exception.kind, target: exception.value, scope: exception.scope });
    }
    tidyList(ctx.cwd);
    await refresh(ctx);
    ctx.ui.notify(exceptions.map(({ scope, kind, value }) => `Removed ${kind === 'local' ? 'local ports' : `${kind} ${visible(value)}`} (${inScope[scope]}).`).join('\n') +
      '\nThe standard rules and your other exceptions stay. Restart other sessions to apply this there.', 'info');
  }
  pi.registerCommand('revoke', { description: 'Take back something you allowed: /revoke [target]',
    getArgumentCompletions: (prefix: string) => [...new Set(userExceptions(getCwd(), allowances).filter(({ kind }) => kind !== 'secret').map(({ value }) => value))]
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
          return paths.includes(normalizeToolPath(kind === 'secret' ? secretParts(value).file : value, ctx.cwd));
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
    if (!ctx.hasUI) { noPerson(ctx, 'project-add'); return; }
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
    try { addFolder(ctx.cwd, path, access); }
    catch (error) { ctx.ui.notify(visible(error instanceof Error ? error.message : String(error)), 'warning'); return; }
    await refresh(ctx);
    ctx.ui.notify(`Added ${visible(path)} (${inWords[access]}).${access === 'read' ? stillAllowed(path, 'read', ctx) : ''}`, 'info');
  } });
  pi.registerCommand('project-remove', { description: 'Stop working in an added folder',
    getArgumentCompletions: (prefix: string) => listedFolders(getCwd()).filter(path => path.startsWith(prefix)).map(path => ({ value: path, label: visible(path) })),
    handler: async (args, ctx) => {
      const named = unquoted(args);
      if (!named) { ctx.ui.notify('Usage: /project-remove <folder>. /project-add lists them.', 'error'); return; }
      const path = removeFolder(ctx.cwd, named);
      if (!path) { ctx.ui.notify(`${visible(named)} is not an added folder. /project-add lists them.`, 'warning'); return; }
      await refresh(ctx);
      ctx.ui.notify(`Removed ${visible(path)}.${stillAllowed(path, undefined, ctx)}`, 'info');
    } });
  pi.registerCommand('sandbox-enable', { description: 'Retry sandbox initialization', handler: async (_args, ctx) => {
    await refresh(ctx); ctx.ui.notify('Sandbox ready: wrapped startup command passed.', 'info');
  } });
  pi.registerCommand('sandbox-allow', { description: 'Grant domain, read or write access', handler: async (args, ctx) => {
    const [kind, ...parts] = args.trim().split(/\s+/);
    if (kind === 'local' && !parts.length) {
      const failure = await grantLocalPorts(ctx, 'You asked for local ports with /sandbox-allow local.');
      if (failure) ctx.ui.notify(failure.reason, 'warning');
      else if (localPortsAllowed(effectivePolicy(ctx.cwd), allowances)) ctx.ui.notify('Local ports are allowed. See /sandbox.', 'info');
      return;
    }
    if (!['domain', 'read', 'write'].includes(kind) || !parts.length) {
      ctx.ui.notify('Usage: /sandbox-allow <domain|read|write> <target>, or /sandbox-allow local', 'error'); return;
    }
    const target = grantRule(kind, parts.join(' '), ctx.cwd, true);
    const failure = await grant(kind as 'domain' | 'read' | 'write', target, ctx, 'Review an additional permission rule. Existing grants remain.');
    if (failure) ctx.ui.notify(failure.reason, 'warning');
  } });
}
