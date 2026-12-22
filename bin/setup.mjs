#!/usr/bin/env node
// The terminal side of `pion setup` (lib/setup.mjs). The launcher starts it
// with Pion's config folder in place. --offer is for install.sh: ask first,
// and say nothing where nobody can answer.
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { agentDirectory, inContainer } from '../lib/paths.mjs';
import { SetupStopped, setup } from '../lib/setup.mjs';

/** One question. A reader per question gives the terminal back in between, so
 * Ctrl+C works while setup waits for a server.
 * @param {string} question @param {boolean} [hidden] @returns {Promise<string | null>} */
function prompt(question, hidden = false) {
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  if (hidden) process.stdout.write(question);
  const reader = createInterface({ input: process.stdin, output: hidden ? silent : process.stdout, terminal: true, historySize: 0 });
  return new Promise(resolve => {
    reader.once('close', () => { if (hidden) process.stdout.write('\n'); resolve(null); });
    reader.question(hidden ? '' : question, answer => { resolve(answer); reader.close(); });
  });
}

const args = process.argv.slice(2), offer = args[0] === '--offer';
const terminal = process.stdin.isTTY && process.stdout.isTTY;
try {
  if (args.length > (offer ? 1 : 0)) throw new SetupStopped('Usage: pion setup');
  if (offer && (!terminal || process.env.CI || inContainer())) process.exit(0);
  if (!terminal) throw new SetupStopped('pion setup asks questions, so run it in a terminal. To edit the settings yourself, see docs/reference.md, "Set up a local model".');
  if (offer && !/^(y(es)?)?$/i.test((await prompt('\nSet up a model now? [Y/n] '))?.trim() ?? 'n')) throw new SetupStopped('Skipped. Run pion setup whenever you like.');
  await setup({ agentDir: agentDirectory(), templates: fileURLToPath(new URL('../templates/agent/', import.meta.url)), io: {
    say: (...lines) => console.log(lines.join('\n')), ask: question => prompt(question), secret: question => prompt(question, true),
    progress: line => process.stdout.write(`\r\x1b[K${line}`),
  } });
} catch (error) {
  if (!(error instanceof SetupStopped)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
