import assert from 'node:assert/strict';
import test from 'node:test';
import { gitOrigin } from '../lib/git-remote.mjs';
import { checkedSSH } from '../lib/git-transport.mjs';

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
