// The launcher is idle while the Pi process loads. It can show a one-line
// preview and hand the input back to the real startup editor. Only
// Pi submits messages. Nothing enters argv, the environment or a temp file.
import { once } from 'node:events';

/** A fresh chat only. Never feed type-ahead to a picker, a startup command
 * or an initial prompt. Pion options have already been removed.
 * @param {string[]} args */
export function freshChat(args) {
  return args.every((arg, i) => arg === '--no-session' || (arg === '--mode' && args[i + 1] === 'text') ||
    (arg === 'text' && args[i - 1] === '--mode'));
}

/** Launcher's side of the private, one-use input channel.
 * @param {NodeJS.EventEmitter & {connected: boolean, send(message: {type: string, bytes: string}): void}} child
 * @param {(code: number) => void} cancel */
export function previewInput(child, cancel) {
  const { stdin, stdout } = process;
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0, closed = false, started = false, handedOff = false, text = '';
  /** @type {Promise<ReturnType<typeof import('./pi-input.mjs').editorPreview>> | undefined} */
  let editor;
  let slow = false;
  /** @type {NodeJS.Timeout | undefined} */
  let progress;
  const label = () => slow && stdout.columns >= 32 ? 'Loading…  ' : '';
  function draw() {
    if (closed) return;
    if (editor) void editor.then(view => { if (!closed) stdout.write(view.render(stdout.columns, label())); });
    else stdout.write(`\r\x1b[2K\x1b[2m${label()}\x1b[0m› ${text.slice(-Math.max(1, stdout.columns - label().length - 3))}`);
  }
  // Pi has already recognized this Esc as a separate key. Encode just that
  // byte as CSI-u so replay can't join it with the next letter as Alt+letter.
  // Incomplete UTF-8, escape sequences and bracketed pastes stay byte-exact.
  /** @param {number} index */
  function separateEscape(index) {
    const chunk = chunks[index], end = chunk.lastIndexOf(27) + 1;
    chunks[index] = Buffer.concat([chunk.subarray(0, end), Buffer.from('[27u'), chunk.subarray(end)]);
    draw();
  }
  /** @param {Buffer} chunk */
  function read(chunk) {
    const index = chunks.push(chunk) - 1;
    bytes += chunk.length;
    // Backpressure on long pastes. The editor reads the remainder from
    // the same raw terminal after consuming the prefix, even mid-UTF-8.
    if (bytes >= 64 * 1024) stdin.pause();
    // A blank prompt and ordinary typing need no second copy of Pi's UI.
    if (!editor && !/[^\x20-\x7e]/.test(chunk.toString())) {
      text += chunk.toString();
      draw();
      return;
    }
    const received = performance.now();
    editor ??= import('./pi-input.mjs').then(api => api.editorPreview(text, cancel, separateEscape));
    void editor.then(view => {
      if (closed) return;
      view.read(chunk, index, received);
      if (!handedOff) stdout.write(view.render(stdout.columns, label()));
    });
  }
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(progress);
    child.off('message', message);
    child.off('close', stop);
    process.off('exit', stop);
    if (!started) return;
    stdin.pause();
    stdin.off('data', read);
    stdout.off('resize', draw);
    if (editor) void editor.then(view => view.dispose());
    // Keep bracketed paste enabled continuously through the handoff.
    stdout.write(handedOff ? '\r\x1b[2K' : '\r\x1b[2K\x1b[?2004l');
  }
  /** @param {unknown} event */
  async function message(event) {
    if (!event || typeof event !== 'object' || !('type' in event)) return;
    if (event.type === 'pion:preview' && !started) {
      started = true;
      stdout.write('\x1b[?2004h');
      draw();
      progress = setTimeout(() => { slow = true; draw(); }, 500).unref();
      stdout.on('resize', draw);
      stdin.on('data', read);
    } else if (event.type === 'pion:input' && started && !handedOff) {
      handedOff = true;
      // Drain edits received during the lazy import before transferring input.
      stdin.pause();
      if (editor) (await editor).expire(performance.now());
      stop();
      if (child.connected) child.send({ type: 'pion:input', bytes: Buffer.concat(chunks).toString('base64') });
    }
  }
  child.on('message', message);
  child.once('close', stop);
  process.once('exit', stop);
}

/** Pi process. One raw-mode owner throughout: a cooked-mode gap would
 * translate Enter to newline and drop part of a paste still in flight. */
export function startInput() {
  const preview = process.env.PION_STARTUP_INPUT === '1';
  delete process.env.PION_STARTUP_INPUT;
  if (!preview || !process.send || !process.stdin.isTTY || !process.stdout.isTTY) return;
  const wasRaw = process.stdin.isRaw || false;
  const restore = () => {
    process.stdin.setRawMode(wasRaw);
    process.stdout.write('\x1b[?2004l');
  };
  process.stdin.setRawMode(true);
  process.once('exit', restore);
  process.send({ type: 'pion:preview' });

  /** @param {typeof import('@earendil-works/pi-coding-agent').InteractiveMode} InteractiveMode
   * @param {typeof import('@earendil-works/pi-tui').ProcessTerminal} ProcessTerminal */
  return (InteractiveMode, ProcessTerminal) => {
    // Pi snapshots stdin.isRaw at start, then calls setRawMode(true)
    // itself. Give it the original flag without toggling the OS terminal.
    // Both screens can restore this snapshot when leaving fullscreen.
    const start = ProcessTerminal.prototype.start;
    ProcessTerminal.prototype.start = function (onInput, onResize) {
      ProcessTerminal.prototype.start = start;
      process.stdin.isRaw = wasRaw;
      start.call(this, onInput, onResize);
      process.off('exit', restore);
    };
    const proto = InteractiveMode.prototype, init = proto.init;
    proto.init = async function () {
      proto.init = init;
      if (!process.connected) throw new Error('Pion launcher disconnected.');
      const reply = once(process, 'message', { signal: AbortSignal.timeout(3000) });
      process.send?.({ type: 'pion:input' });
      const [message] = await reply;
      if (message?.type !== 'pion:input' || typeof message.bytes !== 'string') throw new Error('Invalid startup input.');
      if (message.bytes) process.stdin.unshift(Buffer.from(message.bytes, 'base64'));
      return init.call(this);
    };
  };
}
