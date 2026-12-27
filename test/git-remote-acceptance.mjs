// @ts-nocheck -- real sandbox, Git and wire protocol with a local stand-in
// for SSH. Never use a developer’s configuration, keys, agent or remote.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function testGitRemote({ base, agent, ctx, extension, load, tool, benchmark }) {
  const { endLaunch } = await load('lib/live-network.mjs');
  const { applyMode } = await load('lib/mode.mjs');
  const { gitRemote, gitTarget, stillGranted, grantStatus } = await load('lib/git-remote.mjs');
  const { shellQuote } = await load('lib/sandbox-exec.mjs');
  const { writeJson } = await load('lib/settings.mjs');
  const { projectStatePath } = await load('lib/paths.mjs');
  const cwd = join(base, 'push project'), bare = join(agent, 'remote.git'), spy = join(agent, 'test ssh');
  const unexpected = join(base, 'unexpected-hook');
  const origin = 'git@github.com:example/demo.git';
  mkdirSync(join(cwd, '.pi'), { recursive: true });
  const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: { HOME: agent, PATH: '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).toString().trim();
  const remote = (...args) => git('--git-dir=' + bare, ...args);
  const commit = text => {
    writeFileSync(join(cwd, 'file'), text + '\n');
    git('add', 'file');
    git('commit', '-qm', 'change ' + text);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'topic/demo');
  git('remote', 'add', 'origin', origin);
  git('init', '--bare', '-q', bare);
  const first = commit('one');
  git('config', 'core.sshCommand', 'touch ' + shellQuote(unexpected));
  git('config', 'remote.origin.push', 'refs/heads/topic/demo:refs/heads/another');
  git('config', 'push.followTags', 'true');
  git('tag', 'must-not-push');
  for (const name of ['pre-push', 'reference-transaction']) writeFileSync(join(cwd, '.git/hooks', name),
    `#!/bin/sh\ntouch ${shellQuote(unexpected)}\nexit 1\n`, { mode: 0o700 });
  writeFileSync(spy, `#!/bin/sh
set -eu
[ "$SSH_AUTH_SOCK" = 'fixture-socket' ]
if [ "$1" = '-o' ] && [ "$2" = 'SendEnv=GIT_PROTOCOL' ]; then shift 2; fi
[ "$1" = 'git@github.com' ]
[ "$#" = 2 ]
case "$2" in
  "git-receive-pack 'example/demo.git'") exec /usr/bin/git receive-pack ${shellQuote(bare)} ;;
  "git-upload-pack 'example/demo.git'") exec /usr/bin/git upload-pack ${shellQuote(bare)} ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });
  process.env.SSH_AUTH_SOCK = 'fixture-socket';
  let connections = 0, id = 'a';
  const access = { cwd, session: () => id };
  const connect = async host => { assert.equal(host, 'github.com'); connections++; return shellQuote(spy); };
  const signal = AbortSignal.timeout(90_000);
  const run = (action, approve, grant, via = connect) => gitRemote(action, access, grant, approve, signal, via);
  const once = async () => 'once';
  const profile = projectStatePath(cwd, 'sandbox.json');
  const policy = join(cwd, '.pi', 'policy.json');
  applyMode(cwd, 'open', undefined, { gitAuth: 'ask' });
  for (const handler of extension.handlers.get('session_start')) await handler({}, { ...ctx, cwd });
  // Unattended tools can never enter the transport, even with Git Ask saved.
  const call = params => tool('git_remote').execute('test', params, signal, undefined, { ...ctx, cwd, mode: 'print' });
  await assert.rejects(call({ action: 'push' }), /interactive/);
  await assert.rejects(call({ action: 'push', force: true }), /Only action/);
  await assert.rejects(run('push', async () => 'cancel'), /cancelled/);
  await assert.rejects(run('push', async () => 'session'), /cancelled/); // no remembered branch creation
  await assert.rejects(run('fetch', async () => 'cancel'), /cancelled/);
  assert.equal(connections, 0);
  assert.equal((await gitTarget(cwd, signal)).head, first);
  const created = await run('push', async request => {
    assert.equal(request.target.old, '');
    assert.equal(request.target.branch, 'topic/demo');
    assert.match(request.commits[0], /change one/);
    assert.match(await request.diff(), /\+one/);
    assert.match(await request.commit(first), /A\s+file/);
    return 'once';
  });
  assert.equal(created.grant, undefined);
  const ref = 'refs/heads/topic/demo', tracking = 'refs/remotes/origin/topic/demo';
  assert.equal(remote('rev-parse', ref), first);
  assert.equal(git('rev-parse', tracking), first);
  const second = commit('two');
  const { grant } = await run('push', async request => {
    assert.equal(request.target.old, first);
    assert.deepEqual(request.commits, [second + ' change two']);
    assert.match(await request.diff(), /-one\n\+two/);
    return 'session';
  });
  assert.equal(grant.tip, second);
  assert.equal(grant.target.branch, 'topic/demo');
  assert.equal(grantStatus(grant, access), true);
  assert.equal(await stillGranted(grant, access, signal), true);
  if (benchmark) {
    const sample = async check => {
      const times = [];
      for (let i = 0; i < 21; i++) {
        const start = performance.now();
        assert.equal(await check(), true);
        if (i) times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      return { samples: times.length, medianMs: (times[9] + times[10]) / 2, p95Ms: times[18] };
    };
    const full = await sample(() => stillGranted(grant, access, signal));
    const display = await sample(() => grantStatus(grant, access));
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, full, display }));
    return;
  }
  writeFileSync(join(cwd, 'file'), 'ordinary edit\n');
  assert.equal(grantStatus(grant, access), true);
  const third = commit('three');
  const next = await run('push', assert.fail, grant);
  assert.equal(next.grant.tip, third);
  assert.equal(remote('for-each-ref', '--format=%(refname)'), ref);
  assert.equal(remote('rev-parse', ref), third);
  const before = connections;
  assert.equal((await run('push', assert.fail, next.grant)).grant, next.grant, 'already at the approved tip');
  git('checkout', '-qb', 'another');
  assert.notEqual(grantStatus(next.grant, access), true);
  assert.equal(await stillGranted(next.grant, access, signal), false);
  git('checkout', '-q', 'topic/demo');
  id = 'b';
  assert.equal(grantStatus(next.grant, access), false);
  assert.equal(await stillGranted(next.grant, access, signal), false);
  id = 'a';
  const fourth = commit('four');
  // A file can leave in the history even when it is absent from both tips.
  writeFileSync(join(cwd, 'draft'), 'intermediate only\n');
  git('add', 'draft');
  git('commit', '-qm', 'add draft');
  const added = git('rev-parse', 'HEAD');
  git('rm', '-q', 'draft');
  git('commit', '-qm', 'remove draft');
  const deleted = git('rev-parse', 'HEAD');
  git('update-ref', tracking, fourth);
  await assert.rejects(run('push', async request => {
    assert.equal(request.commits.length, 2);
    assert.equal(await request.diff(), '');
    assert.match(await request.commit(added), /A\s+draft/);
    assert.match(await request.commit(deleted), /D\s+draft/);
    assert.match(await request.commit(added, true), /\+intermediate only/);
    assert.match(await request.commit(deleted, true), /-intermediate only/);
    await assert.rejects(request.commit(first), /Not an outgoing commit/);
    await assert.rejects(request.commit('--help'), /Not an outgoing commit/);
    return 'cancel';
  }), /cancelled/);
  git('update-ref', tracking, third);
  await assert.rejects(run('push', async () => { git('remote', 'set-url', 'origin', 'git@github.com:other/demo.git'); return 'once'; }), /changed/);
  assert.equal(await stillGranted(next.grant, access, signal), false);
  git('remote', 'set-url', 'origin', origin);
  await assert.rejects(run('push', async () => { commit('five'); return 'once'; }), /changed/);
  await assert.rejects(run('push', async () => { writeJson(policy, { allowGitRemote: false }); return 'once'; }), /Git Ask/);
  assert.equal(await stillGranted(next.grant, access, signal), false);
  await assert.rejects(run('fetch', assert.fail), /Git Ask/);
  rmSync(policy);
  endLaunch(); // model a fresh launch after removing the policy restriction
  const config = JSON.parse(readFileSync(profile));
  writeJson(profile, { ...config, network: { ...config.network, deniedDomains: ['github.com'] } });
  await assert.rejects(run('push', assert.fail), /blocked/);
  writeJson(profile, config);
  endLaunch();
  git('config', 'remote.origin.pushurl', 'git@github.com:bad/alternate.git');
  await assert.rejects(run('push', assert.fail), /origin/);
  git('config', '--unset', 'remote.origin.pushurl');
  git('config', '--add', 'remote.origin.url', origin);
  await assert.rejects(run('push', assert.fail), /origin/);
  git('config', '--unset-all', 'remote.origin.url');
  git('config', 'remote.origin.url', origin);
  git('config', 'url.ssh://git@github.com/.insteadOf', 'git@github.com:');
  await assert.rejects(run('fetch', assert.fail), /origin/);
  git('config', '--unset', 'url.ssh://git@github.com/.insteadOf');
  await assert.rejects(run('push', once, undefined, async () => {
    git('remote', 'set-url', 'origin', 'git@github.com:other/demo.git');
    return shellQuote(spy);
  }), /changed/);
  git('remote', 'set-url', 'origin', origin);
  const stop = new AbortController();
  await assert.rejects(gitRemote('fetch', access, undefined, async () => { stop.abort(); return 'once'; },
    stop.signal, connect), e => e.name === 'AbortError');
  assert.equal(connections, before);
  // A grant cannot force a non-fast-forward or resurrect a deleted ref.
  remote('update-ref', '-d', ref);
  await assert.rejects(run('push', assert.fail, next.grant), /transfer failed/);
  assert.equal(remote('for-each-ref', '--format=%(refname)'), '');
  remote('update-ref', ref, second);
  await assert.rejects(run('push', assert.fail, next.grant), /transfer failed/);
  assert.equal(remote('rev-parse', ref), second);
  const fetched = await run('fetch', once, next.grant);
  assert.equal(fetched.grant, undefined);
  assert.equal(git('rev-parse', tracking), second);
  assert.equal(readFileSync(join(cwd, 'file'), 'utf8'), 'five\n');
  assert.equal(existsSync(join(cwd, '.git/FETCH_HEAD')), false);
  git('update-ref', tracking, fourth);
  git('checkout', '-q', '-B', 'topic/demo', second);
  await assert.rejects(run('push', assert.fail), /not an ancestor/);
  assert.equal(remote('rev-parse', ref), second);
  const { transfer } = await load('lib/git-transport.mjs');
  writeFileSync(join(cwd, 'binary'), randomBytes(256 * 1024));
  git('add', 'binary');
  git('commit', '-qm', 'binary fixture');
  git('push', '-q', bare, 'HEAD:' + ref);
  const target = await gitTarget(cwd, signal);
  const testLimit = 16 * 1024;
  const limited = await transfer(target, signal, testLimit);
  try {
    // The initial receive must stop, before an install/repack is requested.
    await assert.rejects(limited.fetch(shellQuote(spy)), /transfer failed/);
  } finally { limited.close(); }
  assert.equal(git('rev-parse', tracking), fourth);
  const large = await transfer(target, signal);
  try {
    const result = await large.fetch(shellQuote(spy));
    let bytes = 0;
    await result.install(async stream => {
      for await (const chunk of stream) bytes += chunk.length;
    });
    assert.ok(bytes > 256 * 1024);
    assert.equal(result.tip, git('rev-parse', 'HEAD'));
  } finally { large.close(); }
  assert.equal(existsSync(unexpected), false, 'no project hooks or custom SSH');
  assert.equal(readdirSync(agent).some(name => name.startsWith('transfer-')), false);
  const log = readFileSync(join(agent, 'audit.log'), 'utf8');
  assert.match(log, /"kind":"git-push"/);
  assert.doesNotMatch(log, /change two|fixture-socket|example\/demo\.git/);
  console.log('PION AUTHENTICATED GIT: ALL PASS');
}
