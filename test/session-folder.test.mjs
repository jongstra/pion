// pi reads `sessionDir` from a project's .pi/settings.json before its own
// trust check, so a clone could move session transcripts into the repository
// or any folder the user can write. The launcher overrules it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_DIR_ENV, defaultSessionFolder, matchesSession, pinnedSessionFolder } from '../lib/session-folder.mjs';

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

test('session identity comes from the first parsed entry within the pinned header limit', t => {
  const { root } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'chat.jsonl');
  const header = JSON.stringify({ type: 'session', id: 'alpha' });
  assert.equal(matchesSession(file, 'alpha'), false);
  assert.equal(matchesSession(root, 'alpha'), false);
  for (const prefix of ['', '\ninvalid\r\n', ' '.repeat(4095)]) {
    writeFileSync(file, prefix + header);
    assert.ok(matchesSession(file, 'alpha'));
    assert.equal(matchesSession(file, 'alph'), false);
  }
  writeFileSync(file, '{"type":"message","id":"alpha"}\n' + header);
  assert.equal(matchesSession(file, 'alpha'), false);
  writeFileSync(file, header.padStart(1024 * 1024));
  assert.ok(matchesSession(file, 'alpha'));
  writeFileSync(file, header.padStart(1024 * 1024 + 1));
  assert.equal(matchesSession(file, 'alpha'), false);
});

test('protection checks follow Pi markers across chunks, ignore quoted text and never repair a partial file', t => {
  const { root } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'chat.jsonl');
  const header = '{"type":"session","id":"chat"}\n';
  const ordinary = '{"type":"custom","customType":"pion-sensitive","data":true}\n';
  const strict = '{"type":"custom","customType":"pion-sensitive-strict","data":true}\n';
  const leave = ordinary.replace('true', 'false');
  const message = JSON.stringify({ type: 'message', content: 'π'.repeat(80000) + leave }) + '\n';
  const prefix = header + ordinary;
  const body = prefix + ' '.repeat(65536 - prefix.length - 37) + strict + message + 'pion-sensitive\n';
  writeFileSync(file, body);
  assert.ok(matchesSession(file, 'chat', 'strict'));
  assert.equal(matchesSession(file, 'chat', '1'), false);
  writeFileSync(file, body + leave);
  assert.ok(matchesSession(file, 'chat', false));
  writeFileSync(file, body + leave + ordinary.replace('pion-', 'pion\\u002d'));
  assert.ok(matchesSession(file, 'chat', '1'));
  writeFileSync(file, body.trimEnd());
  assert.equal(matchesSession(file, 'chat', 'strict'), false);
  assert.equal(readFileSync(file, 'utf8'), body.trimEnd());
});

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

test('local discovery uses the saved project even when two default session folders collide', async t => {
  const { root, agent, cwd } = setup();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const nested = join(cwd, 'app'), sibling = cwd + '-app';
  mkdirSync(nested);
  mkdirSync(sibling);
  const dir = defaultSessionFolder(sibling, agent);
  assert.equal(defaultSessionFolder(nested, agent), dir);

  const other = SessionManager.create(nested);
  other.appendMessage({ role: 'user', content: 'nested', timestamp: Date.now() });
  const foreign = other.getSessionFile();
  assert.ok(foreign);
  assert.deepEqual(SessionManager.continueRecent(sibling).getEntries(), []);
  const mine = SessionManager.create(sibling);
  mine.appendMessage({ role: 'user', content: 'sibling', timestamp: Date.now() });
  const older = mine.getSessionFile();
  assert.ok(older);
  utimesSync(older, 1, 1);
  for (const storage of [undefined, dir]) {
    assert.equal(SessionManager.continueRecent(sibling, storage).getSessionFile(), older);
    assert.equal(SessionManager.findById(sibling, other.getSessionId(), storage), undefined);
    assert.equal(SessionManager.findById(sibling, mine.getSessionId(), storage), older);
    /** @type {string[]} */
    const partial = [];
    const local = await SessionManager.list(sibling, storage, (_done, _total, rows) => {
      if (rows) partial.push(...rows.map(row => row.cwd));
    });
    assert.deepEqual(local.map(s => s.path), [older]);
    assert.ok(partial.length && partial.every(path => path === sibling));
  }
  assert.equal(SessionManager.open(foreign).getCwd(), nested);
  assert.deepEqual((await SessionManager.listAll()).map(s => s.cwd).sort(), [nested, sibling].sort());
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
