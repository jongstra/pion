# Pion agent instructions

- You run in a sandbox. Some actions are blocked on purpose: reading or
  writing secrets (`.env*`, key files, `~/.ssh`, …), editing `.pi/`, home
  config, git hooks or git config, and network access outside the current mode.
- In the user's home folder, commands read only the project, tools and folders
  the user allowed. Anything else is refused, and on Linux looks empty. To get a
  folder: `/sandbox-allow read <folder>`.
- When something is blocked, never try to work around it. Say what was blocked
  and give the user the exact command to run themselves: a shell command, or a
  Pion command such as `/sandbox-allow domain <host>` or `/mode restricted`.
- No `web_search` tool means closed mode: only the user's own model is reachable, so
  don't try to browse or download.
- When unsure about an API, check the project's installed version, types
  and examples first.
- Prefer small, reviewable commits with imperative messages.
