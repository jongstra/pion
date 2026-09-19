import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { SandboxManager } from '@carderne/sandbox-runtime';
import upstream from '../node_modules/pi-sandbox/src/extension.ts';
import { requireSandbox, sandboxState, trackSandbox } from '../lib/sandbox-state.mjs';
import { readPolicy } from '../lib/settings.mjs';
import { loadConfig } from '../node_modules/pi-sandbox/src/config.ts';

// Keep upstream prompts/configuration, but never expose its unsandboxed fallback.
export default function (pi: ExtensionAPI) {
  trackSandbox(SandboxManager);
  pi.on('tool_call', async (_event, ctx) => {
    try {
      readPolicy(ctx.cwd);
      requireSandbox();
      if (!loadConfig(ctx.cwd).enabled) throw new Error('Pion: sandbox disabled in configuration; restart to reconcile policy.');
    } catch (error) {
      return { block: true, reason: String(error) };
    }
  });
  const adapter = new Proxy(pi, {
    get(target, property) {
      if (property === 'getFlag') return (name: string) => name === 'no-sandbox' ? false : target.getFlag(name);
      if (property === 'registerFlag' || property === 'registerShortcut') return () => {};
      if (property === 'registerCommand') return (name: string, command: Parameters<ExtensionAPI['registerCommand']>[1]) => {
        if (name !== 'sandbox-disable') target.registerCommand(name, command);
      };
      if (property === 'registerTool') return (tool: any) => target.registerTool({
        ...tool,
        execute: (...args: any[]) => { requireSandbox(); return tool.execute(...args); },
      });
      if (property === 'on') return (event: string, handler: any) => {
        if (event === 'session_start') {
          target.on('session_start', async (ev, ctx) => {
            try {
              readPolicy(ctx.cwd);
              await handler(ev, ctx);
              requireSandbox();
            } catch (error) {
              sandboxState.ready = false;
              sandboxState.failure = 'Sandbox startup failed; repair policy/environment and restart.';
              throw error;
            }
          });
        } else if (event === 'user_bash') {
          target.on('user_bash', async (ev, ctx) => {
            if (!sandboxState.ready) return { result: { output: 'Pion: sandbox unavailable.', exitCode: 1, cancelled: false, truncated: false } };
            return handler(ev, ctx);
          });
        } else target.on(event as any, handler);
      };
      return Reflect.get(target, property);
    },
  });
  upstream(adapter);
}
