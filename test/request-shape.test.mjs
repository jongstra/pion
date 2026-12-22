// @ts-nocheck -- real loopback transport and the pinned model runtime.
//
// What Pion's providers actually put on the wire. The first two checks come
// from the Harness Leaderboard's "harness issues" notes.
//
//   1. The model's earlier reasoning is replayed. Two harnesses on that board
//      had whole runs re-done because they sent reasoning back only to
//      providers they recognized, never to a custom OpenAI-compatible
//      endpoint -- which is exactly how Pion registers every endpoint. pi
//      does replay it, echoing it in the field the endpoint streamed it in.
//      Pion's hardcoded reasoning:false does NOT suppress that; it only
//      disables the thinking-level selector and reasoning_effort.
//   2. No sampling parameter is sent. Sending a temperature a model did not
//      ask for is what put the last-placed harness on that board last: at its
//      0.2 the board's models reasoned in circles until the time limit. Pion
//      registers a bare model entry and pi adds nothing, so every request
//      runs at the local server's own defaults.
//   3. The reply limit fits the remaining context even on small models.
//
// What this does NOT see: it captures one request from pi's own model runtime,
// so it covers the body pi builds from a Pion-shaped provider, not a whole
// session (no compaction boundary, no tool loop), and it says nothing about
// whether a given server's chat template renders a replayed reasoning_content
// back into the prompt -- that is server-side. It also self-skips where no
// loopback server may be started, so it counts on the real-host runs
// (npm run test:release) and not inside Pion's own closed sandbox.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js';
import { DEFAULT_CONTEXT_WINDOW } from '../lib/endpoints.mjs';
import { modelEntry, parseModelList } from '../lib/provider-models.mjs';
import { noLocalServer } from './home-fixture.mjs';

/** Pion's registered model entry, as extensions/provider.ts registers it. */
const PION_MODEL = modelEntry({ id: 'local/model' }, { id: 'local', baseUrl: '' });

/** The whole body Pion's providers are expected to produce. Checked as an
 * allow-list rather than a list of sampling fields to forbid: a named list can
 * only catch the fields someone thought of, while this fails on ANY key that
 * appears, sampling or not. */
const EXPECTED_KEYS = new Set(['model', 'messages', 'stream', 'stream_options',
  'store', 'max_completion_tokens', 'tools', 'tool_choice']);

/**
 * Run one request through pi's model runtime against a capture server and
 * return the parsed request body. `extra` is merged into the model entry so a
 * caller can prove an assertion would catch a regression.
 */
