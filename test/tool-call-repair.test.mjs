import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCAN_CHARS, alreadyRepaired, looksLikeAttemptedToolCall, repairMessage } from '../lib/tool-call-repair.mjs';

const TOOLS = ['bash', 'read', 'edit', 'write', 'grep', 'find', 'ls'];

test('an attempt needs both a template tag and a live tool name', () => {
  // What a strict server actually hands over: the markup survived, the
  // contents did not parse.
  assert.equal(looksLikeAttemptedToolCall('<tool_call>\n{"name": "bash", "arguments": {"command": "ls"\n', TOOLS), true);
  assert.equal(looksLikeAttemptedToolCall('<|tool_call|>bash ls', TOOLS), true);
  assert.equal(looksLikeAttemptedToolCall('<function=read>{"path": "a.txt"}', TOOLS), true);
  // A tag with no live tool named is not an attempt at one of our tools.
  assert.equal(looksLikeAttemptedToolCall('<tool_call>{"name": "browse_the_web"}', TOOLS), false);
  // Kimi's shape: the name sits after a dot, not in quotes.
  assert.equal(looksLikeAttemptedToolCall('<|tool_calls_section_begin|><|tool_call_begin|>functions.bash:0 {"command":"x"', TOOLS), true);
  // A tool named with no tag is ordinary prose about a tool.
  assert.equal(looksLikeAttemptedToolCall('I ran bash and read the file; all tests pass.', TOOLS), false);
  // The reason the name has to sit in call position: tool names are short
  // English words, so a bare substring test matched every one of these.
  // `ls` is inside "false", "calls" and "details"; `read` inside "already";
  // `find` inside "finding". Each one carries call markup too, so only the
  // position of the name rejects them.
  for (const prose of [
    'The template emits <tool_call> around a call. That is false for Granite.',
    'Detection uses <invoke name= and a tool name; details are in the docs.',
    'I will make no further tool calls.\n<tool_call>{"name": "browse_the_web"}',
    'That is already done.\n<tool_call>{"name": "browse_the_web"}',
    'A finding worth noting.\n<function=browse_the_web>{}',
  ]) {
    assert.equal(looksLikeAttemptedToolCall(prose, TOOLS), false, `prose must not be nudged: ${prose.slice(0, 40)}`);
  }
  // Bare JSON is deliberately NOT an attempt: this is where false positives
  // live, and the cost of missing one is the user typing "continue".
  assert.equal(looksLikeAttemptedToolCall('{"name": "bash", "arguments": {"command": "ls"}}', TOOLS), false);
  // Nothing to judge.
  assert.equal(looksLikeAttemptedToolCall('', TOOLS), false);
  assert.equal(looksLikeAttemptedToolCall('<tool_call>{"name":"bash"}', []), false, 'no active tools, nothing to re-issue');
});

test('the scan is bounded but still reaches both ends of a long reply', () => {
  const filler = 'x'.repeat(SCAN_CHARS * 4);
  assert.equal(looksLikeAttemptedToolCall(`<tool_call>{"name":"bash"}${filler}`, TOOLS), true, 'head is seen');
  assert.equal(looksLikeAttemptedToolCall(`${filler}<tool_call>{"name":"bash"}`, TOOLS), true, 'tail is seen');
  // The middle is not read, by design: the work stays constant whatever the
  // model wrote, and an attempted call sits at one end.
  assert.equal(looksLikeAttemptedToolCall(`${filler}<tool_call>{"name":"bash"}${filler}`, TOOLS), false,
    'the unread middle is a known, deliberate gap');
  // A tag straddling the end of the head's share is still seen, because each
  // end reaches one tag-length further. Without that overlap this tag would be
  // cut in half and missed.
  const seam = 'x'.repeat(SCAN_CHARS - 5) + '<tool_call>{"name":"bash"' + filler;
  assert.equal(looksLikeAttemptedToolCall(seam, TOOLS), true, 'a tag on the seam must not be cut in half');
});

test('a run carries at most one repair message', () => {
  const nudge = { role: 'custom', customType: 'pion-tool-call-repair' };
  const assistant = { role: 'assistant' };
  const user = { role: 'user' };
  assert.equal(alreadyRepaired([user, assistant], 'pion-tool-call-repair'), false, 'nothing sent yet');
  assert.equal(alreadyRepaired([user, assistant, nudge, assistant], 'pion-tool-call-repair'), true, 'one is the limit');
  // A new user turn opens the window again: the next task gets its own attempt.
  assert.equal(alreadyRepaired([user, assistant, nudge, assistant, user, assistant], 'pion-tool-call-repair'), false);
  // Another extension's custom message is not ours.
  assert.equal(alreadyRepaired([user, { role: 'custom', customType: 'pion-folders' }, assistant], 'pion-tool-call-repair'), false);
  assert.equal(alreadyRepaired([], 'pion-tool-call-repair'), false);
  // alreadyRepaired itself answers false for a missing list; the extension
  // turns that into "do not nudge", because a bound it cannot read is no bound.
  assert.equal(alreadyRepaired(/** @type {any} */ (undefined), 'pion-tool-call-repair'), false,
    'a missing list is not evidence of a repair; the caller decides what to do about it');
});

test('the message tells the model how to re-issue and how to stop', () => {
  const text = repairMessage();
  assert.match(text, /did not arrive as one/);
  assert.match(text, /Re-issue it as a real tool call/);
  // Without this, a genuinely final reply that happened to carry markup would
  // be nudged into inventing a tool call.
  assert.match(text, /If you were not calling a tool/);
});
