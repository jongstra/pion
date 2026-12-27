import { parseArgs, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { toolRows } from './tool-output.ts';
import { audit } from '../lib/audit.mjs';
import type { Grant } from '../lib/git-remote.mjs';
import { effectiveAccess } from '../lib/mode.mjs';
import { applyToolModifiers } from '../lib/pi-session.mjs';

const tool = 'git_remote';

export function registerGitRemote(pi: ExtensionAPI, status: (ctx: ExtensionContext) => void) {
  let grant: Grant | undefined, running: AbortController | undefined;
  const args = parseArgs(process.argv.slice(2));
  const selected = !args.noTools && applyToolModifiers([tool], args.tools ?? []).includes(tool);
  const unavailable = (ctx: ExtensionContext) => {
    if (!selected || ctx.mode === 'tui' && !pi.getAllTools().some(t => t.name === tool)) return 'excluded';
    if (ctx.mode !== 'tui' || !ctx.hasUI || !process.stdin.isTTY || !process.stdout.isTTY) return 'interactive only';
  };
  const available = (ctx: ExtensionContext) => !unavailable(ctx);
  const access = (ctx: ExtensionContext) => ({
    cwd: ctx.cwd, session: () => available(ctx) && pi.getActiveTools().includes(tool) ? ctx.sessionManager.getSessionId() : undefined,
  });
  function revoke() {
    checking = undefined;
    if (grant) audit(grant.cwd, 'revoke', { tool, kind: 'git-push', target: grant.target.host, scope: 'session' });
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
  let checking: { grant: Grant, done: Promise<boolean> } | undefined;
  async function check(ctx: ExtensionContext) {
    const previous = grant;
    if (!previous || running) return;
    const { grantStatus, stillGranted } = await import('../lib/git-remote.mjs');
    if (grant !== previous || running) return;
    const here = access(ctx);
    let valid = grantStatus(previous, here);
    if (valid === undefined) {
      if (checking?.grant !== previous) {
        checking = { grant: previous, done: stillGranted(previous, here, AbortSignal.timeout(5000)) };
        status(ctx);
      }
      const pending = checking;
      valid = await pending.done;
      if (checking !== pending || grant !== previous || running) return;
      checking = undefined;
    } else if (valid) return;
    if (!valid) revoke();
    status(ctx);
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
    ...toolRows(tool),
    name: tool, label: 'Git remote', defaultActive: false, executionMode: 'sequential',
    description: 'Request authenticated fetch or fast-forward push of the current committed branch on origin. Fetch only updates the remote-tracking ref. No other remotes, tags or force pushes.',
    parameters: Type.Object({ action: Type.Union([Type.Literal('fetch'), Type.Literal('push')]) }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      if (running) throw new Error('Another authenticated Git operation is in progress.');
      checking = undefined;
      const stop = running = new AbortController();
      const combined = AbortSignal.any([stop.signal, AbortSignal.timeout(600_000), ...(signal ? [signal] : [])]);
      try {
        if (!params || Object.keys(params).length !== 1 || !Object.hasOwn(params, 'action')) throw new Error('Only action is accepted.');
        const { gitRemote } = await import('../lib/git-remote.mjs');
        const result = await gitRemote(params.action, access(ctx), grant, async request => {
          revoke();
          status(ctx);
          pi.events.emit('request-attention', { message: 'Git permission required' });
          const { review } = await import('../lib/git-review.mjs');
          return review(ctx, request, combined);
        }, combined);
        combined.throwIfAborted();
        grant = result.grant;
        status(ctx);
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
  return { unavailable, reset, sync, pending: () => !!checking && checking.grant === grant, branch: () => grant?.target.branch };
}
