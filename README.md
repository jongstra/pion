# Pion

Org-internal distribution of the [Pi](https://pi.dev) coding agent:
sandboxed, restricted-by-default, preconfigured for the org LLM endpoint.

**`pi` stays vanilla. `pion` is the safe harness.** The `pion` command launches
pi with the Pion package loaded (sandbox, modes, secret guard, org provider,
skills) **in its own isolated config dir** (`~/.pion/agent`). Your personal
`~/.pi/agent` — its settings, installed packages, skills, auth, models — is
never read or written by Pion. On org machines the rule is simple: **use
`pion`, not `pi`** — plain `pi` is the unrestricted upstream tool.

Because Pion runs from its own config home, anything you installed into your
personal pi (including `pi-native-search`) stays there and does **not** load
under `pion`. You keep websearch in plain `pi`; `pion` restricted mode is
genuinely websearch-free. The tradeoff: `pion` doesn't inherit your personal
pi login, custom models, or global skills — it uses its own endpoints
(configured in `~/.pion/agent/`, see below) and Pion's bundled skills. That
isolation is the point.

## Requirements

Pion needs **Node ≥ 22** and the binaries that power the sandbox: **ripgrep**
everywhere, plus **bubblewrap** and **socat** on Linux/WSL (macOS uses its
built-in `sandbox-exec`, so it needs neither). `pion` refuses to start if any
are missing — it won't run unsandboxed. Install them first:

| System | One-liner |
|---|---|
| **macOS** ([Homebrew](https://brew.sh)) | `brew install node ripgrep` |
| **Debian / Ubuntu / WSL** | `sudo apt install -y ripgrep bubblewrap socat` — and Node ≥ 22 (see note) |
| **Fedora / RHEL** | `sudo dnf install -y ripgrep bubblewrap socat nodejs` |

Node note (Debian/Ubuntu/WSL): the `apt` `nodejs` is usually too old. Get
Node ≥ 22 from [NodeSource](https://github.com/nodesource/distributions) —
`curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs`
— or [`nvm`](https://github.com/nvm-sh/nvm) (`nvm install 22`). On an org
machine your internal mirror may provide these instead.

WSL only: the sandbox needs **unprivileged user namespaces** enabled
(`bwrap --help` should run without error). If it's disabled, `install.sh`
warns; escalate to IT.

## Install

    git clone git@gitlab.com:YOUR_NAMESPACE/pion.git pion && cd pion
    sh install.sh

The bootstrap installs pi + context if missing (from `$PION_REGISTRY` when
set), installs Pion's pinned dependencies, links `pion` into `~/.local/bin`
(override with `$PION_BIN_DIR`), and writes the restricted sandbox profile into
Pion's own config dir (`~/.pion/agent`, override with `$PION_AGENT_DIR`). It
does not touch `~/.pi` at all.

Then configure your endpoint + key (see below) and run `pion`.

Notes:

- Needs the prerequisites above; `install.sh` re-checks them and prints the
  exact install command if any are missing.
- The checkout is used in place — keep it, including its `node_modules/`
  (that's where the bundled `pi-native-search` loads from in open mode).
  Edits to the checkout take effect on the next `pion` launch.
- `pion` resolves its package dir through its own symlink; set `$PION_DIR`
  to point it elsewhere, and `$PION_AGENT_DIR` to relocate its config home.
- `pion` sessions, trust decisions, and sandbox profile live under
  `~/.pion/agent`, separate from your `~/.pi` history.
- Verify on your machine any time: `npm test && npm run adversarial`.

## Sessions

`pion` forwards all arguments straight to pi, so pi's session flags work as-is.
Sessions are stored per project under `~/.pion/agent/`, separate from plain
`pi`, so these only ever surface your `pion` history for the current repo:

    pion --resume         # -r: pick a past session to resume (interactive list)
    pion --continue       # -c: continue the most recent session
    pion --session <id>   # resume a specific session by path or partial UUID

See `pion --help` for the full set (all inherited from pi).

## Configuring your Pion install

The mental model is small: **you define one or more endpoints in `models.json`;
Pion discovers each endpoint's models for you; `auth.json` holds each
endpoint's key; `settings.json` picks the default and (optionally) curates the
list.** Three files, one job each, all in **`~/.pion/agent/`** — Pion's own
config home, separate from your personal `~/.pi/agent`.

`install.sh` copies them from [`templates/agent/`](templates/agent/) in this
repo (review them there) with working local-LM-Studio values, and never
overwrites files you've edited:

| File | Holds | Scaffolded default |
|---|---|---|
| `models.json` | endpoint URLs (one provider per URL) | `lmstudio` → `localhost:1234`, `your_org` → placeholder |
| `auth.json` | one API key per provider id | both `"unused"` |
| `settings.json` | default model + optional curation | `lmstudio` / `qwen3.6-27b` |

### Endpoints (`models.json`)

A provider needs only a `baseUrl`; Pion discovers its models from
`<baseUrl>/models` at startup. If you know plain pi's `models.json`, note the
difference: you **don't** list models — leaving them out is what turns on
discovery.

```jsonc
// models.json
{
  "providers": {
    "lmstudio": { "baseUrl": "http://localhost:1234/v1" },
    "your_org": { "baseUrl": "https://your-endpoint.internal/v1" }
  }
}
```

The scaffold ships `lmstudio` (your local server, the default) and a `your_org`
placeholder that stays invisible until it's reachable and keyed — so a fresh
local install just works, and pointing at the org is a two-line edit. Add,
rename, or delete providers freely; `pion --list-models` shows what each one
served.

### Keys (`auth.json`)

One entry per provider id from `models.json`:

```json
{
  "lmstudio": { "type": "api_key", "key": "unused" },
  "your_org": { "type": "api_key", "key": "sk-your-key-here" }
}
```

pi insists on a non-empty key, but a **local LM Studio server ignores it**, so
the scaffolded `"unused"` is exactly what it says. A value may be a
**`!command`** instead of a literal — pi runs it and uses the output:
`"key": "!security find-generic-password -s pion -w"` (macOS Keychain) or any
secret-manager CLI. The agent can never read `auth.json` — the secret guard
blocks it. (Env override for a quick run: `<PROVIDER>_API_KEY`, e.g.
`YOUR_ORG_API_KEY`.)

### Default model and curation (`settings.json`)

```json
{
  "defaultProvider": "lmstudio",
  "defaultModel": "qwen3.6-27b",
  "enabledModels": ["lmstudio/qwen*"]
}
```

- `defaultProvider` + `defaultModel` — the startup model. Both are required
  (pi ignores one without the other), and `defaultModel` is the **bare model
  id** (no `lmstudio/` prefix) as shown by `pion --list-models`. If it isn't
  available, pi falls back to the first discovered model with a usable key.
- `enabledModels` (optional) — a glob allowlist that trims the discovered set
  in the `/model` picker. Patterns match case-insensitively against both
  `provider/id` and the bare id; e.g. `["lmstudio/qwen*"]` hides the embedding
  model and other providers. Omit it to show everything. You can also curate
  live in the TUI with `/model` — it writes your picks back here.

## Modes

The mode toggles exactly one thing — **web search** — and, with it, whether the
search engine's domain is reachable:

|                                           | restricted (default)                             | open                                                      |
| ----------------------------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| Web search & fetch tools                  | not available                                    | `web_search` + `web_fetch` (DuckDuckGo)                   |
| What the agent can reach over the network | org LLM endpoint + internal package mirrors only | the same, **plus** `duckduckgo.com`                       |
| Local memory                              | not available                                    | available via `pi-mem` (note: memory is shared with `pi`) |

Everything else is the same in both modes and always on: the bash + filesystem
sandbox, the secret-file guard, and offline docs lookup (`context`). Open mode
means "web search is allowed", not "guard down" — a fetched web page is
untrusted input, so bash stays sandboxed to stop a page from talking the agent
into exfiltrating your data.

`/mode open` (asks confirmation) — persists **for the current repo** until
`/mode restricted`. A repo can forbid open mode entirely with
`.pi/policy.json`: `{"allowOpenMode": false}`.

One-off access to a specific URL in restricted mode doesn't need a mode switch:
when the agent runs a command that names a URL (e.g. `curl https://host/…`),
the sandbox asks whether to allow that domain for the session. (Tools that
reach a domain *internally*, like a package install against a non-allowlisted
registry, don't name a URL in the command, so they're blocked with no prompt —
allowlist the domain in `sandbox.json` or do the fetch in plain `pi`.)

### Secret files: prompt by default, hard-block by policy

Access to secret-looking paths (`.env*`, `*.pem`/`*.key`/`*.p12`,
`id_rsa*`/`id_ed25519*`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`,
`~/.docker`, `~/.config/gcloud`) through the agent's read/edit/write tools
triggers a **confirmation prompt**; allowing grants access for that file for
the current session only (memory-only, resets on exit, not readable by the
agent). Sessions without a UI (print/RPC) fail closed.

Orgs can turn the prompt into an unconditional hard-block:

- fleet-wide: `"secretGuardMode": "block"` in the package's `org-config.json`
- per repo: `"secretGuard": "block"` in `.pi/policy.json` (overrides org
  config; `"prompt"` also works to re-enable prompting in a specific repo)

Pion loads the websearch package (`pi-native-search`) per-repo when you run
`/mode open`, from its own bundled copy. Because `pion` runs in an isolated
config dir (`~/.pion/agent`), a `pi-native-search` installed in your personal
`~/.pi/agent` is invisible to `pion` and cannot leak websearch into restricted
mode. Keep `~/.pion/agent/settings.json` free of a global `pi-native-search`
entry (the installer never adds one) and the "not loaded" invariant holds.

Note: `/mode open` requires the repo to be **trusted**. Pi prompts to trust a
project on first entry into its directory; an untrusted repo will not load the
per-repo websearch package (the `.pi/settings.json` entry is written but the
package does not activate until trust is granted).

## Offline documentation lookup

Pion bundles a **local, offline** docs tool (`context`) so the agent looks up
real library APIs instead of guessing. Doc packages are portable SQLite files;
a query is a local read the agent runs through bash inside the sandbox — **no
network**, so it works in restricted mode. A bundled skill tells the agent to
consult it before using an unfamiliar API, so once packages are present the
agent uses them on its own.

`install.sh` installs the `context` CLI (the `pion` launcher does not).
Out of the box **no doc packages are installed** — `context list` is empty
until you add some.

Everyday use, offline / restricted-mode friendly:

    context list                                    # what's installed
    context query 'npm/react@latest' 'useEffect cleanup'

**Adding** packages needs the internet and its registry domain is not
allowlisted in restricted mode (and won't auto-prompt — see the note under
Modes). So do one of:

- run `context install npm/<lib> <version>` in **plain `pi`** (or any normal
  shell), then use it offline in `pion`; or
- allowlist context's registry domain for the project in
  `~/.pion/agent/sandbox.json` (or `.pi/sandbox.json`) `allowedDomains`; or
- **commit the built `.db` files to your repo** — they're portable, so
  teammates get the docs with zero indexing.

## Memory

Pion bundles **pi-mem** for persistent, local memory — **loaded in open mode
only**. It watches what the agent does, compresses those observations into
searchable notes, and reinjects relevant context into later sessions (tools
`save_memory`, `search`, `timeline`, `get_observations`). Everything is stored
as plain local files in **`~/.pi-mem/`** — nothing leaves the machine. Its
background observer/compression makes extra calls to your org LLM endpoint
(allowlisted — no external egress), so it adds some token cost per session.

Why open-mode only: pi-mem keys its storage off your home directory rather
than Pion's config dir, so its memory is **shared with plain `pi`** (if you run
pi-mem there) and escapes Pion's `~/.pion` isolation — and it passively records
what happens in a session. Restricted mode is for sensitive repos, so those
sessions leave no memory trace; `/mode open` loads pi-mem together with
websearch (the confirmation dialog says so), and `/mode restricted` unloads
both.

## What the sandbox does and does not protect against

It **does** mitigate: agent mistakes (deleting/reading the wrong files),
casual data exfiltration (network allowlist), secret exposure (`.env`, keys,
`~/.ssh` are gated by Pion's guard on the read/edit/write tools — a session
prompt by default, an unconditional block when policy says so).

It does **not** defend against: kernel exploits (process-level isolation, not
a VM), a malicious extension (extensions run unsandboxed in the pi host
process — that's why every bundled package is pinned and reviewed), or you
granting broad allowances at prompts. Fetched web content in open mode is
untrusted input; bash gating stays on for that reason.

### Known gaps and limitations

**macOS Seatbelt `.env` bash reads:** On macOS, bash-level reads of `.env`
and files under the project directory succeed due to a Seatbelt
`allowWithinDeny` precedence limitation. The agent's read/edit/write **tools**
are still gated on secrets by Pion's guard (`extensions/guard.ts`),
but a shell command the agent runs (e.g. `cat .env`) is not blocked at the OS
layer on macOS. Linux/bubblewrap may enforce this more tightly — validation
on WSL2 is still open. **Treat local `.env` secrets as visible to bash in the
current macOS build.**

**Symlink gap:** The secret guard matches paths lexically and does not follow
symlinks. A symlink pointing at a secret file can be read via the symlink path
by the read tool. OS-level `denyWrite` still protects the write side.

**Policy revert needs a restart to unload websearch:** If a repo's
`.pi/policy.json` forbids open mode but open state was already persisted
(policy added later, or the file was hand-edited), Pion reverts the persisted
state and warns on the next start — but websearch tools loaded before the
revert ran remain available for that one session (pi cannot unload an
extension mid-session from a startup handler). Bash network egress stays
sandbox-gated throughout. Restart pi to fully clear; the next start is clean.

## Uninstall

    sh uninstall.sh            # removes the `pion` launcher only (keeps your config)
    sh uninstall.sh --purge    # also deletes ~/.pion (key, sessions) and ~/.pi-mem

Uninstall never touches your `~/.pi` (plain pi) and never removes `pi` or
`context` — those are shared, general-purpose tools. To remove them too, once
you're sure nothing else uses them:
`npm rm -g @earendil-works/pi-coding-agent @neuledge/context`. The Pion checkout
folder itself you delete by hand.

## Built on

Pion is a thin org layer over these projects — everything security-relevant is
pinned and reviewed. Follow the links to their upstream docs and source:

| Component                                                                                                        | Version | What it does in Pion                                                                                                   | License    |
| ---------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- | ---------- |
| [pi (`@earendil-works/pi-coding-agent`)](https://github.com/earendil-works/pi) · [pi.dev](https://pi.dev)        | 0.80.3  | The base coding agent (read/write/edit/bash + extensions). Pion is a Pi package.                                       | MIT        |
| [pi-sandbox](https://github.com/carderne/pi-sandbox)                                                             | 0.4.3   | OS-level bash sandbox + read/write/edit path policy with permission prompts.                                           | MIT        |
| [`@carderne/sandbox-runtime`](https://github.com/anthropic-experimental/sandbox-runtime)                         | 0.0.49  | The sandbox engine pi-sandbox wraps (sandbox-exec on macOS, bubblewrap on Linux). Fork of Anthropic's sandbox-runtime. | Apache-2.0 |
| [pi-native-search](https://github.com/smalibary/pi-native-search)                                                | 0.1.0   | Web search/fetch (`web_search`, `web_fetch`) via DuckDuckGo — loaded in open mode only.                                | MIT        |
| [Context (`@neuledge/context`)](https://github.com/neuledge/context) · [registry](https://neuledge.com/context/) | 1.2.0   | Offline, local documentation lookup (portable SQLite `.db` packages).                                                  | Apache-2.0 |
| [pi-mem](https://github.com/georgebashi/pi-mem)                                                                  | 0.1.0   | Persistent local memory across sessions (plain files under `~/.pi-mem`).                                               | MIT        |

Pion's own code (the `pion` launcher, org provider, `/mode` toggle, secret
guard, sandbox profiles, skill, and prompt templates) lives in this repo.
