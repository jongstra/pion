import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Curated order for the slash-command popup: the commands people reach for
// constantly lead the list when typing "/". Applies ONLY to the initial,
// unfiltered view (prefix exactly "/") — once letters are typed, pi's fuzzy
// ranking takes over. Implemented via pi's sanctioned hook
// (ui.addAutocompleteProvider wraps the autocomplete provider); the sort is
// stable, so everything not listed keeps pi's original order after the
// leaders. Org-tunable: edit TOP.
const TOP = ["mode", "context", "model", "compact", "hotkeys", "scoped-models"];

type Suggestions = { items: { label: string }[]; prefix: string } | null | undefined;
interface ProviderLike {
  getSuggestions: (...args: unknown[]) => Promise<Suggestions> | Suggestions;
}

export default function (pi: ExtensionAPI) {
  let installed = false;
  pi.on("session_start", async (_event, ctx) => {
    if (installed) return;
    const add = (
      ctx.ui as unknown as {
        addAutocompleteProvider?: (factory: (base: ProviderLike) => ProviderLike) => void;
      }
    ).addAutocompleteProvider;
    if (typeof add !== "function") return;
    add((base) => {
      // Prototype delegation keeps every other provider method/property
      // (applyCompletion, trigger characters, …) working on the base.
      const wrapped: ProviderLike = Object.create(base);
      wrapped.getSuggestions = async (...args: unknown[]) => {
        const res = await base.getSuggestions(...args);
        if (res && res.prefix === "/" && Array.isArray(res.items)) {
          const rank = (label: string) => {
            const i = TOP.indexOf(label);
            return i === -1 ? TOP.length : i;
          };
          res.items = [...res.items].sort((a, b) => rank(a.label) - rank(b.label));
        }
        return res;
      };
      return wrapped;
    });
    installed = true;
  });
}
