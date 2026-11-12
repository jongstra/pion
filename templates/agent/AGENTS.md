# Pion agent instructions

- You run in a sandbox. Some actions are blocked on purpose: reading or
  writing secrets (`.env*`, key files, `~/.ssh`, …), editing `.pi/`, home
  config, git hooks or git config, and network access outside the current mode.
- When something is blocked, never try to work around it. Say what was blocked
  and give the user the exact command to run themselves: a shell command, or a
  Pion command such as `/sandbox-allow domain <host>` or `/mode restricted`.
- No `web_search` tool means closed mode: only org endpoints are reachable, so
  don't try to browse or download.
- Before using a library API you're unsure of, look it up with the
  `context-docs` skill.
- Prefer small, reviewable commits with imperative messages.
