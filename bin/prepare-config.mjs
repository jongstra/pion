#!/usr/bin/env node
// For install.sh: fill Pion's config folder from the templates and say what
// was done with each file. Every start does part of this too (config-home.mjs):
// missing files, the request settings and the profile. Only here: a newer
// default AGENTS.md, and LM Studio's address in a container.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refreshAgentInstructions } from '../lib/agent-instructions.mjs';
import { CONFIG_FILES, seedConfig } from '../lib/config-home.mjs';
import { loadEndpoints, saveEndpoint } from '../lib/endpoints.mjs';
import { materializeProfile } from '../lib/mode.mjs';
import { agentDirectory, inContainer } from '../lib/paths.mjs';
import { refreshNotes, refreshRequestSettings } from '../lib/settings.mjs';

const agentDir = agentDirectory(), templates = fileURLToPath(new URL('../templates/agent/', import.meta.url));
const file = (/** @type {string} */ name) => join(agentDir, name);
const say = (/** @type {string[]} */ ...lines) => console.log(lines.join('\n'));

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
const added = seedConfig(agentDir, templates);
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

// In a container "localhost" is the container itself, so the template's address
// never reaches LM Studio on the host. An existing models.json stays as it is,
// and so does a template without LM Studio: this never adds an endpoint.
const lmStudio = added.includes('models.json') && loadEndpoints(agentDir).some(({ id }) => id === 'lmstudio') &&
  (process.env.PION_LMSTUDIO_URL || inContainer() && await lmStudioOnHost());
if (lmStudio) {
  if (!saveEndpoint(agentDir, 'lmstudio', lmStudio)) throw new Error(`Could not save ${lmStudio} in ${file('models.json')}.`);
  say(`    lmstudio baseUrl -> ${lmStudio} (container/override detected)`);
}

/** Which address reaches the host depends on the engine (Docker Desktop or
 * docker-in-WSL) and the container's network, and names lie: Docker Desktop's
 * entry for host.docker.internal leaks through WSL DNS even when the engine is
 * docker-in-WSL. So try them: the relay (templates/lmstudio-relay.service) on
 * the container's own gateway, the relay on docker's default bridge (also
 * reachable from compose and custom networks), then Docker Desktop's proxy. */
async function lmStudioOnHost() {
  const gateway = /^default via (\S+)/m.exec(spawnSync('ip', ['route'], { encoding: 'utf8' }).stdout ?? '')?.[1];
  const relay = `http://${gateway ?? '172.17.0.1'}:11234/v1`;
  for (const url of [relay, 'http://172.17.0.1:11234/v1', 'http://host.docker.internal:1234/v1']) {
    if (await fetch(`${url}/models`, { signal: AbortSignal.timeout(1500) }).then(({ ok }) => ok, () => false)) return url;
  }
  // LM Studio or the relay may only be off right now: the relay is the documented setup.
  console.error('    NOTE: no LM Studio endpoint answered from this container; defaulting to the relay URL.\n' +
    "          See docs/reference.md 'Dev containers and LM Studio on Windows' for the host relay setup + verification.");
  return relay;
}
