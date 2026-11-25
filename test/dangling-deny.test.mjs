// @ts-nocheck -- fixture with dynamic imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

const root = join(import.meta.dirname, '..');
const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-dangling-')));
const cwd = join(home, 'Projects/app');
mkdirSync(cwd, { recursive: true }); mkdirSync(join(home, '.pion/agent'), { recursive: true });
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, '.pion/agent');
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
const load = p => import(pathToFileURL(join(root, p)).href);
const { buildRuntimeConfig } = await load('lib/sandbox-policy.mjs');
const { effectivePolicy } = await load('lib/policy.mjs');
const none = { domains: [], readPaths: [], writePaths: [] };

test('a denied path that is a link to nowhere does not stop the sandbox: it is named and stays closed', { skip: noClosedHome() }, () => {
  symlinkSync(join(home, 'not-mounted/kube'), join(home, '.kube'));
  symlinkSync('/nowhere/env', join(cwd, '.env'));
  symlinkSync('/nowhere/pi', join(cwd, '.pi'));
  writeFileSync(join(cwd, 'a.txt'), 'x');
  for (const platform of ['darwin', 'linux']) {
    /** @type {string[]} */ const notices = [];
    const { filesystem } = buildRuntimeConfig(effectivePolicy(cwd), none, cwd, { platform, onNotice: m => notices.push(m) });
    for (const path of [join(home, '.kube'), join(cwd, '.env'), join(cwd, '.pi')]) {
      assert.ok(notices.some(notice => notice.includes(path) && /leads nowhere/.test(notice)), `${platform}: ${path} is named`);
      assert.equal(notices.filter(notice => notice.includes(path + ' ')).length, 1, `${platform}: once`);
      // macOS closes the name itself. bubblewrap cannot mount on a link, and nothing lies behind this one.
      assert.equal(filesystem.denyRead.includes(path) || filesystem.denyWrite.includes(path), platform === 'darwin', `${platform}: ${path}`);
    }
    assert.ok(filesystem.denyRead.includes(join(home, '.ssh')), 'the other rules are as before');
    assert.ok(filesystem.allowWrite.includes(cwd));
  }
});

test('where such a link leads is closed too, and the links of an earlier look are forgotten', { skip: noClosedHome() }, () => {
  for (const path of [join(home, '.kube'), join(cwd, '.env'), join(cwd, '.pi')]) unlinkSync(path);
  // A repository can ship this: the target is made later, and then the link leads somewhere.
  mkdirSync(join(cwd, 'x'));
  symlinkSync('x/policies', join(cwd, '.pi'));
  symlinkSync('second', join(cwd, '.agents')); symlinkSync('x/agents', join(cwd, 'second'));
  symlinkSync('.env', join(cwd, '.env'));
  for (const platform of ['darwin', 'linux']) {
    /** @type {string[]} */ const notices = [];
    const { filesystem } = buildRuntimeConfig(effectivePolicy(cwd), none, cwd, { platform, onNotice: m => notices.push(m) });
    for (const path of ['.pi', '.agents', 'x/policies', 'x/agents']) assert.equal(filesystem.denyWrite.includes(join(cwd, path)), platform === 'darwin', `${platform}: ${path}`);
    assert.ok(notices.some(m => m.includes(join(cwd, '.pi'))));
  }
  for (const name of ['.pi', '.agents', '.env']) unlinkSync(join(cwd, name));
  /** @type {string[]} */ const notices = [];
  buildRuntimeConfig(effectivePolicy(cwd), none, cwd, { onNotice: m => notices.push(m) });
  assert.deepEqual(notices.filter(m => /leads nowhere/.test(m)), [], 'a link that is gone is not named again');
});