async function capturedRequest(extra = {}) {
  let body = '';
  const server = createServer((req, res) => {
    req.on('data', d => (body += d));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const agent = mkdtempSync(join(tmpdir(), 'pion-request-shape-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    writeFileSync(join(agent, 'auth.json'), '{}');
    const runtime = await ModelRuntime.create({ authPath: join(agent, 'auth.json'), modelsPath: null, allowModelNetwork: false });
    runtime.registerProvider('local', {
      baseUrl, apiKey: 'fake-test-key', api: 'openai-completions',
      models: [{ ...PION_MODEL, ...extra }],
    });
    const model = runtime.getModels().find(m => m.provider === 'local');
    // A turn the model already thought through, then used a tool in. The
    // thinking block carries the field name the endpoint streamed it in, which
    // is what pi echoes back (thinkingSignature).
    const messages = [
      { role: 'user', content: 'List the files.', timestamp: 1 },
      // usage is not optional on a prior assistant turn: pi reads
      // usage.totalTokens to size the context, and without it the request is
      // never sent and the failure arrives as a result.errorMessage.
      { role: 'assistant', provider: 'local', api: 'openai-completions', model: model.id, stopReason: 'toolUse', timestamp: 2,
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [
          { type: 'thinking', thinking: 'I should list the files first.', thinkingSignature: 'reasoning_content' },
          { type: 'text', text: 'Listing files.' },
          { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } },
        ] },
      { role: 'toolResult', toolCallId: 'call_1', content: [{ type: 'text', text: 'a.txt' }], isError: false, timestamp: 3 },
      { role: 'user', content: 'And now the sizes.', timestamp: 4 },
    ];
    // The capture server never sends a finish_reason, so the stream always
    // ends in an error; the body it already received is what is under test.
    const result = await runtime.streamSimple(model, { messages }).result().catch(() => null);
    assert.ok(body, `the capture server received no request body (${result?.errorMessage ?? 'no error reported'})`);
    return JSON.parse(body);
  } finally {
    server.close();
    rmSync(agent, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}

test('the reply limit fits the window and respects provider overrides', { skip: await noLocalServer() }, async () => {
  const large = { contextWindow: 1048576 };
  const full = await capturedRequest(large);
  assert.equal(full.max_completion_tokens, 250000);
  const small = await capturedRequest();
  assert.ok(small.max_completion_tokens > 0 && small.max_completion_tokens < DEFAULT_CONTEXT_WINDOW);
  const limited = await capturedRequest({ ...large, maxTokens: 16384 });
  assert.equal(limited.max_completion_tokens, 16384);
});

test("a Pion provider replays the model's earlier reasoning", { skip: await noLocalServer() }, async () => {
  const sent = await capturedRequest();
  const assistant = sent.messages.find(m => m.role === 'assistant');
  assert.ok(assistant, 'the assistant turn must survive into the request');
  assert.equal(assistant.reasoning_content, 'I should list the files first.',
    'reasoning must be replayed in the field the endpoint streamed it in, for a custom provider with reasoning:false');
  // Both halves of this are load-bearing, checked by hand against the pinned
  // pi: drop the thinkingSignature and the field disappears from the body, and
  // so does it when the assistant turn names a different provider (pi replays
  // thinking only for the same provider, api and model). Pion's provider ids
  // come from models.json and are stable, so renaming a provider mid-session
  // is the one way a user could lose replay of what came before.
});

test('a Pion provider sends no sampling parameter', { skip: await noLocalServer() }, async () => {
  const sent = await capturedRequest();
  const unexpected = Object.keys(sent).filter(key => !EXPECTED_KEYS.has(key));
  assert.deepEqual(unexpected, [],
    `the local server's own defaults must stand, and nothing else may appear; got ${unexpected.join(', ')}`);
  // Proof the check can fail: pi admits sampling fields through the model
  // entry, so a Pion that ever set one would be caught here.
  const withTemperature = await capturedRequest({ samplingParams: { temperature: 0.2 } });
  assert.equal(withTemperature.temperature, 0.2, 'a sampling param set on the model entry does reach the body');
});

// Unsloth Studio runs web, Python and terminal tools of its own on its host,
// outside Pion's sandbox. Seen here: the field that turns them off is in the
// body, by the server's own mark or the name the user gave it. Not seen: that
// Unsloth obeys it.
test('a request to Unsloth turns its own tools off, and no other server gets that field', { skip: await noLocalServer() }, async () => {
  const [marked] = parseModelList({ data: [{ id: 'm', owned_by: 'unsloth-studio' }] });
  for (const entry of [modelEntry(marked, { id: 'gpu-box', baseUrl: '' }), modelEntry({ id: 'm' }, { id: 'unsloth', baseUrl: '' })]) {
    const sent = await capturedRequest({ samplingParams: entry.samplingParams });
    assert.equal(sent.enable_tools, false);
    assert.deepEqual(Object.keys(sent).filter(key => !EXPECTED_KEYS.has(key)), ['enable_tools']);
  }
  const [other] = parseModelList({ data: [{ id: 'm', owned_by: 'omlx' }] });
  assert.equal(modelEntry(other, { id: 'omlx', baseUrl: '' }).samplingParams, undefined);
});
