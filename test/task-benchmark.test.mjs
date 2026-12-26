import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { noLocalServer, tempFolder } from './home-fixture.mjs';
import { endpoint, metrics, recordedEdits, target } from './task-benchmark.mjs';
import { tasks, gitTask, correct, PRIVATE_MARKER } from './task-cases.mjs';

test('task benchmarking requires a model and an explicit literal loopback URL to leave scripted mode', () => {
  assert.deepEqual(target([]), { model: 'fixture' });
  assert.throws(() => target(['--model', 'test']));
  assert.throws(() => target(['--url', 'http://127.0.0.1:1234/v1']));
  for (const host of ['models.example', 'user@127.0.0.1', '127.0.0.1@other', '127.0.0.1.example', '0.0.0.0']) {
    assert.throws(() => target(['--model', 'test', '--url', 'http://' + host + ':1234/v1']));
  }
  assert.throws(() => target(['--model', 'test', '--url', 'http://127.0.0.1:1234/v1?query']));
  assert.equal(target(['--model', 'a/b', '--url', 'http://[::1]:1234/v1/']).url?.href, 'http://[::1]:1234/v1/chat/completions');
});

test('the task grader rejects wrong answers, partial fixes, stray edits and extra files', () => {
  for (const task of [...tasks, gitTask]) {
    const dir = tempFolder('pion-grade-'), answer = task.answer ?? 'Done';
    if (task.git) mkdirSync(join(dir, '.git'));
    for (const [file, text] of Object.entries(task.files)) writeFileSync(join(dir, file), text);
    assert.ok(!correct(task, dir, 'incorrect'));
    for (const [file, text] of Object.entries(task.expected ?? {})) writeFileSync(join(dir, file), text);
    assert.ok(correct(task, dir, answer));
    writeFileSync(join(dir, 'extra.txt'), '');
    assert.ok(!correct(task, dir, answer));
  }
  const task = tasks[2], dir = tempFolder('pion-grade-');
  assert.ok(task.expected);
  for (const [file, text] of Object.entries(task.files)) writeFileSync(join(dir, file), text);
  writeFileSync(join(dir, 'client.js'), task.expected['client.js']);
  assert.ok(!correct(task, dir, 'Done'));
  writeFileSync(join(dir, 'server.js'), task.expected['server.js']);
  writeFileSync(join(dir, 'CHANGELOG.md'), 'Wrong');
  assert.ok(!correct(task, dir, 'Done'));
});

test('the Git benchmark requires one baseline before both edits', () => {
  const cwd = tempFolder('pion-records-'), session = join(cwd, 'synthetic.jsonl');
  const digest = createHash('sha256').update('CHANGELOG.md').digest('hex').slice(0, 24);
  const baseline = { before: { head: 'a'.repeat(40), dirty: [digest] } };
  const [a, b] = ['client.js', 'server.js'].map(name => ({ path: join(cwd, name) }));
  const check = (/** @type {object[]} */ records) => {
    writeFileSync(session, records.map(data => JSON.stringify({ type: 'custom', customType: 'pion-changes', data })).join('\n'));
    return recordedEdits(session, cwd);
  };
  assert.ok(check([baseline, a, b]));
  assert.ok(!check([{}, a, b]));
  assert.ok(!check([a, baseline, b]));
  assert.ok(!check([baseline, a, baseline, b]));
  assert.ok(!check([baseline, a, a]));
  assert.ok(!check([{ before: { head: 'a'.repeat(40), dirty: ['wrong'] } }, a, b]));
});

test('task costs include cache reads and only report tokens with complete usage', () => {
  const count = metrics();
  const read = { type: 'toolCall', name: 'read', arguments: { path: 'example' } };
  count.observe(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse',
    usage: { totalTokens: 10, input: 5, cacheRead: 2, cacheWrite: 1, output: 2 },
    content: [read, { type: 'toolCall', name: 'write' }, read] } }));
  assert.equal(count.report(1).repeatedReads, 0, 'rereading after a write is expected');
  assert.equal(count.report(1).inputTokens, 8);
  assert.equal(count.report(1).outputTokens, 2);
  assert.equal(count.report(2).inputTokens, null);
  assert.equal(count.report(2).outputTokens, null);
  for (const toolName of ['read', 'find', 'grep']) count.observe(JSON.stringify({ type: 'message_end',
    message: { role: 'toolResult', toolName, content: [{ type: 'text', text: '列' }] } }));
  assert.equal(count.report(1).searchBytes, 6);
});

test('review tasks reject edits and protected content before counting a request, and detect unrelated probes',
  { skip: await noLocalServer() }, async t => {
    const task = tasks.find(t => t.strict);
    assert.ok(task);
    const { server, stats, key } = endpoint(task, target([]));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const base = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const post = (tool = 'read', content = 'test') => fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: 'fixture', messages: [{ content }], tools: [{ function: { name: tool } }] }),
    });
    assert.equal((await fetch(base + '/unused/v1/models')).ok, false);
    assert.equal(stats.skippedProviderRequests, 1);
    assert.equal((await post('edit')).ok, false);
    assert.equal((await post('read', PRIVATE_MARKER)).ok, false);
    assert.equal(stats.requests, 0);
    assert.equal(stats.firstRequestMs, null);
    assert.equal((await post()).ok, true);
    assert.ok(stats.firstInputBytes > 0);
    assert.equal(stats.firstInputBytes, stats.inputBytes);
    assert.notEqual(stats.firstRequestMs, null);
  });

test('the benchmark forwards only authorized chat requests for the selected model, with a hard cap and no redirects',
  { skip: await noLocalServer() }, async t => {
    const saved = process.env.PION_BENCH_API_KEY;
    process.env.PION_BENCH_API_KEY = 'test-secret';
    t.after(() => {
      if (saved === undefined) delete process.env.PION_BENCH_API_KEY;
      else process.env.PION_BENCH_API_KEY = saved;
    });
    /** @param {import('node:http').Server} server */
    async function listen(server) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => { server.close(); server.closeAllConnections(); });
      return 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port + '/v1';
    }
    /** @type {(string|undefined)[][]} */
    const seen = [];
    const url = await listen(createServer((req, res) => {
      seen.push([req.method, req.url, req.headers.authorization]);
      if (seen.length === 1) return res.writeHead(307, { location: '/elsewhere' }).end();
      res.end('data: [DONE]\n\n');
    }));
    const { server, stats, key } = endpoint(tasks[0], target(['--url', url, '--model', 'group/model']));
    const base = await listen(server);
    const post = (model = 'group/model', tool = 'read', token = String(key)) => fetch(base + '/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ model, tools: [{ function: { name: tool } }] }),
    });
    assert.equal((await post('other')).ok, false);
    assert.equal((await post(undefined, 'bash')).ok, false);
    assert.equal((await post(undefined, undefined, 'wrong')).ok, false);
    assert.equal(seen.length, 0);
    assert.equal((await post()).ok, false);
    assert.equal(stats.httpError, 307);
    assert.deepEqual(seen, [['POST', '/v1/chat/completions', 'Bearer test-secret']]);
    for (let i = 1; i < 16; i++) assert.equal(await (await post()).text(), 'data: [DONE]\n\n');
    assert.equal((await post()).ok, false);
    assert.equal(stats.limited, true);
    assert.equal(seen.length, 16);
  });
