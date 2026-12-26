// Real Pi tool rows, including the mouse regions used for individual results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters as strip } from 'node:util';
import { setKeybindings, visibleWidth } from '@earendil-works/pi-tui';
import { cwd, ext, piImport, tui } from './extension-fixture.mjs';

const { ToolExecutionComponent } = await piImport('dist/modes/interactive/components/tool-execution.js');
const { KeybindingsManager } = await piImport('dist/core/keybindings.js');
const { initTheme } = await piImport('dist/modes/interactive/theme/theme.js');
initTheme('dark');
setKeybindings(new KeybindingsManager());

/** @param {string} name @param {object} args @param {string} text @param {boolean} [isError] */
function row(name, args, text, isError = false) {
  const definition = ext('web.ts').tools.get(name).definition;
  const tool = new ToolExecutionComponent(name, 'fixture', args, {}, definition, tui, cwd);
  const content = [{ type: 'text', text }];
  tool.updateResult({ content, isError });
  const render = (width = 95) => {
    const lines = tool.render(width);
    assert.deepEqual(content, [{ type: 'text', text }], 'rendering must leave the tool result alone');
    return lines.map(strip).map((/** @type {string} */ line) => line.trim()).filter(Boolean);
  };
  return { tool, render };
}

test('a long web page takes two rows, expands on click and collapses again', () => {
  const text = 'Title ' + 'word '.repeat(9997) + 'PAGE_END!';
  assert.equal(text.length, 50000);
  const { tool, render } = row('web_fetch', { url: 'https://user:pass@docs.example/guide?q=private' }, text);
  for (const width of [18, 40, 95, 160]) {
    const lines = render(width);
    assert.equal(lines.length, 2);
    for (const line of lines) assert.ok(visibleWidth(line) <= width);
  }
  const compact = render();
  assert.match(compact[0], /web_fetch.*docs\.example\/guide/);
  assert.doesNotMatch(compact[0], /user|pass|private/);
  assert.match(compact[1], /50.?000 chars.*ctrl\+o.*Title/);
  const click = (/** @type {number} */ y) =>
    tool.handleMouse({ type: 'click', button: 'left', x: 4, y, width: 95, height: tool.render(95).length });
  assert.equal(click(2)?.handled, true);
  assert.match(render().at(-1), /PAGE_END!/);
  assert.equal(click(1)?.handled, true);
  assert.deepEqual(render(), compact);
  tool.setExpanded(true);
  assert.match(render().at(-1), /PAGE_END!/);
  tool.setExpanded(false);
  assert.deepEqual(render(), compact);
});

test('search previews count hits and contain long queries, errors, empty results and controls', () => {
  const query = '🔎 漢字 '.repeat(500);
  const page = 'First\nhttps://example.com/1\n\nSecond\nhttps://example.com/2';
  const search = row('web_search', { query }, page);
  assert.equal(search.render(28).length, 2);
  assert.match(search.render()[1], /2 results.*First/);
  assert.doesNotMatch(search.render()[1], /https|Second/);
  search.tool.setExpanded(true);
  assert.match(search.render().at(-1), /example\.com\/2/);
  const error = row('web_fetch', { url: 'bad URL' }, 'Denied\n\x1b[2J' + 'x'.repeat(5000), true);
  assert.equal(error.render().length, 2);
  assert.match(error.render()[1], /Error.*Denied.*\\u\{1b\}/);
  error.tool.setExpanded(true);
  assert.ok(!error.tool.render(80).join('').includes('\x1b[2J'));
  assert.match(row('web_fetch', {}, '').render()[1], /Empty response/);
  assert.match(row('web_search', { query }, 'No search results returned.').render()[1], /0 results.*No search/);
});

test('the preview follows the configured toggle key', () => {
  setKeybindings(new KeybindingsManager({ 'app.tools.expand': 'ctrl+y' }));
  try {
    const result = row('web_search', { query: 'docs' }, 'One title\nhttps://example.com').render()[1];
    assert.match(result, /1 result · ctrl\+y toggle all/);
    assert.doesNotMatch(result, /ctrl\+o/);
  } finally { setKeybindings(new KeybindingsManager()); }
});
