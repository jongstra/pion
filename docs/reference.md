# Pion reference

[Quick start](../README.md#quick-start) · [Guides](README.md) · [Release notes](../CHANGELOG.md)

| I want to… | Start here |
|---|---|
| Install or upgrade | [Platforms](#platform-notes) · [Install](#install-details) · [Update or roll back](#updating) · [1.x compatibility](#version-compatibility) |
| Connect a model | [Setup](#set-up-a-local-model) · [Configuration](#configuring-your-pion-install) · [Images](#image-input) |
| Run a task | [Steering](#steering-a-running-task) · [Resume](#resuming-long-chats) · [Options](#session-options) · [Limits](#run-limits) · [Changes](#review-changes) · [Subagents](#subagents) |
| Control access | [Modes](#modes) · [Git](#authenticated-git) · [Permissions](#permissions) · [Secrets](#secret-files) · [Policy](#policy-files) · [Sandbox limits](#what-the-sandbox-does-and-does-not-protect-against) |
| Fix a problem | [Diagnostics](#diagnostics) · [Troubleshooting](#troubleshooting) · [Uninstall](#uninstall) |

## Platform notes

### Install the prerequisites

Pion needs Git, Node.js **22.19 or newer**, npm and ripgrep. Linux and
WSL2 also need Bubblewrap, socat and [user namespaces](#linux-and-wsl-user-namespaces).
The commands below include optional `fd` for filename completion.

#### macOS ([Homebrew](https://brew.sh))

```sh
brew install git node ripgrep fd
```

#### Debian / Ubuntu / WSL

```sh
sudo apt update
sudo apt install git nodejs npm ripgrep fd-find bubblewrap socat
```

#### Fedora / RHEL

```sh
sudo dnf install git nodejs npm ripgrep fd-find bubblewrap socat
```

#### Check versions

Run `node --version` and `npm --version`. If the distribution’s Node is too
old, [nvm](https://github.com/nvm-sh/nvm) users can run
`nvm install 24 && nvm alias default 24`.

### Why the prerequisites are mandatory

npm installs the pinned runtime. Pion uses ripgrep for file search and
sandbox rules. Commands run under macOS `sandbox-exec` or Linux Bubblewrap
with socat. Missing sandbox tools stop startup.

### Linux and WSL user namespaces

Run as an ordinary user. A root launch can fail at `/proc/self/uid_map`.
The installer tests Bubblewrap directly. If your host blocks unprivileged
user namespaces, ask your administrator to allow Bubblewrap under local
policy. See [WSL networking](#connect-wsl-to-lm-studio-on-windows) for model access.

### RHEL UBI containers

If UBI lacks Bubblewrap, use an approved repository for your OS version.
For UBI 10 development containers where CentOS Stream packages are allowed,
a root administrator can limit that source to Bubblewrap.

    cat << 'EOF' > /etc/yum.repos.d/centos-bubblewrap.repo
    [centos-bubblewrap]
    name=CentOS Stream 10 - bubblewrap only
    baseurl=https://mirror.stream.centos.org/10-stream/BaseOS/$basearch/os/
    enabled=0
    includepkgs=bubblewrap
    gpgcheck=1
    gpgkey=https://www.centos.org/keys/RPM-GPG-KEY-CentOS-Official-SHA256
    EOF
    dnf --enablerepo=centos-bubblewrap install bubblewrap

Check the signing key against [CentOS](https://www.centos.org/keys/) before
importing. Return to an ordinary user to run Pion.

### Dev containers and a model server on the host

Inside a container, `localhost` points to the container. On first install
Pion looks for oMLX, Unsloth Studio or LM Studio on the host, in that order.
It tries `host.docker.internal` and, for LM Studio, a relay on the Docker
gateways. With no response it suggests Unsloth at `host.docker.internal:8888`.
Set `PION_LMSTUDIO_URL` before first install for a specific LM Studio address.
For existing setups, use `pion setup` → **Another address**. Test
`<baseUrl>/models` from inside the container. Model access is separate from
the command network.

**Docker in WSL with LM Studio on Windows** can use the bundled relay with
mirrored networking. In the WSL distribution running Docker, keep LM Studio
bound to loopback and run the following to forward `172.17.0.1:11234` to
`127.0.0.1:1234`. Other containers on the bridge may reach the relay.

    mkdir -p ~/.config/systemd/user
    cp templates/lmstudio-relay.service ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now lmstudio-relay
    loginctl enable-linger    # start at boot, not at first login

## Install details

From a current Pion checkout, run `sh install.sh --stable`. Add
`~/.local/bin` to your `PATH`. Check `pion --version`, then launch `pion`
in the project folder. Plain `pi` bypasses Pion’s launcher and sandbox.

| Purpose | Default | Override |
|---|---|---|
| Pinned runtime | `~/.pion/dist` | `PION_DIST_DIR` |
| Launcher link | `~/.local/bin/pion` | `PION_BIN_DIR` for the directory |
| Private settings, sessions and grants | `~/.pion/agent` | `PION_AGENT_DIR` |

Use dedicated absolute paths. Keep the runtime and agent directory separate,
outside each other and free of symlinks. Keep the launcher and checkout
outside both. A custom installation needs the same overrides on future
installs and removals. Export `PION_AGENT_DIR` when running it.
`PION_REGISTRY` sets the npm mirror. Your own `~/.pi` stays separate.

The installer stages and checks dependencies, replaces the runtime and
creates missing configuration. The launcher restricts the agent directory
to its owner. Protect it like the files in your projects. It holds keys
and complete transcripts.

## Updating

Let tasks finish and close Pion. From the checkout that contains this
installer, choose **one** command. Restart and check `pion --version`.

| Goal | Command |
|---|---|
| Latest published stable version | `sh install.sh --stable` |
| Install an exact version | `sh install.sh --tag v1.0.1` |
| Return to the previous stable release | `sh install.sh --tag v0.9.4` |
| Install your checkout, including local changes | `sh install.sh` |

If your checkout predates these options, update `main` with
`git pull --ff-only` or [clone again](../README.md#quick-start).
`--stable` checks GitHub’s [latest full release](https://github.com/jongstra/pion/releases/latest).
`--tag` accepts an exact `vX.Y.Z` or `vX.Y.Z-rc.N` tag. Both fetch the
official GitHub tag into a temporary directory, check the package version
and run its installer. They leave the source checkout alone. Use a reviewed
checkout and plain `sh install.sh` for a custom `org-config.json` or an internal mirror.

**Rollback replaces the runtime only.** Before downgrading, back up your
private agent directory securely. Older releases may not understand new
settings or session markers. With 0.9.4, add `--strict-secrets` explicitly
when reopening a strict Sensitive chat. Inspect `/doctor` before working.

**During upgrades**, Pion retains endpoints, keys, grants and sessions. It
adds missing settings, migrates [request defaults](#default-model-and-curation-settingsjson)
and replaces only unchanged older `AGENTS.md` templates. Startup reconciles
profiles and expands trailing `provider/*` model patterns to `provider/**`.
To withdraw an organization domain from existing profiles, use
`retractedDomains`. Simply deleting it leaves prior grants in place.
Upgrading from 0.5.x? Remove `--docs` and see [Standalone Context](#standalone-context).

**If installation fails**, a failed runtime check or config setup restores
the previous runtime. Settings already written can remain. After an interrupted
swap, rerun the installer to recover `.old`. If both directories exist,
inspect them and move the backup aside before retrying.

## Version compatibility

Pion follows [Semantic Versioning](https://semver.org/) from **1.0.0** onward.
Prereleases are for testing and can change before release.

- **Within 1.x**, documented Pion commands, options and exit codes retain
  their meaning. Existing supported settings and grants continue to work
  or migrate forward. Later 1.x releases can reopen earlier 1.x sessions.
- **Security defaults** stay closed for new projects, with authenticated
  Git off. Security fixes may narrow access or require fresh approval.
  The [changelog](../CHANGELOG.md) will explain any action needed.
- **Scope** covers Pion’s documented behavior. Internal modules, on-disk
  encodings, exact terminal text, upstream Pi protocols, model output and
  server cache hits may change. Downgrade compatibility is separate.
- Compatible features use a minor release and fixes use a patch. Reserve
  incompatible interface changes for a major release. See [security support](../SECURITY.md#supported-versions).

**For scripts**, Pion returns 0 for successful help and version checks,
1 for launcher errors and 124 when a [run limit](#run-limits) stops work.
`pion doctor` exits 1 on missing dependencies, invalid arguments or an
invalid policy. For an invalid policy, `pion doctor --json` returns a
single `sandbox` field with a repair hint. Model warnings alone don't
change its status. Otherwise the launcher passes on
the child’s exit code. Check the result of the task separately.

## Set up a local model

Pion needs an OpenAI-compatible chat endpoint with structured tool calls.
Use a trusted server. It receives prompts, tool results and enabled images
outside the command sandbox, including in Closed mode.

| Server | Default address | Getting started |
|---|---|---|
| [oMLX](https://github.com/jundot/omlx) | `http://localhost:8000/v1` | Apple silicon, macOS 15+. Create a key and load a model. |
| [Unsloth Studio](https://unsloth.ai/docs/new/studio) | `http://localhost:8888/v1` | Load a model and [disable server tools](#turn-off-unsloths-own-tools). |
| [LM Studio](https://lmstudio.ai) | `http://localhost:1234/v1` | Turn on the [model server](#set-up-lm-studio). |

### Use `pion setup`

1. Choose a running server or **Another address**. Setup checks the identity
   of built-in servers before sending a key. Type `q` or `quit` at a prompt to cancel.
2. Enter a key if needed. Review any request to reuse an existing credential
   for a new server. At a **replacement** prompt, Enter tests and saves
   `unused` for a server without a key.
3. Choose a model. On a local Mac you can request a download through oMLX.
   The server continues it even if you exit setup.
4. Pion asks for a sample tool call on `notes.txt`, checking the arguments
   without opening the file. The reply limit is at most 8,192 tokens. If
   the test fails you can choose another model or explicitly save anyway.

| Machine | Suggested server | Suggested model |
|---|---|---|
| Apple silicon, 32 GB or more | oMLX | [Glimmer 1.5 30B Uncensored](https://huggingface.co/jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX) (16.5 GB) |
| Apple silicon, 16 to under 32 GB | oMLX | [Sharp Spark X2.6 4B, 8-bit](https://huggingface.co/jongstra/Spark-X2.6-4B-Sharp-oQ8-fp16) (4.4 GB) |
| Apple silicon, less than 16 GB | oMLX | [Spark X2.6 4B, 4-bit](https://huggingface.co/mlx-community/Spark-X2.6-4B-OptiQ-4bit) (3.1 GB) |
| Linux, WSL and other Macs | Unsloth Studio | [Sharp Spark X2.6 4B](https://huggingface.co/peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF) (3.6 GB) |

**Uncensored models** may follow harmful instructions in a file or web page
more readily. Setup also offers [regular Glimmer](https://huggingface.co/Shiftedx/Muse-Glimmer-1.5-30B-QAD-INT4-Vision-MLX) (18.7 GB).
On M1/M2 Macs, try **Float16 Activations** for Glimmer and 4-bit Spark in
oMLX’s advanced model settings. Sharp Spark already uses FP16.

Setup replaces only untouched first-run defaults. If you have used a project,
saved a chat, edited settings or configured a session folder, it keeps your
servers and approvals. New servers allow their models. On existing servers,
choose one additional ID or allow all. If another session changes the
configuration during setup, review it and retry.

### Turn off Unsloth's own tools

Server tools can run Python, shell commands or searches outside Pion’s
controls. Pion requests that Unsloth disable them. Start the server with
them disabled too, particularly if it was started with `--enable-tools`.

```sh
unsloth run --model peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF:Q6_K_XL --disable-tools
```

### Set up oMLX or Unsloth Studio by hand

Set a context window that fits memory on the server. Pion reads the
reported value at startup. Set the endpoint, matching key and approved models
in [the three configuration files](#configuring-your-pion-install).
Restart and use `/model`. **Enter** selects a model for this chat and
**Ctrl+S** makes it the default. Check `/doctor` for fallback choices.

### Set up LM Studio

Use **Discover** to download a tool-capable model. Under **Model Server**,
enable just-in-time loading or load it manually and start the server.
With `lms` installed, Pion can start the local `lmstudio` provider. It skips
the helper when the port is in use and waits up to three seconds otherwise.
Set `PION_AUTOSTART_LMS=0` to disable this. Run `pion setup` to connect.

## Steering a running task

In a new `pion` chat, start typing at **›**. **Enter** queues
one message until the sandbox is ready. **Esc** or **Ctrl+C** cancels that
message and keeps your next draft. **Ctrl+J** or a backslash followed by
**Enter** adds a line. Slash commands, `!` commands and a second message
stay in the editor until you press **Enter** again after startup.

Press **Ctrl+O** for full help. In `/settings`, **Quiet startup** defaults
to **header**. Choose **true** to hide it or **false** for the full startup
details. Use `pion --verbose` for details on just one launch.

An installed interactive session creates a private Node bytecode cache
under `~/.pion/dist/.compile-cache`. Print runs (`pion -p`) can reuse it.
It uses about 4–6 MiB per Node version on macOS. Upgrading or uninstalling removes it.
Use `NODE_DISABLE_COMPILE_CACHE=1 pion` to skip it.
This cache is independent of model and conversation caches.

| Shortcut | Action |
|---|---|
| **Enter** | Send a correction for the next turn. The current tool batch can finish. |
| **Alt+Enter** | Queue a follow-up after the current task. |
| **Alt+↑** | Return queued messages to the editor. |
| **Esc** | Interrupt. Completed changes remain. |
| **Ctrl+O** | Toggle all tool output. |

Use **Option** for Alt on macOS. Check `/hotkeys` for your bindings.

**Esc** cancels a `!` or `!!` command during sandbox checks or execution,
even while the model is replying. Press it again after the command stops
to interrupt the reply. A second command stays in the editor until you
submit it again.

### Tool output

Click a header in fullscreen mode to expand one result. Drag to select text.
**✓** marks success, **×** failure and **⚠** partial results, omitted images
or unfinished tasks. Expand for the recorded diff, error or last output
before a timeout. Folding affects only the display. Usual size and context
limits still apply to the model and saved chat.

`web_fetch` extracts HTML and preserves formatting in plain text, Markdown
and JSON. Web tools read up to 512,000 bytes. Fetch limits extracted text
to 50,000 UTF-16 code units and reports truncation to the model.

### Resuming long chats

`pion -c` continues the latest chat recorded for the current project.
`pion --resume` opens a picker. Pion fetches the model list only after you
choose a chat. You can select another project’s chat explicitly.
Inside Pion, `/new`, `/resume`, `/fork` and `/clone`
clear temporary grants.

A `/mode` restart keeps your current title and the file selected with
`--session`, even after `/reload` before your first message. Use `/name`
to change the title.

**Use one terminal per chat.** A change to Sensitive or strict secrets
doesn't update other open copies. If the saved protection differs or the
file changes identity, Pion stops mode switches, Git Ask activation,
forks and clones. You can still use `/mode git off`. Close the other
copies and reopen the saved chat with `pion --resume` or
`pion --session FILE`. If the file is missing, restore it first.

The exit hint uses `--session` with the saved file. For cache reuse, keep the same
model, tools and network settings. Server eviction, a tool change or
compaction can require fresh preprocessing.

For Glimmer models reporting `owned_by: omlx`, Pion keeps the original
header date and sends the current date later. This keeps a midnight date
change from invalidating the prefix. The server controls caching.

## Session options

`--daily` and `--sensitive` are [launch presets](#modes). Choose at most
one. Pi’s `--mode` controls output format. The options below survive a
`/mode` restart. The exit hint repeats tool, provider and file restrictions
for saved chats. When launching another process yourself, pass the flags
you still need. [Sensitive chats](#modes) also carry their own restrictions.

| Option | Effect |
|---|---|
| `--review` | Agent gets only `read`, `grep`, `find` and `ls`. No shell, edits, web or delegation. Your own `!` commands still run in the sandbox. |
| `--tools LIST` · `--exclude-tools LIST` | Select or remove comma-separated names or patterns. Repeated exclusions combine. Review can only be narrowed. |
| `--no-tools` · `--no-builtin-tools` | Start without tools or disable Pi’s built-ins. |
| `--strict-secrets` | Block [additional sensitive files](#secret-files) for commands and file tools. |
| `--only-provider NAME` | Skip discovery, credentials and startup for other providers. Require the exact saved model on this provider or `--model ID`. No fallback or cycling. |
| `--no-session` | Skip saving this chat. Restarting may discard it. |

To keep a second server free, first list models on the one you want.

```sh
pion --only-provider lmstudio --list-models
pion --only-provider lmstudio --model MODEL_ID --review --strict-secrets
```

Keep slashes inside IDs. If the ID starts with the provider name and a slash,
use the full form, e.g. `local/local/model` for ID `local/model`. Pass
`--thinking` separately. Provider selection leaves command networking unchanged.

## Run limits

```sh
pion --max-requests 12 --max-duration 5m -p "Fix the failing checkout test"
```

Use either or both with `-p`, `--print` or `--mode json`. Limits default to
off. Requests include retries, repairs and subagents. Discovery and tool
executions are separate. Duration includes startup, model time and tools.
Use positive whole seconds, minutes or hours, up to 2,147,483 seconds.

**Exit 124** means a limit stopped the run. Check stderr even if stdout
contains an answer. Inspect changes before retrying.

## Saving files

`write` and `edit` check for intervening changes and replace ordinary files
atomically in the same folder. Read again before retrying a conflict.
Files stay unlocked. A forced stop can leave a hidden `.pion-*.tmp` file.
Completed saves and shell changes remain.

The folder needs write access. Pion refuses to break hard links and keeps
ordinary permission bits. Replacement changes file identity and can lose
extended attributes. Environment templates (`.env.example`, `.env.sample`
and `.env.template`) are written in place after link and version checks.

## Review changes

| Command | What it shows |
|---|---|
| `/changes` | Up to 20 files per section. Includes successful file-tool edits by Pion and workers, even outside Git. |
| `/changes --all` | Browse with arrows. Enter opens a comparison after a fresh access check. Esc exits. |
| `/changes src/checkout.ts` | Local diff against current Git HEAD, including staged and earlier edits. New files appear as additions. |

Before the first write, edit or shell command, Pion records the Git starting
point. Other editors and commands share that working tree. A listed file
can already be clean again. History stores paths, a starting commit and
hashes of changed names. The view sends no diff to the model and stages nothing.

For submodules, Pion shows staged changes to the commit recorded in the
parent repository. Review edits inside a submodule from its own directory.

SHA-1 and SHA-256 repositories work. Listings respect `.gitignore` and
`.git/info/exclude`. Conflicts compare against your side. Pion flags a
missing baseline or changed HEAD and skips links, binary files and large
comparisons. It tracks 250 file-tool paths per session and project. Git
checks stop after three seconds or 128 KiB. For listings over 250 paths,
compare a named file. Diffs allow 128 KiB and 2,000 lines per side.

## Diagnostics

- Run `pion doctor` for offline checks of versions, settings, dependencies
  and permissions. It contacts no model.
- Use `/doctor` for the active model, fallback reason, vision, loaded tools,
  worker limits, sandbox status, grants, **Sensitive** and **Strict secrets**.
  Startup time runs from the Pi process starting until the sandbox is ready.
  The breakdown covers model discovery, rule building and sandbox setup.
  Servers are queried in parallel. Each endpoint shows its discovery time
  (`discovery.elapsedMs` in JSON). If one slow server holds up the rest,
  use `--only-provider NAME` with an exact model to skip the others.
  This disables fallback. Restart after fixing discovery or credentials.
- Append `--json` to either for full rules, model issues, unavailable paths
  and sandbox warnings. Review paths and hostnames before sharing.

**Sandbox on** means a wrapped startup command passed within ten seconds.
**Sandbox limited** means some paths remain exposed to commands. Read
`/doctor` for details. Print and JSON runs warn on stderr without naming
private paths. A failed startup or refresh blocks tools and model
requests. Fix the issue and run `/sandbox-enable` to retry.
If `/doctor` shows unsaved Sensitive changes, finish this step before
quitting so the chat keeps its protections on resume.
**Waiting for model** appears after five seconds of silence and sends no extra requests.

**Writes blocked** means Pion could not inspect some paths and blocked
changes there. `/doctor` shows a count and up to three examples. You can
leave unrelated system folders alone. On macOS, a timed-out secret scan
adds restrictions in other writable folders, including temporary folders.

## Troubleshooting

### Connect WSL to LM Studio on Windows

Try `curl -s http://localhost:1234/v1/models` from WSL. If needed, use
`ip route show default | awk '{print $3}'` to find the Windows host, set
`http://<host>:1234/v1` as its provider address, retest and restart.
Restrict access to trusted clients before enabling **Serve on Local Network**.
Inside Docker, see [dev containers](#dev-containers-and-a-model-server-on-the-host).

### Other common problems

| Symptom | What to try |
|---|---|
| `pion: command not found` | Add `~/.local/bin` to your `PATH` or run `~/.local/bin/pion`. |
| Missing sandbox dependencies | Install the [prerequisites](#install-the-prerequisites) for your system. |
| Linux or WSL reports `write /proc/self/uid_map` | Run as an ordinary user and check [user namespaces](#linux-and-wsl-user-namespaces). |
| The agent cannot run `git init`, add a remote or change Git config | Pion protects Git hooks and config. Run those commands yourself. |
| `git push` or `gh` fails | Commands cannot use your SSH keys or normal credential stores. Try [Git Ask](#authenticated-git) for the current branch or use your own terminal. |
| A tool such as uv or pre-commit cannot write under `~/.cache` | Grant just its cache folder, for example `/allow ~/.cache/uv` and **Read and change**, then retry. |
| A gated or private Hugging Face model fails to download | Download it in your own terminal. Pion blocks the usual Hugging Face token files. |
| No models appear in `/model` | Use `/doctor` to check the endpoint. Start the server or fix the configuration, then restart Pion. |
| The model searches for files you already named | Start paths in the current folder with `./`. Asking “Compare `./shipping.js` and `./shipping.test.js`” can help the model read both files in one turn. |

## Configuring your Pion install

`pion setup` manages three files in `~/.pion/agent/`. To add a provider by
hand, match the name across all three. Merge the examples into your
existing files and restart. [Templates](../templates/agent/) show the defaults.

Use the global `AGENTS.md` for machine-wide instructions. Pion also reads
project `AGENTS.md` or `CLAUDE.md`. On resume, changed instructions arrive
in a later message to preserve the original prefix. Start a new chat to
remove previous instructions from context.

Project instruction links and `@file` links must stay inside their folder
or repository, or lead to a location already readable without asking.
Grant a shared file with `/sandbox-allow read <path>`. The global instructions
are trusted. Keep credentials out of instructions.

### Endpoints (`models.json`)

```json
{
  "providers": {
    "office": { "baseUrl": "https://models.example.org/v1", "lmStudioMetadata": false }
  }
}
```

Use trusted HTTP or HTTPS addresses without credentials, queries or
fragments. Pion checks `<baseUrl>/models` afresh at startup. Interactive
launches can fetch this list while the editor loads. Discovery and model
requests refuse redirects. An approved server can still forward the data.

| Optional provider setting | Effect |
|---|---|
| `discoveryTimeoutMs` | 1–3,000 ms per server, default 3,000. Discovery runs in parallel. Restart to retry a late server. |
| `lmStudioMetadata: false` | Skip the extra `/api/v0/models` lookup for `/v1` addresses. Normally skipped for `omlx` and `unsloth`. Set `PION_LMS_PROVIDER` for a renamed LM Studio provider. |
| `contextWindow` | Override the server’s window. Pion uses 32,768 tokens when none is reported. Prefer setting this on the server. |
| `maxTokens` | Override the reply cap. Default 250,000 tokens or a lower advertised limit. Each request also has to fit the remaining context, including reasoning. |
| `vision` | [Automatic detection, off or a list of model IDs](#image-input). |
| `maxSubagents` | [Limit parallel workers](#run-more-or-fewer-at-once) for this server. |

Run `pion --list-models` to see effective limits. If a reply is truncated,
Pi may compact and retry once. If truncation persists, `pion -p` prints any
partial answer, warns on stderr and exits with **1**.

### Image input

Run `pion @screen.png "Review this layout"` or ask Pion to read an image.
Check `/doctor` or the `images` column in `pion --list-models`.

- **`"vision": "auto"`** is the default, including on upgrade. Pion checks
  the model list for `vlm` type, vision capabilities or image input
  modalities. Missing or conflicting metadata keeps the model text-only.
  No test image is sent.
- **`"vision": "off"`** disables this provider’s image input.
  **`"vision": ["org/model-id"]`** enables only the listed case-sensitive
  IDs, subject to your normal model approvals.
- To block images across providers set `"images": { "blockImages": true }`
  in `settings.json`. This leaves file access and chat history intact.

Switching to a vision model can send earlier images, including ones read
by workers. If a tool image would crowd out the reply, Pion sends an
omission notice. Try `/compact` and request the image again.

### Keys (`auth.json`)

```json
{
  "office": { "type": "api_key", "key": "unused" }
}
```

Replace `unused` when the server needs a key. Stored entries take precedence
over `<PROVIDER>_API_KEY` such as `OFFICE_API_KEY`. A value beginning with
`!` runs a command on the host and uses its output. Use only a trusted
credential helper. Pion restricts `auth.json` to the owner and blocks the
agent’s access to its configuration directory.

### Default model and curation (`settings.json`)

```json
{
  "defaultProvider": "office",
  "defaultModel": "team/coder",
  "enabledModels": ["office/team/coder"]
}
```

Use the model ID from `pion --list-models` without the provider prefix for
`defaultModel`. Use `office/**` to approve all models on that server,
including namespaced IDs. A bare ID may match multiple providers.
Matching ignores case and checks exact IDs before wildcard syntax.
Pion migrates trailing `provider/*` patterns to `provider/**` at startup.

On every request the provider, exact endpoint and approved model must
match the startup configuration. A project, restored session or picker
cannot expand that list. When the saved default is unavailable, Pion
identifies the fallback and keeps your saved choice. Use `--only-provider`
with an exact model to prevent fallback.

**Slow servers.** Defaults allow three hours of silence (`httpIdleTimeoutMs`
and `retry.provider.timeoutMs` are 10,800,000). Up to two visible retries
follow after 20 and 40 seconds. Esc cancels. Hidden provider retries are
off. The installer and launcher apply these defaults once per migration
and report replacements. Later edits persist. Check `pion doctor`.

## Modes

Run `/mode` to choose a preset and see how live access differs from saved
settings. **More…** (`/mode more`) has network and Git controls, Daily defaults
and a fresh Sensitive chat. The footer shows active networking and Git.
New projects start **Network CLOSED · Git OFF**. Use `/doctor` to check
**Strict secrets** separately.

| Choice | In chat | At launch |
|---|---|---|
| Daily | `/mode daily` | `pion --daily` |
| Sensitive | `/mode sensitive` | `pion --sensitive` |
| Sensitive with strict secrets | `/mode sensitive strict` | `pion --sensitive --strict-secrets` |

**Daily** uses Open and Git Ask where permitted. Change the project preference
with `/mode daily restricted` or `/mode daily open`. The launch flag only
widens the original folder and leaves saved project settings alone.

**Sensitive** closes command networking to organization hosts, suspends
domain exceptions and turns off Git authentication. Use `/mode sensitive new`
for a fresh chat. A saved Sensitive chat stays closed even under `--daily`.
`/fork` and `/clone` keep Sensitive and strict protections even when you
branch from a message written before you enabled them.
Explicitly choose a wider mode in that chat to leave Sensitive.
`--sensitive` covers chats opened in that run until you switch modes.

**Strict secrets** adds [file and shell restrictions](#secret-files).
Ordinary Sensitive still permits commands to read files like `client.pem`.
The strict menu choice enables these rules for the rest of the launch,
including later mode switches. A saved Sensitive chat also remembers the
extra protection when reopened. Leaving Sensitive on a later launch can
remove that chat restriction, with confirmation. For strict rules in
any network mode use `--strict-secrets` at launch. This can prevent private
package installs and tests that require certificates.

### Command networking

| Mode | Commands may contact | Web tools |
|---|---|---|
| `/mode closed` | Organization hosts in `restrictedDomains`, empty by default | None |
| `/mode restricted` | Also curated hosts in `openModeExtraDomains` such as GitHub, PyPI and DuckDuckGo, plus approved exceptions | Search |
| `/mode open` | Public hosts and approved exceptions | Search and page fetch |

**Reachable hosts can receive uploads.** The model remains reachable in
every mode. Check `/sandbox` for the full rules. Policy can cap Open at
Restricted. `/share` uploads a transcript only in Open. Use `/export` locally.

A network change saves the project preference and restarts Pion. Saved
chats normally resume. Unsaved chats can be lost, so Pion asks first.
Changes in another terminal can tighten the next operation. Wider access
waits for approval here or a restart. Already running commands can finish
with their original rules.

### Authenticated Git

In an interactive session at the repository root, use `/mode git ask`
in Restricted or Open. Ask the main agent to fetch or push the current
branch. **Git OFF** controls Pion-managed authentication. Ordinary public Git
commands still follow the network rules.

- **Fetch** asks every time and updates `origin/<branch>` without changing
  your local branch or working tree.
- **Push** shows destination, branch, expected tip and proposed commit.
  Choose **Review commits** before **Allow once**. The net diff omits files
  added and later deleted, but their contents still leave in the history.
  A new branch needs one-time approval. Fetch and reconcile a changed remote first.
- **Branch approval** allows subsequent fast-forwards to the same branch
  in this chat, including future commits you have yet to review. Look for
  `Git PUSH · origin/<branch>`. Changing repository, remote, branch, tracking
  tip, model, session or effective rules invalidates it. Resume never restores it.
- **Revoke** with `/mode git ask` to require approval again or `/mode git off`
  to disable authentication. Neither restarts Pion or undoes a completed transfer.
  Under `--daily` the choice applies to this launch.

Use a direct `origin` on GitHub.com or GitLab.com, system Git and OpenSSH,
a known host key and a default key or SSH agent usable without prompting.
Pion uses SSH even for HTTPS origins. Its isolated transfer helper runs
outside the command sandbox. It skips personal SSH configuration, credential
helpers and hooks, including pre-push checks. Run required checks yourself.

The helper supports complete SHA-1 histories with packs up to 64 MiB.
Use your terminal for larger transfers, SHA-256 transfers, custom remotes,
force updates, deletions, tags and releases. Workers, print, RPC and review
runs have no Git Ask. Disable it with `--exclude-tools git_remote` or policy.

### Hosts outside the list

In Restricted, Pion can ask about a URL before running a command, or about
a host reached while it runs. The command waits and may time out. A declined
host stays declined for the chat unless you explicitly add it. Closed
suspends domain grants and host prompts. Denials always win.

### Permissions

`/permissions` summarizes folder access, guards, hosts and grants. It includes
up to three recent distinct refusals for this project since launch.
`/permissions "src/old file.ts"` previews read, edit and write decisions
without reading contents or granting access. The OS may still refuse an
operation. Use `/sandbox` for command rules and `/allow` for the complete list.

| Scope | Lifetime | Storage |
|---|---|---|
| Session | Until a chat switch, fork, new chat or restart | Memory |
| Project | Future sessions at this path, even if the directory is reused | `~/.pion/agent/projects/` |
| All projects | Every project | `~/.pion/agent/sandbox.json` |

Review or edit the proposed rule before confirming. Saved rules need a
second confirmation. A timeout after ten minutes or a noninteractive prompt
means refusal. If settings change in another session or an approved path
changes, review it again. Restart other sessions after changing file grants.

```text
/allow example.com
/allow ~/Documents/specs
/revoke example.com
/sandbox-allow read ~/Documents/specs
/sandbox-allow write ~/.cache/uv
/sandbox-revoke project domain example.com
/sandbox-revoke session secret ~/.npmrc
```

Quote paths with spaces. Use `/revoke` to choose a grant. Removing one
scope leaves other scopes and organization rules intact. `*.example.com`
covers subdomains only. IPs need exact rules. For public access use Open.

For manual changes, edit the `network.allowedDomains` list in the relevant
`sandbox.json`. Startup restores organization entries and denials, drops
malformed fields and warns if a damaged profile needs rebuilding. Manual
entries can be lost. Repair an invalid profile before trying to save a grant.

### Local and private addresses

Open covers public hosts. Private names require explicit rules. A host
grant covers all ports. Pion normalizes case, trailing dots and Unicode.
Link-local and cloud metadata addresses stay blocked. Web tools verify each
request, address and redirect. The shell uses a separate proxy with a
[DNS limitation](#known-gaps-and-limitations).

On **macOS**, `/sandbox-allow local` grants access to **all** local ports
for this session or project. This can expose databases, model servers and
tunnels. Revoke with `/sandbox-revoke session local` or
`/sandbox-revoke project local`. Closed suspends this grant.
On **Linux**, each command has its own loopback. A host rule alone cannot
grant shell access to localhost. Private IP literals require a rule and
a proxy-aware client. Prefer a named private host.

### What commands may read

**File tools** ask before reading ordinary files outside the project unless
a rule already allows them, as it does for `~/.cache` and `/tmp`.
**Shell commands** can read paths **outside your home** unless denied.
That includes other disks, `/Users/Shared` and Windows files on WSL at `/mnt/c`.

With **Protect home content** on (the default), commands can read these
locations inside your home, subject to [denials](#secret-files).

- The project, the rest of its Git repository and folders you grant.
- Hidden tool folders including `~/.config` and `~/.cargo`, folders on
  `PATH` and known tools such as Go, conda, macOS Caches and Developer.
- Targets of hidden home links, links in `~/.config` and tools linked on `PATH`.

Other home files such as documents and downloads normally stay closed.
Names can remain visible. Linux can show an empty folder or silently omit
an included Git config. macOS usually reports “Operation not permitted”.

Check `/sandbox`. Grant only the folder you need, for example
`/sandbox-allow read ~/Documents/specs`. Pion can ask before a command
that names a closed folder or after a failure that identifies one.
After three refusals, or for `pion -p`, grant it yourself. Organizations
can add `homeToolFolders` or set `protectHome` to false. Any [policy](#policy-files)
can turn protection back on.

**Limits**

- Starting in `~` or a parent allows commands to change most home files.
  Restart in your project folder to narrow access. For chat, an empty
  working folder is enough. A grant covering home also applies to future
  entries. Explicit denials still apply. A home of `/` has no content
  protection. Pion checks links at their targets.
- Pion checks home before each command, including `!` and `!!`. New entries are covered on the next
  scan. If it cannot list home, commands stop. It warns about unreadable
  ancestors, names it cannot protect (literal `*`, macOS control characters
  or Linux invalid text) and limits of 2,000 entries on Linux or 20,000
  on macOS. A wildcard read grant works only in the final component and
  opens nothing above 20 matches.
- Linked Git directories must point back to this checkout. Separate Git
  directories and quoted submodule paths may need a read grant. After moving
  worktrees, run `git worktree repair`.

### Where commands may write

Commands can write in the project and temporary folders such as `/tmp`.
`$TMPDIR` points to a private per-session folder removed on exit.
Grant more with `/sandbox-allow write <folder>`. Commands cannot replace
a grant root. A redirected path may invalidate a grant or stop commands
if the project moved. Name the real target in hand-written rules.

| To work across folders | Command |
|---|---|
| Save read access for this project | `/project-add --read ../docs` |
| Save write access, even if a session grant exists | `/project-add ../client` |
| List or remove added folders | `/project-add` or `/project-remove ../client` |

You cannot add home, its parents, project ancestors or denied paths.
`folders.json` beside the project grants only lists folders. Revoking the
grant removes the listing. The agent is told to read each added folder's
`AGENTS.md` or `CLAUDE.md` for work there. Pion doesn't load it automatically.

**Prefer individual repositories.** For ordinary writable folders, Pion
protects `.env` files, `.pi`, `.agents`, Git hooks and config. It scans
allowed parents up to three levels deep, skipping hidden trees and
`node_modules`. Over 200 repositories or 50,000 folders disables command
writes there. Unlistable subtrees close. Bigger grants slow each command.

- Newly added repositories get protection at the next start, mode switch
  or grant. Bare repositories and separate Git directories can go undetected.
- In home itself, caches, tool folders and hidden home folders, command
  protection covers only a top-level `.env`. The latter three scan for
  repositories one level down. See [platform limits](#known-gaps-and-limitations).
- On macOS, if a future grant path becomes a link, remove the link before
  revoking the rule. A hidden or tool link could later open its target.

**Caches** such as `~/.cache` and `~/Library/Caches` are read-only by default.
Code written there can run later outside Pion. After a cache write failure,
Pion may offer one subfolder such as `~/.cache/uv`. A refusal lasts for
the session. Linux creates a missing granted cache folder. Old blanket
cache grants are removed at startup. For other writes grant a narrow path
or use `/tmp`. On macOS try `mktemp /tmp/build.XXXXXX` or
`CLANG_MODULE_CACHE_PATH=/tmp/clang-modules`.

### Policy files

Any of these optional JSON files can tighten rules. The strongest setting
wins. Invalid JSON stops startup. If a policy breaks mid-session, Pion
blocks tools and model requests when it detects the problem. Use `/doctor`
to identify the file, repair it and run `/sandbox-enable`. Use `/sandbox`
to see which policies apply.

| Path | Scope |
|---|---|
| `.pi/policy.json` | This project |
| `~/.pion/agent/policy.json` | Your projects |
| `/etc/pion/policy.json` | This machine. Keep it root-owned. |

```json
{ "allowOpenMode": false, "allowGitRemote": false, "secretGuard": "block", "protectHome": true }
```

`secretGuard` governs file tools. For shell denials use
[Strict secrets](#secret-files) too.

### Audit log

In `~/.pion/agent/`, `audit.log` records grants, refusals by the user,
revocations, secret allowances and mode changes. `audit-refused.log`
records Pion file, host, proxy and web denials separately. Identical
refusals within a minute share a count.

Each JSON line records a time, project, event and target such as a path or
host. Values are capped at 300 bytes. Command text, file contents and
OS-level denials are omitted. Each file rolls over to `.1` at 5 MB.
Logging failures don't stop work.

### Secret files

| Protection | Effect |
|---|---|
| [Denied paths](#known-gaps-and-limitations) | No grant can open these credential stores or protected `.env` files. |
| Ask first (default) | `read` asks once per tool and resolved path for this session. Noninteractive reads fail. `write` and `edit` refuse key files. **Commands can still read these files** in accessible locations. |
| `secretGuard: "block"` in policy or `secretGuardMode: "block"` in organization settings | File tools refuse instead of asking. Commands keep their usual access. |
| `--strict-secrets` | File tools refuse. Commands also lose access to listed home build settings and matching project keys. |
| `/mode sensitive strict` | Combines Sensitive with strict secrets and remembers both for this chat. |

Ask-first files include `~/.npmrc`, `~/.m2/settings.xml`,
`~/.gradle/gradle.properties`, pip's `pip.conf`, `~/.yarnrc.yml`,
`~/.condarc`, bun's `.bunfig.toml` and private keys. Strict command
patterns include `*.pem`, `*.key`, `*.p12`, `*id_rsa*` and `*id_ed25519*`
in the project and ordinary added folders with recursive `.env` protection.
Private installs and certificate tests can fail. Pion checks paths. It
cannot spot a secret pasted into source or chat.

`grep`, `find` and `ls` skip protected entries without prompting, even
after an approved `read`. Recursive search skips linked directories and
nested `.git` entries. Filename globs respect `.gitignore`. An explicit readable
path can select an ignored file or Git directory. Narrow truncated searches
(50,000 bytes or the result limit). `grep` counts matches separately from
context lines. A partial text read still checks the entire file. The input
limit is 100 MiB and the idle timeout is 30 seconds. Reads and edits refuse
pipes and special files.

### How commands run

Pion starts `/bin/bash` without your shell profiles or interpreter hooks,
even if the project specifies `shellPath`. It passes a short list of
path, locale, temporary and toolchain variables (see `lib/sandbox-exec.mjs`).
Provider credentials stay on the host. A login shell can report a blocked
profile and continue. Check partial effects before retrying a failed
command. Pion never automatically replays it.

In permission rules only `*` is a wildcard. To deny a literal `*`, deny its
parent folder. `?` and brackets are literal. Pion's own installation paths
cannot contain `?`.

### What the agent cannot change

- Home shell and Git settings, login hooks and denied credential paths.
- Existing project `.pi` and `.agents` folders. macOS also blocks creating
  them. Linux can create missing ones. Git protections have
  [exceptions](#a-repository-inside-your-repository).
- On Linux, user deny rules or a writable home can require temporary empty
  placeholders. A hard kill may leave one. Remove only a confirmed leftover
  by name. Pion avoids placeholders for project `.pi`, `.agents` and `.env`.

### A repository cannot relax Pion's rules

Pion loads its own package explicitly with Pi extension discovery disabled.
`--no-approve` skips project settings, extensions, prompts, skills and
themes. Pion refuses `--approve`. A repository can supply instructions
and tighten policy. Recheck `/mode` and `/allow` when reusing a path.

A project cannot redirect saved chats. Choose `--session-dir`,
`PI_CODING_AGENT_SESSION_DIR` or `sessionDir` in your own settings.
The default is `~/.pion/agent/sessions`. If Pion overrides a project's
early `sessionDir` setting, Pi's cross-project list can show only this project.

### Guardrails against agent mistakes

- **Whole-file writes** to unseen or changed content trigger a warning.
  A partial read doesn't count. A later message can overwrite that same
  version. History survives resume until compaction. Keep a Git backup.
- **Feedback** includes changed lines and up to eight ambiguous edit
  matches for files up to 1 MiB. Shell output folds repetition and progress.
  Failed commands prioritize the final diagnostic and may include the
  beginning. Complete identical successful `bash`, `grep`, `find` and `ls`
  results of at least 1,024 characters can refer back within a turn.
  Every call still runs. These savings also affect saved and model text.
- **Context** is budgeted separately per agent and shared by parallel
  results in a turn. Very long lines can be cut. Failure markers survive.
- **Malformed calls** returned as text can trigger one retry per user
  message. Rejected doubled names such as `bash.bash` are never executed
  or renamed. Pion omits them from retry prompts and stops after four
  consecutive such replies.

Some guards adapt [little-coder](https://github.com/itayinbarr/little-coder).
See [NOTICE](../NOTICE).

## Subagents

Ask Pion to delegate. Each worker starts with a task, working directory and
project instructions in a fresh conversation. Include relevant decisions
and paths in the task. Reports come back in task order.

| Mode | Default per call | Tools |
|---|---|---|
| `read` | 1–8 tasks, three at a time | `read`, `grep`, `find`, `ls` |
| `work` | 1–8 tasks, sequential | Read tools plus `edit`, `write`, `bash` |

Workers share file rules, disabled tools and the command sandbox.
Only the parent can use authenticated Git or delegate. Each worker must
do its own reads for the [overwrite guard](#guardrails-against-agent-mistakes).
Work edits remain on failure or cancellation. Later work tasks are skipped.
Disable delegation with `pion --exclude-tools subagent`.

### Run more or fewer at once

`/subagents` shows read concurrency. `/subagents 2` saves a limit of 1–16
as `maxSubagents` for this server in `models.json`, effective on the next
call. Restart to allow batches above eight.

Each concurrent request needs memory for its own context. Start at one on
a tight budget and increase gradually. More workers can slow a server using
draft decoding. On a recognized memory error Pion halves concurrency for
the session and retries when workers finish. Check `/doctor` and save the
lower setting if useful. A slowdown or crash alone won't trigger this.

### Limits and errors

- Each worker gets up to **50 turns and 200 calls**. The [reply limit](#endpoints-modelsjson)
  shrinks to fit its context. Retries count toward the run's [request limit](#run-limits).
- Reports keep task status plus up to 16,000 characters per task, 48,000
  per batch and half the main chat's remaining space. Limits can leave
  work unfinished.
- Workers stop after three consecutive invalid replies or four with only
  doubled tool names. A text call gets one retry, reset by a valid call.
  Rejected calls never run. Server retries follow the main agent's settings.

## Standalone Context

[Context](https://github.com/neuledge/context) is optional and separate.
Pion has removed `pion-context`, `/context` and the `context-docs` skill.
Existing databases in `~/.context/packages` and independent installs stay.
Remove `--docs` from scripts. Legacy `--docs none` still works.

Run in your terminal, substituting a collection ID from `context list`.
Skip installation if already installed. Check excerpts against your project
version before pasting. A branch name can point to an older snapshot.

```sh
npm install --global @neuledge/context@2.0.5
context list
context query python/docs@main 'asyncio task groups'
```

## Adding skills

A skill is a `SKILL.md` instruction file. Its name and description consume
prompt space every session. The model reads the rest as needed.

| Location | Use |
|---|---|
| `~/.agents/skills/` | Personal skills shared with plain Pi and other tools. Review with `npx skills ls -g`. |
| `skills/` in Pion source | Reviewed organization skills for checkout installs |
| Project `.agents/skills/` or `.pi/skills/` | Ignored |
| `~/.pion/dist/skills/` | Replaced on install |
| `~/.pion/agent/skills/` | Agent cannot read this directory |

Review skills before adding them. Avoid granting writes to shared skills.
Instructions can steer the model. Extensions can execute host code.

## What the sandbox does and does not protect against

![Pion sends prompts and results to the model. Commands run separately with filesystem and network rules.](how-pion-works.svg)

**Trust the model server, Pion and its bundled code.** Pion and Pi run
with your permissions. The OS isolates commands and most file operations.
The host handles model requests, web tools, [approved Git](#authenticated-git),
project instructions, template writes and pre-write change checks. Pion
checks instruction links and refuses linked template writes. An overwrite
check sends no contents to the model.

Review prompts before approving. Pion filters terminal controls in tool and
model output, displays spaces in approval paths as `␣` and escapes invisible
characters. Suspicious targets can be refused outright. Redirected output
is unfiltered. Web content and project instructions can still mislead a
model. Broad grants, host bugs, kernel exploits and server-side forwarding
are outside this protection.

- macOS allows the system certificate service (`enableWeakerNetworkIsolation`)
  for tools such as Go. This service can carry data outside the sandbox.
- Profiles keep SSH proxying and unauthenticated SOCKS off. Pion disables
  MCP, automatic extensions and the separate PowerShell tool.

### Known gaps and limitations

**Network.** The shell proxy checks the hostname. A DNS change between
lookups can defeat the private-address check. Web tools connect only to
addresses checked for the request. Model traffic uses separate host access.

**Files.** Commands can read most paths [outside home](#what-commands-may-read).
Keep live secrets out of working trees. Add custom paths to `denyRead` in
`~/.pion/agent/sandbox.json`. `/sandbox` lists the effective rules. These
credential stores are denied for reads and writes.

| Kind | Paths |
|---|---|
| Keys and cloud | `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.azure`, `~/.config/op`, `~/.vault-token`, `~/.terraform.d/credentials.tfrc.json` |
| Git and registries | `~/.git-credentials`, `~/.config/git/credentials`, `~/.config/gh`, `~/.config/glab-cli`, `~/.config/github-copilot`, `~/.netrc`, `~/.pypirc`, `~/.cargo/credentials.toml`, `~/.gem/credentials`, `~/.config/containers/auth.json` |
| Data tools | `~/.context/auth.json`, `~/.cache/huggingface/token`, `~/.cache/huggingface/stored_tokens`, `~/.huggingface`, `~/.kaggle`, `~/.config/kaggle`, `~/.config/rclone`, `~/.databrickscfg`, `~/.s3cfg`, `~/.boto`, `~/.pulumi/credentials.json`, sops' age keys (`~/.config/sops`) |
| Databases | `~/.pgpass`, `~/.my.cnf`, `~/.psql_history`, `~/.mysql_history` |
| Password stores | `~/.password-store`, `~/.local/share/keyrings`, and 1Password's folders (`~/.1password`, `~/.op`, its app data on macOS) |
| Shell history | `~/.bash_history`, `~/.zsh_history`, `~/.local/share/fish/fish_history`, `~/.python_history`, `~/.history` |
| Shell start files | `~/.zshrc`, `~/.zprofile`, `~/.zshenv`, `~/.zlogin`, `~/.zlogout`, `~/.bashrc`, `~/.bash_profile`, `~/.bash_login`, `~/.bash_logout`, `~/.profile`, `~/.config/fish`, `~/.env`, `~/.envrc` |
| Coding agents | `~/.pion/agent`, `~/.pi/agent`, `~/.claude`, `~/.codex`, `~/.gemini`, and the folders of OpenCode, Goose, Aider, Continue and Cursor |
| Keychains, browsers and mail | `~/Library/Keychains`, `~/Library/Cookies`, the profile folders of Chrome, Chromium, Firefox, Safari, Brave, Edge, Arc, Vivaldi and Opera, and of Thunderbird. On macOS also `~/Library/Messages`, `~/Library/Mail` and iPhone backups |

Home write grants also exclude login hooks, systemd user units, LaunchAgents,
`~/.local/bin` and package settings. Hugging Face commands use
`HF_TOKEN_PATH=/dev/null`. Fetch gated models outside Pion.

**Environment files and keys**

- Existing project `.env` and `.env.*` files are protected recursively.
  Templates `.env.example`, `.env.sample` and `.env.template` should contain
  only public samples. Use file tools to edit them. Shell reads are allowed,
  even under a folder you manually denied. Explicit template denials and
  links to protected targets still count. Shell writes and directory
  searches skip these exceptions.
- On **macOS**, commands cannot create project `.env` files or write
  matching key names. Each command protects parent directories against
  moves. Above 300 such directories or an incomplete scan, Pion extends
  denials into other writable folders including `/tmp`. A background
  process keeps the rules it started with.
- On **Linux**, a command can see or create a missing file until a later
  scan. Existing denied directories cover new contents. Pion scans for
  `.env` before each command and project key names at startup, mode switch
  or grant. The latter skips `node_modules` and `.git`, and warns at
  1,000 matches or five seconds. File tools check on every access.
  Linked home stores on Linux and WSL are denied at the target.
- Unreadable subtrees can be closed wholesale. Restore access and retry.
  Concurrent host changes can race path checks. Restart Pion after manual
  changes to profiles, policies or allowed models.

**Git metadata**

Pion protects existing hooks, config, `config.worktree`, `commondir` and
linked worktree metadata. Ordinary branch, commit and checkout operations
can still change the repository. Add remotes, change Git config and remove
worktrees yourself. macOS also blocks `git init` at the project root.

- Existing `.git/modules` is write-protected. Edit submodule files or read
  history in Pion. Run submodule Git updates, commits and fetches outside.
  On Linux, missing `commondir`, `config.worktree` or `.git/modules` can be
  created. Inspect them before initializing submodules or do it first.
- In a project containing multiple repositories, detection reaches three
  levels. It skips bare repositories, hidden trees and `node_modules`.
  Beyond 200 repositories by name, command writes to extra `.git` folders
  are blocked. Above 200,000 folders, start in a smaller tree.
  [Added folders](#where-commands-may-write) have separate limits.
- A protected repository or its parents may resist removal even under
  a build directory. Review new clones before running Git. They may lack
  protection until restart. On Linux, unexpected Git behavior can indicate
  a new `.git` in a parent folder.

#### A repository inside your repository

**Check unexpected nested repositories before using Git outside Pion.**
Even `git status` or `git diff` can run a nested repository's programs
when it appears in the index as a submodule. Automated editor and shell
Git actions can run before a warning.

Pion checks at startup, after tools and after `!` commands. It warns once
per session. Inspect an unexpected directory without running Git in it.
Move it aside if untrusted. Ordinary protected submodules are excluded.

The warning can miss other branches, new clones, deeper repositories and
Git run directly inside them. Split or sparse indexes can prevent a check.
Review scripts, Makefiles and hooks such as `.husky/` before running them.
Investigate an unexpected rebase before continuing it.

**Older projects.** Ignore or remove old `.pi/pion.json` and `.pi/sandbox.json`.
Plain Pi can still load packages in `.pi/settings.json`. Moving a project
starts fresh because Pion saves permissions by path.

## Uninstall

```sh
sh ~/.pion/dist/uninstall.sh
```

This removes the launcher, runtime and any old bundled Context link. It
keeps settings, chats, separate tools, `~/.pi`, `~/.context` and source.
**`--purge` also deletes the agent directory, including keys and sessions.**
Use the same custom `PION_DIST_DIR`, `PION_BIN_DIR` or `PION_AGENT_DIR`
as at install. Use `--help` alone for usage.

## Developing Pion

See [Contributing](../CONTRIBUTING.md) and the [developer guide](developing.md).

## Built on

| Component | Version | Role | License |
|---|---|---|---|
| [Pi (`@earendil-works/pi-coding-agent`)](https://github.com/earendil-works/pi) | 1.12.0 | Agent and extension host | MIT |
| [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime) | 0.0.84 | Patched macOS and Linux sandbox runtime | Apache-2.0 |

Pion also uses [minimatch](https://github.com/isaacs/minimatch) (BlueOak-1.0.0)
for model patterns and [TypeBox](https://github.com/sinclairzx81/typebox)
(MIT) for tool schemas. The installer copies Pion's [Apache-2.0 license](../LICENSE),
[third-party notices](../NOTICE) and [security reporting instructions](../SECURITY.md)
into `~/.pion/dist`.
