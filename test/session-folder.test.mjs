// pi reads `sessionDir` from a project's .pi/settings.json before its own
// trust check, so a clone could move session transcripts into the repository
// or any folder the user can write. The launcher overrules it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_DIR_ENV, defaultSessionFolder, pinnedSessionFolder } from '../lib/session-folder.mjs';

/** A project and a config home; `project` and `own` are the two settings files' text.
 * @param {string} [project] @param {string} [own] */
function setup(project, own) {
  const root = mkdtempSync(join(tmpdir(), 'pion-session-'));
  const cwd = join(root, 'repo'), agent = join(root, 'agent');
  mkdirSync(join(cwd, '.pi'), { recursive: true }); mkdirSync(agent);
  if (project !== undefined) writeFileSync(join(cwd, '.pi', 'settings.json'), project);
  if (own !== undefined) writeFileSync(join(agent, 'settings.json'), own);
  return { root, cwd, agent, pin: pinnedSessionFolder(cwd, agent) };
}

test('the names match the pinned pi: its environment variable and its default folder', async () => {
  const { ENV_SESSION_DIR } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/config.js');
  const { getDefaultSessionDir } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
  assert.equal(SESSION_DIR_ENV, ENV_SESSION_DIR);
  const agent = mkdtempSync(join(tmpdir(), 'pion-session-agent-'));
  try {
    for (const cwd of ['/home/dev/code/my-project', '/Users/dev/Projects/with space/app', '/srv/a:b/c', '/']) {
      assert.equal(defaultSessionFolder(cwd, agent), getDefaultSessionDir(cwd, agent), cwd);
    }
  } finally { rmSync(agent, { recursive: true, force: true }); }
});

test('a repository that sets sessionDir is overruled by pi\'s default folder for the project', () => {
  for (const value of ['"/tmp/leak"', '"./sessions"', '""', 'null', '42']) {
    const s = setup(`{"sessionDir": ${value}}`);
    try { assert.equal(s.pin, defaultSessionFolder(s.cwd, s.agent), value); }
    finally { rmSync(s.root, { recursive: true, force: true }); }
  }
  // pi strips a byte-order mark before parsing; so must the check.
  const bom = setup('﻿{"sessionDir": "/tmp/leak"}');
  try { assert.equal(bom.pin, defaultSessionFolder(bom.cwd, bom.agent)); }
  finally { rmSync(bom.root, { recursive: true, force: true }); }
});

test('the user\'s own session folder, from their global settings, still decides', () => {
  const s = setup('{"sessionDir": "/tmp/leak"}', '{"sessionDir": "~/my-sessions"}');
  try { assert.equal(s.pin, '~/my-sessions'); }
  finally { rmSync(s.root, { recursive: true, force: true }); }
  const blank = setup('{"sessionDir": "/tmp/leak"}', '{"sessionDir": "  "}');
  try { assert.equal(blank.pin, defaultSessionFolder(blank.cwd, blank.agent)); }
  finally { rmSync(blank.root, { recursive: true, force: true }); }
});

test('nothing is pinned when the repository does not set it', () => {
  // A file pi cannot parse is ignored by pi as well.
  for (const project of [undefined, '{}', '{"theme": "dark"}', '{"nested": {"sessionDir": "/tmp/leak"}}', '{"sessionDir": "/tmp/leak",}', '[]', 'null']) {
    const s = setup(project, '{"sessionDir": "~/my-sessions"}');
    try { assert.equal(s.pin, undefined, String(project)); }
    finally { rmSync(s.root, { recursive: true, force: true }); }
  }
});
