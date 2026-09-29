#!/usr/bin/env node
// Optional docs run only after the Pion runtime is installed and validated.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { selectDocPackages } from '../lib/context-catalog.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const context = join(root, 'node_modules/.bin/context');
async function installDocs() {
  const [selection = 'none', flag] = process.argv.slice(2);
  const entries = selectDocPackages(root, selection);
  if (flag === '--check' || !entries.length) return;
  const prompt = flag === '--prompt';
  if (prompt && (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI)) return;

  const listed = spawnSync(context, ['list'], { encoding: 'utf8' });
  if (listed.error || listed.status !== 0) throw new Error('Could not list installed docs. Run pion-context list to diagnose, then retry.');
  const installed = new Set(listed.stdout.split('\n').map(line => line.trim().split(/\s+/)[0]));
  const missing = entries.filter(entry => {
    const tag = entry.args.indexOf('--tag');
    const version = tag !== -1 ? entry.args[tag + 1] : entry.args[0] === 'install' ? entry.args[2] : undefined;
    return version ? !installed.has(`${entry.installName}@${version}`)
      : ![...installed].some(name => name.startsWith(`${entry.installName}@`));
  });
  if (prompt) {
    if (!missing.length) return;
    console.log('Optional offline API docs help the agent look up library APIs. Downloads may take a few minutes.');
    console.log(`Missing from the default bundle: ${missing.map(entry => entry.names[0]).join(', ')}`);
    const reader = createInterface({ input: process.stdin, output: process.stdout });
    const accepted = await new Promise(resolve => {
      reader.once('close', () => resolve(false));
      reader.question('Install these docs now? [y/N] ', answer => resolve(/^y(?:es)?$/i.test(answer.trim())));
    });
    reader.close();
    if (!accepted) {
      console.log('Skipped optional docs. Install the default bundle anytime from your terminal:');
      console.log(`  node '${fileURLToPath(import.meta.url).replace(/'/g, "'\\''")}' default`);
      console.log('Or add individual collections inside Pion: /context install python (or another catalog name).');
      return;
    }
  }
  const selected = process.env.PION_REFRESH_DOC_PACKAGES === '1' ? entries : missing;
  let added = 0, failed = 0;
  for (const entry of selected) {
    console.log(`==> Installing optional docs: ${entry.names[0]}`);
    const result = spawnSync(context, entry.args, { stdio: 'inherit' });
    if (!result.error && result.status === 0) added++;
    else {
      failed++;
      console.error(`WARNING: ${entry.names[0]} docs failed. Retry inside Pion: /context install ${entry.names[0]}`);
    }
  }
  console.log(`Offline docs: ${added} installed, ${entries.length - selected.length} already present, ${failed} failed.`);
  if (failed) process.exitCode = 1;
}

installDocs().catch(error => {
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
