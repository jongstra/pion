<h1><img src="docs/brand/banner.png" alt="Pion. The coding agent for sensitive work." width="100%"></h1>

**Pion is a terminal coding agent for local and self-hosted models.**
Ask it to review code, edit files, run tests or delegate work. Commands run
in an **OS sandbox** on macOS, Linux and WSL2. New projects start with
**Network CLOSED · Git OFF**.

Your model receives prompts and tool results outside that sandbox, including
images when enabled. Choose a server you trust with your files.

[Install](#quick-start) · [Access](#choose-network-and-git-access) ·
[Commands](#everyday-commands) · [Guides](docs/) · [Changelog](CHANGELOG.md)

<video src="https://github.com/user-attachments/assets/8847ea22-1ee2-4f99-85a1-c80098263e4f" controls>
  <a href="https://mindmatter.nl/assets/video/pion-demo.mp4">Watch the Pion demo</a>
</video>

## Quick start

Install Git, Node.js 22.19+ with npm and ripgrep. Linux and WSL2 also need
Bubblewrap, socat and user namespaces. [Platform instructions](docs/reference.md#install-the-prerequisites)

```sh
git clone --depth 1 https://github.com/jongstra/pion.git
cd pion
sh install.sh --stable
```

This installs the [latest stable release](https://github.com/jongstra/pion/releases/latest).
To try **[1.0.0-rc.7](https://github.com/jongstra/pion/releases/tag/v1.0.0-rc.7)**,
use `sh install.sh --tag v1.0.0-rc.7` instead. This guide describes the candidate.
[Updates, rollback and 1.x compatibility](docs/reference.md#updating)

### Set up a model

Follow the installer or run `pion setup`. Connect to
[oMLX, Unsloth Studio, LM Studio or another server](docs/reference.md#set-up-a-local-model)
and test a tool call. If your shell can't find `pion`, add `~/.local/bin` to
your `PATH`. Always launch **`pion`**. Plain `pi` runs without Pion’s sandbox.

### Try a task

```sh
cd ~/code/my-project
pion
```

Start in the folder you want Pion to work on. Starting in `~` lets commands
change most files in your home folder. Use `/doctor` to check access.

Type as soon as you see **›**. **Enter** queues your message until the
sandbox is ready. **Esc** or **Ctrl+C** cancels it.

While Pion works, press **Enter** to steer it or **Esc** to interrupt.
In fullscreen mode, click a result header to expand it. **Ctrl+O** toggles all results.
Use `/changes` to review the working tree, including earlier edits.

## Choose network and Git access

Use `/mode` to choose a preset. **More…** has individual network and Git
settings, Daily defaults and a fresh Sensitive chat. The footer shows
active access. Switching the network restarts Pion.

| In a chat | At launch | Effect |
|---|---|---|
| `/mode daily` | `pion --daily` | Open by default. Ask before authenticated Git. |
| `/mode sensitive` | `pion --sensitive` | Organization hosts only, Git off. Stays closed on resume. |
| `/mode sensitive strict` | `pion --sensitive --strict-secrets` | Also block protected build settings and matching project keys. |

**Sensitive controls network and Git.** Without strict secrets, commands can
still read files like `client.pem` in your project. Strict mode can break
private installs and certificate tests. Keep live secrets out of the tree.

Use `/mode daily restricted` for fewer hosts and `/mode git off` to revoke
Git authentication. [Check what a push sends](docs/reference.md#authenticated-git)
before approving it. [How presets and grants persist](docs/reference.md#modes)

## Everyday commands

| Task | Command |
|---|---|
| Check settings without contacting a model | `pion doctor` |
| Inspect the running sandbox, startup time and model | `/doctor` |
| Switch models or save a default | `/model`, then **Enter** or **Ctrl+S** |
| Continue this project’s latest chat or choose one | `pion -c` or `pion --resume` |
| Check a file’s permissions | `/permissions src/main.ts` |
| Review changes or compare one file with Git HEAD | `/changes --all` or `/changes src/main.ts` |
| Review a screenshot on a [vision model](docs/reference.md#image-input) | `pion @screen.png "Review this layout"` |
| Update from this checkout | `sh install.sh --stable` |

### Run a one-off review

```sh
pion --review --max-requests 12 --max-duration 5m -p "Trace the checkout flow"
```

The agent gets only `read`, `grep`, `find` and `ls`. A [run limit](docs/reference.md#run-limits)
stops the run with exit code **124**. Completed changes can remain after a stop.

## Example workflows

![Pion asks before reading another project, tests a CSV export and uses read-only subagents to trace duplicate orders.](docs/workflows.svg)

### Delegate a task

Ask *“Use two read-only subagents to trace the login flow and check its tests.”*
Up to three run in parallel by default. Workers share the model and sandbox.
Edits run one worker at a time. [Subagent controls](docs/reference.md#subagents)

### Work in several folders

Use `/project-add --read ../docs` for reference material or
`/project-add ../client` to allow edits. Grants persist by path. Inspect
them with `/permissions` and remove a folder with `/project-remove ../client`.

## How it works

![Pion sends prompts and results to the model. Commands run separately in the operating system sandbox.](docs/overview.svg)

Commands can read project files, tools and many paths outside your home,
and write to the project and temporary folders. Pion blocks known credential
paths. Review [platform limits](docs/reference.md#known-gaps-and-limitations)
and [nested repositories](docs/reference.md#a-repository-inside-your-repository)
before running Git outside the sandbox.

[Detailed diagram](docs/how-pion-works.svg) · [Interactive guide](docs/how-pion-works.html)
(open locally) · [Troubleshooting](docs/reference.md#troubleshooting) ·
[Uninstall](docs/reference.md#uninstall)

## Project

Built by [Thomas Jongstra](https://mindmatter.nl/about/) · [Pion website](https://mindmatter.nl/pion/)

Pion is independent of the pi developers.
[Report security issues privately](SECURITY.md) · [Contribute](CONTRIBUTING.md) ·
[Apache 2.0](LICENSE) · [Third-party notices](NOTICE)
