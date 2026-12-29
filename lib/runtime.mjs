import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkExtensionManifest, enableStartupCache, PI_CLI } from './extension-check.mjs';
import { startInput } from './startup-input.mjs';
import { bindStartupEditor } from './startup-editor.mjs';
import { limitRun } from './model-transport.mjs';
checkExtensionManifest();
// Pion performs discovery only for configured endpoints; avoid ambient catalog refreshes.
process.env.PI_OFFLINE = '1';
// Mandatory Node preload: hooks swallowed by Pi cannot serve as authorization.
// Use one entry in every layout. Upstream's .bin/pi has a private copy
// of ModelRuntime the preload cannot patch. The installed shim delegates
// to the modular CLI, but is still reserved for plain pi.
const modularCli = realpathSync(fileURLToPath(new URL(`../${PI_CLI}`, import.meta.url)));
let entry = '';
try { entry = realpathSync(process.argv[1] || ''); } catch { /* missing entry: refused below */ }
if (entry !== modularCli) {
  throw new Error(`Pion: Pi must start from its modular entry (${modularCli}); refusing to run without model authorization.`);
}
// Don't pass the preload on to any workers or commands.
const flag = `--import=${import.meta.url}`;
process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS || '').replace(flag, '').trim();
// Take the terminal before loading Pi and the sandbox. Model discovery
// waits for the runtime checks and approved endpoint snapshot below.
const bindInput = startInput();
// Reuse existing private bytecode before the expensive imports. Only a
// fresh chat is known to be interactive yet. Print runs never create a cache.
if (bindInput || process.send) enableStartupCache(undefined, { create: !!bindInput });
const [
  { startupArgs }, { modelConfiguration, enforceModelPolicy, loadModelPolicy }, { requireSandbox, sandboxState },
  { startDiscovery }, { resumeLauncher, sessionRestrictions },
] = await Promise.all([
  import('./pi-models.mjs'), import('./model-policy.mjs'), import('./sandbox-state.mjs'),
  import('./model-discovery.mjs'), import('./session-options.mjs'),
]);
const args = process.argv.slice(2), parsed = startupArgs(args);
// Pi extracts --agent-dir before parsing the remaining arguments. Recheck
// the effective switches here even if the launcher saw a literal value.
if (parsed.projectTrustOverride || parsed.unknownFlags.has('no-sandbox')) {
  throw new Error('Pion requires sandboxing and disallows --approve.');
}
const config = modelConfiguration(), policy = loadModelPolicy(config);
const restrictions = sessionRestrictions();
// Pi's text mode still draws a screen on a terminal unless printing.
const screen = process.stdin.isTTY && process.stdout.isTTY && !parsed.print && (parsed.mode === undefined || parsed.mode === 'text') &&
  !parsed.help && !parsed.version && parsed.listModels === undefined && parsed.export === undefined;
// A picker can outlive the catalog. Discover once after selection instead
// of using a pre-selection snapshot or contacting servers on cancel.
// Only an interactive launch through Pion can start a catalog lookup here.
if (screen && process.send && !parsed.resume && !parsed.diagnostics.length && !args.includes('--agent-dir') && !args.some(arg => arg.startsWith('@'))) {
  startDiscovery(config, restrictions.onlyProvider);
}
// A picker or resumed chat can initialize a missing cache now.
if (!bindInput && screen && process.send) enableStartupCache();
const { DefaultResourceLoader, InteractiveMode, ModelRuntime, SettingsManager } = await import('@earendil-works/pi-coding-agent');
const { enforceContextPolicy, linkRefusal } = await import('./context-files.mjs');
const { enforceNoUpload } = await import('./no-upload.mjs');
const { cleanConsole, cleanPrintOutput, enforceTerminalPolicy } = await import('./terminal-output.mjs');
const { Image, TuiMainScreen, TuiAltScreen, ProcessTerminal } = await import('@earendil-works/pi-tui');
if (process.env.PI_TIMING === '1') process.stderr.write(`Pion child and imports ${Math.round(performance.now())} ms\n`);
sandboxState.runSignal = limitRun(process.env);
enforceModelPolicy(ModelRuntime, policy, requireSandbox);
enforceContextPolicy(DefaultResourceLoader);
enforceTerminalPolicy(TuiMainScreen, TuiAltScreen, Image);
enforceNoUpload(InteractiveMode);
if (screen) {
  // Default only for Pion. Explicit false, header, true and --verbose
  // keep their Pi meanings, without migrating the user's settings file.
  const quietStartup = SettingsManager.prototype.getQuietStartup;
  SettingsManager.prototype.getQuietStartup = function () {
    return this.getSettings().quietStartup === undefined ? 'header' : quietStartup.call(this);
  };
  Object.defineProperty(InteractiveMode, 'pionEditor', { value: bindStartupEditor });
  bindInput?.(InteractiveMode, ProcessTerminal);
}
// A print run needs the client immediately. Overlap its local import with
// the OS probe. Pi still owns client creation and reports any import error.
if (parsed.print || parsed.mode === 'json') {
  sandboxState.duringProbe = () => {
    void import('@earendil-works/pi-ai/api/openai-completions').catch(() => {});
  };
}
Object.defineProperty(InteractiveMode, 'pionLauncher', { value: resumeLauncher(restrictions, parsed) });
// Both screens are filtered line by line. Also clean every other print
// destination, including lists, warnings and errors.
if (!screen) cleanPrintOutput(process.stdout);
cleanPrintOutput(process.stderr);
cleanConsole(console, process.stdout);
// pi reads @file arguments with the user's rights and sends them to the model.
const refusal = args.map(arg => linkRefusal(arg, process.cwd())).find(Boolean);
if (refusal) { process.stderr.write(`ERROR: ${refusal}\n`); process.exit(1); }
