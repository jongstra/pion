# Agent instructions (org template)

- Pion runs this repo in **restricted mode** by default: bash has no external
  network beyond the sandbox allowlist (the org LLM endpoint plus whatever
  package registries the org allowlisted). In **open mode** (per-repo,
  user-enabled) you additionally get `web_search`/`web_fetch`. Self-check: if
  those tools are not in your tool list, you are in restricted mode — don't
  try to browse.
- For library APIs, use the `context-docs` skill (offline docs) before guessing.
- Install packages only from registries the sandbox allows. A blocked
  registry fails **silently** (no prompt) — if an install hangs or errors,
  say so and ask the user; do not try to work around the sandbox.
- Never read or write `.env*`, key files, or `~/.ssh` — the sandbox blocks them;
  do not try to work around it.
- Prefer small, reviewable commits with imperative messages.
