import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The first five fit the default popup. Keep pi's order for the rest and
// its fuzzy ranking as soon as the user types a query.
const TOP = ["mode", "model", "doctor", "permissions", "changes", "allow", "sandbox", "revoke", "compact", "hotkeys", "scoped-models"];
const positions = new Map(TOP.map((name, i) => [name, i]));
const rank = (label: string) => positions.get(label) ?? TOP.length;

export default function (pi: ExtensionAPI) {
  let installed = false;
  pi.on("session_start", async (_event, ctx) => {
    if (installed || typeof ctx.ui.addAutocompleteProvider !== "function") return;
    ctx.ui.addAutocompleteProvider((base) => {
      // Delegate completion and trigger handling to the original provider.
      const wrapped: typeof base = Object.create(base);
      wrapped.getSuggestions = async (lines, row, col, options) => {
        const res = await base.getSuggestions(lines, row, col, options);
        // A path or command argument can also have "/" as its prefix.
        if (res?.prefix !== "/" || options.force || lines[row].slice(0, col).trimStart() !== "/") return res;
        return { ...res, items: res.items.toSorted((a, b) => rank(a.label) - rank(b.label)) };
      };
      return wrapped;
    });
    installed = true;
  });
}
