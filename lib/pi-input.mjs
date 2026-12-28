// Loaded by the launcher only when an edit needs Pi's keyboard parser.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { CURSOR_MARKER, Editor, matchesKey, setKeybindings, StdinBuffer, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { resolveEscapeTimeoutMs } from '../node_modules/@earendil-works/pi-tui/dist/terminal.js';
import { bindStartupEditor } from './startup-editor.mjs';

function previewKeys() {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (dir && existsSync(join(dir, 'keybindings.json'))) {
    /** @type {typeof import('../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js')} */
    const { KeybindingsManager } = createRequire(import.meta.url)('../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js');
    const keys = KeybindingsManager.create(dir);
    setKeybindings(keys);
    return keys;
  }
  return {
    matches(/** @type {string} */ data, /** @type {'app.clear' | 'app.interrupt'} */ action) {
      return matchesKey(data, action === 'app.clear' ? 'ctrl+c' : 'escape');
    },
  };
}

/** Render the cursor row of Pi's multiline editor without starting another TUI.
 * @param {string} text @param {(code: number) => void} cancel @param {(index: number) => void} separateEscape */
export function editorPreview(text, cancel, separateEscape) {
  const bindings = previewKeys();
  const tui = /** @type {import('@earendil-works/pi-tui').TUI} */ ({ terminal: { rows: 5 }, requestRender() {} });
  const plain = (/** @type {string} */ s) => s;
  const input = new Editor(tui, { borderColor: plain, selectList: {
    selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain,
  } });
  input.focused = true;
  let cancelled = false;
  const queue = bindStartupEditor(input, bindings, () => {});
  const escapeTimeout = resolveEscapeTimeoutMs();
  const keys = new StdinBuffer({ escapeTimeout }), decoder = new StringDecoder();
  /** @type {{index: number, until: number} | undefined} */
  let escape;
  function handle(/** @type {string} */ key) {
    if (!queue.queued && bindings.matches(key, 'app.clear')) return cancel(130);
    if (key === '\x04' && !input.getText()) return cancel(0);
    const queued = queue.queued;
    input.handleInput(key);
    cancelled = queued && !queue.queued;
    if (escape && key === '\x1b') {
      separateEscape(escape.index);
      escape = undefined;
    }
  }
  // The key may have timed out while Pi's editor was loading. Use arrival
  // times for those chunks and let StdinBuffer handle live input normally.
  function expire(/** @type {number} */ now) {
    if (escape && now >= escape.until) {
      keys.flush();
      handle('\x1b');
    }
  }
  keys.on('data', handle);
  keys.on('paste', value => input.handleInput('\x1b[200~' + value + '\x1b[201~'));
  // Replay the plain prefix as Pi will on handoff. setText would make
  // the entire draft a single undo step instead of one step per word.
  if (text) keys.process(text);
  return {
    expire,
    read(/** @type {Buffer} */ chunk, /** @type {number} */ index, /** @type {number} */ received) {
      expire(received);
      const data = decoder.write(chunk);
      if (!data) return;
      escape = undefined;
      keys.process(data);
      if (keys.getBuffer() === '\x1b') escape = { index, until: received + escapeTimeout };
    },
    dispose() { keys.destroy(); },
    render(/** @type {number} */ columns, progress = '') {
      const state = queue.queued ? 'queued' : cancelled ? 'cancelled' : '';
      const label = !state ? progress : columns >= 32 ? `Pion · ${state}  ` : `${state} `;
      const prefix = `\r\x1b[2K\x1b[2m${label}\x1b[0m› `;
      // Bound layout work for a long unbracketed draft, never key handling.
      if (input.getText().length > 8192) return prefix + '…';
      const rows = input.render(Math.max(4, columns - label.length - 3));
      const line = rows.find(row => row.includes(CURSOR_MARKER)) ?? '';
      const [before, after = ''] = line.split(CURSOR_MARKER)
        .map(s => stripTerminalSequences(s).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ' '));
      const column = visibleWidth(label + before) + 3;
      return `${prefix}${before}${after.trimEnd()}\x1b[${column}G`;
    },
  };
}
