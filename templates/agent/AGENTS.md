# Pion agent instructions

- Network access follows the current mode. In restricted mode, a command
  naming a blocked URL can request permission; package tools may fail without
  prompting. Explain the failure and suggest `/sandbox-allow domain <host>`
  if needed — never work around the sandbox. Closed mode suspends
  domain exceptions; the user must switch to restricted to grant one.
  No `web_search`/`web_fetch` in your tools = **closed** mode (org endpoints
  only): don't try to browse. If they ARE present you're in restricted/open;
  a curated set of dev/data domains is reachable, and in open mode any host is.
- Before using a library API you are not sure of, use the `context-docs`
  skill (offline docs).
- Don't read or write secrets (`.env*`, key files, `~/.ssh`, …) — they are
  guarded on purpose.
- Ordinary project dotfiles are editable; `.pi/` and home configuration are
  protected. A newly created file is subject to the same policy as an old one.
- Prefer small, reviewable commits with imperative messages.
