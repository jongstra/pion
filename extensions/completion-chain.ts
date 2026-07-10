import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";

// pi's editor closes the completion popup after a Tab applies and never
// reopens it on its own (only typed letters/backspace re-trigger). That makes
// tab-completing a command name a dead end: "/mode " shows nothing, and
// multi-stage commands like /context strand between stages. Fix at pi's
// sanctioned extension point — setEditorComponent with a subclass of the
// exported CustomEditor (the class pi constructs by default): after a Tab
// that leaves a single-line slash command ending in a space, chain straight
// into the next completion stage. Generic by design: it fires for ANY
// command, and pi only opens a popup when that command actually offers
// argument completions (/mode, /model, /context, …) — commands without them
// are unaffected. Feature-detected against the pinned pi: if a pin bump
// renames the internal trigger, the editor swap is skipped and completion
// behaves like stock pi instead of breaking.
//
// NOTE: exactly one extension may own setEditorComponent (last call wins) —
// keep all editor customization in this file.
class ChainEditor extends CustomEditor {
  handleInput(data: string): void {
    super.handleInput(data);
    if (data !== "\t") return;
    const text = this.getText();
    if (text.includes("\n") || !/^\/\S+(?: \S+)* $/.test(text)) return;
    (this as unknown as { tryTriggerAutocomplete?: () => void }).tryTriggerAutocomplete?.();
  }
}

export default function (pi: ExtensionAPI) {
  let installed = false;
  pi.on("session_start", async (_event, ctx) => {
    if (installed) return;
    if (typeof (CustomEditor as unknown) !== "function") return;
    const proto = CustomEditor.prototype as unknown as { tryTriggerAutocomplete?: unknown };
    if (typeof proto.tryTriggerAutocomplete !== "function") return;
    ctx.ui.setEditorComponent?.((tui, theme, keybindings) => new ChainEditor(tui, theme, keybindings));
    installed = true;
  });
}
