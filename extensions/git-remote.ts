import { parseArgs, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { audit } from '../lib/audit.mjs';
import { visible } from '../lib/display.mjs';
import type { Decision, Grant, Review } from '../lib/git-remote.mjs';
import { effectiveAccess } from '../lib/mode.mjs';
import { applyToolModifiers } from '../lib/pi-session.mjs';

const tool = 'git_remote';
const once = 'Allow once', session = 'Allow later fast-forwards to this branch for this session';
const inspect = 'Review commits', diff = 'Review diff';

// Keep repository text out of the actual choices. Control characters, line
// breaks inside subjects and direction overrides must never impersonate a row.
async function review(ctx: ExtensionContext, { action, target, commits, diff: patch }: Review, signal: AbortSignal): Promise<Decision> {
  const { host, path, branch, head, old } = target;
  const destination = `${host}/${path} · origin/${branch} · SSH`;
  const title = action === 'fetch'
    ? `Fetch ${destination}?\nDownload this branch and update its tracking ref only. No merge.`
    : `Push ${destination}?\n${old ? 'Expected ' + old : 'Create only if absent'}\nNew tip  ${head} · ${commits.length} ${commits.length === 1 ? 'commit' : 'commits'}\n` +
      'Includes committed history. Project hooks, including pre-push checks, will not run.';
  const options = action === 'fetch' ? ['Cancel', once] : ['Cancel', inspect, diff, once, ...(old ? [session] : [])];
  const dialog = { signal, blockedKind: 'permission' as const };
  while (!signal.aborted) {
    const choice = await ctx.ui.select(title, options, dialog);
    if (signal.aborted) return 'cancel';
    if (choice === once) return 'once';
    if (choice === session && options.includes(session)) return 'session';
    if (choice !== diff && choice !== inspect) return 'cancel';
    let rows: string[];
    if (choice === inspect) rows = commits;
    else {
      try { rows = (await patch()).split('\n'); }
      catch { rows = ['Diff unavailable or too large. Review in your terminal before approving.']; }
    }
    const lines = rows.flatMap(row => visible(row).match(/.{1,76}/gu) ?? ['']);
    for (let i = 0; i < lines.length && !signal.aborted;) {
      const nav = await ctx.ui.select(`${choice} · lines ${i + 1}–${Math.min(lines.length, i + 10)} of ${lines.length}\n` +
        lines.slice(i, i + 10).map(line => '│ ' + line).join('\n'),
      ['Back to approval', ...(i + 10 < lines.length ? ['Next'] : []), ...(i ? ['Previous'] : [])], dialog);
      if (nav === 'Next') i += 10;
      else if (nav === 'Previous') i -= 10;
      else break;
    }
  }
  return 'cancel';
}

export function registerGitRemote(pi: ExtensionAPI, status: (ctx: ExtensionContext, branch?: string) => void) {
  let grant: Grant | undefined, running: AbortController | undefined;
  const args = parseArgs(process.argv.slice(2));
  const selected = !args.noTools && applyToolModifiers([tool], args.tools ?? []).includes(tool);
  const available = (ctx: ExtensionContext) => !!(selected && ctx.mode === 'tui' && ctx.hasUI &&
    process.stdin.isTTY && process.stdout.isTTY && pi.getAllTools().some(t => t.name === tool));
  const access = (ctx: ExtensionContext) => ({
    cwd: ctx.cwd, session: () => available(ctx) && pi.getActiveTools().includes(tool) ? ctx.sessionManager.getSessionId() : undefined,
  });
  function revoke() {
    if (grant) audit(grant.cwd, 'revoke', { tool, kind: 'git-push', target: grant.host, scope: 'session' });
    grant = undefined;
  }
  function reset() { running?.abort(); revoke(); }
  function sync(ctx: ExtensionContext) {
    reset();
    if (!ctx.mode) return;
    const enabled = effectiveAccess(ctx.cwd).gitAuth === 'ask' && available(ctx);
    const active = pi.getActiveTools();
    if (enabled === active.includes(tool)) return;
    if (!enabled) return pi.setActiveTools(active.filter(name => name !== tool));
    // At startup web.ts runs after us. Preserve the same wire order if Git
    // is switched off and back on without sending a message in between.
    const web = active.findIndex(name => name === 'web_search' || name === 'web_fetch');
    pi.setActiveTools(active.toSpliced(web < 0 ? active.length : web, 0, tool));
  }
  async function check(ctx: ExtensionContext) {
    const previous = grant;
    if (!previous || running) return;
    const { stillGranted } = await import('../lib/git-remote.mjs');
    if (!await stillGranted(previous, access(ctx), AbortSignal.timeout(5000)) && grant === previous && !running) {
      revoke();
      status(ctx);
    }
  }
  pi.on('session_shutdown', reset);
  pi.on('model_select', (_event, ctx) => {
    if (!grant && !running) return;
    reset();
    status(ctx);
  });
  pi.on('before_agent_start', async (_event, ctx) => { await check(ctx); });
  pi.on('tool_result', async (event, ctx) => {
    if (grant && ['bash', 'subagent', 'write', 'edit'].includes(event.toolName)) await check(ctx);
  });
  pi.registerTool({
    name: tool, label: 'Git remote', defaultActive: false, executionMode: 'sequential',
    description: 'Request authenticated fetch or fast-forward push of the current committed branch on origin. Fetch only updates the remote-tracking ref. No other remotes, tags or force pushes.',
    parameters: Type.Object({ action: Type.Union([Type.Literal('fetch'), Type.Literal('push')]) }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      if (running) throw new Error('Another authenticated Git operation is in progress.');
      const stop = running = new AbortController();
      const combined = AbortSignal.any([stop.signal, AbortSignal.timeout(600_000), ...(signal ? [signal] : [])]);
      try {
        if (!params || Object.keys(params).length !== 1 || !Object.hasOwn(params, 'action')) throw new Error('Only action is accepted.');
        const { gitRemote } = await import('../lib/git-remote.mjs');
        const result = await gitRemote(params.action, access(ctx), grant, async request => {
          revoke();
          status(ctx);
          pi.events.emit('request-attention', { message: 'Git permission required' });
          return review(ctx, request, combined);
        }, combined);
        combined.throwIfAborted();
        grant = result.grant;
        status(ctx, grant?.branch);
        return { content: [{ type: 'text', text: result.text }], details: {} };
      } catch (error) {
        revoke();
        if (!stop.signal.aborted) status(ctx);
        // Keep OS errors (paths, process arguments) off the wire and out of the audit.
        const reason = combined.aborted ? 'Authenticated Git stopped. Check the remote before retrying.'
          : error instanceof Error && !('code' in error) ? error.message : 'Git unavailable. Check the repository and system Git.';
        audit(ctx.cwd, 'deny', { tool, reason });
        throw new Error(reason);
      } finally { running = undefined; }
    },
  });
  return { available, reset, sync, branch: () => grant?.branch };
}
