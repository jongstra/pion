<h1><img src="docs/brand/banner.png" alt="Pion. The coding agent for sensitive work. Contained. Controlled. Pragmatic." width="100%"></h1>

**Pion is a terminal coding agent for local and self-hosted models.** Ask it
to review a change, edit files, run tests or delegate work to subagents.
Agent commands run in an **OS sandbox** on macOS, Linux and WSL, with
**network access closed by default**.

<video src="https://github.com/user-attachments/assets/8847ea22-1ee2-4f99-85a1-c80098263e4f" controls>
  <img src="https://mindmatter.nl/assets/video/pion-demo.mp4" alt="Pion demo video">
</video>

Pion sends prompts and tool results to your configured model outside the
command sandbox, even in closed mode. Choose a model you trust with your code.

[Quick start](#quick-start) · [Workflows](#example-workflows) · [How it works](#how-it-works) ·
[Subagents](#delegate-a-task) · [Troubleshooting](docs/reference.md#troubleshooting) ·
[Reference](docs/reference.md) · [Changelog](CHANGELOG.md)

## Example workflows

Pion works in the folder where you start it. Its file tools ask before
accessing other repositories unless permission is already granted. Use
[`/project-add`](#work-in-several-folders) to grant read-only or read/write
access to additional folders.

![Pion asks to read ../api/db.ts in another repository, then finds the shop.orders table after approval. It adds CSV export and tests it in the sandbox. Read-only subagents check code and tests in parallel before Pion fixes duplicate orders.](docs/workflows.svg)

## Quick start

Install Git, Node.js 22.19 or newer with npm, and ripgrep. Linux and WSL
also need Bubblewrap, socat and [user namespaces](docs/reference.md#linux-and-wsl-user-namespaces).
See [setup commands for your platform](docs/reference.md#install-the-prerequisites).

```bash
git clone https://github.com/jongstra/pion.git
cd pion
sh install.sh
```

Pion installs its own pinned copy of [pi](https://pi.dev) in `~/.pion/dist`
and keeps settings in `~/.pion/agent`. **Start Pion with `pion`.** Plain
`pi` runs without Pion's sandbox. If your shell can't find `pion`, add
`~/.local/bin` to your `PATH`.

### Set up a model

A first install asks whether to set up a model. Run it later, or again, with:

```bash
pion setup
```

- **Local.** Setup suggests a server and a model for your machine:
  [oMLX](https://github.com/jundot/omlx) on Apple silicon,
  [Unsloth Studio](https://unsloth.ai/docs/new/studio) elsewhere. It shows how
  to install them, can have oMLX download the model, connects Pion and
  [tests a tool call](docs/reference.md#set-up-a-local-model).
- **Self-hosted.** Choose *Another address*, or
  [edit the settings](docs/reference.md#endpoints-modelsjson) yourself.

Start in the project you want to work on.

```bash
cd ~/code/my-project
pion
```

Try asking *“Read the current diff and run the relevant tests. Report any
regressions before editing.”* Run `/doctor` to check the sandbox, endpoints
and active model. In `/model`, press **Enter** to switch for this session or
**Ctrl+S** to save a new default.

For an inspection, try `pion --review`. The agent gets only `read`, `grep`,
`find` and `ls`. To [use just one server](docs/reference.md#session-options)
while another is busy, run `pion --only-provider NAME --model ID` with
the provider name from `models.json` and the exact model ID.

## How it works

![Pion and its subagents use the same model and session permissions. Prompts and tool results go to the model outside the sandbox. The OS sandbox runs agent commands with internet access closed by default.](docs/overview.svg)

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
tests.”* Or ask a work subagent to fix a bug and run the tests.
[Subagents](docs/reference.md#subagents) use your active model and share
the session's permissions and sandbox. Three read-only tasks run at a time, and
you can [set more or fewer](docs/reference.md#run-more-or-fewer-at-once) to
suit your machine with `/subagents`. Work tasks run one after another and edit
the same working tree.

## Work in several folders

Use `/project-add --read ../docs` for reference material or
`/project-add ../client` to allow edits too. List folders with `/project-add`
and remove one with `/project-remove ../client`.
[Folder permissions](docs/reference.md#where-commands-may-write) persist across sessions.

Watch for [nested Git repositories](docs/reference.md#a-repository-inside-your-repository).
Even `git status` in your own terminal can run code from one outside the sandbox.
Linux has [additional limits](docs/reference.md#known-gaps-and-limitations) on
protecting newly created files.

## Everyday commands

| Task | Command |
|---|---|
| See common options, even before setup | `pion --help` |
| Check [settings and permissions](docs/reference.md#diagnostics) | `pion doctor` offline or `/doctor` in a chat |
| Review [project access and recent refusals](docs/reference.md#permissions) | `/permissions` in a chat |
| Continue the last chat or choose one | `pion -c` or `pion -r` |
| Run a request in a script | `pion -p "Summarize the diff"` refuses actions that need a prompt |
| [Update](docs/reference.md#updating) from the Pion checkout | `git pull --ff-only && sh install.sh` |
| [Uninstall](docs/reference.md#uninstall) and keep settings and sessions | `sh ~/.pion/dist/uninstall.sh` |

## Project

Built by [Thomas Jongstra](https://mindmatter.nl/about/) · [Pion website](https://mindmatter.nl/pion/)

Pion is independent of the pi developers. See [Contributing](CONTRIBUTING.md)
and the [developer guide](docs/developing.md). Pion uses the
[Apache License 2.0](LICENSE) and includes [third-party notices](NOTICE).
Please [report security issues privately](SECURITY.md).
