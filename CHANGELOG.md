# What changed

## 0.3.3 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`. Please do: it closes
several holes.

- **A way around the file check is closed.** A command left running in the
  background could swap a folder for a link between Pion's check and the
  opening of the file. The read and write tools could then reach closed files
  or write outside the project. They now open files inside the same sandbox as
  commands, and `ls` lists there. A file action takes about a tenth of a second
  on macOS.
- **A linked `AGENTS.md` or `CLAUDE.md` no longer carries closed files to the
  model.** pi reads these files when it starts, and followed a link to any file
  of yours. A link now counts only when it stays in its own folder or
  repository, or leads somewhere the agent may already read. Pion tells you
  when it leaves one out. The same goes for `pion @file` with a linked file in
  a repository.
- The read tool no longer opens files over 100 MB; use a command for a part.

## 0.3.2 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`.

- **Longer replies.** One model reply may now be up to 64k tokens, instead of
  8k and a quarter of the context window. A long file, README or summary no
  longer stops halfway. The limit is per reply: a task of many steps was never
  limited as a whole. A provider's own `maxTokens` in `models.json` is now
  used as set.
- **`pion doctor` shows each provider's longest reply**, and `/doctor` the
  active model's context and longest reply.

## 0.3.1 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`.

- **Shell start files are closed.** Commands and the file tools can no longer
  read `~/.zshrc`, `~/.zprofile`, `~/.bashrc`, `~/.profile` and the like:
  people export keys there. Commands never used them. For help with one, paste
  the part you need into the chat.
- **More private data is closed:** 1Password's folders, the Vivaldi and Opera
  profiles, two more history files, and on macOS Messages, Mail and iPhone
  backups. Also the folders of more coding agents (OpenCode, Goose, Aider,
  Continue, Cursor) and the credential files of s3cmd, boto, Pulumi and sops.
- **bun's settings ask first**, like `~/.npmrc`. Maven's and Gradle's
  settings can no longer be written, also like `~/.npmrc`.
- **`pion doctor` warns about a plain `pi` on your PATH.** Started by that
  name, pi runs without Pion's sandbox and rules.
- **Nine known issues in bundled packages are gone**, through newer versions
  of those packages. Most sat in web-server code Pion does not use. The
  pipeline now reports new ones.
- **The reference says plainly that pi itself runs outside the sandbox**, what
  guards it instead, and when that should change.

The pins are unchanged: pi 1.5.2 and sandbox runtime 0.0.82.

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
