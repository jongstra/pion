# Pion agent instructions

- Network is allowlisted, and blocked domains fail **silently**. If a fetch
  or package install fails, say so and ask — never work around the sandbox.
  No `web_search`/`web_fetch` in your tools = **closed** mode (org endpoints
  only): don't try to browse. If they ARE present you're in restricted/open;
  a curated set of dev/data domains is reachable, and in open mode any host is.
- Before using a library API you are not sure of, use the `context-docs`
  skill (offline docs).
- Don't read or write secrets (`.env*`, key files, `~/.ssh`, …) — they are
  guarded on purpose.
- Prefer small, reviewable commits with imperative messages.
