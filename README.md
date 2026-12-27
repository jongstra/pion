<h1><img src="docs/brand/banner.png" alt="Pion. The coding agent for sensitive work. Contained. Controlled. Pragmatic." width="100%"></h1>

**Pion is a terminal coding agent for local and self-hosted models.** Ask it
to review a change, edit files, run tests or delegate work to subagents.
Agent commands run in an **OS sandbox** on macOS, Linux and WSL, with
**network access closed by default**.

<video src="https://github.com/user-attachments/assets/8847ea22-1ee2-4f99-85a1-c80098263e4f" controls>
  <a href="https://mindmatter.nl/assets/video/pion-demo.mp4">Watch the Pion demo</a>
</video>

Pion sends prompts and tool results to your configured model outside the
command sandbox, even in closed mode. This can include images you attach
or Pion reads. Choose a model you trust with your files.

[Quick start](#quick-start) · [Workflows](#example-workflows) · [How it works](#how-it-works) ·
[Subagents](#delegate-a-task) · [Troubleshooting](docs/reference.md#troubleshooting) ·
[Reference](docs/reference.md) · [Changelog](CHANGELOG.md)

## Example workflows

![Pion asks before reading another project, tests a CSV export in the sandbox and uses read-only subagents to trace duplicate orders. Review the fix with /changes.](docs/workflows.svg)

## Quick start

Install Git, Node.js 22.19 or newer with npm, and ripgrep. Linux and WSL
also need Bubblewrap, socat and [user namespaces](docs/reference.md#linux-and-wsl-user-namespaces).
See [setup commands for your platform](docs/reference.md#install-the-prerequisites).

```bash
git clone https://github.com/jongstra/pion.git
cd pion
sh install.sh
```

**Use `pion` to start the sandboxed agent.** Plain `pi` runs without
Pion's sandbox. If your shell can't find `pion`, add `~/.local/bin` to
your `PATH`. The pinned [pi](https://pi.dev) runtime lives in `~/.pion/dist`
and settings in `~/.pion/agent`.

### Set up a model

Follow the installer or run `pion setup` later. For local models, setup
suggests [oMLX](https://github.com/jundot/omlx) on Apple silicon and
[Unsloth Studio](https://unsloth.ai/docs/new/studio) elsewhere. It helps
you connect and [test a tool call](docs/reference.md#set-up-a-local-model).
For a self-hosted server, choose *Another address*.

### Try a task

Start in the project you want to work on.

```bash
cd ~/code/my-project
pion
```

Try *“Fix the failing checkout test, then run it again.”* Use
[`/changes`](docs/reference.md#review-changes) to see which files Pion
edited and what else changed. In a Git project, `/changes src/checkout.ts`
compares that file with `HEAD`, including any earlier edits.

**While Pion works**, type a correction and press **Enter** to
[steer the next turn](docs/reference.md#steering-a-running-task).
**Esc** interrupts the task. [Tool results](docs/reference.md#tool-output)
start compact. Click a header in fullscreen mode to expand one result,
or press **Ctrl+O** to toggle them all.

For screenshots, try `pion @screen.png "Review this layout"`.
[Vision](docs/reference.md#image-input) defaults to `auto`, including on
upgrade. Pion enables image input when the server reports support. Check
`/doctor` or set `"vision": "off"` for the provider in `models.json`.

Use `/model` to switch models. **Enter** selects one for this chat and
**Ctrl+S** saves a default. To [use just one server](docs/reference.md#session-options),
start with `pion --only-provider NAME --model ID`.

### Choose network and Git access

Open `/mode` to choose a [preset](docs/reference.md#modes) for this project.
New projects start closed with Git authentication off.

| Preset | In a chat | At launch | Access |
|---|---|---|---|
| Daily | `/mode daily` | `pion --daily` | Open by default. Ask before authenticated Git. |
| Sensitive | `/mode sensitive` | `pion --sensitive` | Organization hosts only. Git off. Stays closed on resume. |

Prefer fewer hosts? Use `/mode daily restricted`. For [Git over SSH](docs/reference.md#authenticated-git),
use **Review commits** to see what each commit sends, including files
later deleted. `/mode git off` revokes access without restarting.

The footer shows active access. `/mode` also shows your saved settings.
Temporary permissions end when you switch chats or restart Pion.

### Run a one-off review

`--review` gives the agent only `read`, `grep`, `find` and `ls`. Use `-p`
to print the answer and exit. Both [limits](docs/reference.md#run-limits)
are optional.

```bash
pion --review --max-requests 12 --max-duration 5m -p "Trace the checkout flow"
```

If a limit stops the run, Pion explains why on stderr and exits with
**124**. Pion [saves ordinary files atomically](docs/reference.md#saving-files).
If `edit` detects a competing change, it stops and asks for a fresh read.
A stopped run can still leave completed edits and shell changes.

## How it works

![Pion and its subagents use the same model and command sandbox. Prompts and tool results go to the model outside the sandbox. Commands start with internet access closed.](docs/overview.svg)

[View the detailed diagram (SVG)](docs/how-pion-works.svg)

- **Files.** By default, Pion can read and edit ordinary files in the folder
  where you start it.
  Outside the project, file tools ask before reading a file unless a rule
  already allows it. Commands can also write to temporary folders and
  [read tools, settings and files outside your home folder](docs/reference.md#what-commands-may-read).
  Pion blocks known credential paths such as `~/.ssh`, `~/.aws` and the
  project's `.env`.
- **Network.** In `closed` mode commands can reach only hosts on your
  organization's list, which starts empty.
  `restricted` adds web search and services such as GitHub and PyPI.
  `open` allows public hosts and page fetching. Allowed hosts can receive uploads.
- **Permissions.** Check `/permissions` before reusing a project path.
  Try `/permissions src/main.ts` to preview file access without a grant.
  Pion remembers saved grants and the mode by path. Use
  `/revoke` to remove a grant. A project's [policy](docs/reference.md#policy-files)
  can only tighten the rules.

**Keep live secrets out of your working tree.** Pion checks paths and filenames.
By default the `read` tool asks before opening a file like `client.pem` or
`server.key`. A shell command can normally read them without asking.
[`pion --strict-secrets`](docs/reference.md#secret-files) also blocks
project keys and sensitive build settings for commands. This can break
private installs and tests that need certificates.

For an interactive version of the diagram, open
[`docs/how-pion-works.html`](docs/how-pion-works.html) locally in your browser.

## Delegate a task

Try *“Use two read-only subagents to trace the login flow and check its
tests.”* [Subagents](docs/reference.md#subagents) share your model and
sandbox. Only the main chat can request authenticated Git.
Up to three read-only tasks run in parallel by default. Change
that with `/subagents`. Work subagents edit the same files, one task at a time.

## Work in several folders

Use `/project-add --read ../docs` for reference material or
`/project-add ../client` to allow edits too. These
[permissions](docs/reference.md#where-commands-may-write) persist.
List folders with `/project-add` and remove one with `/project-remove ../client`.

Watch for [nested Git repositories](docs/reference.md#a-repository-inside-your-repository).
Even `git status` in your own terminal can run code from one outside the sandbox.
Linux has [additional limits](docs/reference.md#known-gaps-and-limitations) on
protecting newly created files.

## Everyday commands

| Task | Command |
|---|---|
| See common options, even before setup | `pion --help` |
| Check the [sandbox and model](docs/reference.md#diagnostics) | `pion doctor` offline or `/doctor` in a chat |
| Review [project access and recent refusals](docs/reference.md#permissions) | `/permissions` in a chat |
| Continue the last chat or choose one | `pion -c` or `pion -r` |
| Review [session edits](docs/reference.md#review-changes) | `/changes` for a summary or `/changes --all` to browse |
| [Update](docs/reference.md#updating) from the Pion checkout | `git pull --ff-only && sh install.sh` |
| [Uninstall](docs/reference.md#uninstall) and keep settings and sessions | `sh ~/.pion/dist/uninstall.sh` |

## Project

Built by [Thomas Jongstra](https://mindmatter.nl/about/) · [Pion website](https://mindmatter.nl/pion/)

Pion is independent of the pi developers.
Please [report security issues privately](SECURITY.md).

[Contributing](CONTRIBUTING.md) · [Developer guide](docs/developing.md) ·
[Apache License 2.0](LICENSE) · [Third-party notices](NOTICE)
