# Agent instructions (org template)

- This machine runs Pion in **restricted mode** by default: no external network
  from bash except the org LLM endpoint and internal package mirrors.
- For library APIs, use the `context-docs` skill (offline docs) before guessing.
- Install packages only via the internal mirrors (npm/pip are preconfigured).
- Never read or write `.env*`, key files, or `~/.ssh` — the sandbox blocks them;
  do not try to work around it.
- Prefer small, reviewable commits with imperative messages.
