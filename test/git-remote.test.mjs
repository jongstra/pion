import assert from 'node:assert/strict';
import test from 'node:test';
import { gitOrigin } from '../lib/git-remote.mjs';
import { once } from 'node:events';
import { pipePack, checkedSSH } from '../lib/git-transport.mjs';

test('canonical SSH destinations are only derived from direct, credential-free origins', () => {
  for (const url of ['git@github.com:org/demo.git', 'https://github.com/org/demo', 'ssh://git@github.com/org/demo.git'])
    assert.deepEqual(gitOrigin(url), { host: 'github.com', path: 'org/demo', url });
  const url = 'git@gitlab.com:org/sub_group/project.name.git';
  assert.deepEqual(gitOrigin(url), { host: 'gitlab.com', path: 'org/sub_group/project.name', url });
  for (const bad of [
    '', 'file:///git', 'git://github.com/x/y', 'http://github.com/x/y', 'ext::not-a-remote', 'https://example.com/x/y',
    'git@github.com:foo', 'git@github.com:foo/bar/extra', 'git@github.com:foo/bar.lock', 'git@github.com:foo/bar.git.git',
    'ssh://git@github.com:22/foo/bar', 'https://github.com@other.example/x/y', 'https://token@github.com/x/y',
    'git@github.com.evil:foo/bar', 'git@github.com:org/../name', 'git@github.com:-opt/repo', 'git@github.com:org//repo',
    'https://github.com/owner/.git', 'git@github.com:foo/bar?key=x', 'git@github.com:foo/bar#other',
    "git@github.com:a/b'c", 'git@github.com:foo/bar\n', 'git@github.com:foo/bar\u0000', 'git@github.com:a/$(cmd)',
    'git@github.com:a/%2e%2e', 'git@github.com:foo/\u202eabc',
  ]) assert.throws(() => gitOrigin(bad), /direct GitHub/, JSON.stringify(bad));
});

test('SSH refuses unsupported hosts before lookup', async () => {
  await assert.rejects(checkedSSH('localhost', []), /Unsupported/);
  await assert.rejects(checkedSSH('github.com -oProxyCommand=x', []), /Unsupported/);
});

test('pack stream respects backpressure, enforces an exact byte budget and closes at EOF', async () => {
  const size = 1024 * 1024;
  const signal = AbortSignal.timeout(5000);
  let pauses = 0, bytes = 0;
  await pipePack(async output => {
    for (let i = 0; i < 128; i++) {
      if (!output.write(Buffer.alloc(8192))) {
        pauses++;
        await once(output, 'drain', { signal });
      }
    }
  }, async input => {
    for await (const part of input) bytes += part.length;
  }, signal, size);
  assert.ok(pauses > 0);
  assert.equal(bytes, size);
  let received = 0;
  await assert.rejects(pipePack(async output => { output.write(Buffer.alloc(8193)); }, async input => {
    for await (const part of input) received += part.length;
  }, signal, 8192), /size limit/);
  assert.equal(received, 0);
});

test('a reader that recognizes the pack trailer cannot finish before the producer succeeds', async () => {
  const signal = AbortSignal.timeout(5000);
  let produced = false, received = '';
  await pipePack(async output => {
    output.write('body');
    output.write('trailer');
    output.write(Buffer.alloc(0));
    // Git can validate the last bytes while the other process is still exiting.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(received, 'body', 'stream earlier chunks immediately');
    produced = true;
  }, async input => {
    for await (const chunk of input) {
      received += chunk;
      if (received.endsWith('trailer')) assert.equal(produced, true);
    }
  }, signal);
  assert.equal(received, 'bodytrailer');
});

test('a producer failure never delivers the final chunk', async () => {
  let received = '';
  await assert.rejects(pipePack(async output => {
    output.write('body');
    output.write('trailer');
    await new Promise(resolve => setImmediate(resolve));
    throw new Error('pack failed');
  }, async input => {
    for await (const chunk of input) received += chunk;
  }, AbortSignal.timeout(5000)), /pack failed/);
  assert.equal(received, 'body');
});

test('pack failures abort both processes and wait for cleanup', async () => {
  let stopped = false;
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(pipePack(async (_out, stop) => {
    await once(stop, 'abort');
    stopped = true;
  }, async () => { throw new Error('reader failed'); }, signal), /reader failed/);
  assert.equal(stopped, true);
  await assert.rejects(pipePack(async () => { throw new Error('writer failed'); }, async input => {
    for await (const part of input) assert.fail(String(part));
  }, signal), /writer failed/);
  await assert.rejects(pipePack(async () => {}, async () => {}, signal), /incomplete pack/);
  const stop = new AbortController();
  await assert.rejects(pipePack(async () => { stop.abort(); }, async input => {
    for await (const part of input) assert.fail(String(part));
  }, stop.signal), /aborted/);
});
