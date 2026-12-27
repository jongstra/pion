// Pion's own config folder (~/.pion/agent), as every start (prepareConfigHome)
// and install.sh (bin/prepare-config.mjs) get it ready. Missing files are added,
// never over one that is there. A start says what it changes in the user's
// files: `enabledModels` globs, the request settings (once), and a sandbox.json
// that does not parse, which is made anew. Only bringing a sandbox.json up to
// the current defaults is silent.
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadEndpoints, saveEndpoint } from './endpoints.mjs';
import { withProfileLock } from './profile-lock.mjs';
import { materializeProfile } from './mode.mjs';
import { SERVERS, preferredServer, thisMachine } from './model-servers.mjs';
import { refreshNotes, refreshRequestSettings, updateJson, widenModelGlobs } from './settings.mjs';

/** @typedef {import('./model-servers.mjs').Server} Server */

/** The files with a template in templates/agent. */
export const CONFIG_FILES = ['models.json', 'auth.json', 'settings.json', 'AGENTS.md'];

/** Give a new install this server, in the place of the template's.
 * @param {string} agentDir @param {Pick<Server, 'id' | 'baseUrl' | 'model'>} server */
export function startWith(agentDir, { id, baseUrl, model }) {
  if (!saveEndpoint(agentDir, id, baseUrl, true)) throw new Error(`Could not save ${id} in ${join(agentDir, 'models.json')}.`);
  updateJson(join(agentDir, 'auth.json'), keys => { delete keys.unsloth; keys[id] = { type: 'api_key', key: 'unused' }; });
  updateJson(join(agentDir, 'settings.json'), settings => {
    Object.assign(settings, { defaultProvider: id, defaultModel: model, enabledModels: [`${id}/**`] });
  });
}

/** Copy the templates that are missing, never over a file. Without models.json
 * Pion registers no endpoints and pi falls back to its built-in provider
 * catalog, where a stray GEMINI_API_KEY in the environment would route
 * sessions to an external provider.
 * Pion's templates name Unsloth Studio, which runs everywhere. A new install on
 * a machine that suits another server gets that one. An organization's templates
 * name its own server and are copied as they are.
 * @param {string} agentDir @param {string} templates @param {{ machine?: import('./model-servers.mjs').Machine, servers?: Server[] }} [options]
 * @returns {{ added: string[], fresh: boolean }} the files it added, and whether this is a new install with Pion's own templates */
export function seedConfig(agentDir, templates, { machine, servers = SERVERS } = {}) {
  mkdirSync(agentDir, { recursive: true });
  const added = CONFIG_FILES.filter(file => !existsSync(join(agentDir, file)));
  for (const file of added) copyFileSync(join(templates, file), join(agentDir, file));
  // auth.json holds the real org API key, and session transcripts live in this
  // folder: owner-only, every time (a copy inherits the umask).
  chmodSync(agentDir, 0o700);
  chmodSync(join(agentDir, 'auth.json'), 0o600);
  const fresh = ['models.json', 'auth.json', 'settings.json'].every(file => added.includes(file)) &&
    isDeepStrictEqual(loadEndpoints(templates), SERVERS.filter(({ id }) => id === 'unsloth').map(({ id, baseUrl }) => ({ id, baseUrl })));
  const server = fresh && servers.find(({ id }) => id === preferredServer(machine ?? thisMachine()));
  if (server) startWith(agentDir, server);
  return { added, fresh };
}

/** Get the folder ready for a start of Pion.
 * @param {string} agentDir @param {string} templates @param {(...lines: string[]) => void} say */
export function prepareConfigHome(agentDir, templates, say) {
  const settings = join(agentDir, 'settings.json'), profile = join(agentDir, 'sandbox.json');
  withProfileLock(profile, () => {
    seedConfig(agentDir, templates);
    // Both leave a file that does not parse alone: pi reports it.
    try {
      // `lmstudio/*` never crosses a `/`, so namespaced model ids fell out of
      // scope and sessions started on the wrong model. Idempotent.
      if (widenModelGlobs(settings)) say('NOTE: widened enabledModels globs to "provider/**" so namespaced model ids resolve.');
      const notes = refreshNotes(refreshRequestSettings(settings, join(templates, 'settings.json')));
      if (notes.length) {
        say(`NOTE: Pion's settings for a slow model server in ${settings}:`, ...notes.map(note => `      ${note}`),
          '      What these do: docs/reference.md, "Default model and curation".');
      }
    } catch (error) {
      say(`NOTE: Pion could not update ${settings} (${error instanceof Error ? error.message : error}).`,
        `      Compare it with ${join(templates, 'settings.json')} by hand.`);
    }

    // The global profile is the closed baseline (org endpoints only); a project
    // elevates from it through its own profile under <agentDir>/projects/, never
    // from the repository. Reconciling is monotonic: new org denials reach
    // existing installs, the user's grants are kept.
    if (materializeProfile(profile, 'closed').corrupt) {
      // Healing a file that does not parse is right; doing it silently is not.
      say(`NOTE: ${profile} did not parse and was rebuilt from the Pion`,
        '      base profile. Any domains you had added there by hand are gone: re-add them',
        '      and check the JSON is valid (a trailing comma is the usual culprit).');
    }
  });
}
