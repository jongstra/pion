<h1><img src="docs/brand/banner.png" alt="Pion. The coding agent for sensitive work. Contained. Controlled. Pragmatic." width="100%"></h1>

Pion is a coding agent for sensitive work, built on the open-source
[Pi](https://pi.dev) coding agent. Agent commands run in a **sandbox**
with network access **closed by default**. Pion sends prompts and tool
results to your configured model endpoint outside the command sandbox.
You can host the model locally with LM Studio or on your own server.

Pion includes [**subagents**](#delegate-a-task) that use your active model
and follow the same sandbox rules. Ask them to review code in parallel, or
have a subagent fix a bug and run the tests.

Pion is a separate project, not made by the developers of Pi. It installs its
own pinned copy of pi and keeps its config in `~/.pion/agent`. If you already
use plain `pi`, it is not touched. For sensitive work: **use `pion`, not `pi`**.

**Contents:** [How it works](#how-it-works) ·
[1. Prerequisites](#1-install-the-prerequisites) ·
[2. Install](#2-install-pion) · [3. Model](#3-set-up-a-model-lm-studio) ·
[4. Use](#4-use-pion) · [Troubleshooting](#troubleshooting) ·
[Update](#updating) · [Uninstall](#uninstall) ·
[Security reports](SECURITY.md) · [License](#license) · [Reference docs](docs/reference.md)

## How it works

![Pion passes every command and file action of the agent into a sandbox enforced by the operating system. The project folder is open, the system and programs are readable for commands, your own files need your permission, keys and passwords are refused. Only allowed internet hosts are reached, and prompts go only to your approved model.](docs/how-pion-works.svg)

| Files | What the agent can do |
|---|---|
| Your project | read and write |
| The system and your programs | commands read; file tools ask first |
| Your other files in the home folder: documents, downloads, other projects | nothing, unless you allow a folder |
| SSH keys, logins, passwords, the project's `.env` files | nothing: refused in every mode |

There are exceptions, such as cache folders and key files in a project. They
are on the [overview page](docs/how-pion-works.html), with the modes and what
Pion does not protect against. How Pion compares with other coding agents is
on the [comparison page](docs/pion-vs-alternatives.html). Open the HTML files
from your local checkout in a browser to see the rendered pages.

## 1. Install the prerequisites

| Needed | Why |
|---|---|
| **Git** | clone the repository and pull updates |
| **Node.js ≥ 22.19** with **npm** | Pion runs on Node; the installer uses npm |
| **ripgrep** (`rg`) | file search; the sandbox needs it |
| **fd** (optional) | file-path completion in the editor |
| **bubblewrap** + **socat** (Linux/WSL only) | the Linux sandbox; macOS has one built in |

Pion refuses to start without the sandbox tools. Linux and WSL also need
[user namespaces for Bubblewrap](docs/reference.md#linux-and-wsl-user-namespaces).

### macOS ([Homebrew](https://brew.sh))

```bash
brew install git node ripgrep fd
```

### Debian / Ubuntu / WSL

```bash
sudo apt update && sudo apt install -y git ripgrep fd-find bubblewrap socat curl
```

Don't use `apt install nodejs`: Debian and Ubuntu ship a Node that is too old.
Install Node 24 (it includes npm) from [NodeSource](https://github.com/nodesource/distributions):

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt install -y nodejs
```

To update Node later:

```bash
sudo apt update && sudo apt install --only-upgrade -y nodejs
```

No sudo, or prefer per-user installs? Use [nvm](https://github.com/nvm-sh/nvm)
instead: `nvm install 24 && nvm alias default 24`.

### Fedora / RHEL

```bash
sudo dnf install -y git nodejs npm ripgrep fd-find bubblewrap socat
```

To update later: `sudo dnf upgrade -y nodejs npm ripgrep fd-find`. On older
releases whose Node is below 22.19, use nvm as above. RHEL UBI containers need
an extra repository for bubblewrap: see
[platform notes](docs/reference.md#rhel-ubi-containers).

### Check versions and update npm

```bash
node --version    # must be v22.19 or newer
npm --version
```

To update npm itself (add `sudo` if Node was installed system-wide with apt/dnf):

```bash
npm install -g npm@latest
```

## 2. Install Pion

```bash
git clone https://github.com/jongstra/pion.git && cd pion && sh install.sh
```

The installer builds Pion into `~/.pion/dist` and puts the `pion` command in
`~/.local/bin`. It may offer to download offline documentation for common
languages. Press Enter to skip; you can add docs any time later with
`/context install <language>`.

If your shell can't find `pion` afterwards, add `~/.local/bin` to your `PATH`
(or run `~/.local/bin/pion` directly).

## 3. Set up a model (LM Studio)

Pion is preconfigured for [LM Studio](https://lmstudio.ai) at
`http://localhost:1234/v1`. The recommended default model is
**Sharp-Spark-X2.6-4B**, a small, fast coding model.

1. **Install LM Studio** from [lmstudio.ai](https://lmstudio.ai).
2. **Download the model.** In LM Studio open **Discover** (the search tab),
   search for `peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF`, pick the
   **Q6_K_XL** file (or Q4_K_XL on a GPU with ~4 GB memory) and click
   Download. Or open the
   [model page](https://huggingface.co/peculiar-ragdoll/Sharp-Spark-X2.6-4B-GGUF)
   and choose **Use this model → LM Studio**.
3. **Turn on Just-in-Time model loading**: go to **Model Server** (the
   Developer tab) → **Server Settings** and enable **Just-in-Time Model
   Loading**. LM Studio then loads the model automatically when Pion asks for
   it, so you don't have to load it by hand.
4. **Start the server**: in **Model Server**, switch the server on (status
   *Running*). If you have LM Studio's `lms` command, `pion` starts the local
   server for the `lmstudio` provider automatically.

New installs default to `sharp-spark-x2.6-4b`. Updates keep your saved choice.
If it's unavailable, Pion warns you and names the model it picked for this
session. Open `/model`, highlight a model and press **Ctrl+S** to make it
your default, or **Enter** to use it just for this session.

### Using your own LLM endpoint

Instead of LM Studio, or next to it, you can use an LLM server that you host
elsewhere:

1. **The endpoint**, per machine, in `~/.pion/agent/`:
   - `models.json`: add `"your_endpoint": { "baseUrl": "https://llm.example.internal/v1" }`
   - `auth.json`: add `"your_endpoint": { "type": "api_key", "key": "…" }`
   - `settings.json`: add `"your_endpoint/**"` to `enabledModels`
2. **Other hosts the agent may always reach** (optional), in `org-config.json`
   in the Pion checkout: list your own services, such as a package mirror, under
   `restrictedDomains`, then run `sh install.sh` again. Leave it empty and
   commands reach no host at all in `closed` mode.

Details: [endpoint configuration](docs/reference.md#endpoints-modelsjson).

## 4. Use Pion

Go to a project and start it:

```bash
cd ~/code/my-project
pion
```

Useful commands inside Pion:

| Command | What it does |
|---|---|
| `/doctor` | check that everything is set up (model, sandbox, endpoints) |
| `/model` | pick a model with Enter or save it as the default with Ctrl+S |
| `/mode` | show or change the network mode (below) |
| `/context install python` | add offline docs the agent can look up |
| `/project-add ../other` | work in a [second folder](#work-in-several-folders) too |
| `/allow example.com`, `/allow ~/Documents/specs` | allow one website or path; alone: what you allowed |
| `/revoke` | take one of those back |
| `/sandbox` | show every rule |

**Modes** control how far the agent can reach on the network. Each project
remembers its own mode:

| Mode | Network access | Web search |
|---|---|---|
| `closed` *(default)* | only hosts you listed yourself | no |
| `restricted` | + GitHub, GitLab, PyPI, Hugging Face, Google Drive | yes |
| `open` | any public host | yes, plus page fetching |

Switch with `/mode restricted` (or `closed` / `open`). Pion restarts in a
couple of seconds and resumes saved chats. With `--no-session`, Pion asks
before restarting and discarding an unsaved conversation. The sandbox and
secret-file protection stay on in every mode. When the agent needs something
outside the rules, Pion asks you first.

Only `closed` keeps the agent off the internet, apart from hosts you listed
yourself. Your model still receives what the agent reads. In `restricted` the
agent can reach services such as GitHub, where anyone can upload with their
own account, so a misled agent could send files there. Use `restricted` and
`open` for work you would be comfortable sharing with those services.

**A repository cannot configure Pion.** Its own `.pi/` settings, skills and
prompt templates are ignored, and Pion never creates a `.pi/` folder. The
project's `AGENTS.md` is still read. Skills of your own go in
`~/.agents/skills`.

**Commands stay out of your own files.** In your home folder a command reads
only the project, your tools and the folders you allow. Pion asks when a
command, or its error, names another folder.
Details: [what commands may read](docs/reference.md#what-commands-may-read).

### Delegate a task

Ask Pion in plain language. For example, “Use two read-only subagents to
trace the login flow and check its tests.” Or try “Use a work subagent to
fix the typo in the CLI help and run its tests.”

[Subagents](docs/reference.md#subagents) use your active model and the same
sandbox. Up to three read-only tasks can run in parallel. A work task runs
alone and can change files in your working tree.

### Work in several folders

Start Pion in one project and add others, inside Pion:

```
/project-add ~/Projects/other          # read and change
/project-add --read ~/Projects/docs    # only read
/project-add                           # what is added
/project-remove ~/Projects/other
```

Pion asks once and remembers it for this project. Then name the folder in your
request: "update the client in `~/Projects/other` too".

Or start Pion in the folder above your projects, to work on all of them.

The git hooks, git config and `.env` files in your projects stay protected either
way, with gaps on Linux. **A git repository the agent makes inside one of yours** is
not: once it is added there, your own `git status` can run programs from it. Pion
warns you when it sees one ([details](docs/reference.md#a-repository-inside-your-repository)).
The agent is told to read an added folder's `AGENTS.md` before it works there, for that folder only.
`/allow` is for everything else: one website, one file, a cache folder.

**Sessions:** `pion -c` continues your last conversation in this project,
`pion -r` lets you pick an older one.

**Without a person at the keyboard:** `pion -p "your request"` runs one request
and prints the answer, for use in a script. Nobody can answer a permission
prompt there, so Pion refuses everything it would otherwise ask about. Grant
what the script needs beforehand, in a normal session, with "this project".

## Troubleshooting

Start with `pion doctor` (outside Pion) or `/doctor` (inside). It shows what is
missing and what to do next.

### WSL: Pion can't reach LM Studio on Windows

Run LM Studio on Windows only. No second copy inside WSL is needed.

1. Check whether WSL can see LM Studio's API:

   ```bash
   curl -s http://localhost:1234/v1/models
   ```

   If this prints a list of models, Pion works as-is.

2. If it prints nothing, find the Windows host's address as seen from WSL:

   ```bash
   ip route show default | awk '{print $3}'
   ```

   and put that address in `~/.pion/agent/models.json`:

   ```json
   "lmstudio": { "baseUrl": "http://<that-ip>:1234/v1" }
   ```

3. In LM Studio on Windows, go to **Model Server** → **Server Settings** and
   turn on **Serve on Local Network**, so the server accepts connections from
   WSL. Then repeat the `curl` check with the new address and restart `pion`.

Running inside a dev container instead? See
[dev containers](docs/reference.md#dev-containers-and-lm-studio-on-windows).

### Other common problems

- **`pion: command not found`**: add `~/.local/bin` to your `PATH`.
- **`missing sandbox dependencies`**: install the
  [prerequisites](#1-install-the-prerequisites) for your system.
- **Sandbox fails on Linux/WSL** (e.g. `write /proc/self/uid_map`): run Pion as
  a normal user (not root) with user namespaces enabled; see
  [platform notes](docs/reference.md#linux-and-wsl-user-namespaces).
- **The agent can't `git init`, add a remote or change git config**: that's
  deliberate: git hooks and config run outside the sandbox, so Pion keeps the
  agent away from them. Run those git commands yourself.
- **`git push` or `gh` fails**: also deliberate: the agent has no access to
  your SSH keys, git credentials or tokens. Push yourself.
- **A tool fails on its cache folder** (uv, Hugging Face, pre-commit:
  `Operation not permitted` or `Read-only file system` under `~/.cache`):
  commands may write in the project and `/tmp` only. Pion asks whether to
  allow that one cache folder; answer "Allow for all projects" and the agent
  runs the command again. Or allow it yourself: `/allow ~/.cache/uv`, "Read and change".
- **A gated or private Hugging Face model fails to download**: the agent has
  no Hugging Face login on purpose. Download it yourself in a normal
  terminal; public models work inside Pion.
- **No models in `/model`**: make sure the LM Studio server is running and
  restart Pion; `/doctor` says whether the endpoint was reachable.

## Updating

```bash
cd pion && git pull && sh install.sh
```

`git pull` updates the checkout. `install.sh` rebuilds the runtime and keeps
your sessions, endpoints and keys. See [what updates can change](docs/reference.md#updating)
and the [changelog](CHANGELOG.md).

## Uninstall

```bash
sh ~/.pion/dist/uninstall.sh            # remove Pion, keep config and sessions
sh ~/.pion/dist/uninstall.sh --purge    # also delete ~/.pion/agent
```

## Security reports

If you find a possible vulnerability, please follow the
[private reporting instructions](SECURITY.md). Keep sensitive details out
of public issues and pull requests.

## License

Pion is licensed under the [Apache License 2.0](LICENSE).
See [NOTICE](NOTICE) for third-party attributions, including the origins
of the read and write guards and the sandbox policy.

## More documentation

The [reference docs](docs/reference.md) cover everything else: configuring
endpoints, keys and model allowlists; modes and permissions in depth; offline
docs; skills; and what the sandbox does and does not protect against. Working
on Pion itself is covered in [developing.md](docs/developing.md).
