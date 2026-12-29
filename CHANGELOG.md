# What changed

## 1.0.1 (December 2026)

- `grep`, `find` and `ls` skip protected paths without asking for an
  unusable grant. An explicit `read` still follows the secret policy.
- Limited `grep` results keep context with the last included match.
  **⚠** marks incomplete searches and truncated directory listings.
- `/doctor` shows how long each model server took to respond.
- `pion -p` can reuse the private Node cache created by an interactive
  launch. Linux and WSL2 collect fewer filenames during sandbox setup.
- Updated [Undici](https://github.com/nodejs/undici/releases/tag/v8.14.1)
  and [node-forge](https://github.com/digitalbazaar/forge/releases/tag/v1.6.0)
  for upstream security fixes. Updated minimatch and its glob matcher.

Close Pion and run `sh install.sh --stable` from your checkout to update.

## 1.0.0 (December 2026)

Pion’s first stable release starts the [1.x compatibility commitment](docs/reference.md#version-compatibility).
New projects still start with **Network CLOSED · Git OFF**.

- Type at **›** while Pion starts. **Enter** queues your first message
  until the sandbox is ready. Use `/doctor` for startup times and warnings.
- `/mode` puts Daily and Sensitive first. **Sensitive + strict** also
  blocks project keys and protected build settings. Saved chats and their
  forks remember this choice.
- Mode changes, enabling Git Ask, forks and clones stop if another
  window changed the chat’s protection. Close other copies and reopen
  the chat. A failed chat save restores the project permissions. Check
  `/doctor` before using a chat saved with a candidate. If needed, choose
  `/mode sensitive strict` again.
- `pion setup` keeps existing servers and approvals when you use a custom
  chat folder or edit settings. Installer paths must be absolute.

To upgrade, close Pion and run `sh install.sh --stable` in a current
checkout. [Upgrade and rollback instructions](docs/reference.md#updating)

## 1.0.0-rc.8 (December 2026)

- Switching to Closed before the first message keeps a chat Sensitive.
  Empty forks also keep inherited strict secrets across mode changes.
- After a policy repair, `/sandbox-enable` finishes saving Sensitive and
  strict settings. `/doctor` flags changes that still need saving.
- `/mode` stops if another chat has replaced the active transcript.
- `/reload` followed by `/mode` keeps the file chosen with `--session`.

If you used either of the first two workflows on RC7, reopen the chat
with `pion --sensitive --resume`. Add `--strict-secrets` if needed.

## 1.0.0-rc.7 (December 2026)

- After a failed sandbox start, `/sandbox-enable` refreshes the network and
  Git labels and the tools available to the model.
- Switching modes before your first message keeps the file you chose with
  `--session`. Pion warns if a saved transcript disappears.
- `/mode` keeps your current chat title, including changes made with `/name`.
- Invalid policies stop startup with a short repair hint. `pion doctor --json`
  reports the problem as JSON and exits with status 1.

## 1.0.0-rc.6 (December 2026)

- **Esc** cancels a pending `!` or `!!` command during sandbox checks.
  If you submit another command while one is running, it stays in the editor.
- Long drafts entered during startup reach the editor faster. Word-by-word
  Undo and cancellation still work.
- If a policy file breaks mid-session, the footer shows that the sandbox
  is unavailable. Use `/doctor` to identify the file, fix it, then run
  `/sandbox-enable`.
- Startup warnings have a blank line between messages. The macOS CI job
  now covers slow folder scans, warning summaries and interactive cancellation.

## 1.0.0-rc.5 (December 2026)

- Type at **›** immediately. Undo now matches the full editor, including
  the text **Enter** queues. **Ctrl+O** expands the compact startup help.
- Interactive launches can reuse a private Node compile cache. Upgrading
  clears it. Set `NODE_DISABLE_COMPILE_CACHE=1` to opt out.
- `!`, `!!` and model shell commands check the same current folder rules.
  macOS avoids scanning twice when a command needs updated rules.
- Pion explains whole-home access and groups paths it cannot inspect.
  Check `/doctor` for examples and extra restrictions after a macOS timeout.
- Print and JSON sessions warn on stderr when some paths remain exposed.
- The sandbox now uses `node-forge` 1.5.0, which includes the fix for
  [GHSA-4f24-j528-49r3](https://github.com/advisories/GHSA-4f24-j528-49r3).

## 1.0.0-rc.4 (December 2026)

- **Esc** or **Ctrl+C** cancels a queued startup message, even after a
  large paste. Your next draft stays in the editor.
- A separate **Esc** no longer eats the next letter. The cursor stays
  where you left it when the full editor takes over.
- **Ctrl+J** and backslash followed by **Enter** add a line without
  showing a misleading **queued** label.
- `pion --resume` fetches the model list after you choose a chat.
  Closing the picker skips that request.

## 1.0.0-rc.3 (December 2026)

- Start typing at **Pion · starting** in a new chat. The full editor picks
  up your draft. **Enter** queues one message until the sandbox is ready.
- Pion can fetch the model list while Pi loads. The installer combines
  hundreds of TypeBox modules into a small set of shared files.
- LM Studio startup skips occupied ports and bounds the wait for `lms`.
- `/changes` shows added, updated and removed submodule commits staged
  in the parent repository. Inner working trees stay separate.
- `--mode text` keeps the interactive terminal controls. Names and messages
  can contain flag-like text such as `--name -a` or `-- -a`.

## 1.0.0-rc.2 (December 2026)

- `pion -c` and local session lookup check the recorded project, even
  when two projects share a session folder. Existing chats are unchanged.
- `/fork` and `/clone` keep Sensitive and strict protections when branching
  from earlier messages. Check older branches with `/mode` before reuse.
- `/mode` puts the presets first. Choose **More…** for individual settings
  or use your existing shortcuts.
- Type while Pion checks the sandbox. **Enter** queues one message.
  Commands stay in the editor until you submit them after startup.
  Large macOS projects scan faster. `/doctor` shows startup timings.

## 1.0.0-rc.1 (December 2026)

- Use `sh install.sh --stable` for the latest stable release or
  `sh install.sh --tag v1.0.0-rc.1` to try the candidate. Plain
  `sh install.sh` still installs the checkout. See [updates and rollback](docs/reference.md#updating).
- `/mode` and `/doctor` show whether commands can read project keys.
  `/mode sensitive strict` combines Closed and Git Off with stricter file
  rules. Pion remembers that choice when reopening the chat. Ordinary
  Sensitive keeps its existing behavior.
- The [guides](docs/) cover the [1.x compatibility commitment](docs/reference.md#version-compatibility),
  [security support](SECURITY.md#supported-versions), setup and sandbox limits.

## 0.9.4 (December 2026)

- Pion coordinates saved permissions and model settings across local
  sessions. A permission prompt refuses a path redirected during approval.
- `edit` checks for competing changes to environment templates before saving.
- `web_fetch` preserves code, comparisons and line breaks in plain text,
  Markdown and JSON.
- `pion setup` asks before using an existing key for a new server and hides
  keys echoed in authentication errors. Press **Enter** at the replacement
  prompt to save `unused` for a server that needs no key.
- Folded results keep log and file contents compact, even when lines
  resemble warnings. Trimmed commands keep the exit code and permission
  notices when space allows.
- Sandbox checks read the home folder once per evaluation.
- `/changes` supports SHA-256 repositories, respects `.git/info/exclude`
  and compares conflicted files against the current branch.
- macOS CI checks the installed sandbox and saved-session replay.

## 0.9.3 (December 2026)

- Timed-out shell commands keep the last output and the timeout message.
- [Tool results](docs/reference.md#tool-output) flag partial web pages,
  omitted images and unfinished tasks. Paged reads show how many lines remain.
- `/doctor` explains when temporary permissions expire.
- Authenticated Git accepts complete packs even when the reader finishes
  before Pion receives the writer's exit status.
- Sandbox checks do less repeated work in large home folders and on Linux.
  Checking Git indexes for nested repositories uses fewer allocations.

## 0.9.2 (December 2026)

- [Tool results](docs/reference.md#tool-output) start compact, with themed
  success and failure colors for web results too. Click a header in
  fullscreen mode or use **Ctrl+O** to toggle all results.
- Small edits show the changed lines. Expand a larger edit to review its
  full diff. Failed commands show a diagnostic and keep Pion warnings visible.

## 0.9.1 (December 2026)

- A running [sandbox](docs/reference.md#modes) picks up tighter network
  rules before the next operation. Wider settings saved elsewhere need
  confirmation here or a new launch.
- [Push review](docs/reference.md#authenticated-git) shows changed paths
  and patches for each commit, including files deleted before the final tip.
- Web search and fetch connect to checked addresses on every redirect.
- Ordinary edits with a branch approval skip repeated Git subprocesses.
  Every transfer still checks the repository and permissions.
- `/mode` separates active Git access from saved preferences.
  [Temporary permissions](docs/reference.md#permissions) end when you
  switch chats or restart.
- Git streams packs in both directions and limits the initial fetch
  before repacking.

## 0.9.0 (December 2026)

- [Daily and Sensitive](docs/reference.md#modes) are available from
  `/mode` or at launch. New projects stay closed. Sensitive chats stay
  closed on resume, even after the project switches back to Daily.
- [Git Ask](docs/reference.md#authenticated-git) lets the main chat request
  a fetch or push over SSH. Review the destination, commits and diff.
  Approve once or allow further fast-forwards to the same branch this
  session. The footer shows network and Git access separately.
- [Long Glimmer chats on oMLX](docs/reference.md#resuming-long-chats)
  keep a stable date in the model header across midnight. Pion supplies
  the new day in a later message so cached history can be reused.

## 0.8.1 (December 2026)

- Web searches and fetches show two short rows. Click a result to toggle
  it where supported or press **Ctrl+O** to toggle all tool output.
- [`/changes --all`](docs/reference.md#review-changes) lets you browse
  past the summary and open a file comparison.
- [Image reads](docs/reference.md#image-input) that exceed the space
  left for tools now leave room for a reply, including in subagents.
- A [write retry](docs/reference.md#saving-files) warns again if another
  file took the original's place with the same size and timestamp.
- The first Git snapshot starts fewer processes. Routine shell output
  skips the home folder scan. Redrawing a cached image skips repeat checks.
- [Steering shortcuts](docs/reference.md#steering-a-running-task) are
  easier to find in `pion --help` and the README.

## 0.8.0 (December 2026)

- [Image input](docs/reference.md#image-input) defaults to `auto`, including
  on upgrade. Models that report support can receive attachments and images
  Pion reads. Check `/doctor`, set `"vision": "off"` or list exact model IDs.
- [Whole-file writes](docs/reference.md#saving-files) check for intervening
  changes and respect cancellation while queued or saving.
- File reads and edits reject named pipes. Stalled reads time out after
  30 seconds without progress.
- Recursive `find` and `grep` skip Git internals.
- [`/changes`](docs/reference.md#review-changes) resolves allowed folders
  once per listing and explains when Git cannot show a complete summary.
- [Diagnostics](docs/reference.md#diagnostics) flag paths they cannot resolve
  and keep the rest of the report.
- Worker limits now say [50 turns](docs/reference.md#limits-and-errors).
  Retries can add requests within a turn.
- The [scripted benchmark](docs/developing.md#comparing-coding-runs) now
  measures search output and two consecutive edits in a saved Git session.

## 0.7.2 (December 2026)

- `edit` reads and [saves an ordinary file](docs/reference.md#saving-files)
  in one sandbox. It checks for competing changes before the atomic save.
- [`/changes <path>`](docs/reference.md#review-changes) reads the working
  file and its Git version in parallel.
- macOS installations save about 1.3 MiB by omitting two Linux sandbox
  helpers. Linux and WSL keep both.

## 0.7.1 (December 2026)

- `edit` and `write` [save ordinary files atomically](docs/reference.md#saving-files).
  An interrupted save leaves the original or the complete replacement.
  Atomic saves require a writable parent folder and a single hard link.
- `pion setup` preserves narrow model lists when you reselect an approved
  model. It recognizes bare IDs, literal brackets and thinking suffixes.
- The printed resume command keeps `--tools`, `--no-tools` and
  `--no-builtin-tools`.
- `find` and `grep` respect Git ignores even with filename filters.
- When a failed command's log is too long, Pion keeps the final diagnostic
  and exit code when space allows.
- [`/changes`](docs/reference.md#review-changes) spends less time checking
  paths. A named diff works even when the summary exceeds 250 entries.

## 0.7.0 (December 2026)

- [`/changes`](docs/reference.md#review-changes) lists session edits,
  including work by subagents. In a Git project, review earlier changes
  separately and compare a file with `HEAD` using `/changes <path>`.
- [`--max-requests` and `--max-duration`](docs/reference.md#run-limits)
  bound a print run across retries and subagents. Pion exits with 124
  if a limit stops the run. Partial edits may remain.
- Multiple `--exclude-tools` lists now combine. The printed resume command
  keeps these exclusions even outside review mode.
- Print runs load the model client during the sandbox startup check.
  The task benchmark reports time spent in the launcher and loading Pi
  alongside the full time to the first model request.

## 0.6.1 (December 2026)

- File checks spend less time resolving paths that do not exist. Pion
  still resolves links and checks permissions on every decision.
- For a server without the LM Studio API, set `"lmStudioMetadata": false`
  beside its `baseUrl` in [models.json](docs/reference.md#endpoints-modelsjson).
  Pion skips the optional metadata request and keeps the full timeout for
  the primary model list. Existing configurations work as before.
- Updated Pi to 1.12.0, minimatch to 11.0.27 and lru-cache to 11.6.8.
  Pi now includes the semver fix Pion previously applied through an override.
- Review mode and read-only subagents share their inspection tool list.
  CI now tests the upgrade from 0.6.0 and the installed runtime on Node 26.

## 0.6.0 (December 2026)

**Upgrading from 0.5.x.** Pion no longer bundles Context. If you used
`/context`, `pion-context` or the `context-docs` skill, see
[Standalone Context](docs/reference.md#standalone-context). Existing docs
and separate Context installations stay in place. Remove `--docs` from
install scripts. `--docs none` still works.

### Sessions and permissions

- **Session options.** `--review` limits the agent to inspection tools.
  `--only-provider NAME` skips unrelated model servers and requires one
  exact model. `--strict-secrets` adds file and command read denials for
  build credentials and project keys. The printed resume command keeps
  these options.
- **Permissions.** `/permissions` shows current access, added folders,
  grants by scope and recent refusals. `/permissions <path>` previews
  read, edit and write decisions without opening the file.
- **Sandbox.** If the sandbox leaves paths exposed, its status stays
  limited and `/doctor` lists the warnings. Public environment templates
  now work in macOS project paths containing brackets or question marks.
- **Getting started.** `pion --help` works offline before setup. Type `/` in a
  chat for quick access to network mode, models, diagnostics and permissions.
- **Diagnostics.** `pion doctor` and `/doctor` flag invalid model settings and
  show home protection, sensitive-file handling and active local port grants.

### Models and startup

- **Model setup.** The sample tool call respects smaller reply limits and
  checks the requested path. You can quit at the API key prompt with `q`.
- **Model selection.** Pion explains why it switched models. If the server
  returns an error or no models, Pion stops waiting for optional metadata.
- **Discovery.** Pion skips the LM Studio metadata request for `omlx` and
  `unsloth`. Set `discoveryTimeoutMs` on a secondary provider in `models.json`
  to give it less than three seconds to answer at startup.

### Performance and installation

- **Tool performance.** File checks reuse resolved rules within a single
  decision. New chats use a shorter Pi guide and give more specific
  guidance after a missing file or a refused read. Interactive chats
  show elapsed time after five seconds waiting for the model.
- **Smaller installs.** Pion and its vendored Pi command share the modular
  runtime. The installer also trims duplicate sources, type declarations,
  maps, tests and selected assets from dependencies. The checkout keeps them.
- **Long chats.** Pion now scans the conversation for rejected tool calls
  without copying the rest of the chat at every assistant reply.
- **Repeated output.** When two commands or searches in one turn return
  the same long result, Pion can show it once and refer back to it. Every
  call still runs. Failures and file reads keep their own results.
- **Large files and searches.** Pion streams text reads and stops searches
  once results overflow. `grep` counts matches separately from context lines.
- **Large folders.** The `ls` tool stops checking names once it knows the
  list is full and another visible entry exists.

## 0.5.2 (December 2026)

- **First start.** A new install now points to oMLX on a Mac that can run it,
  and to Unsloth Studio on other machines, until you run `pion setup`. That was
  LM Studio, which you can still choose in setup. In a container, the installer
  now finds any of the three on the host. Existing settings stay as they are.

## 0.5.1 (December 2026)

- **Model setup.** On a Mac with an M1 or M2, `pion setup` now tells you when
  the model you chose runs faster with oMLX's Float16 Activations setting.
- **Linked settings.** If your `settings.json` is a link, for example into a
  dotfiles folder, Pion now updates the file behind it. Before, it put a copy
  in the place of the link. If it can't write that file, it says so.
- **Security update.** The docs tool no longer brings a version of domutils
  with six known issues. Pion did not use the affected functions.

## 0.5.0 (December 2026)

- **Model setup.** `pion setup` helps you choose a model server and a model,
  tests a tool call and saves your choice. A first install offers it. It
  suggests oMLX on Apple silicon and Unsloth Studio on other machines, with a
  model that fits your memory. Macs with 16 GB up to 32 GB get an 8-bit Sharp
  Spark X2.6 4B. Macs with 32 GB or more get an uncensored Glimmer 1.5 30B,
  marked as such, with the regular one beside it. If you like, oMLX downloads
  the suggested model straight from setup. Existing settings stay as they are
  until you run it.
- **Installation.** If your shell can't find `pion` yet, or a package is
  missing, the installer now ends with the line to add or the command to run.
- **API keys.** A key with a character that can't be sent, such as "…", is now
  reported as that, not as a server that is down.
- **Unsloth Studio.** Pion now tells Unsloth to leave its own web, Python and
  terminal tools off. They run outside Pion's sandbox, and `unsloth run` could
  use them for requests without tools, such as the summary of a long chat.
  Start Unsloth with `--disable-tools` as well.

## 0.4.2 (December 2026)

- **Tool calls.** Pion now also hides rejected doubled names such as
  `bash.bash` from the retry prompt when one reply contains several of them.
  Previously such a reply stayed visible and could teach the model to repeat
  the mistake. The run stops at the fourth consecutive failed reply, up from
  the second.
- **Subagent limits.** One call can hold eight tasks, up from three that
  read or one that edits. Each worker can make 50 model requests and 200 tool
  calls, up from 12 and 32, and return 16,000 characters, up from 8,000.
  Three read-only tasks still run at a time. Use `/subagents <number>` to run
  up to 16, or 1 on a Mac with little memory. It is saved per model server.
  Tasks that edit run one after another.
- **Subagents and memory.** If the model server reports that it is out of
  memory, Pion runs half as many subagents at once for the rest of the session
  and tries the refused request again after others finish. `/doctor` and
  `/subagents` show the number in use.
- **Subagent reports.** A worker that is about to run out of context, requests
  or tool calls is now asked to report what it has. Its report is marked as
  stopped early, and no further edit task starts after it. Reports are sized
  to the room left in the main chat, so a large batch is no longer cut down to
  its first report.
- **Subagent errors.** A worker now gets an error back for an unavailable tool,
  a doubled name or invalid arguments and can try again. Failed model requests
  follow the main agent's retry settings, and the server's error message is
  shown. Previously each of these ended the task.
- **Documentation.** The setup guide now recommends oMLX or Unsloth Studio
  for local models and explains how to connect them. LM Studio still works
  without editing Pion's settings.

## 0.4.1 (December 2026)

- **File permissions.** When a file tool asks to open a sensitive file,
  session approval now covers only that tool and the exact resolved path
  shown. Changing a link's target no longer carries that approval over to
  another file. Shell commands have separate access rules.
- **Filenames.** File tools preserve a leading `@`. Reads and edits try
  the name as written, including Unicode spaces, before trying alternate
  spellings. Pion checks permissions on the selected path.
- **Edits.** Pion reports the first changed line when available. If an edit
  fails because the text occurs more than once, Pion can show the matching
  line numbers so the model can narrow its next read.
- **Command output.** Pion groups long runs of identical lines with a count
  and shortens progress bars. When a failed command's output is truncated,
  Pion can keep up to 4 KB from the start alongside the tail if both fit.
- **Documentation.** New diagrams show how Pion and its subagents work,
  which files they can access and when Pion asks for permission.
- **Dependencies.** Updated Pi to 1.11.0, Context to 2.0.5 and minimatch
  to 11.0.21.

## 0.4.0 (December 2026)

- **Tool calls.** When pi rejects a single unknown doubled name such as
  `bash.bash`, Pion keeps the rejection in the session and omits the failed
  pair from the retry prompt. A second consecutive rejection of this kind
  stops the run. Pion never renames or executes a rejected call.
- **Models and sessions.** Exact model IDs take priority over patterns and
  thinking levels. Pion skips embedding and reranking models. LM Studio
  starts only on its own local endpoint. Set `PION_LMS_PROVIDER` if you
  renamed it. Mode changes resume the active transcript even with multiple
  launchers. With `--no-session`, Pion asks before discarding the conversation.
- **Resuming chats.** The exit hint now reopens the saved chat through
  `pion`. When you switch projects, web tools, `/share` permissions and
  sharing audit entries follow the active project.
- **Reply limits.** The main agent and subagents allow up to 250,000 tokens
  per reply by default, including reasoning. Model limits, explicit
  `maxTokens` settings and remaining context still apply. The agents budget
  tool results consistently and retain failure status when trimming.
- **Subagents.** Parallel reports show each task's status before the details.
  A worker can retry a tool call returned as plain text once within its turn
  limit.
- **Scripts and edits.** Unrecoverable truncation or context overflow makes
  `pion -p` report the problem and exit with a failure. Truncated answers
  retain partial output. The overwrite guard handles missing or reused call IDs.
- **Permissions and search.** Quoted paths and spaces work in grants and
  revocations. Pion distinguishes temporary from saved folder access and
  reports when nothing was revoked. Declined hosts stay blocked for both
  explicit URLs and connections during commands. Searches handle disconnected
  links and single-file grants, and resolve rules once per listing.
- **Sandbox.** Policy setup is faster in large workspaces. Migration notices
  no longer read old project settings or suggest a network mode from them.
- **Installation and removal.** Pion checks ownership before replacing a
  runtime or purging settings, protects unrelated launchers and checkouts,
  recovers interrupted swaps and rolls back failed activation. Uninstall
  handles help without deleting files and refuses unexpected arguments.
- **Dependencies.** Pion and pi share minimatch 11.0.19, verified at startup.
  Sandbox-runtime 0.0.84 needs one fewer local patch and shares Zod 4.6.7
  with the SDKs through its v3 API.
- **Documentation.** The installer and `/context` share an offline catalog.
  Registry aliases preserve versions and server options. The README shows
  a terminal session and explains sandbox limits. New contributors can start
  with [Contributing](CONTRIBUTING.md).
- **Licensing.** Pion is licensed under Apache-2.0. Each install includes the
  license, corrected third-party attribution and private reporting instructions.

## 0.3.14 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`.

- **Pion warns about a git repository inside yours.** The agent can make one and add
  it to your repository; your own `git status` then runs programs that its settings
  name, outside the sandbox. This can't be blocked while cloning works, so Pion says
  which folder it is, and you can delete it. It is a warning, not a lock: see
  [the reference](docs/reference.md#a-repository-inside-your-repository).
- The documentation now says what the protection of git hooks and config does not
  cover: this, a planted rebase, and the gaps on Linux.

## 0.3.13 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`.

- **A way around the protection of several repositories** (macOS), in a folder
  like `workspace/group/api`, and in a folder you allowed with `/project-add`: a
  command could break `api`, so that git looked for a repository in the folder
  above, and make one there with its own git config. It can no longer make one
  in the folders around your repositories. Linux still allows it: see
  [Known gaps](docs/reference.md#known-gaps-and-limitations).
- The release checks run on Linux again: tests and drills of 0.3.11 and 0.3.12
  expected things that only hold on a Mac.

## 0.3.12 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`.

- **Start Pion in a folder with several repositories** and each of them is
  protected like a single project: the agent can commit, branch and merge in all
  of them, but can no longer change their git hooks and git config, which run
  outside the sandbox when you use git. Up to three levels down; what the agent
  clones itself is protected from the next session on. See
  [the reference](docs/reference.md#known-gaps-and-limitations) for the limits.
- **A template file (`.env.example`) is no longer written into a folder that Pion
  closed whole.**
- **A closed path that is a link to nowhere** (a `.pi` that a repository ships, for
  one) could be written through once a command made what it leads to (macOS).
- `/revoke example.com` also finds a host that was saved in another spelling.
- Linux: one test of 0.3.11 expected file names to work as on a Mac, so the
  release checks stopped there. Nothing in Pion itself was wrong.

## 0.3.11 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`. Please do: these were
found in a security test of Pion itself. The first one is in every version so far.

- **One call could copy a whole folder, closed files included** (macOS): your
  home folder with `~/.ssh`, documents and `.env` files, to `/tmp`, where the
  copy was readable. Cloning a folder that way is refused now; `cp` works.
- **A folder a command made unreadable was skipped.** Pion lists what it must
  protect: git folders, repositories in an allowed folder, folders with `.env`
  files. After `chmod 000` on a folder the list was made without it, and what
  was in it was open once the command made it readable again: a submodule's git
  config, the git config of a repository in an allowed folder, a `.env` moved
  to `/tmp`. Now a folder that cannot be listed or read is closed whole for
  commands, and Pion names it. If you made the folder unreadable yourself,
  nothing changes for you but that message.
- **The git folder of a submodule could be prepared.** In a clone whose
  submodule is not fetched yet, a command could put a git folder in
  `.git/modules`; `git submodule update --init` then took it over, config
  included. `.git/modules` is closed whole now, on Linux only once it exists:
  see [Known gaps](docs/reference.md#known-gaps-and-limitations).
- **`.env` and key files in `node_modules`, or in a folder with a line break
  in its name,** could still be read and changed by moving the folder to `/tmp`
  (macOS). Folders in `node_modules` are held in place now like the others.
  A folder whose name cannot be written as a rule cannot be held: while there
  is one, commands cannot use `.env` files in `/tmp` either, and Pion says so.
- **The audit log could be emptied by the agent.** About 1,800 refused tool
  calls pushed earlier grants out of it. Refusals now have a file of their
  own, `~/.pion/agent/audit-refused.log`; `audit.log` keeps what you decided
  (grants, revocations, declined questions, mode switches). The same refusal
  within a minute is one line with a count, and a line is at most about 2 KB.
- **More refusals are logged:** a host a running command was refused at the
  proxy, and what `web_search` and `web_fetch` refused (the host, never the
  path or query).
- **A denied host could be reached under another spelling** by the web tools:
  with a dot at the end (`example.com.`), and a deny rule written in Unicode
  (`bücher.example`) matched nothing, for commands either. Rules and hosts are
  now compared under one name, and saved that way.
- **Escape sequences from a model server or a repository reached the terminal**
  outside the main screen: in `pion --list-models`, and in pi's warnings and
  errors. Everything Pion prints to a terminal is filtered now.
- **A second endpoint that is listed but not enabled** could be chosen when it
  named its model after an enabled provider (`org/model`).
- **Model requests of every kind refuse redirects**, not only chat.
- **More addresses are never reached by `*`:** older IPv6 forms that carry a
  local IPv4 address (`::127.0.0.1`, `2002:…`), site-local IPv6, and the
  metadata addresses of Alibaba, Oracle, Azure and Google can no longer be
  allowed at all.
- **A pipe or device** named `.env.example`, or in place of a project's
  `.pi/policy.json`, could freeze Pion. Such a file is refused now.
- **A folder that commands cannot write** (too many repositories, or inside a
  closed folder) is read only for the write and edit tools too.
- **A closed path** stays closed under its `/System/Volumes/Data` name (macOS),
  and one that is a link to nowhere no longer stops every file tool.
- `/revoke` and `/project-remove` work when the folder became a link that leads
  nowhere, and `web_fetch` is refused when a policy file forbids open mode.
- **`/share` is off outside open mode, and `/bug` is off:** they send a session
  to GitHub or to the developers of pi. `/export` makes a file on your machine.
- What you may notice:
  - the agent cannot commit, fetch or switch branches
    **inside a submodule** any more, and cannot add one. Reading (status, diff,
    log) works, and so does editing the submodule's files. Do the git work in a
    submodule yourself;
  - refusals are in `audit-refused.log`, no longer in `audit.log`;
  - a rule you wrote as `Example.com.` or `bücher.example` is rewritten to
    `example.com` and `xn--bcher-kva.example` in `sandbox.json`, and questions
    show that name;
  - in `enabledModels`, `org/**` no longer covers a model called `org/x` on
    another of your endpoints. Enable it as `other/org/x` or `other/**`;
  - `100.100.100.200`, `192.0.0.192` and `168.63.129.16` cannot be granted;
  - text you pipe to a file is unchanged, as before.

## 0.3.10 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`. **Please do, on macOS
above all:** these were found in a security test of Pion itself.

- **`.env` and key files in subfolders** could be read and changed by moving their
  folder to `/tmp` (macOS). A folder that holds one can no longer be moved,
  renamed or removed by a command.
- **Your environment** (API keys set in your shell) could be read from Pion's own
  process, and open files of other programs listed (macOS).
- **What you type in other terminals** could be read (macOS).
- **`.git/config.worktree`** could be written. With `extensions.worktreeConfig` on,
  git then ran what it said, outside the sandbox. On Linux a missing one can still
  be created.
- What you may notice: `lsof` does not work inside Pion on macOS, and the agent
  cannot set up a git sparse checkout.

## 0.3.9 (November 2026)

- Plainer wording in the README and in Pion's messages: they speak of your own
  model instead of "org endpoints". Nothing works differently.

## 0.3.8 (November 2026)

- **pi 1.6.0** (was 1.5.2), with security fixes in its HTTP library, and
  **sandbox runtime 0.0.83** (was 0.0.82), with no change for macOS and Linux.
  25 packages fewer are installed, compiled ones among them.
- The find tool understands `./src/*.ts`.

## 0.3.7 (November 2026)

- **`/project-add <folder>`:** work in a second folder. Pion asks once, saves it
  for this project and tells the agent. `--read` for reading only;
  `/project-add` alone lists them and `/project-remove` takes one back. See
  [Work in several folders](README.md#work-in-several-folders).

- **`/allow` and `/revoke`:** shorter than `/sandbox-allow` and
  `/sandbox-revoke`, which keep working. `/allow example.com` or
  `/allow ~/Documents/specs`: Pion works out what is meant and asks. `/allow`
  alone lists what you allowed, `/revoke` takes one back.

## 0.3.6 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`. Please do: it closes
a way to run code outside the sandbox.

- **Git protection could be sidestepped.** A command could create a
  `.git/commondir` file, which sends git to another folder for its config and
  hooks; that code ran when you next used git in the project. Closed on macOS,
  and for the write and edit tools everywhere. On Linux a command can still
  create one that is not there yet: see
  [Known gaps](docs/reference.md#known-gaps-and-limitations).
- **A second project is protected like the first.** In a folder you allow for
  writing, commands could write git hooks and git config and read `.env` files.
  No longer, also for the repositories in an allowed parent folder. See
  [Where commands may write](docs/reference.md#where-commands-may-write).
- **New in the README:** how Pion works, with a drawing, and how to work in
  several folders.
- What you may notice: the agent cannot remove an existing linked worktree.

## 0.3.5 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`. Please do: it closes
a way to write outside the folders you allowed.

- **Commands no longer read your whole home folder.** "Protect home content"
  is on for everyone: a command reads the project, your tools and the folders
  you allow, not your documents, downloads or other projects. Expect a few
  questions in the first days; choose "Allow for all projects" for a folder
  you use often. To end it for yourself: `/sandbox-allow read ~`, for all
  projects. See [What commands may read](docs/reference.md#what-commands-may-read).
- **Pion also asks after a command failed** on a closed folder it did not
  name, such as a library in a neighbouring project.
- **Linked dotfiles and tools work with it:** `~/.gitconfig` linked to
  `~/dotfiles`, a tool linked into `~/.local/bin`, an active virtual environment.
- **Ways around it are closed:** a project's `.git` file could name any folder
  as readable, a home folder that is a git repository switched the protection
  off, and a link in the project on the way to a folder on `PATH` opened what
  it led to, also when a command swapped it at the right moment.
- **An allowed folder could be replaced by a link** (on macOS the folder itself,
  else one inside another allowed folder, also with a wildcard rule such as
  `~/x*`). Commands could then write where it led, and the write tool too. A
  command can no longer remove the folder itself, and a rule that is a link no
  longer counts: Pion says so. If you made the link, allow the folder it leads
  to; if not, remove it.
- **Closed before the next command:** a folder made while Pion runs, and the trash.
- **No slow commands** with many projects side by side (macOS): 1,900 of them
  cost ten seconds per command.
- **Scripts (`pion -p`) cannot be asked:** allow the folders they read
  beforehand, in an interactive session.

## 0.3.4 (November 2026)

Update as usual: `cd pion && git pull && sh install.sh`. Please do: it protects
the questions Pion asks you.

- **A model can no longer draw over a question.** pi put the escape codes in a
  model's text, a path or a command on your terminal as they were. They could
  erase or rewrite a permission question, and set your clipboard or window
  title. Pion now lets only colors, links and pi's own images through. The same
  goes for `pion -p` on a terminal.
- **A path cannot pose as part of a question.** Spaces show as `␣` and
  invisible characters as `\u{…}`. A path or host that could disguise itself is
  refused without a question.
- **A pipe in the place of a file no longer freezes Pion** when the agent
  writes to it.
- **`pion @file` and the read tool** check the file that is really opened, also
  under another spelling of its name (curly quotes, screenshot times).
- A line break in a file name no longer hides it from rules such as `*.pem`.
- An edit shows its difference when it is done, not before. The preview read
  the file outside the sandbox.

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
