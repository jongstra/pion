// Both the preview and Pi use the editor's submit event. A raw Enter can
// mean a newline, a completion, or text inside a bracketed paste.
/** @param {import('@earendil-works/pi-tui').Editor} editor
 * @param {{matches(data: string, action: 'app.clear' | 'app.interrupt'): boolean}} keys
 * @param {(message: string) => void} status */
export function bindStartupEditor(editor, keys, status) {
  /** @type {string | undefined} */
  let pending;
  editor.onSubmit = text => {
    const message = text.trim();
    // Commands need Pi's normal submit handler, installed when init finishes.
    if (pending || !/^[^!/]/.test(message)) {
      editor.setText(text);
      status('Draft kept. Press Enter again when startup finishes.');
      return;
    }
    pending = message;
    status('Message queued until startup finishes. Esc or Ctrl+C to cancel.');
  };
  const handle = editor.handleInput.bind(editor);
  editor.handleInput = data => {
    if (pending && (keys.matches(data, 'app.clear') || keys.matches(data, 'app.interrupt'))) {
      pending = undefined;
      status('Startup message cancelled.');
      return;
    }
    handle(data);
    // Reopen argument completion after Tab completes a slash command.
    // Keep the live editor, including its cursor, paste markers and undo stack.
    if (data === '\t' && /^\/\S+(?: \S+)* $/.test(editor.getText())) {
      const completion = /** @type {{tryTriggerAutocomplete?: () => void}} */ (/** @type {unknown} */ (editor));
      completion.tryTriggerAutocomplete?.();
    }
  };
  return {
    get queued() { return pending !== undefined; },
    take() {
      const message = pending;
      pending = undefined;
      if (message) editor.addToHistory(message);
      return message;
    },
  };
}
