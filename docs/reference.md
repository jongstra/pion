# Pion reference

Everything beyond getting started: configuration, modes in depth,
skills, the security model, and developing Pion. New here? Start with the
[README](../README.md).

[Prerequisites](#install-the-prerequisites) · [Platform notes](#platform-notes) ·
[Install details](#install-details) · [Local model](#set-up-a-local-model) ·
[Image input](#image-input) · [Session options](#session-options) · [Run limits](#run-limits) ·
[Steering](#steering-a-running-task) · [Review changes](#review-changes) · [Troubleshooting](#troubleshooting) ·
[Diagnostics](#diagnostics) · [Updating](#updating) ·
[Configuration](#configuring-your-pion-install) · [Modes](#modes) ·
[Permissions](#permissions) · [Subagents](#subagents) ·
[Standalone Context](#standalone-context) · [Skills](#adding-skills) ·
[Threat model](#what-the-sandbox-does-and-does-not-protect-against) ·
[Uninstall](#uninstall) · [Developing](#developing-pion) · [Built on](#built-on)

## Platform notes

### Install the prerequisites

Use Git to clone the repository and pull updates. Install the packages for
your system, then [check the versions](#check-versions) before running
`sh install.sh`. Linux and WSL also need [user namespaces](#linux-and-wsl-user-namespaces).

#### macOS ([Homebrew](https://brew.sh))

```bash
brew install git node ripgrep fd
```

#### Debian / Ubuntu / WSL

```bash
sudo apt update && sudo apt install -y git ripgrep fd-find bubblewrap socat curl
```

Check your distribution's Node.js version. If it is older than 22.19,
you can install Node 24 with npm from [NodeSource](https://github.com/nodesource/distributions).

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt install -y nodejs
```

To update a NodeSource installation later, use the same package manager.

```bash
sudo apt update && sudo apt install --only-upgrade -y nodejs
```

For a per-user Node installation with [nvm](https://github.com/nvm-sh/nvm),
run `nvm install 24 && nvm alias default 24`.

#### Fedora / RHEL

```bash
sudo dnf install -y git nodejs npm ripgrep fd-find bubblewrap socat
```

If your release ships Node below 22.19, use nvm as above. RHEL UBI containers
need an extra repository for bubblewrap. See
[platform notes](#rhel-ubi-containers).

#### Check versions

```bash
node --version    # must be v22.19 or newer
npm --version
```

### Why the prerequisites are mandatory

- **Node ≥ 22.19 with npm.** `install.sh` runs `npm ci`. The floor is pi's
  own, so it cannot be lowered.
- **ripgrep**, on every system: the sandbox needs it, and Pion's file search
  uses it.
- **bubblewrap and socat**, on Linux and WSL: the sandbox there. macOS uses
  its built-in `sandbox-exec` and needs neither.
- **fd** is optional: pi's editor uses it to complete file paths. Pion runs pi
  offline, so pi does not download it; without `fd` that completion is
  missing.

`pion` refuses to start when a sandbox tool is missing: it never runs
unsandboxed.

### RHEL UBI containers

UBI's repositories may not include bubblewrap. Prefer a repository or mirror
your organization approves. For a **UBI 10 development container** where
CentOS Stream packages are acceptable, the following adds a repository limited
to bubblewrap, with signature checking on. Run it as root
(`docker exec -u 0 -it <container> bash`), then run Pion as an ordinary user:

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

When DNF asks to import the key, check its fingerprint against the
[CentOS signing-key page](https://www.centos.org/keys/):
`99DB70FAE1D7CE227FB6488205B555B38483C65D`. The repository stays disabled for
ordinary DNF use and supplies bubblewrap only when enabled explicitly. For
another UBI major version, use a matching approved repository; CentOS packages
are outside the UBI package set.

### Linux and WSL user namespaces

Run Pion as an **ordinary user** on a system that allows **unprivileged user
namespaces**.

- As root the sandbox can fail with `write /proc/self/uid_map`: its seccomp
  helper cannot map UID 0 after Bubblewrap drops capabilities.
- The installer asks Bubblewrap to start a test sandbox. Ubuntu can allow
  namespaces for Bubblewrap even when `unshare` is blocked, or vice versa.
  Run `pion doctor` for diagnostics or `npm run test:release` in a development
  checkout for the full suite.
- WSL2 allows namespaces by default. Locked-down machines may not: Ubuntu
  24.04 with `kernel.apparmor_restrict_unprivileged_userns=1`, or older
  kernels with `kernel.unprivileged_userns_clone=0`.
- If they are blocked, use a host that supports the sandbox, or ask IT to
  allow Bubblewrap under the host's security policy.

### Dev containers and a model server on the host

Inside a container (e.g. a VS Code
dev container), `localhost` is the container itself: a `localhost` baseUrl
can never reach the host, and WSL mirrored networking doesn't help (it shares
localhost between WSL and Windows, not with containers). `install.sh` handles
this when it seeds `models.json`: in a container (detected via `/.dockerenv` /
`/run/.containerenv`) it looks for a running oMLX, Unsloth Studio or LM Studio
on the host, in that order, and takes the first that answers. It tries Docker
Desktop's `host.docker.internal` host proxy, and for LM Studio also the **pion
relay** (next paragraph), on the container's own gateway and on the docker
default-bridge gateway `172.17.0.1` (also reachable from compose/custom
networks). It probes rather than detects because
name-based detection lies: Docker Desktop's Windows hosts-file entry for
`host.docker.internal` leaks through WSL DNS even when the engine is
docker-in-WSL. If nothing answers (the server was off during install) it
chooses Unsloth Studio at `host.docker.internal:8888` and prints a note. Set
`PION_LMSTUDIO_URL` to use LM Studio at an address of your own. An existing
`models.json` is never modified: run `pion setup` and choose *Another address*,
or edit the baseUrl by hand. Verify from inside the
container with `curl <baseUrl>/models` before launching pion: any answer
from the server will do, also that it wants a key.
Only the LLM endpoint is involved: pi calls it from the host process, so no
sandbox/mode change is needed or effective for it.

**LM Studio on Windows with the engine in WSL** needs a relay. It is a one-time
setup in the WSL distro that
runs the docker engine, and lets LM Studio stay **loopback-only**: "Serve on
Local Network" stays off, nothing is exposed to the LAN, no firewall rule:

    mkdir -p ~/.config/systemd/user
    cp templates/lmstudio-relay.service ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now lmstudio-relay
    loginctl enable-linger    # start at boot, not at first login

It relays `172.17.0.1:11234` (docker bridge gateway) → `127.0.0.1:1234`,
where mirrored networking delivers the Windows LM Studio. Port 11234 because
mirrored networking reserves Windows-bound ports on every address in the
stack: binding 1234 fails even on `172.17.0.1`. The no-relay alternative is
enabling **"Serve on Local Network"** (binds `0.0.0.0`) and pointing the
baseUrl at the Windows LAN IP, but that exposes the server to the LAN,
needs a firewall allowance, and breaks when DHCP changes the IP.

## Install details

Running `sh install.sh` prepares Pion for the first session.

1. Pion builds the runtime in `~/.pion/dist` with its pinned copy of pi and other
   dependencies (fetched through `$PION_REGISTRY` when set).
2. It links `pion` into `~/.local/bin`.
3. It creates missing files in `~/.pion/agent`, including a closed sandbox profile.
   See [Updating](#updating) for changes to older defaults.
4. On a first install in a terminal, it offers to [set up a model](#use-pion-setup).

If `pion` can't start yet, because of your `PATH` or a missing package, the
last lines say what to do.

Then start `pion` in your project.

| Location | Default | Override |
|---|---|---|
| runtime | `~/.pion/dist` | `$PION_DIST_DIR` |
| commands | `~/.local/bin` | `$PION_BIN_DIR` |
| config, sessions, modes and grants | `~/.pion/agent` | `$PION_AGENT_DIR` |

Good to know:

- **Your own pi is left alone.** Pion leaves `~/.pi` and your separately
  installed programs alone. Inside a session Pion's pinned pi comes first on
  the `PATH`.
- **Pion runs from `~/.pion/dist`, not from the checkout.** You can move or
  delete the checkout. Edits to it, or a `git pull`, do nothing until
  `sh install.sh` runs again (see [Updating](#updating)).
  The installed commands share a single copy of Pi’s modular code. The
  installer trims duplicate sources, maps, declarations and selected tests
  and assets from dependencies. Use the checkout for development and
  source-level debugging.
- **`~/.pion/agent` is private.** The launcher keeps it `chmod 700` and the
  agent has no access to it: session transcripts hold everything the model
  saw.
- **Use separate, absolute directories** for `PION_DIST_DIR` and
  `PION_AGENT_DIR`. Neither may be a symlink or contain the other.
  Keep the checkout and `PION_BIN_DIR` outside the runtime, its backup
  and the config directory. Use dedicated directories. Installation and
  removal stop if Pion cannot recognize existing data. Inspect it and
  choose an empty directory or move the data aside before retrying.
  If another program owns the name `pion`, choose another command directory.
- **Recovery.** Pion checks the new runtime before the swap. If a required
  check or config setup fails after the swap, it restores the prior runtime
  and removes launchers created by that attempt. Config changes already
  written can remain. If interrupted between renames, rerun the installer
  to recover the previous runtime from `.old` before rebuilding. If both
  directories exist, inspect them and move the backup aside before retrying.
- `pion --help` (or `-h`) shows common commands and options. You can also use
  `pion setup --help` and `pion doctor --help`. These work before setup,
  without changing settings, starting a server or contacting a model.
  The `--mode` option sets the output format. Use [`/mode`](#modes) in a
  chat to change command networking or Git authentication.
- `pion --version` shows the versions and the build
  (`~/.pion/dist/BUILD_INFO`).
- `install.sh` checks the prerequisites again and says what to install.
- Working on Pion itself? See [Developing](#developing-pion).

## Set up a local model

Pion works with any server that offers an OpenAI-compatible API and returns
structured tool calls. These are the recommended ones:

| Server | Runs on | Address | Good to know |
|---|---|---|---|
| [oMLX](https://github.com/jundot/omlx) | Apple silicon, macOS 15 or newer | `http://localhost:8000/v1` | keeps what it has read in memory and on disk, so long chats resume faster |
| [Unsloth Studio](https://unsloth.ai/docs/new/studio) | macOS, Windows, Linux | `http://localhost:8888/v1` | runs GGUF and MLX models and repairs some malformed tool calls; in beta |

[LM Studio](#set-up-lm-studio) works too.

### Use `pion setup`

Run `pion setup` in a terminal. A first install offers it as its last step. It
asks which server and model to use, and saves them after a test. Type
`q` or `quit` at any question to stop, including at the hidden API key prompt.

1. **Choose a server.** Setup checks which of the three is running at its usual
   address, or at the one in your settings. It leaves out oMLX on a machine
   that can't run it. If the one you want isn't running, it shows how to
   install it, and waits. It installs nothing itself. For a server elsewhere,
   choose *Another address*. If a new server's short name matches an
   existing API key, choose a different name or approve using that key.
2. **Enter the API key** if the server asks for one. Setup checks the
   identity of built-in servers before sending a key. The key stays hidden.
   Some servers list their models without a key and ask for it at the
   first chat. You can enter it then too.
3. **Choose a model.** If the oMLX on this Mac doesn't have the suggested
   model yet, you can choose to download it here. The download runs in oMLX, so
   it goes on if you stop setup. For the other servers, setup shows how to get
   the model.
4. **Wait for the test.** Pion asks the model to call a sample tool with
   `notes.txt` as its path. It checks the arguments without opening a file.
   The test requests at most 8,192 reply tokens and respects a lower
   [reply limit](#endpoints-modelsjson). If the test fails, choose another
   model or save it anyway.

| Machine | Suggested server | Suggested model |
|---|---|---|
| Apple silicon, macOS 15 or newer, 32 GB or more | oMLX | [Glimmer 1.5 30B Uncensored](https://huggingface.co/jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX) (16.5 GB) |
| Apple silicon, macOS 15 or newer, 16 GB up to 32 GB | oMLX | [Sharp Spark X2.6 4B, 8-bit](https://huggingface.co/jongstra/Spark-X2.6-4B-Sharp-oQ8-fp16) (4.4 GB) |
| Apple silicon, macOS 15 or newer, less than 16 GB | oMLX | [Spark X2.6 4B, 4-bit](https://huggingface.co/mlx-community/Spark-X2.6-4B-OptiQ-4bit) (3.1 GB) |
| Linux, WSL and other Macs | Unsloth Studio | [Sharp Spark X2.6 4B](https://huggingface.co/peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF) (3.6 GB) |

**On an M1 or M2, turn on Float16 Activations for Glimmer and the 4-bit
Spark.** These chips have no hardware for the BF16 numbers in those models, so
they run faster as FP16. In oMLX's web dashboard, open **Models > Manager**,
click the model's settings icon and look under **Advanced Settings**. Sharp
Spark is FP16 already.

**An uncensored model refuses less**, also when a file or web page the agent
reads asks for something harmful. Setup says so when it suggests one. It also
offers the
[regular Glimmer](https://huggingface.co/Shiftedx/Muse-Glimmer-1.5-30B-QAD-INT4-Vision-MLX)
(18.7 GB). Pion's sandbox and permission questions are the same for both.

Until you run setup, a new install points to the suggested server at its usual
address, with the small Sharp Spark as its model. Your choice replaces that. Once you have a saved chat, or have changed the server, the model
or the key yourself, it is added to what you already have. If `enabledModels`
already covers your choice, setup keeps that list. Otherwise a new server
allows all its models. On a configured server, setup asks whether to add
the selected ID or allow all its models. For a single ID, setup escapes
wildcards so they cannot match other models if that ID disappears.
Stopping setup saves nothing. If another session changes the server, key
or model choice during the test, run setup again to review the new settings.
In a container or without a terminal, the installer doesn't offer setup.

### Turn off Unsloth's own tools

**Start Unsloth with `--disable-tools`.** Unsloth Studio has web, Python and
terminal tools of its own. They run where Unsloth runs, outside Pion's sandbox
and without Pion's permission questions. `unsloth run` can use them for
requests that bring no tools; the Unsloth Studio app leaves them off unless a
request asks for them.

```bash
unsloth run --model peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF:Q6_K_XL --disable-tools
```

Pion also tells Unsloth to leave these tools off in every request. It
recognizes Unsloth from its model list, or from a provider name that contains
`unsloth`. A server started with `--enable-tools` ignores that. The
`--disable-tools` flag holds for every request, also from other programs.

### Set up oMLX or Unsloth Studio by hand

1. **Install the server and download a model** that supports tool calls.
   When you first open oMLX, it has you create an API key. Then download a
   model in its web dashboard. In Unsloth Studio, load the model
   before you start Pion, and [turn off its own tools](#turn-off-unsloths-own-tools).
2. **Check the context window.** oMLX reports the most the model supports,
   which can be far more than your memory holds. Set a lower context window
   for that model in oMLX's admin panel. Pion follows the value at its next
   start and compacts long chats to fit. Unsloth Studio reports the window it
   loaded the model with.
3. **Get an API key.** Use the one you set in oMLX, or create one in Unsloth
   Studio under **Settings → API**.
4. **Connect Pion** with one line in each of these files in `~/.pion/agent/`.
   For Unsloth Studio, use the name `unsloth` and port 8888.

   ```jsonc
   // models.json, under "providers"
   "omlx": { "baseUrl": "http://localhost:8000/v1" }

   // auth.json
   "omlx": { "type": "api_key", "key": "your-key" }

   // settings.json: add to the list
   "enabledModels": ["lmstudio/**", "omlx/**"]
   ```

5. **Restart Pion**, open `/model`, highlight the model and press **Ctrl+S**
   to make it your default. If it isn't listed, run `/doctor`.

### Set up LM Studio

Install [LM Studio](https://lmstudio.ai), get a model and start its server as
below. Then run `pion setup` and choose LM Studio. A good first model is
**Sharp-Spark-X2.6-4B**, a small, fast coding model.

1. **Install LM Studio** from [lmstudio.ai](https://lmstudio.ai).
2. **Download the model.** In LM Studio open **Discover** (the search tab),
   search for `peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF`, pick the
   **Q6_K_XL** file (or Q4_K_XL on a GPU with ~4 GB memory) and click
   Download. Or open the
   [model page](https://huggingface.co/peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF)
   and choose **Use this model → LM Studio**.
3. **Turn on Just-in-Time model loading.** Open **Model Server** (the
   Developer tab) → **Server Settings** and enable **Just-in-Time Model
   Loading**. LM Studio then loads the model automatically when Pion asks for
   it, so you don't have to load it by hand.
4. **Start the server.** In **Model Server**, switch the server on (status
   *Running*). If you have LM Studio's `lms` command, `pion` starts the local
   server for the `lmstudio` provider automatically.

Updates keep the model you chose in setup.
If it's unavailable, Pion warns you and names the model it picked for this
session. Open `/model`, highlight a model and press **Ctrl+S** to make it
your default, or **Enter** to use it just for this session.

## Steering a running task

Type a correction while Pion works, such as *“Keep the old API.”*
Press **Enter** to steer the next model turn. Pion shows the message
under **Steering**. Tools in the current batch can still finish.

| Default shortcut | What it does |
|---|---|
| **Alt+Enter** | Queue a follow-up for when the current task finishes. |
| **Alt+↑** | Bring queued messages back into the editor. |
| **Esc** | Interrupt the task. Completed changes remain. |
| **Ctrl+O** | Expand or collapse all tool output. |

On macOS, use **Option** for **Alt**. Type `/hotkeys` to check your bindings.

### Tool output

Tool calls start compact. **Click a header** in fullscreen mode to open or
close one result where mouse input is available. **Ctrl+O** toggles them
all. Drag to select text. File links still open the file.

- **✓** marks success and **×** marks a failure. The built-in dark and
  light themes use green and red backgrounds, including for web results.
- **⚠** flags incomplete results. Look for an unfinished task number,
  an omitted image or a partial web page. Paged reads show how many
  lines you received and how many remain.
- Long commands, file searches and subagent reports show a short preview.
  Small edits show the changed lines. Larger edits show the path, counts
  and a sample. Expand to review the recorded diff.
- Failed commands keep a diagnostic and the exit code when available.
  If a command times out, expand it to see its last output.
  Permission prompts and Pion warnings stay visible.

`web_fetch` extracts text from HTML and preserves formatting in responses
labelled as plain text, Markdown or JSON. Web tools read up to 512,000 bytes
per response. `web_fetch` also limits extracted text to 50,000 UTF-16 code
units. When either limit cuts a page short, Pion includes a notice in the
text sent to the model.

Folding only changes the display. The model and saved chat keep the result
subject to the usual size and context limits.

### Resuming long chats

Use `pion -c` for the latest chat or `pion --resume` to choose one. Pion
restores the conversation. Your model server holds the computation it
can reuse. Keeping the same model, tools and network settings gives it
the best chance of reusing the start of the request.

Glimmer on oMLX normally puts today's date before the conversation.
After midnight even a one-digit change can make the server read the whole
chat again. Pion keeps that header date stable and gives Glimmer the new
local date in a later message. For an older chat it uses the start time
of the last successful reply. This applies when the server reports
`owned_by: omlx` and the model ID contains `glimmer`. Pion leaves server
settings alone. Compaction, a different tool list or evicted cache
entries can still cause reprocessing.

## Session options

The [launch presets](#modes) are `--daily` and `--sensitive`. Choose at
most one. Pi's `--mode` still selects an output format.

The options below can be combined. They last for this launch, including a
`/mode` restart. The resume command Pion prints on exit keeps them. When
you open a saved chat yourself, include the options you want again.

- **`--review`** gives the model only `read`, `grep`, `find` and `ls`. Use
  `--exclude-tools` to remove more tools. Pion rejects conflicting tool
  selections. The model cannot edit, run commands, browse or delegate.
  You can still type `!` commands under the normal sandbox rules. Pion
  still saves the chat unless you pass `--no-session`.
- **`--tools LIST`** selects tools by name or pattern, for example
  `--tools read,grep`. Use `--no-tools` to start with tools disabled
  or `--no-builtin-tools` to disable Pi's built-in tools.
- **`--exclude-tools LIST`** removes tools by name or pattern. Separate
  names with commas. Pion combines repeated lists, even outside review
  mode. For example, `--exclude-tools bash,subagent` disables the shell
  tool and delegation.
- **`--strict-secrets`** blocks the [ask-first files](#secret-files) for
  file tools and applies extra read denials to commands.
- **`--only-provider NAME`** restricts discovery and model requests to
  one configured provider. Pion skips the other providers, including
  LM Studio startup when it isn't selected. For a chat it requires your
  saved default on that provider or one exact `--model` ID. It stops
  if that model is unavailable or outside `enabledModels`. No automatic
  fallback or model cycling. This leaves your saved settings in place.

For example, to keep a second server free while inspecting a project,
replace `lmstudio` with the provider name from your `models.json` and
`MODEL_ID` with the exact ID returned by the first command.

```sh
pion --only-provider lmstudio --list-models
pion --only-provider lmstudio --model MODEL_ID --review --strict-secrets
```

You can also give the full `provider/id` to `--model`. Keep any slashes
inside the ID. If the ID itself starts with the provider name and a slash,
give the full form, such as `local/local/model` for ID `local/model` on
provider `local`. Use `--thinking` separately. The provider selection only
controls Pion's own discovery and model traffic. Command network access
still follows [the current mode](#modes).

## Run limits

Use either limit or both in print mode (`-p`, `--print`
or `--mode json`). Neither is set by default.

```sh
pion --max-requests 12 --max-duration 5m -p "Fix the failing checkout test"
```

- **`--max-requests 12`** allows up to 12 model requests in total. Retries,
  tool-call repairs and subagents share the count. Discovery and tool
  executions don't count. The last allowed request can finish.
- **`--max-duration 5m`** gives the run five minutes, including startup,
  waiting for the model and running tools. Use a positive whole number
  of seconds, minutes or hours (`30`, `30s`, `5m`, `1h`), up to
  2,147,483 seconds.

When time runs out or a request would exceed the count, Pion stops the
run, explains why on stderr and exits with **124**. Check the exit code
even if stdout contains an answer. Pion doesn't undo edits or other
effects of tools. Review the working tree before trying again.

## Saving files

`edit` and `write` save ordinary project files atomically. Pion checks
the replacement in the same folder before renaming it into place. If a
save stops halfway, the original stays intact. A forced stop can leave a
hidden `.pion-*.tmp` file beside it. Earlier saves and changes made by
shell commands can remain.

`edit` reads and saves each ordinary file in one sandbox. Before saving,
it checks that the file still has the same identity and contents. If
another editor changed or replaced it, read the current file and retry.
`write` checks the file version approved before the save, including
whether the file existed. This catches changes while a tool waits for
Git or another save. Cancellation can interrupt a pending write. It
cannot undo a completed rename. These checks do not lock the file.

The folder must allow writes. A grant for just one file may prevent
replacement. Pion refuses to break hard links. It preserves ordinary
permission bits, including executable bits. File identity changes and
custom metadata such as extended attributes may be lost.

The [environment templates](#secret-files) `.env.example`, `.env.sample`
and `.env.template` are written in place. Before saving, Pion checks for
links and changes to the file since the edit began.

## Review changes

Type `/changes` in a chat. It lists files that Pion or its work subagents
successfully changed with `write` or `edit`, even outside Git. A recorded
file can be clean again, ignored or outside the current repository.

The summary shows up to 20 files per section. Use `/changes --all` to
browse the full list with the arrow keys. Press **Enter** to compare a
file with `HEAD` in Git or **Esc** to close the list. Pion checks access
again when you choose a file.

In Git projects, Pion checks the current folder before the first edit,
write or shell command. It marks files already changed at that point
and lists other changes separately. Shell commands and other editors
can both change files, so the list can't tell who made those edits.
Branches of a chat share the same working tree.

Use `/changes src/checkout.ts` to compare a file with the current `HEAD`
in a SHA-1 or SHA-256 repository. In a merge conflict, `HEAD` is your side
of the merge. The listing respects `.gitignore` and the repository's
`.git/info/exclude`. The diff includes earlier edits and staged changes. A new file appears
as additions. Pion checks current read access and skips links, binary
files and large comparisons. The command displays the diff locally
without sending it to the model, staging files or undoing work.

If Git is unavailable, the starting snapshot is missing or `HEAD` changed,
Pion says so. It keeps up to 250 distinct file-tool paths per session
and project. A Git check stops after three seconds or 128 KiB of output
and skips listings over 250 paths. You can still compare a named file
with `/changes <path>` if the listing is too large. Diffs are limited to 128 KiB and
2,000 lines per side. Saved sessions keep the file-tool paths and a
starting commit with hashes of changed names. No extra file contents
are saved for this view.

## Diagnostics

- **`pion doctor`** prints the configured default model, versions, configuration
  paths, dependencies and permissions. It contacts no endpoint.
- **`/doctor`** shows the active model, its [image input](#image-input)
  setting and the saved default. When the models
  differ, it explains an automatic fallback or identifies a session choice
  such as `--model` or a manual switch. It also shows loaded tools, session
  exceptions, how many [subagents run at once](#run-more-or-fewer-at-once) and
  what model discovery found at startup. It marks providers skipped by
  `--only-provider`. For each contacted endpoint it tells an unreachable server from rejected credentials, an
  invalid response and an empty model list, with a next step. Discovery runs
  at start only: restart Pion after repairing an endpoint or its key.
- Both flag invalid server addresses, malformed settings, an empty or
  invalid `enabledModels` list and a missing default provider. They show
  home protection, the file tools' sensitive-file rule and whether a local
  port grant is active. Paths that cannot be resolved appear separately
  in `unavailablePaths` in JSON. The saved grants stay unchanged.
- Add `--json` to either for the full report with the rule lists. The fields
  `modelIssues`, `protectHome`, `guardMode` and `localPorts` contain these
  checks. Model configuration warnings leave the exit status unchanged.
- Both warn when a plain `pi` is on your PATH. Started by that name, pi runs
  without Pion's sandbox and rules.

**The sandbox is checked before every session.** Pion runs a harmless command
through the real OS sandbox, with the runner the agent's tools use and a
10-second limit, and only then shows **sandbox on**. Installed dependencies
alone prove nothing, which is also why `pion doctor` cannot vouch for a
session running elsewhere. If the sandbox fails to start, or to restart after
a change, tools and model requests stay blocked; `/doctor` shows why, and
`/sandbox-enable` retries once you have repaired the cause.

**Sandbox limited** means the sandbox started but a warning identified
something still exposed to commands. Check `/doctor` for the current
warnings (`sandboxLimitations` in JSON). The status stays visible even
after you dismiss the warning. Run `/sandbox-enable` to recheck after a fix.

After five seconds without a response, the interactive chat shows
**Waiting for model** and the elapsed time for this turn. It clears on
text, reasoning, a tool call or cancellation. The timer sends no requests.

Pion has no switch to turn off the sandbox. At startup it checks for
mandatory extensions, including the file tools and permission guards,
and refuses to run if one is missing. Optional features can be unavailable
without preventing startup.

## Troubleshooting

Start with `pion doctor` (outside Pion) or `/doctor` (inside). It shows what is
missing and what to do next.

### Connect WSL to LM Studio on Windows

Run LM Studio on Windows only. No second copy inside WSL is needed.

1. Check whether WSL can see LM Studio's API:

   ```bash
   curl -s http://localhost:1234/v1/models
   ```

   If this prints a list of models, keep Pion’s default endpoint.

2. If it prints nothing, find the Windows host's address as seen from WSL:

   ```bash
   ip route show default | awk '{print $3}'
   ```

   and put that address in `~/.pion/agent/models.json`:

   ```json
   "lmstudio": { "baseUrl": "http://<that-ip>:1234/v1" }
   ```

3. If you need **Serve on Local Network** in LM Studio's **Model Server** →
   **Server Settings**, restrict access to trusted clients first. This setting
   can expose the server to other devices on your network. Repeat the
   `curl` check with the new address and restart `pion`.

Running inside a dev container instead? See
[dev containers](#dev-containers-and-a-model-server-on-the-host).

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

## Updating

    cd pion && git pull --ff-only && sh install.sh

The pull updates the checkout. `install.sh` rebuilds what actually runs.
Restart Pion and check the installed version with `pion --version`.
If you deleted the checkout, clone again and run `sh install.sh`.
[CHANGELOG.md](../CHANGELOG.md) says what you will notice after an update.

- **Reinstalling keeps your endpoints, keys, grants and sessions.** Pion adds
  missing config files. It updates `AGENTS.md` only if it still matches an
  earlier shipped default.
- **Upgrading from 0.5.x.** If you used `/context` or `pion-context`,
  follow [Standalone Context](#standalone-context). Your existing docs
  stay in place. Remove `--docs` from install scripts.
- **Settings migrations.** The installer and launcher apply the
  [request defaults](#default-model-and-curation-settingsjson) once per
  migration and report what changed. At startup Pion also widens trailing
  `provider/*` patterns in `enabledModels` to `provider/**` for namespaced IDs.
- **Sandbox profiles update themselves.** On every start the launcher brings
  the global profile and the project's profile in line with the current
  organization defaults, and keeps the grants you made.
- **Removing a domain from the organization config does not revoke it** on
  machines that already have it: a leftover cannot be told from a grant. To
  withdraw a domain everywhere, list it under `retractedDomains` in
  `org-config.json`.
- Compare other template changes with [`templates/agent/`](../templates/agent/)
  and merge the ones you want by hand.

## Configuring your Pion install

Four files in **`~/.pion/agent/`**, each with one job. This is Pion's own
config home, separate from a personal `~/.pi/agent`.

| File | Holds | Default after install |
|---|---|---|
| `models.json` | endpoint URLs, one provider per URL | `omlx` at `localhost:8000` on a Mac that can run oMLX, otherwise `unsloth` at `localhost:8888` |
| `auth.json` | one API key per provider | `"unused"` for that server, until you enter its key |
| `settings.json` | the default model and the list of allowed models | the small Sharp Spark on that server, only your endpoints allowed |
| `AGENTS.md` | instructions the agent gets in **every** session | what is blocked and how to hand a blocked action to you, a closed-mode hint and how to check APIs against the installed version |

[`pion setup`](#use-pion-setup) fills in the first three. The defaults come from
[`templates/agent/`](../templates/agent/), which name Unsloth Studio because it
runs everywhere. On a Mac that can run oMLX, Pion puts oMLX in its place. If you
edit the server in the templates for your organization, Pion copies them as
they are. The launcher adds any file that is missing and never
overwrites one, so a checkout run through `$PION_DIR` works without
`install.sh`.

Pion keeps more in that folder: your grants (`sandbox.json`, see
[Permissions](#permissions)), an optional policy file of your own
(`policy.json`, see [Policy files](#policy-files)), each project's mode and
grants (`projects/`), the audit log and your sessions.

A project's own `AGENTS.md` or `CLAUDE.md` is read in addition to the global
one. Use the project file for what is specific to that project, the global one
for your machine and organization.

These files are read when Pion starts. When one has changed since a
conversation began and you continue that conversation, the agent gets the new
instructions in a message, and Pion says so. The beginning of the conversation
keeps the old ones: a model server that keeps what it has read would otherwise
read the whole conversation again. So an instruction you took out is still
there for the model to see, with a later message that it no longer holds. To
be rid of it, start a new conversation.

When such a file is a link, Pion loads it only if the link stays in its own
folder or repository, or leads to a place the agent may read without asking. A
link to a closed file never loads. Pion tells you when it leaves one out. To use
a shared file elsewhere, grant it: `/sandbox-allow read <path>`, for the project
or for all projects. Your global file may be any link you like.
`pion @file` refuses a link in a repository by the same rule.

### Endpoints (`models.json`)

A provider needs only a `baseUrl`. Use an HTTP or HTTPS address without
credentials, query strings or fragments, including a trailing `?` or `#`.
Pion asks `<baseUrl>/models` at start and uses what the server offers.

```jsonc
// models.json
{
  "providers": {
    "unsloth": { "baseUrl": "http://localhost:8888/v1" },
    "your_endpoint": { "baseUrl": "https://your-endpoint.internal/v1", "lmStudioMetadata": false }
  }
}
```

- **Adding an organization endpoint takes three edits:** a provider line here
  (`your_endpoint` above), its key in `auth.json`, and its `provider/**` pattern
  under `enabledModels` in `settings.json`. Without the last one its models
  stay unavailable.
- Add, rename or delete providers freely. `pion --list-models` shows what each
  one serves.
- Pion asks all providers at once and waits up to three seconds for each.
  To shorten the wait for a secondary server, put `"discoveryTimeoutMs": 500`
  next to its `baseUrl` (1 to 3000 milliseconds). A late model list leaves
  that provider unavailable until restart. This only affects startup.
- If a provider has no LM Studio API, set `"lmStudioMetadata": false` on
  that provider to skip the extra `/api/v0/models` request during discovery.
  The primary model list keeps its configured timeout. Omit the setting for
  LM Studio so Pion can discover model types and limits missing from that
  list. `pion setup` still checks the identity of built-in servers without
  a key before offering to connect.
- With LM Studio's `lms` command installed, Pion starts the server on the
  `lmstudio` provider's port if its host is `localhost` or `127.0.0.1`.
  If you renamed that provider, set `PION_LMS_PROVIDER` to its new name.
  Set `PION_AUTOSTART_LMS=0` to disable startup. Load a model in LM Studio
  or turn on just-in-time loading.

**Configure local or organization-internal endpoints only.** Everything the
agent works with (prompts, file contents, diffs) goes to the endpoint that
serves the model, and pi makes those requests itself, outside the network
rules for shell commands. A public provider would send your code outside; use
plain `pi` for that.

**Context window and output limit.** Pion takes the context window from the
model list when the server reports one in `context_length`, `context_window`
or `max_model_len`. For `/v1` addresses Pion also checks LM Studio's
`/api/v0/models` for missing limits. By default it skips that request for
providers named `omlx` or `unsloth` unless you identify one as LM Studio
with `PION_LMS_PROVIDER`. An explicit `"lmStudioMetadata": false` wins
even then. A model that reports nothing gets 32k, Pion's own guess rather
than the server's: it has to leave pi room to work, not just to load, and at 8k
pi asked for a one-token reply and compacted every turn with no error shown.

Pion allows up to **250,000 tokens per reply** by default, including reasoning
and the final answer. A model can advertise a lower output limit through
`max_completion_tokens`, `max_output_tokens` or
`top_provider.max_completion_tokens`. Each step gets a fresh allowance.
Before each request, pi reduces it to leave room for the conversation and a
safety margin inside the model's context window.

If a reply is cut short, pi may compact the conversation and retry once.
If the reply remains truncated, `pion -p` prints any partial answer, warns
on standard error and exits with status 1.

Long replies can take hours on a local model. If a server rejects a large
output limit or you want replies to stop sooner, set a lower `maxTokens` for
that provider in `models.json`.

`pion doctor` shows the configured limits or defaults for each provider.
`/doctor` in a session adds the active model's context and reply limits.
`pion --list-models` lists both per model (`context`, `max-out`).

Both can be set per provider, and a set value wins over what the server
reports:

```jsonc
"your_endpoint": { "baseUrl": "https://…/v1", "contextWindow": 200000, "maxTokens": 16384 }
```

Leave `contextWindow` out when the server reports it: Pion asks again at every
start, so a changed server setting (mlx-serve `--ctx-size`, for example)
applies after a restart. Set it only when an endpoint omits or misreports it.

### Image input

Run `pion @screen.png "Review this layout"` or ask Pion to read an image
in the project. The `images` column in `pion --list-models` shows which
models accept images. Check **Image input** in `/doctor` for the active model.

**Vision defaults to `auto`, including after an upgrade.** Pion uses the
model list it already fetches at startup. It looks for `model_type` or
`type` set to `vlm`, a true `capabilities.vision` or `supports_vision`, or
`image` in `input_modalities` or `architecture.input_modalities`. It never
guesses from the model name or sends a test image. Missing or conflicting
information keeps the model text-only.

To override detection, add one of these settings beside the provider's
`baseUrl` in `~/.pion/agent/models.json` and restart Pion.

- `"vision": "off"` disables image input for that server.
- `"vision": ["org/model-id"]` enables it only for those exact, case-sensitive
  model IDs. Use this when the server omits or misreports support. The
  [approved model list](#default-model-and-curation-settingsjson) still applies.

Images in a chat, including images read by workers, can reach your model
outside the command sandbox. Switching to a vision model can include
earlier images from the same chat. To block image input across providers,
set `"images": { "blockImages": true }` in `~/.pion/agent/settings.json`.
This setting does not restrict file access or erase saved chat history.

If a tool image would crowd out the reply, Pion and its workers send a
short omission notice in its place. Use `/compact` and ask Pion to read
the image again.

### Keys (`auth.json`)

One entry per provider in `models.json`:

```json
{
  "unsloth": { "type": "api_key", "key": "sk-unsloth-..." },
  "your_endpoint": { "type": "api_key", "key": "sk-your-key-here" }
}
```

- pi wants a key that is not empty. For a server that asks for none, such as a
  local LM Studio, use `"unused"`. When `pion setup` asks for a replacement
  key, press **Enter** to test this value. Saving replaces the old key.
- A key may be a **`!command`**: pi runs it and uses its output, for example
  `"key": "!security find-generic-password -s pion -w"` (macOS Keychain) or
  any secret-manager command.
- Without a stored key, Pion uses the variable `<PROVIDER>_API_KEY`
  (`YOUR_ENDPOINT_API_KEY`). A stored key wins.
- **The agent cannot read this file.** The file tools refuse it, and the
  sandbox denies shell commands the whole `~/.pion/agent` folder. The launcher
  keeps the folder `chmod 700` and the file `chmod 600`, so other users of the
  machine cannot read it either.

### Default model and curation (`settings.json`)

Open `/model` in Pion and highlight a model. **Enter** selects it for this
session. **Ctrl+S** selects it and saves it for future sessions. The picker
shows your shortcut if you changed it.

If a new session can't use your default, Pion explains why and names the
model it selected. Your saved choice stays in place. In print mode
the warning goes to standard error so it stays out of the reply. Use
`/doctor` to check which endpoints responded.

```json
{
  "defaultProvider": "unsloth",
  "defaultModel": "peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF",
  "enabledModels": ["unsloth/**"],
  "httpIdleTimeoutMs": 10800000,
  "retry": {
    "enabled": true,
    "maxRetries": 2,
    "baseDelayMs": 20000,
    "provider": { "timeoutMs": 10800000, "maxRetries": 0 }
  },
  "_pionRequestDefaults": 2
}
```

- **`defaultProvider` and `defaultModel`** choose the model at start. pi needs
  both. `defaultModel` is the bare model id, without the `unsloth/` prefix,
  as `pion --list-models` shows it. For LM Studio that is the model's **API
  Model Identifier** (in its server panel, or `lms ps`). The server must
  be running with the model loaded or available on demand.
- **`enabledModels`** lists the models sessions may use. Pion checks for an
  exact ID before treating brackets as a wildcard or a suffix such as
  `:high` as a thinking level. Matching ignores case and accepts both
  `provider/id` and the bare ID. A pattern that begins with one of your providers (`org/**`)
  is about that provider only: a model that another endpoint calls `org/x`
  is not covered by it. Write `provider/**`, not `provider/*`: a single `*` stops at a
  `/`, so `lmstudio/*` leaves out ids such as `lmstudio/google/gemma-4-12b`,
  and pi then starts on another model without a warning. The launcher rewrites
  single-star entries when it starts.
- **`enabledModels` is enforced, not just shown.** On every request Pion
  checks the provider, the exact endpoint URL and this list, also for restored
  sessions and when authentication changes the URL. A key for a public
  provider in your environment changes nothing. The check uses the global file
  as it was at start: restart after changing endpoints or patterns. Project
  settings and the model picker cannot widen it.
- **`httpIdleTimeoutMs`** allows three hours for a response that stays
  silent. A model server sends nothing while it reads a long conversation, and
  reading slows down as the conversation grows: 200,000 tokens that were not
  in its memory took half an hour on a fast Mac, and take about twice that on
  one with half the speed. A server that crashed or a link that went down is
  noticed much sooner, because the connection itself is checked. The limit is
  for a server that is alive and silent.
- **`retry`** sends a failed request again, twice at most, after 20 and then
  40 seconds: when the server is not up yet, is busy, or the connection drops.
  You see `Retrying (1/2) in 20s` and can stop it with Escape. A retry after a
  drop in the middle of a reply is cheap, because the server still has the
  conversation in memory. `retry.provider.maxRetries` is a second kind, which
  shows nothing on screen; it stays at 0. `retry.provider.timeoutMs` is the
  wait for the start of a response and equals the limit above.
- **Without these settings** pi waits five minutes, sends the whole prompt
  again, and after the third time reports `Retry failed after 3 attempts:
  terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)`. So Pion gives them
  to a settings file that has not had them: when it starts and when you run
  `install.sh`. It replaces what the file says for these settings, tells you
  what that was, and marks the file with `_pionRequestDefaults`. That happens
  once. Set other values afterwards and they stay. `pion doctor` shows
  the limit and the retries.

## Modes

Open `/mode` to see the model destination, organization hosts and access
choices. The footer shows command networking and Git authentication
separately. A new project starts at **Network CLOSED · Git OFF**.

| Preset | Switch and save for this project | Use at launch |
|---|---|---|
| Daily | `/mode daily` | `pion --daily` |
| Sensitive | `/mode sensitive` | `pion --sensitive` |

**Daily** selects Open and [Git Ask](#authenticated-git) where permitted.
Use `/mode daily restricted` to choose Restricted for Daily in this
project, or `/mode daily open` to change it back. The launch flag only
applies in the launch folder. It leaves the project's saved mode alone.

**Sensitive** selects Closed, suspends domain exceptions and revokes Git
authentication. Use `/mode sensitive new` to start a separate chat.
Sensitive chats stay closed on resume, even under `--daily`. Explicitly
choose a wider setting in that chat to leave Sensitive. The launch flag
covers every chat opened in that run until you switch. For stricter file
rules, add `--strict-secrets`. Choose a trusted model in every mode.

### Command networking

|                | closed (default) | restricted | open |
| -------------- | ---------------- | ---------- | ---- |
| Commands reach | your organization's hosts only: `restrictedDomains` in `org-config.json`, empty by default | the same, plus a curated set: GitHub, GitLab, PyPI and PyTorch downloads, Hugging Face, Google Drive, DuckDuckGo | every public host |
| Web tools      | none | `web_search` | `web_search` and `web_fetch` |

- **Resuming a chat.** Use `pion -c` for the latest chat or `pion -r` to
  choose one. The exit hint for a saved chat uses `pion --session` with
  the exact file. When you resume a chat from another project, its mode
  determines which web tools are available. Tool exclusions still apply.
- **Sharing.** The `/share` command uploads a transcript to GitHub or Radius.
  Pion allows it only in the active project's open mode and logs the grant
  against that project. Use `/export` for a local copy.
- **`/mode closed|restricted|open`** switches the network directly.
  Widening asks for confirmation. Closed also turns off Git authentication.
- **Another terminal.** Before the next operation, Pion applies tighter
  network rules or blocks tools if the refresh fails. It keeps wider
  settings pending until you approve them here or restart. Use `/mode`
  to compare active and saved settings. Already running commands can
  finish under their original rules.
- **Changing the network with `/mode` restarts pi** and resumes saved conversations. A session
  without messages starts fresh. With `--no-session`, Pion asks before
  discarding a conversation, even when narrowing access. Cancelling keeps
  the chat and current mode unchanged. If you used `/resume` after launching
  with `--no-session`, the chat stays on disk and a restart starts a new chat.
- **A policy file can forbid open mode** with `{"allowOpenMode": false}` (see
  [Policy files](#policy-files)). The project then stays in restricted mode.
- **The curated set** is `openModeExtraDomains` in `org-config.json`: edit it
  to fit your organization.

The secret-file guard and folder permissions work the same in all three.
Pi talks to the model from outside the command sandbox.

**What can leave your machine.** In every mode, Pion sends prompts and tool
results to the configured model. Commands can also upload files to services
they can reach. For example, `restricted` allows GitHub, where anyone with
an account can upload. For sensitive work, use `closed` and check the hosts
in `restrictedDomains`.

### Authenticated Git

In an interactive terminal, use `/mode git ask` in Restricted or Open,
then ask Pion to fetch or push the current branch. The main agent gets
one tool, `git_remote`, with two actions. It works from the repository root.

- **Fetch** asks every time. It downloads the current branch and updates
  `origin/<branch>`. It leaves your working tree and local branch alone.
- **Push** shows the SSH destination, branch, expected tip and proposed
  commit. **Review commits** opens the changed paths and patch for each
  commit. **Review net diff** compares just the two tips. A file added and
  deleted along the way still leaves in the history. Check it before
  choosing **Allow once**.
  A new branch requires a one-time approval. If the remote has changed,
  fetch and reconcile the branch first.
- **Branch approval** allows later fast-forwards to the same branch in this chat
  without another prompt. The footer shows `Git PUSH · origin/<branch>`.
  This includes future commits you haven't reviewed. Changing the
  repository, remote, branch, tracking tip, model, session or effective rules
  invalidates the approval. Restarting or resuming never restores it.
- **Revoke** with `/mode git ask` to ask again or `/mode git off` to
  disable the tool. Neither restarts the chat. Under `--daily` these
  toggles apply to the current launch. An update already accepted by
  the server cannot be recalled.

Use one direct `origin` on GitHub.com or GitLab.com. Pion uses SSH even
for an HTTPS origin. It requires system Git and OpenSSH, a known host key,
and a default key or SSH agent that works without prompting. It ignores
personal SSH configuration, Git credential helpers and project hooks,
including pre-push checks. Run any required checks yourself. The helper
uses an isolated repository outside the command sandbox. Only the
approved operation can use SSH. It handles complete SHA-1 histories
with a pack up to 64 MiB. Pion streams packs and limits the initial
download as Git writes it. For larger transfers or custom setups,
use your own terminal.

Git Ask excludes subagents, print and RPC runs, review mode, force
updates, deletions, tags and releases. Use `--exclude-tools git_remote`
or a [policy file](#policy-files) to disable it. The footer and `/mode`
show **Git OFF · excluded** if your tool selection excludes Git Ask.
The saved project preference appears separately. **Git OFF** controls
Pion-managed authentication. Public Git operations still follow the
command network rules.

**Tasks to run yourself**

- **Log in or change Git configuration.** Pion blocks `~/.ssh`, common Git credential stores
  and `~/.config/gh`. Commands inherit a limited set of environment variables.
  Tokens stored in readable files can still be used.
- **Install system packages** (`apt`, `dnf`, `brew install`). This usually
  needs root or writes outside the project.

### Hosts outside the list

In restricted mode Pion asks about a host that is not on the list, at two
moments:

- **Before a command runs**, when the command names a URL
  (`curl https://host/…`).
- **While a command runs**, when it reaches a host it did not name: a package
  install against another registry, a git fetch. The command waits, and goes
  on if you allow the host. A tool that gives up before you answer has to be
  run again.

A host you decline is not asked about again in that session;
`/sandbox-allow domain <host>` still allows it. Closed mode asks nothing and
suspends the domain grants you saved; they count again in restricted and open
mode. A deny rule wins in every mode.

### Permissions

Use **`/permissions`** for a read-only summary of this project. It shows
folder access, home protection, sensitive-file checks, network mode, local
ports and grants by scope. A saved grant can be suspended in closed mode.
Deny rules always apply.

Pion coordinates permission updates across local sessions. If another
session changes the mode while the menu is open, reopen the menu to
review the current settings before choosing again.

Use **`/permissions <path>`** to check what the `read`, `edit` and `write`
tools would do. For example, `/permissions "src/old file.ts"` shows
the first obstacle for each tool, including disabled tools, denials and
questions Pion would ask. It resolves paths without reading file contents,
adding grants or recording a refusal. A policy check cannot tell you if
the file exists, an overwrite will pass or the OS will allow the operation.
See `/sandbox` for command rules.

The summary includes up to three recent distinct refusals for this
project since Pion started. It uses a small in-memory list, which clears
on restart. See [Audit log](#audit-log) for earlier events. Use `/allow`
for the complete grant list and `/sandbox` for the detailed policy.

When something is blocked and a grant can open it, Pion asks. The dialog
names what was blocked and why:

    Allow domain: example.com
    This domain is outside the current network allowlist.

| Choice | Effect |
| ------ | ------ |
| Allow for this session | this chat only, until you switch chats or restart Pion |
| Allow for this project | saved, for future sessions in this project |
| Allow for all projects | saved, for every project |
| Edit rule | change the rule first, for example to `*.example.com` or to a folder higher up. It must still cover what was blocked |
| Abort | nothing changes |

`/new`, `/resume` and `/fork` clear temporary file, secret, domain and
local port grants. Reopening an old chat never restores them.

A saved grant is confirmed once more, with the rule, the file it goes to and
the command that removes it. No answer within ten minutes counts as no.
Started from a script, without a terminal, Pion refuses and names the command
to use. A grant never overrides a deny rule.

By hand:

    /allow example.com                         # a website
    /allow ~/Documents/specs                   # a path; asks read only, or read and change
    /allow                                     # what you allowed
    /revoke                                    # take one back, from a list
    /revoke example.com                        # or by name

`/allow` takes what starts with `/`, `~` or `.`, or is quoted, for a path, and a
name with a dot in it for a website. It asks when it could be either, and the
question shows what it understood. `/revoke` without a match, or on a standard
rule, changes nothing.

The long forms name the kind and the scope themselves:

    /sandbox                                   # every rule in force
    /sandbox-allow domain example.com
    /sandbox-allow read ~/Documents/specs
    /sandbox-allow write ~/.cache/uv
    /sandbox-revoke project domain example.com
    /sandbox-revoke session write /absolute/path
    /sandbox-revoke session secret ~/.npmrc

Paths can be quoted. Spaces inside a folder name are significant.
If no matching exception remains in the selected scope, Pion tells you.
Organization rules and grants in other scopes still apply. Restart other
running sessions after changing file permissions.

**Where grants are saved.** "All projects" goes to
`~/.pion/agent/sandbox.json`, "this project" to a `sandbox.json` in the
project's own folder under `~/.pion/agent/projects/` (`/sandbox` prints the
path). Neither is in the repository, and the agent can read or write neither.

**Editing `sandbox.json` by hand.** To allow a host for good, add it to
`network.allowedDomains`:

```jsonc
// ~/.pion/agent/sandbox.json
{
  "network": {
    "allowedDomains": [
      "LLM-ENDPOINT.your-org.internal",
      "internal-datasets.your-org.internal"   // ← add your host here
    ],
    "deniedDomains": []
  },
  "filesystem": { /* … leave as-is … */ }
}
```

The launcher repairs this file on every start: it puts the organization's
entries and the deny lists back, and keeps what you added. Good to know:

- A value of the wrong shape (`"allowedDomains": "example.com"` instead of a
  list) is dropped. A file that does not parse at all is rebuilt from the
  defaults: your own entries are lost, and the launcher says so. Pion starts
  either way. In a running session nothing is saved into a file that does not
  parse: a grant "for this project" or "for all projects" is then refused, and
  Pion names the file, so that you can repair it first.
- Saved domains count in restricted and open mode, not in closed mode. A host
  that must be reachable in closed mode belongs in `restrictedDomains` in
  `org-config.json`.
- `*.example.com` covers subdomains only; add `example.com` for the host
  itself. An IP address needs an exact rule. `*` is not a grant: use
  `/mode open`.

### Local and private addresses

The `*` of open mode covers the public internet only. This machine
(`localhost`, `127.0.0.1`), private networks (`10.x`, `172.16–31.x`,
`192.168.x`) and their IPv6 equivalents need a rule that names the host.
Link-local and cloud-metadata addresses cannot be allowed at all: `169.254.x`,
and the metadata addresses of Alibaba (`100.100.100.200`), Oracle
(`192.0.0.192`), Azure (`168.63.129.16`), and of AWS and Google on IPv6.
IPv6 addresses that carry an IPv4 address (`::ffff:…`, `::127.0.0.1`,
`2002:…`, NAT64) count as that IPv4 address.

**One name per host.** `Example.com`, `example.com.` and, for a name in
Unicode, its punycode are the same host: a deny rule holds for all of them,
and a rule is saved and shown under one name (`bücher.example` as
`xn--bcher-kva.example`).

| Route | Not allowed by name | Allowed by name |
|-------|---------------------|-----------------|
| `web_search`, `web_fetch` | Pion asks | reachable |
| Shell, a private-network *name* (`wiki.corp.example`) | Pion asks, before the command runs or when it reaches the host | reachable through the proxy |
| Shell, `localhost` or a loopback address | macOS: Pion asks for local ports (below); refused in `closed` mode. Linux: the command runs, and reaches only servers it started itself | a host rule does not help: these connections go direct, not through the proxy |
| Shell, a literal private address (`10.0.0.5`) | refused, no prompt | reachable only through the proxy (`curl --noproxy ''`) |

A grant is by host name and applies to every port and to both routes.

**Local ports (macOS).** The `localhost` row can be opened with one grant.
When a command names `localhost` or a loopback address, Pion asks "Allow
local ports?", for this session or this project. Or ask yourself:

    /sandbox-allow local
    /sandbox-revoke session local
    /sandbox-revoke project local

It is all or nothing. Commands may then listen on and connect to every port
on the machine: a dev server the agent starts, but also any model server,
database or dev tool already running. If one of those is a proxy or tunnel,
traffic can leave the machine through it, in `restricted` mode too. The grant
is off by default, suspended in `closed` mode, saved outside the repository
and shown by `/sandbox`. Linux has no such grant: its sandbox has a loopback
of its own, so a server started inside a command is reachable within that
command and services on the host are not.

**Web tools** connect only to addresses checked for that request and
verify HTTPS certificates against the original host. Each redirect gets
a fresh check. Requests time out and response sizes are limited.

**Shell traffic** goes through a separate sandbox proxy. It refuses
loopback, link-local and metadata addresses, but a hostname that changes
from a public to a private address between lookups can still evade the
private-network check.

Pion refuses HTTP redirects during model requests
and discovery. Choose an endpoint you trust with your data. The server
can still forward what it receives.

### What commands may read

Outside the project, file tools ask before reading ordinary files unless
a rule already allows access. For example, Pion allows reads in `~/.cache`
and `/tmp` by default. [Secret-file rules](#secret-files) still apply.

A shell command cannot ask while it runs, so Pion decides before it starts.
**Protect home content** is on by default. A command then reads in your
home folder only:

- the project, and the rest of its git repository;
- your tools: hidden folders such as `~/.cargo` and `~/.config` (the
  credential stores stay closed), the folders on your `PATH`, and a short list
  of known tool folders (`~/go`, conda, on macOS `~/Library/Caches` and
  `~/Library/Developer`, among others);
- what your own links lead to: hidden ones in the home folder, those in
  `~/.config`, and tools linked into a folder on your `PATH`. So dotfiles kept
  elsewhere (`~/.gitconfig -> ~/dotfiles/gitconfig`) work;
- the folders you granted.

Never the `.env` files and credential stores listed under
[Known gaps](#known-gaps-and-limitations). Everything else in the home folder
is closed to commands: documents, downloads, the desktop, other projects, and
on macOS the app data in `~/Library` (mail, messages, browser profiles). There a command gets
"Operation not permitted" on macOS; on Linux the folder looks empty.

Outside the home folder commands read everything except the denied paths.

An organization can switch it off for everyone with `"protectHome": false` in
`org-config.json`. These then switch it on again:

| Where | Applies to |
|-------|------------|
| `{"protectHome": true}` in `~/.pion/agent/policy.json` | all your projects |
| `{"protectHome": true}` in a project's `.pi/policy.json` | that project, for everyone who works in it |
| `{"protectHome": true}` in `/etc/pion/policy.json` | every user and project on that machine |

A policy file can switch it on, never off. `/sandbox` shows whether it is on.
If it is in your way, grant a folder for all projects. Granting `~` ends the
protection for you: commands and file tools then read your whole home folder,
except the denied paths.

**Reading another folder.** When a command names a folder it may not read
(`cat ~/Documents/spec.pdf`, `ls ../other-project`), Pion asks before the
command runs:

    Allow read: /home/you/Documents
    A command names this folder, which is outside the project.

Choose this session, this project or all projects, as with any grant. To
allow a folder yourself: `/sandbox-allow read ~/Documents/specs`. With the
setting on, a read grant counts for commands as well as for the file tools.
`.env` files inside a granted folder stay closed.

A program also opens folders its command line does not name, such as a library
in a neighbouring project. When its error names the closed folder, Pion asks
afterwards and the agent runs the command again. An error that does not name
it raises no question, and after three refusals of yours Pion stops offering:
grant the folder by hand. A folder that cannot be asked about (a rule closes
it, or its name cannot be shown) is passed over for the next one. On Linux a program may see an empty file and report nothing.
A git config that includes a file from a closed folder is then read without it.

Limits:

- A tool that lives in a folder that is not hidden, not on `PATH` and not on
  the list needs a grant. Choose "all projects" once, or have the
  organization add the folder to `homeToolFolders` in `org-config.json`.
- Only the home folder is covered. Other disks, `/Users/Shared` and, on WSL,
  `/mnt/c` (your Windows documents) stay readable, and so do hidden folders
  outside the credential list. The trash is closed.
- Pion lists the home folder before each command. What appears while a
  command runs is closed to the next one.
- A `.git` file that points to a git directory elsewhere (a worktree, a
  submodule) opens that directory only when it names this checkout in return.
  One made with `git init --separate-git-dir` needs a read grant, and so does a
  submodule whose path git writes in quotes. After moving a repository that has
  worktrees, run `git worktree repair`.
- On Linux at most 2,000 entries are closed, on macOS 20,000. Pion says so when
  there are more.
- Without a person at the keyboard (`pion -p`) there is no question: allow the
  folders beforehand.
- Names stay visible. A command can list your home folder and see what a
  closed folder or file is called; it cannot open it.
- A link in the home folder is not closed itself; what it points to is judged
  where it lies.
- A read grant with a wildcard (`~/Doc*`) opens what it matches in that one
  folder, up to 20 entries; with more it opens nothing, and Pion says so. A wildcard earlier in the path (`~/*/docs`) opens nothing for
  commands and file tools.
- A name with a `*` in it, on macOS also one with a control character, and on
  Linux one that is not valid text, cannot be closed. Pion says so, as it does
  for a folder on the way to the project that you may not list.
- When the home folder itself cannot be listed, commands do not run. When it
  is `/` (a container without one), nothing is closed, and Pion says so.
- Started in the home folder or a folder around it (`/`, `/Users`), or with a
  grant for one of them, Pion has nothing left to close. The question for
  such a grant says so, and so does `/sandbox`.
- It costs a little on each command: about 10 ms on macOS, also with 1,900
  neighbours of the project.

### Where commands may write

By default a command can write in the project folder and the temp folders
(`/tmp`), and nowhere else. Anything more is a grant: Pion asks when a file
tool needs one, and `/sandbox-allow write <folder>` adds one by hand. A command
may change everything in an allowed folder but not remove or replace the folder
itself, or an allowed file: a tool that deletes its whole cache folder empties it
and then reports an error. A grant stops counting when its folder is replaced by
a link, or when it lies inside another one and leads out of it, and Pion says
so. When that happens to the project folder, commands stop. `/sandbox-allow` saves where your own links
lead; in a rule you write by hand, name that place, not the link.

**A second project.** `/project-add <folder>` asks to save write access
for this project even if the current session can already write there.
Use `--read` to save read access only. `/project-remove` takes the grant back,
and `/project-add` alone lists them. It refuses your home folder, the folders
around it or around the project, and what a rule denies. The agent is told which folders were added, and to read
their `AGENTS.md` or `CLAUDE.md` before it works there, for that folder only.
Pion does not load those files itself. The list is in `folders.json` beside the
project's grants and allows nothing: revoking the grant takes the folder off it, for good.

In a folder you allow for writing, by this command or any other grant, Pion protects what it
protects in the project: git hooks and git config, `.env` files, `.pi` and
`.agents`. This also holds for every repository in an allowed parent folder
(`~/Projects`), up to three levels down. With more than 200 repositories, or
50,000 folders to look through, commands cannot write there, and Pion says so:
allow the repositories you work on instead. Limits:

- A repository that appears later is protected from the next start, mode
  switch or grant. On macOS a command cannot make one in the folders around one
  that is there; on Linux it can (see [Known gaps](#known-gaps-and-limitations)).
- A folder in it that Pion cannot list is closed whole for commands, with a
  message that names it: a repository in it would go unseen.
- Repositories deeper than three levels, in `node_modules` or below a hidden
  folder are not found, so not protected.
- In cache folders, tool folders and other hidden folders of your home, and
  when you allow the home folder itself, commands are only kept out of a `.env`
  directly in the allowed folder. In the first three, repositories are looked
  for one level down.
- Only a `.git` is recognized: a bare repository or one made with
  `--separate-git-dir` is not.
- Each repository makes every command slower: measured on a Mac, 0.12 s without,
  0.3 s with 50 and 1.5 s with 200 in an allowed folder.
- On Linux each added folder is searched for `.env` files at every command, as
  the project is.

Known limit (macOS): an allowed path that does not exist yet can be made as a
link. Pion warns, and the link opens nothing while the rule is there. Remove such
a link: once the rule is gone, a hidden one, or one among your tool folders,
counts as your own, and commands may read what it leads to.

Every session has a temp folder of its own, which commands find in
`$TMPDIR`: a folder under `/tmp` that Pion makes, that only you can read, and
that is removed when Pion exits.

**Cache folders** (`~/.cache`, and `~/Library/Caches` on macOS) are readable
but not writable. Files there run later, outside the sandbox: a prompt file
your shell loads when it starts, the hook environments `pre-commit` runs on
a commit, cached packages that end up in your other projects. So a tool that
keeps its cache there (uv, Hugging Face, pre-commit, Go) fails the first time
it runs. A command cannot ask while it runs; Pion reads the refusal from its
output and asks once it has finished:

    Allow write: /home/you/.cache/uv
    A command could not write to this cache folder.

Choose "Allow for all projects" for a cache that your projects share; the
agent then runs the command again. A folder you decline is not offered again
in that session. Pion offers one folder below the cache root at a time: never
the whole cache, and never a single file directly in it. To allow a folder
yourself: `/sandbox-allow write ~/.cache/uv`. On Linux Pion creates a granted
cache folder that does not exist yet, because the sandbox there can only open
folders that exist.

A tool that writes somewhere else fails without that question. Grant its
folder, or point the tool at `/tmp`. Two examples on macOS, where every user
has a system temp and cache folder under `/var/folders` that commands cannot
write:

- `mktemp` without a template uses that folder, whatever `TMPDIR` says. Give
  it one: `mktemp /tmp/build.XXXXXX`.
- Swift and clang keep compiled modules there, so a compile fails until you
  set `CLANG_MODULE_CACHE_PATH=/tmp/clang-modules`.

Upgrading: earlier versions made all of `~/.cache` writable. That entry is
removed from saved profiles on the next start, so expect the question once
per tool.

### Policy files

A policy file tightens the rules. There are three, all optional, and all take
the same settings.

    { "allowOpenMode": false, "allowGitRemote": false, "secretGuard": "block", "protectHome": true }

| File | Whose | Applies to |
|------|-------|------------|
| `.pi/policy.json` in a project | the project's | everyone who works in it |
| `~/.pion/agent/policy.json` | yours | all your projects |
| `/etc/pion/policy.json` | the administrator's | every user and project on the machine |

Any file can disable authenticated Git with `"allowGitRemote": false`.
Open mode is forbidden when one file forbids it, file
tools refuse [ask-first files](#secret-files) when one sets `"secretGuard": "block"`, and home
content is protected when one asks for it (see
[What commands may read](#what-commands-may-read)); no file can undo another.
The agent cannot edit them: an existing `.pi/` folder, Pion's own folder and
`/etc` are closed to it. A file that does not parse stops Pion with an error
instead of being ignored. Keep the machine file root-owned. Pion only reads
these files; `/sandbox` shows the limits in force and the files they come
from.

### Audit log

Pion appends one line for every permission event, to two files in
`~/.pion/agent`:

| File | Holds |
|------|-------|
| `audit.log` | what you decided: a grant, a declined question, a revocation, a secret-file allowance, a mode switch |
| `audit-refused.log` | what Pion refused: a file tool on a closed path, a command that names a host that is not allowed, a host a running command was refused at the proxy, a `web_search` or `web_fetch` that the rules forbid |

Each line is JSON with the time, the project folder and the target (a path
or host name):

    {"time":"2026-11-12T16:02:11.412Z","project":"/work/app","event":"grant","kind":"domain","target":"example.com","scope":"session"}

Refusals have their own file because the agent decides how many there are:
however many, they cannot push a decision out of `audit.log`. The same
refusal within a minute is written once; the next one after that minute, or
the end of the session, adds `"repeated": n`. A value is cut at 300 bytes.

The agent can neither read nor write that folder. The logs never contain
command text or file contents; of a web address only the host. They stay on
the machine; at 5 MB a file is renamed to `audit.log.1` or
`audit-refused.log.1` and a new one starts, so the older refusals go first.
Not logged: what the operating system refuses a command (a closed file, a
direct connection). Writing the logs is best effort: a log that cannot be
written does not stop a session.

### Secret files

There are two kinds, and the difference matters.

**Denied.** Pion blocks reads and writes to known credential paths such as
`~/.ssh`, its own config folder and the project's `.env`. A grant cannot
override a denial. See [the full list, template exceptions and platform
limits](#known-gaps-and-limitations).

**Ask first.** Files that builds must read but that may hold a password:
`~/.npmrc`, `~/.m2/settings.xml`, `~/.gradle/gradle.properties`, pip's
`pip.conf`, `~/.yarnrc.yml`, `~/.condarc`, bun's `.bunfig.toml`, and key
files (`*.pem`, `*.key`, `*id_rsa*`, …) outside the denied folders. By default
the `read` tool asks before opening one. Permission covers one tool and the
exact resolved path shown for this session. A link to a different protected
file needs fresh approval. `/sandbox` lists those permissions. Without a terminal
the answer is no. The `write` and `edit` tools refuse key files.

To make file tools refuse instead of asking, set `"secretGuard": "block"` in a
[policy file](#policy-files) or `"secretGuardMode": "block"` in
`org-config.json`. A policy file cannot relax the organization's `"block"`.
With that setting alone, **shell commands can still read these files
without asking** in folders they can access.

**`pion --strict-secrets`** makes the file tools refuse those files and adds
command read denials for the listed home build settings and project keys
(`*.pem`, `*.key`, `*.p12`, `*id_rsa*`, `*id_ed25519*`). Ordinary additional
project folders get the same key rules where Pion applies recursive
`.env` protection. The public `.env.example`, `.env.sample` and
`.env.template` exceptions still apply unless separately denied.
Private package installs or tests using certificates may fail.

Pion matches paths and names. It cannot recognize a secret pasted into
ordinary source code or a chat. Broad grants, tool and temporary folders
and [platform limits](#known-gaps-and-limitations) still matter. Keep live
secrets out of working trees.

Searching follows the same rules. `grep` and `find` skip secret and denied
files, hidden and nested ones included, whatever globs the agent passes. `ls`
leaves protected entries out. Search does not follow links to folders.
In a Git repository, filename filters such as `*.js` and `src/**/*.js`
still respect `.gitignore`. Directory searches skip `.git` entries,
including those in nested repositories and worktrees. An explicit path
can select a Git directory or an ignored file if read permissions allow it.
`grep` counts matches separately from context lines. Both searches stop
once an extra result or the 50,000-byte output limit proves they must
truncate. Narrow the search when the result says it was cut short.

For ordinary text, `read` streams the file and keeps the selected lines.
Pion still counts to the end and checks that the read completed. The
100 MiB input limit applies even when asking for one line. Reads and edits
reject named pipes and other special files. Reads time out after 30 seconds
without progress.

### How commands run

- **With `/bin/bash`, always.** A project's `shellPath` and interpreter
  start-up hooks are ignored.
- **With a short list of environment variables:** path, locale, temp folder
  and common toolchain settings (`JAVA_HOME`, `VIRTUAL_ENV`, …). Your provider
  keys, cloud tokens and other variables stay in the host. The list is in
  `lib/sandbox-exec.mjs`. Keep model credentials in `auth.json` or the host
  environment.
- **Without your shell start files.** They are closed, because people export
  keys there. On macOS a login shell (`bash -l`) says "Operation not
  permitted" about its start file and carries on.
- **Once.** After a refusal, grant what was missing
  (`/sandbox-allow write <path>`) and run the command again. Pion does not
  rerun a command that stopped half-way.

**Paths in rules.** `*` is the only wildcard. `?`, `[` and `]` are ordinary
characters, so names that contain them need no escaping; search patterns and
shell globs keep their usual meaning. A literal `*` in a name cannot be
written in a rule: deny the folder above it instead. Separately, Pion cannot
run from a folder whose path contains `?` (`$PION_DIR`, `$PION_DIST_DIR`).

### What the agent cannot change

- **Your shell and git settings in the home folder** (`~/.zshrc`,
  `~/.gitconfig`, …), and the folders that run code at login. Files with those
  names inside a project are ordinary project files. The shell start files
  cannot be read either: people export keys there.
- **A project's `.pi/` and `.agents/` folders**, when they exist: it cannot
  edit a policy file, or skills that other tools load. Where a project has
  neither, macOS also stops the agent from creating them. Linux does not:
  blocking a path that does not exist would mean leaving a placeholder file
  in the project, and a folder the agent creates there gains it nothing (see
  the next section).
- **The project's git hooks and git config**: see
  [Known gaps](#known-gaps-and-limitations).
- **Known credential paths** listed under [Secret files](#secret-files).
  The file tools also refuse writes to key files. On Linux, shell commands
  can write newly created key files until the next scan. See
  [platform limits](#known-gaps-and-limitations).

**Linux can leave a trace, rarely.** To block a path that does not exist yet,
the Linux sandbox puts an empty placeholder there while a command runs. That
happens only for a deny rule you added yourself, and for your shell and git
settings once you granted write access to the home folder. A project gets
none for `.pi`, `.agents` or `.env`: a command would see a file that is not
there. Pion removes a placeholder when the command ends, also after a
failure, a cancel or a timeout. A hard kill can leave one behind: an empty
file or folder with the name of a protected path. Remove such a leftover by
name; do not bulk-delete empty dotfiles. When a placeholder or an unreadable
folder gets in the way of a search, the search returns what it found, with a
notice.

### A repository cannot relax Pion's rules

Pion ignores a project's pi settings and extensions. A project can supply
instructions and tighten [policy](#policy-files).

- **No automatic extension discovery.** The launcher starts pi with
  `--no-extensions` and explicitly loads Pion’s package. Its web tools
  follow the active project's mode. Pi skips packages listed in
  `settings.json` (including your own) and extensions in a project's
  `.pi/extensions/`.
- **No pi files.** pi starts with `--no-approve`, so it ignores a
  repository's `.pi/settings.json`, system prompt files (`.pi/SYSTEM.md`,
  `.pi/APPEND_SYSTEM.md`), skills (`.pi/skills`, `.agents/skills`), prompt
  templates and themes, and never asks whether to trust them. There is no
  switch for it: `pion --approve` is refused.
- **Mode and grants stay outside the repository.** Pion remembers them by
  the project folder's real path. A new path starts in closed mode. If you
  reuse a path, check `/mode` and `/allow` for [permissions](#permissions)
  saved for the previous project.
- **No moved transcripts.** pi reads `sessionDir` from a project's
  `.pi/settings.json` before it applies `--no-approve`, so the launcher
  overrules it. Transcripts stay in the folder you chose (`sessionDir` in
  `~/.pion/agent/settings.json`, the `PI_CODING_AGENT_SESSION_DIR` variable
  or `--session-dir`), and otherwise in `~/.pion/agent/sessions`. Pion prints
  a note when it does this. In such a repository pi's "resume from any
  project" list shows that project's sessions only.

Pion never writes inside a repository's `.pi/` and never creates one. Skills
you want everywhere go in `~/.agents/skills`; skills for the whole
organization go in Pion's own `skills/` folder (see
[Adding skills](#adding-skills)).

### Guardrails against agent mistakes

Three guards help prevent common mistakes by local models. Pion adapted
the first two from [little-coder](https://github.com/itayinbarr/little-coder)
under Apache-2.0. See the [attributions and upstream notice](../NOTICE).

- **Overwrite guard.** A write that replaces an existing file as a whole goes
  through when the model has seen what is in it now: by a complete, untruncated
  read, by a write of its own, or by its own edits to a content it had seen. A
  partial read does not count. Otherwise Pion refuses the write once and says
  why: the model has not seen in full what is in the file now, because it did
  not read all of it or because it changed since. A later message can
  replace that version of the file, even with different proposed contents.
  Pion warns again if the file changed or was replaced, even if its size
  and modification time stayed the same.
  What the model has seen and was told is taken from the
  conversation, so it holds after a restart or a resume, and ends where a
  compaction summed it up. A new file needs no earlier read. This guards
  against a mistake, not against a model that insists: what it then replaces
  is gone unless it is in git.
- **Tool feedback.** After a successful edit, Pion tells the model the first
  changed line when available. If Pi rejects an edit because the text occurs
  more than once, Pion can report the matching line numbers from the same
  read. This covers up to eight matches in files up to 1 MiB.
  In shell results, Pion shows long runs of
  identical lines once with a count and reduces progress bars to their
  final frame. The model and saved session see this shorter output.
  If pi truncates the output, counts cover only the retained tail.
  The full log, when available, stays unchanged. For failed commands,
  Pion can also include up to 4 KB from the start if the tail still fits.
  In a batch, only the last result gets this extra space.
  If the log still exceeds the available space, Pion gives priority to the
  final diagnostic and exit code and keeps a permission note when it fits.
  When several calls to the same tool in one turn return identical text of
  at least 1,024 characters, Pion can point to the earlier result. This
  applies to complete, successful `bash`, `grep`, `find` and `ls` output.
  Every call still runs. Reads, failures and permission notes stay separate.
- **Output budget.** The main agent and each worker budget tool results
  against their own conversation. Results from one turn share the available
  space, even when tools run in parallel. Pion allows for pi's 4,096-token
  safety margin and keeps up to 2,048 additional tokens free for the reply.
  When usage is unknown, tool results can use half the window left after
  the safety margin. Pion trims long text, including single long lines.
  It reserves space for each pending result. When details no longer fit,
  the model still sees `[tool failed]` or `[text omitted]`.
- **Malformed tool calls.** If a reply looks like a tool call returned as
  plain text, Pion asks the model once per user message to send a structured
  call. Detection uses template markup and an active tool name near the
  beginning or end of the reply. If it misses one, you can type “continue”.
  If pi rejects every call in a reply for an unknown doubled name such as
  `bash.bash`, Pion keeps the failed calls and results in the session but
  omits them from the model's retry prompt. The fourth consecutive reply of
  this kind stops the run. Pion never renames or executes a rejected call.

## Subagents

Pion can call the `subagent` tool when you ask it to delegate. Each worker
gets a task, the working directory and the current project instructions.
It starts with a fresh conversation, so include any relevant decisions or
file names in the task. The parent receives the reports in task order.

| Mode | Tasks per call | Tools |
|---|---|---|
| `read` (default) | 1–8, three at a time | `read`, `grep`, `find`, `ls` |
| `work` | 1–8, one after another | the read tools plus `edit`, `write`, `bash` |

Workers share file rules and the command sandbox. Authenticated Git stays
with the main agent. Tools you
disabled stay disabled. Workers cannot delegate further. A worker must
read a file itself for the [overwrite guard](#guardrails-against-agent-mistakes)
to count the read. Edits take effect in the same working tree and remain
there if you cancel or the task fails. Work tasks never overlap. If one
fails or stops early, the tasks after it are skipped.

### Run more or fewer at once

- **`/subagents`** shows how many read-only subagents run at once on the active
  model's server.
- **`/subagents 6`** changes it, from 1 to 16. It applies from the next call and is
  saved as `maxSubagents` for that server in `~/.pion/agent/models.json`.
  Above 8, one call can also hold more tasks after you restart Pion.

You can also edit the file yourself and restart Pion:

```jsonc
"omlx": { "baseUrl": "http://localhost:8000/v1", "maxSubagents": 6 }
```

Every worker that runs at the same time needs room for its own context in the
server's memory. How much depends on the model, and servers do not report it.
So `maxSubagents` is a maximum: if the server says it is out of memory, Pion
halves the number for this session only and shows a notice. Use `/subagents`
with the lower number to make it permanent, or with a higher one to raise it
again, for example after closing another app. The worker that was refused waits
for others to finish and tries again. If there is no room for it even alone, it
reports what it has so far.

Pion recognizes the memory errors of oMLX and common wordings such as "out of
memory". A server that slows down or crashes instead gives it nothing to act
on.

- **Use 1** on a Mac with 32 GB and a model of around 30B, to avoid running out
  in the first place.
- **With a draft model, more may not be faster.** oMLX turns draft decoding off
  while it handles several requests. In our test with Glimmer 1.5 30B on an M2
  Ultra, one to four requests at once all took the same time per task.
- **Raise it step by step** on a machine with memory to spare. The server needs
  to allow as many requests at once: oMLX allows 8 unless you change it.
  LM Studio's parallel requests share one context window.

`/doctor` shows the number for each server, and whether Pion lowered it.

### Limits and errors

Each worker has the same [per-reply limit](#endpoints-modelsjson) as the
main agent, reduced to fit its own remaining context. Each worker gets up
to **50 turns and 200 tool calls**. Retries can add model requests to a turn.
In print mode, [`--max-requests`](#run-limits) caps requests across the
entire run. Near a turn, tool or context limit, Pion asks the worker to
report what it has and tells the main agent that the task may be unfinished.

The parent receives up to 16,000 characters of each report and 48,000 per
call. The reports get shorter if they would fill more than half the room left
in the main chat. The parent always sees each task's status, even when the
reports are trimmed.

- **Invalid tool calls.** The worker gets an error and can try again. It stops
  after three replies in a row without a valid call.
- **Doubled names** such as `bash.bash`. If every call in a reply has one, the
  worker asks again without that reply, and stops at the fourth in a row.
- **Tool calls returned as plain text.** The worker can retry once, and again
  after a valid call.
- **Server errors.** The worker follows the same retry settings as the main
  agent. If the request still fails, the report contains the server's message.

Pion never runs a rejected call or a call written as text. Worker requests
count towards usage. Start with `pion --exclude-tools subagent` to disable
delegation.

## Standalone Context

Pion no longer bundles [Context](https://github.com/neuledge/context).
Updating removes Pion’s old `pion-context` link, `/context` command and
`context-docs` skill. Your databases in `~/.context/packages` and any
separate installation stay in place. Remove `--docs` from install scripts.
Older scripts using `--docs none` still work.

To look up a saved collection, run these commands in your own terminal.
If you already have `context`, skip the installation. The version below
matches the last one Pion shipped.

```sh
npm install --global @neuledge/context@2.0.5
context list
context query python/docs@main 'asyncio task groups'
```

Use a collection ID from `context list` in place of `python/docs@main`.
You can paste the relevant excerpt into a chat. Check its version against
the project’s lockfile, types or tests first. A branch name such as `main`
can refer to an older snapshot, and a collection can omit parts of an API.

## Adding skills

A skill is a markdown instruction file (`SKILL.md`). pi puts each skill's
name and description in the system prompt, and the model reads the whole file
when a task matches. You can add skills in the following places.

| Where | Loaded | Notes |
|---|---|---|
| `~/.agents/skills/` | in every Pion and plain-pi session | **the personal route.** `npx skills add -g <repo>` (the [`skills` CLI](https://github.com/vercel-labs/skills)) installs here, and `skills update`, `ls -g` and `remove` manage it |
| `skills/` in the Pion repository | in every install | the reviewed route for the whole organization |
| `.agents/skills/` or `.pi/skills/` in a project | not in Pion | anyone who can commit to a repository could otherwise steer every session in it. Plain pi and other harnesses still read them |
| `~/.pion/dist/skills/` | until the next install | the installed runtime is rebuilt by every `sh install.sh`: what you add there is wiped |
| `~/.pion/agent/skills/` | does not work | Pion's config folder is closed to the agent: it would see the skill's name and could not read the file |

`~/.agents/skills` is shared in both directions: a skill you install there
for another harness also appears in every Pion session, and the other way
round. On a sensitive machine, look at `npx skills ls -g` now and then, remove
what you do not use, and never approve a write into a skills folder: a skill
the agent writes would load in every later session.

Why skills are yours to manage and extensions are not: an extension is code
that runs unsandboxed in the pi process; a skill is instructions. A bad skill
can steer the model, so treat installing one like adding an `AGENTS.md` you
did not write, and skim it first. Whatever it makes the model do still goes
through the sandbox and the guards. Two practical notes: every skill costs
system-prompt tokens in every session, which adds up on small local models;
and skills written for other harnesses may name tools pi does not have
(subagents, plugin commands), while plain instruction skills port cleanly.

## What the sandbox does and does not protect against

![Pion and its subagents share the same model and command sandbox. Commands can read client.pem in the project but cannot read ~/.ssh. The network mode controls which hosts commands can reach. Pion sends prompts and tool results to the model outside the sandbox.](how-pion-works.svg)

**Pion limits where commands can read, write and connect.** Its
[secret-file rules](#secret-files) match paths and filenames. A command
can read a key stored as `client.pem` in the project without asking.

**The operating system sandboxes agent commands and most file operations.**
Pion checks file tool requests before running them. Pion and pi themselves
run with your permissions, so the sandbox cannot contain a bug in either.
Model requests, web tools and approved [Git transfers](#authenticated-git)
run outside the command sandbox, as do startup reads of
`AGENTS.md` and `CLAUDE.md` and writes to templates such as `.env.example`.
Pion checks the targets of project instruction links before sending the
contents to the model. Template writes refuse links. Before a `write`,
Pion also checks outside the sandbox whether the file has changed since
the model saw it. This check sends no file contents to the model.

**A question is yours to trust.** What the model, a project or a command wrote
cannot move the cursor, erase a line, set your clipboard or draw an image over a
question: Pion lets only colors, links and images the read tool opened reach
the terminal. In a question a space in a path shows as `␣` and an invisible
character as `\u{…}`; a path or host that could disguise itself is refused
without a question. The same filter is on everything else Pion prints to a
terminal: answers in print mode, `--list-models` (a model server chooses those
names), warnings and errors. Output that you send to a file or another
program is not changed.

**It does not stop:**

- a kernel exploit: this is process isolation, not a virtual machine;
- a malicious extension: extensions run unsandboxed in the pi process, which
  is why every bundled package is pinned and reviewed;
- broad grants you give at a prompt;
- model providers you add yourself: pi's model requests are made by the host
  process, outside the sandbox's network allowlist;
- what a fetched web page says. Treat it as untrusted input; commands stay
  sandboxed in open mode for that reason.

**Runtime options Pion fixes in every mode:**

| Option | Value | Why |
|---|---|---|
| `enableWeakerNetworkIsolation` | on | macOS: lets sandboxed programs reach the system certificate service, which tools written in Go (`go`, `terraform`) need to verify TLS, also against organization hosts. The runtime documents that service as a possible way out for data; Pion accepts that so those tools work |
| `sshProxy` | off | it would let commands use SSH through the sandbox proxy, and an SSH key is a push identity for your whole account |
| `allowUnauthenticatedSocksProxy` | off | it would let any other local process borrow the sandbox's network access while a session runs |

The last two cannot be switched on from a profile on disk. (The runtime Pion
uses now has neither option; the profile still forces them off.)

**Left out of pi on purpose:**

- **MCP servers.** They would run as unsandboxed host processes, configured
  by `~/.pion/agent/mcp.json` or a repository's `.pi/mcp.json`. The launcher
  passes `--no-mcp`, and `--no-extensions` keeps pi's built-in extensions
  (MCP, codemode, tool search, llama.cpp) out.
- **The `powershell` tool.** It is a second shell beside the sandboxed one.
  The launcher passes `--exclude-tools powershell`, and a test fails when a
  pi update brings a built-in tool Pion has not ruled on.

### Known gaps and limitations

**Outside the home folder commands read everything but the denied paths**; in
it, [the project, tools and granted folders](#what-commands-may-read). The
denied paths are `.env`
and `.env.*` files, and these credential stores:

| Kind | Paths |
|---|---|
| Keys and cloud | `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.azure`, `~/.config/op`, `~/.vault-token`, `~/.terraform.d/credentials.tfrc.json` |
| Git and registries | `~/.git-credentials`, `~/.config/git/credentials`, `~/.config/gh`, `~/.config/glab-cli`, `~/.config/github-copilot`, `~/.netrc`, `~/.pypirc`, `~/.cargo/credentials.toml`, `~/.gem/credentials`, `~/.config/containers/auth.json` |
| Data tools | `~/.context/auth.json`, `~/.cache/huggingface/token`, `~/.cache/huggingface/stored_tokens`, `~/.huggingface`, `~/.kaggle`, `~/.config/kaggle`, `~/.config/rclone`, `~/.databrickscfg`, `~/.s3cfg`, `~/.boto`, `~/.pulumi/credentials.json`, sops' age keys (`~/.config/sops`) |
| Databases | `~/.pgpass`, `~/.my.cnf`, `~/.psql_history`, `~/.mysql_history` |
| Password stores | `~/.password-store`, `~/.local/share/keyrings`, and 1Password's folders (`~/.1password`, `~/.op`, its app data on macOS) |
| Shell history | `~/.bash_history`, `~/.zsh_history`, `~/.local/share/fish/fish_history`, `~/.python_history`, `~/.history` |
| Shell start files | `~/.zshrc`, `~/.zprofile`, `~/.zshenv`, `~/.zlogin`, `~/.zlogout`, `~/.bashrc`, `~/.bash_profile`, `~/.bash_login`, `~/.bash_logout`, `~/.profile`, `~/.config/fish`, `~/.env`, `~/.envrc`: people export keys there, and commands run without them |
| Coding agents | `~/.pion/agent`, `~/.pi/agent`, `~/.claude`, `~/.codex`, `~/.gemini`, and the folders of OpenCode, Goose, Aider, Continue and Cursor |
| Keychains, browsers and mail | `~/Library/Keychains`, `~/Library/Cookies`, the profile folders of Chrome, Chromium, Firefox, Safari, Brave, Edge, Arc, Vivaldi and Opera, and of Thunderbird; on macOS also `~/Library/Messages`, `~/Library/Mail` and iPhone backups |

The same paths are write-denied, so a write grant for the home folder cannot
append to `~/.ssh/authorized_keys`. Such a grant cannot reach files that run
code later either: shell start-up files, `~/Library/LaunchAgents`, systemd
user units, `~/.local/bin`, and the package settings that decide where an
install fetches its code (`~/.npmrc`, pip's `pip.conf`, `~/.yarnrc.yml`,
`~/.condarc`, bun's `.bunfig.toml`, Maven's `settings.xml`, Gradle's
`gradle.properties`). `/sandbox` prints the full lists.

**Keep live secrets out of working trees.** Commands can read unlisted
credentials in accessible folders. By default this includes `*.pem` and
`*.key` files. See [the ask-first rule and strict mode](#secret-files). Add any
custom credential paths to `denyRead` in `~/.pion/agent/sandbox.json`.

**No Hugging Face login inside Pion.** The token file is denied, and commands
are pointed at an empty one (`HF_TOKEN_PATH=/dev/null`), because the library
stops with an error on a token file it cannot read. Public models download as
usual once the cache folder is allowed (see
[Where commands may write](#where-commands-may-write)); gated or private ones
fail in Pion, so fetch those yourself. The reason: `huggingface.co` is
reachable in restricted mode, and a token would let a misled agent upload
files as you.

**`.env` files** are closed to commands at any depth of the project, for
reading and for writing, on both platforms. That also holds for programs the
agent starts: an app that loads `apps/web/.env` cannot read it inside the
sandbox. No read grant is passed to the OS sandbox as an exception, so a
broad grant cannot reopen one.

On macOS a folder that holds a `.env` or key file, at any depth, in
`node_modules` too, cannot be moved, renamed or removed by a command, nor can
the folders above it: moved to `/tmp`, the file would be open. Pion makes that
list again before every command. When it cannot hold every such folder (more
than 300, a search that did not finish, or a folder with a line break or
control character in its name), it says so, and commands can then not use
`.env` files in `/tmp` and other allowed folders either, nor write key files
there. In a project with 100,000 files this costs about 0.15 s per command.
A process that a command leaves running keeps the rules of its start: a `.env`
you add later in a subfolder is not held against that process.

Creating a new `.env` is blocked on macOS. Linux could only block it with an
empty placeholder in the project, which a model takes for a real file, so
there a command can create one where none exists. It holds only what the
command wrote, and it is closed from the next command on.

The templates `.env.example`, `.env.sample` and `.env.template` are exempt:
they are committed to git and hold no secrets by convention.

| Route | Templates |
|-------|-----------|
| File tools (`read`, `write`, `edit`, `ls`) | allowed |
| Shell reads (`cat .env.example`) | allowed |
| Shell writes | refused: the OS sandbox has no exception for write denials. Use the file tools |
| `grep` / `find` | still skip them, like every `.env.*` file |

A template-named link to `.env` is still `.env`, and a rule that names a
template still denies it. One imprecision: the shell read exception also
applies to a template inside a project folder you denied yourself; the file
tools honour that denial.

**Key-file names** (`*id_rsa*`, `*.pem`, `*.key`, …) are write-protected
anywhere in the project. macOS enforces the names as patterns, so creating
and overwriting a match are both blocked. Linux can protect existing paths
only: when the sandbox starts, and at every mode switch or grant, Pion
searches the project (hidden and git-ignored files included, `node_modules`
and `.git` skipped) and protects each match. The Linux gap: a matching file
created during the session is not protected until the next of those moments.
The search stops at 1,000 matches or after 5 seconds, with a warning. The
agent's own write and edit tools are guarded either way.

**Git hooks and git config of the project.** Hooks and config
(`core.hooksPath`, `core.fsmonitor`, aliases, filters) run outside the
sandbox the next time you use git. So the agent cannot write `.git/hooks`,
`.git/config`, `.git/config.worktree` or `.git/commondir`, which sends git to
another folder for the rest (the git folders of linked worktrees included), and cannot
rename or replace `.git` or the folders above it, from a command or from the
write and edit tools. Ordinary git work (add, commit, branch, checkout,
`git worktree add`) keeps working. What the agent cannot do: `git init` in the
project root (macOS), and anything that writes git config, such as adding a
remote, `git push -u` or `git config`, and removing a linked worktree. Do those yourself.

**Submodules.** `.git/modules` holds the git folders of submodules, each with
its own hooks and config, and `git submodule update --init` takes over one that
already lies there. So `.git/modules` is closed whole: the agent can edit a
submodule's files and read its history, but cannot commit, fetch or switch
branches in it, and `git submodule add` or `update` stops with "could not
create directory" or "Operation not permitted". Do the git work in a submodule
yourself. Rules for single names in that folder would not do: a prepared git
folder can be moved in whole.

**A folder with several repositories.** Start Pion in the folder above them and
every repository in it, up to three levels down, is protected like the project
itself: its hooks and config, and the `.git` file of a linked worktree or
submodule. Git work in all of them keeps working as described above. Pion looks
once, when the session starts, and:

- Repositories the agent creates or clones during the session are not protected,
  since cloning must keep working: review their hooks and config before you run git
  in them. From the next session on they are protected, as you left them.
- A command can break a repository, since it must be able to write `.git/HEAD`,
  and git then looks for one in the folders above. So on macOS a command cannot
  make a repository in the folders between a protected one and the project
  folder, nor in the project folder itself. **On Linux it can:** when git
  suddenly says something odd in a repository there, look for a `.git` in the
  folders above it before you go on.
- A command cannot move or remove a protected repository, nor a folder above it.
  That includes one a build tool fetched earlier (CMake's `build/_deps`): remove
  it yourself.
- Repositories deeper than three levels, in `node_modules` or below a hidden
  folder are not found, so not protected. Nor are bare repositories.
- With more than 200 repositories, git works in the first 200 by name; in the
  others commands may not change anything in `.git`, and Pion says so.
- With more than 200,000 folders in three levels Pion does not start the
  sandbox: start it in a smaller folder.
- A folder that cannot be looked into stays closed for commands during that
  session, with a message that names it.

On macOS each command takes longer with many of them: about 0.06 s more with 50
repositories and 0.4 s more with 200.

#### A repository inside your repository

Git looks into a repository that yours lists as a submodule: `git status` and
`git diff` in yours also run git in there, with its config, filters and hooks,
outside the sandbox. A command can make such a repository and add it to yours
(`git add` of a clone does it by accident), and once it is committed `git status`
shows nothing of it. No sandbox rule stops this while cloning must work. So Pion
looks after every tool call, after each command you type with `!` and when a
session starts, and says once per session:

> Pion: using git in api may run programs from api/sub, a git repository inside it.
> Delete api/sub unless you trust it.

Delete the folder itself; nothing has to be done with git first. The agent gets
the message too. Your own submodules do not count: commands cannot change their
git folders in `.git/modules`. On Linux that is so only if `.git/modules` was there
when the session started, so a submodule you fetch during a session is named.

**It is a warning, not a lock.** It comes after the command, and an editor or
shell prompt that runs git by itself can be faster. Pion does not judge what is in
the repository. And it does not see:

- one that is added in another branch only, until that branch is checked out;
- git that you run in the inner folder itself, or in a clone the agent made;
- a half-finished rebase that a command writes into `.git`: your next
  `git rebase --continue` would run its steps. If `git status` speaks of a rebase
  you did not start, use `git rebase --quit`;
- repositories that are not found at the start (see above).

When Pion cannot read git's list of files in a repository (a split or sparse
index), it says that it cannot check there.

A folder that Pion cannot list or read, in `.git`, in a folder you allowed for
writing, or anywhere in the project while it looks for `.env` and key files, is
closed whole for commands, and Pion names it: it cannot tell what is in it, and
a command could have made it unreadable to be skipped. Make the folder readable
for yourself and the message goes away at the next command or grant.

On Linux a command can create a `commondir`, a `config.worktree` or a
`.git/modules` folder that is not there yet (git reads the second only with
`extensions.worktreeConfig` on; in a clone whose submodules are not fetched,
look at `.git/modules` before you run `git submodule update --init`, or run it
before you start Pion), and a repository created after
the sandbox started is protected from the next start, mode switch or grant.
Project files that run code by design (`package.json` scripts, a `.husky/`
folder, Makefiles) stay the agent's to edit: review them before you run them.

**Linux: files that appear during a command.** The Linux sandbox is set up
when a command starts. A denied path that does not exist yet is skipped, so a
secret that another program creates there while a command runs may be
readable by that command. That includes a `.env` you add while a command is
running: that command can read it until it ends, every later command cannot.
A denied folder that exists covers whatever is added to it. The file tools
check on every access.

**Linux and WSL: linked dotfolders.** The Linux sandbox cannot close a path
whose last part is a link. Where `~/.aws` is a link into
`/mnt/c/Users/…/.aws`, as on some WSL setups, Pion closes the folder it
points to instead, which covers both routes. Side effect: the project's
`sandbox.json` shows the `/mnt/c/…` path on such machines.

**Changes while Pion runs.** Paths are checked after links and unusual
spellings are resolved; that does not defend against another program on the
machine changing files at the same moment. After editing a profile or policy
file by hand, or changing which models are allowed, start Pion again: a
running session keeps part of what it loaded at start.

**Leftovers from older versions.** Mode and grants used to live in the
repository, as `.pi/pion.json` and `.pi/sandbox.json`. Pion ignores those
files now and says so once per project; delete them when convenient. Older
versions also wrote `packages` entries into `.pi/settings.json`. Pion takes
nothing from that file and no longer cleans it; plain pi still loads what it
lists, so remove the entries by hand if you use plain pi in that project. Moving or
renaming a project folder starts it fresh: its mode and grants are stored by
path.

## Uninstall

    sh ~/.pion/dist/uninstall.sh            # removes the launcher + runtime (keeps your config)
    sh ~/.pion/dist/uninstall.sh --purge    # also deletes ~/.pion/agent (keys, sessions, sandbox profile)

A copy of `uninstall.sh` ships inside the installed runtime, so you don't
need a checkout to uninstall, and it always matches the layout of the
version you actually installed. (Running `sh uninstall.sh` from a checkout
works too.)

Plain uninstall removes the `pion` launcher, the installed runtime
(`~/.pion/dist`) and any old `pion-context` link pointing there. It keeps
`~/.pion/agent` (config and sessions), so reinstalling picks up where you
left off. Your `~/.pi`, `~/.context`, separately installed tools and the
source checkout remain yours.

The current uninstaller accepts `-h` or `--help` alone to show usage.
Unknown options and extra arguments stop it before anything is removed.
Older uninstallers ignored unknown options, so use the updated script.

If you installed with custom `PION_DIST_DIR`, `PION_BIN_DIR` or `PION_AGENT_DIR`,
pass the same values to uninstall. `--purge` removes that configuration directory;
it leaves other installations alone and removes `~/.pion` only when empty.

## Developing Pion

Start with [Contributing](../CONTRIBUTING.md) to set up a checkout and run
the tests. The [developer guide](developing.md) explains the design rules,
their rationale and the release checks.

## Built on

Pion pins its direct runtime dependencies in `package.json`. The table
lists the main components and their upstream licenses.

| Component                                                                                                        | Version | What it does in Pion                                                                                                   | License    |
| ---------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- | ---------- |
| [pi (`@earendil-works/pi-coding-agent`)](https://github.com/earendil-works/pi) · [pi.dev](https://pi.dev)        | 1.12.0  | The base coding agent (read/write/edit/bash + extensions). Pion is a Pi package.                                       | MIT        |
| [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime)                                 | 0.0.84  | The sandbox engine Pion uses directly (sandbox-exec on macOS, bubblewrap on Linux), with a small checked patch. | Apache-2.0 |

Pion also uses [minimatch](https://github.com/isaacs/minimatch) (BlueOak-1.0.0)
for model patterns and [TypeBox](https://github.com/sinclairzx81/typebox)
(MIT) for tool schemas. The installer copies Pion's [Apache-2.0 license](../LICENSE),
[third-party notices](../NOTICE) and [security reporting instructions](../SECURITY.md)
into `~/.pion/dist`.
