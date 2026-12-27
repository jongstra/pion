#!/usr/bin/env node
// For install.sh: fill Pion's config folder from the templates and say what
// was done with each file. Every start does part of this too (config-home.mjs):
// missing files, the request settings and the profile. Only here: a newer
// default AGENTS.md, and a model server outside the container Pion runs in.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refreshAgentInstructions } from '../lib/agent-instructions.mjs';
import { CONFIG_FILES, seedConfig, startWith } from '../lib/config-home.mjs';
import { loadEndpoints } from '../lib/endpoints.mjs';
import { fileStamp } from '../lib/file-stamp.mjs';
import { withProfileLock } from '../lib/profile-lock.mjs';
import { materializeProfile } from '../lib/mode.mjs';
import { SERVERS, recognize } from '../lib/model-servers.mjs';
import { agentDirectory, inContainer } from '../lib/paths.mjs';
import { refreshNotes, refreshRequestSettings } from '../lib/settings.mjs';

const agentDir = agentDirectory(), templates = fileURLToPath(new URL('../templates/agent/', import.meta.url));
const file = (/** @type {string} */ name) => join(agentDir, name);
const say = (/** @type {string[]} */ ...lines) => console.log(lines.join('\n'));

const versions = () => ['models.json', 'auth.json', 'settings.json']
  .map(name => fileStamp(statSync(file(name), { bigint: true, throwIfNoEntry: false }))).join('/');

const initial = withProfileLock(file('settings.json'), () => {
  // First, so that a folder this leaves half filled is still recognized as Pion's.
  mkdirSync(agentDir, { recursive: true });
  chmodSync(agentDir, 0o700);
  if (!existsSync(file('.pion-agent'))) writeFileSync(file('.pion-agent'), 'pion-agent-v1\n', { flag: 'wx' });

  if (existsSync(file('sandbox.json'))) say(`==> Pion sandbox profile exists, leaving untouched: ${file('sandbox.json')}`);
  else {
    say(`==> Writing closed sandbox profile to ${file('sandbox.json')}`);
    materializeProfile(file('sandbox.json'), 'closed');
  }

  say(`==> Copying config templates from templates/agent/ into ${agentDir} (edit these)`);
  const { added, fresh } = seedConfig(agentDir, templates);
  for (const name of CONFIG_FILES) {
    const path = file(name), template = join(templates, name);
    try {
      if (added.includes(name)) say(`    ${path}`);
      else if (name === 'settings.json') {
        const notes = refreshNotes(refreshRequestSettings(path, template));
        if (notes.length) say(`    ${path} exists. Pion's settings for a slow model server:`, ...notes.map(note => `      ${note}`));
        else say(`    ${path} exists, leaving untouched`);
      } else if (name === 'AGENTS.md') {
        const outcome = refreshAgentInstructions(path, template);
        if (outcome === 'updated') say(`    ${path} updated to the new default (it was an unchanged older default)`);
        else if (outcome === 'current') say(`    ${path} is up to date`);
        else say(`    ${path} has your own edits, leaving untouched.`, `      Compare with ${template} and merge anything you want by hand.`);
      } else say(`    ${path} exists, leaving untouched`);
    } catch { console.error(`    WARNING: could not bring ${path} up to date; compare it with ${template} by hand.`); }
  }
  return fresh ? versions() : undefined;
});

// Only for a new install with Pion's own templates. Never hold a lock
// during discovery or replace a choice made while it was running.
if (initial) {
  const server = process.env.PION_LMSTUDIO_URL ? { ...known('lmstudio'), baseUrl: process.env.PION_LMSTUDIO_URL }
    : inContainer() ? await serverOnHost() : undefined;
  withProfileLock(file('settings.json'), () => {
    if (initial !== versions()) return say('    Keeping the settings changed during installation.');
    if (server) startWith(agentDir, server);
    const [{ id, baseUrl }] = loadEndpoints(agentDir);
    say(`    Model server: ${known(id).name} at ${baseUrl}. To choose another: pion setup`);
  });
}

/** @param {string} id @returns {import('../lib/model-servers.mjs').Server} */
function known(id) { return /** @type {any} */ (SERVERS.find(server => server.id === id)); }

/** In a container "localhost" is the container itself. Which address reaches the
 * host depends on the engine (Docker Desktop or docker-in-WSL) and the
 * container's network, and names lie: Docker Desktop's entry for
 * host.docker.internal leaks through WSL DNS even when the engine is
 * docker-in-WSL. So try them: Docker Desktop's proxy for every server, and for
 * LM Studio also the relay (templates/lmstudio-relay.service), on the
 * container's own gateway and on docker's default bridge (also reachable from
 * compose and custom networks). */
async function serverOnHost() {
  const gateway = /^default via (\S+)/m.exec(spawnSync('ip', ['route'], { encoding: 'utf8' }).stdout ?? '')?.[1];
  const onHost = (/** @type {string} */ url) => url.replace('localhost', 'host.docker.internal');
  const candidates = SERVERS.flatMap(server => [onHost(server.baseUrl),
    ...(server.id === 'lmstudio' ? [`http://${gateway ?? '172.17.0.1'}:11234/v1`, 'http://172.17.0.1:11234/v1'] : [])].map(baseUrl => ({ ...server, baseUrl })));
  const states = await Promise.all(candidates.map(server => recognize(server, server.baseUrl)));
  const found = candidates[states.indexOf('running')];
  if (found) return found;
  // It may only be off right now.
  console.error('    NOTE: no model server on the host answered from this container. Pion will look for Unsloth Studio there.\n' +
    "          See docs/reference.md 'Dev containers and a model server on the host'.");
  return { ...known('unsloth'), baseUrl: onHost(known('unsloth').baseUrl) };
}
