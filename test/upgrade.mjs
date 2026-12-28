// Exercise the real previous installer in a disposable home. Needs Git history
// and npm packages, so this runs separately from the offline unit tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PI_PACKAGE } from '../lib/extension-check.mjs';

const root = dirname(import.meta.dirname);
const [previous, from] = process.argv.includes('--stable')
  ? ['b203a9f144e4a6ac14b4f9c5063e8049228a2611', '0.9.4']
  : ['196f98c93b469e04fd2e0adb8a5555294f60792b', '1.0.0-rc.5'];
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pion-upgrade-')));
const home = join(temp, 'home'), old = join(temp, 'previous'), project = join(home, 'work');
const agent = join(home, '.pion/agent'), dist = join(home, '.pion/dist');
// Never inherit custom install destinations or start discovery during a test.
const env = {
  PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), PI_OFFLINE: '1', PION_AUTOSTART_LMS: '0',
  PION_LMSTUDIO_URL: 'http://127.0.0.1:1/v1', npm_config_cache: process.env.npm_config_cache,
  npm_config_offline: process.env.npm_config_offline, npm_config_update_notifier: 'false',
};
const install = (/** @type {string} */ cwd) =>
  execFileSync('sh', ['install.sh'], { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });
const version = () => execFileSync(join(home, '.local/bin/pion'), ['--version'], { cwd: project, env, encoding: 'utf8' }).split('\n')[0];
const read = (/** @type {string} */ file) => readFileSync(file, 'utf8');

try {
  mkdirSync(old);
  mkdirSync(project, { recursive: true });
  const archive = join(temp, 'previous.tar');
  execFileSync('git', ['archive', '--output', archive, previous], { cwd: root, env });
  execFileSync('tar', ['-xf', archive], { cwd: old, env });
  install(old);
  assert.ok(version().startsWith(`Pion ${from} (`));
  const cache = join(dist, '.compile-cache');
  mkdirSync(cache, { mode: 0o700 });
  writeFileSync(join(cache, 'old'), 'old bytecode');

  // Seed the old layout, independently of where the new version looks.
  const { projectStatePath } = await import(join(old, 'lib/paths.mjs'));
  const { defaultSessionFolder } = await import(join(old, 'lib/session-folder.mjs'));
  const settings = join(agent, 'settings.json'), reference = join(home, 'reference');
  mkdirSync(reference);
  const profile = projectStatePath(project, 'sandbox.json', agent);
  const preferences = projectStatePath(project, 'pion.json', agent);
  const chat = join(defaultSessionFolder(project, agent), 'fixture.jsonl');
  for (const file of [profile, chat]) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(read(settings)), defaultModel: 'fixture', enabledModels: ['lmstudio/fixture'] }));
  writeFileSync(join(agent, 'auth.json'), JSON.stringify({ lmstudio: { type: 'api_key', key: 'synthetic' } }));
  writeFileSync(join(agent, 'AGENTS.md'), 'Keep my instructions.\n');
  writeFileSync(profile, JSON.stringify({ filesystem: { allowRead: [reference] } }));
  writeFileSync(preferences, JSON.stringify({ mode: 'open', gitAuth: 'ask', dailyMode: 'restricted' }));
  const timestamp = new Date().toISOString();
  writeFileSync(chat, [
    { type: 'session', version: 3, id: 'fixture', cwd: project, timestamp },
    { type: 'message', id: 'a', parentId: null, timestamp, message: { role: 'user', content: 'Upgrade fixture', timestamp: Date.now() } },
  ].map(entry => JSON.stringify(entry) + '\n').join(''));
  const files = [settings, profile, preferences, chat, ...['models.json', 'auth.json', 'AGENTS.md', 'sandbox.json'].map(name => join(agent, name))];
  const before = files.map(read);

  install(root);
  assert.ok(!existsSync(cache), 'replacing the installation discards its private compile cache');
  const pkg = JSON.parse(read(join(root, 'package.json')));
  assert.equal(version(), `Pion ${pkg.version} (Pi ${pkg.dependencies['@earendil-works/pi-coding-agent']})`);
  files.forEach((file, i) => assert.equal(read(file), before[i], `Upgrade changed ${file}`));
  // The new runtime must also find the saved state without being told its path.
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1' });
  const { userExceptions } = await import(join(dist, 'lib/exceptions.mjs'));
  const { effectiveAccess } = await import(join(dist, 'lib/mode.mjs'));
  const { mode, gitAuth, dailyMode } = effectiveAccess(project);
  assert.deepEqual([mode, gitAuth, dailyMode], ['open', 'ask', 'restricted']);
  assert.equal(effectiveAccess(join(home, 'new-project')).gitAuth, 'off');
  const { SessionManager } = await import(join(dist, PI_PACKAGE, 'dist/index.js'));
  const grants = userExceptions(project, { domains: [], readPaths: [], writePaths: [] });
  assert.deepEqual(grants, [{ scope: 'project', kind: 'read', value: reference }]);
  assert.equal((await SessionManager.list(project))[0]?.firstMessage, 'Upgrade fixture');
  execFileSync(process.execPath, ['--import', './test/isolate-home.mjs', 'test/installed-runtime.mjs', dist],
    { cwd: root, env, stdio: 'inherit' });
  console.log(`Upgrade from Pion ${from} to ${pkg.version} verified.`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
