// Release selection runs only on an explicit installer request, never at launch.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = 'jongstra/pion';
const stable = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

async function latest() {
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { 'User-Agent': 'Pion-installer' }, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
  const release = await response.json();
  if (release.draft !== false || release.prerelease !== false ||
      typeof release.tag_name !== 'string' || !stable.test(release.tag_name))
    throw new Error('GitHub did not return a stable Pion release.');
  return release.tag_name;
}

/** @param {string} tag */
function install(tag) {
  // A tag must never resolve to a branch of the same name. Leave the caller's
  // index, branches, tags and uncommitted changes alone, even from a Git hook.
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE']) delete env[key];
  const cwd = mkdtempSync(join(tmpdir(), 'pion-release-'));
  const opts = { cwd, env, stdio: /** @type {const} */ ('inherit') };
  try {
    console.log(`==> Fetching Pion ${tag} from GitHub`);
    execFileSync('git', ['init', '-q', '--template='], opts);
    const ref = `refs/tags/${tag}`;
    execFileSync('git', ['fetch', '-q', '--depth=1', '--no-tags', '--no-recurse-submodules',
      `https://github.com/${repo}.git`, `${ref}:${ref}`], opts);
    execFileSync('git', ['checkout', '-q', '--detach', ref], opts);
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    if (pkg.name !== 'pion' || pkg.version !== tag.slice(1)) throw new Error('The tag and package version disagree.');
    execFileSync('sh', ['install.sh'], opts);
    // Older releases tell users to pull in the temporary checkout.
    if (!existsSync(join(cwd, 'scripts/install-release.mjs')))
      console.log('For updates, run sh install.sh --stable in your original checkout.');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const [mode, tag, ...extra] = process.argv.slice(2);
try {
  if (mode === '--stable' && tag === undefined) install(await latest());
  else if (mode === '--tag' && tag && !extra.length && stable.test(tag.replace(/-rc\.(?:0|[1-9]\d*)$/, ''))) install(tag);
  else throw new Error('Use --stable or --tag with an exact version such as v1.0.0-rc.5.');
} catch (error) {
  console.error('ERROR:', error instanceof Error ? error.message : String(error));
  if (mode === '--stable') console.error(`See https://github.com/${repo}/releases or use sh install.sh --tag TAG.`);
  process.exitCode = 1;
}
