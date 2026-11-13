# What changed

## 0.3.0 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`. Your config, sessions
and grants are kept.

**What you will notice**

- **A project starts in closed mode, once.** Mode and grants now live outside
  the repository, in `~/.pion/agent/projects/`, so nothing in a repository
  can widen what the agent may do. Pion tells you which mode the project had:
  set it again with `/mode`. Grants you saved for the project are asked again
  when needed. The old `.pi/pion.json` and `.pi/sandbox.json` files are
  ignored; delete them when convenient.
- **Cache folders ask once.** `~/.cache` is no longer writable by default.
  The first time a tool (uv, Hugging Face, pre-commit, Go) cannot write its
  cache, Pion asks. Choose "Allow for all projects".
- **Pion asks about a host when a command needs it.** In restricted mode, an
  install or a git fetch that reaches a host outside the list no longer fails
  without a word: Pion asks at that moment and the command goes on.
- **A repository's own pi files are not loaded:** `.pi/settings.json`, system
  prompts, `.pi/skills` and `.agents/skills`. Your own skills go in
  `~/.agents/skills`. `pion --approve` is refused.
- **No Hugging Face login inside Pion.** Public models download as before.
  Fetch gated or private ones yourself, in a normal terminal.
- **More secrets are closed to commands:** `.env` files at any depth, more
  credential files (GitLab CLI, database passwords, kaggle, rclone, password
  stores), and the profiles of more browsers and of Thunderbird.
- **Commands always have a temp folder.** Before, tools that need one (Go,
  Node, `mktemp`) could fail with "no such file or directory" under
  `/tmp/claude`, on a machine where nothing had made that folder.
- **Linux: no more empty `.env` in a project that has none.** Commands used
  to see a placeholder there, and a model took it for a real file.
- **macOS: local ports need a grant.** A command that talks to `localhost`
  makes Pion ask "Allow local ports?".
- **Open mode reaches public hosts only.** A host on this machine or a private
  network needs a rule that names it.

**New, and optional**

- **Protect home content.** Commands then read only the project, your tools
  and the folders you grant: not your documents, downloads or other projects.
  To try it: `echo '{"protectHome": true}' > ~/.pion/agent/policy.json`, then
  start Pion again. See
  [What commands may read](docs/reference.md#what-commands-may-read).
- **Policy files** tighten the rules for a project, for yourself or for a
  whole machine. See [Policy files](docs/reference.md#policy-files).
- **Audit log.** Every grant, refusal and mode switch is written to
  `~/.pion/agent/audit.log`.

**Under the hood**

pi 1.5.2, Anthropic's sandbox runtime 0.0.82 (patched and checked), one Node
launcher behind the `pion` command, and a test run that reports the platform
as Linux.
