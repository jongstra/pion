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
pi login, custom models, or global skills — it uses the org provider (configured
in `~/.pion/agent/`, see below) and Pion's bundled skills. That isolation is the
point.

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

- Requires Node >= 22 and **ripgrep**; on Linux also **bubblewrap** and
  **socat** (`sudo apt install bubblewrap socat ripgrep`). These power the
  sandbox — the installer warns if they're missing, and `pion` refuses to
  start without them rather than run unsandboxed.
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

Everything `pion` reads lives in **`~/.pion/agent/`** — its own config home,
separate from your personal `~/.pi/agent`. `install.sh` scaffolds editable
templates there; nothing is shared with plain `pi`. These are standard pi
files (no Pion-invented formats):

| File            | What it's for                                                                                |
| --------------- | -------------------------------------------------------------------------------------------- |
| `auth.json`     | **Your API key** — pi's native credential store                                              |
| `settings.json` | pi settings: default model, theme, keybindings, and the endpoint URL override (`pion` block) |
| `models.json`   | Optional: hand-defined models (usually left empty — Pion auto-discovers from the endpoint)   |

### API key → `auth.json`

The key is a credential, so it lives in pi's credential store. Put it under the
`pion-org` provider id in **`~/.pion/agent/auth.json`**:

```json
{
  "pion-org": { "type": "api_key", "key": "sk-your-key-here" }
}
```

The same key is used for model discovery at startup and for live requests — one
place. Omit it entirely if your endpoint needs no key (e.g. a local model
server). For a quick/dev run you can instead export `PION_LLM_API_KEY=...`,
which takes precedence.

**Keeping the key out of a plaintext file:** the `key` value may be a
**`!command`** instead of a literal — pi runs it and uses the output. Example:
`"key": "!security find-generic-password -s pion -w"` (macOS Keychain) or any
secret-manager CLI. The agent itself can never read `auth.json` — the secret
guard blocks that path.

### Endpoint URL → org default or `settings.json`

Normally the org ships the real endpoint baked into the package
(`org-config.json`), so you set nothing. To point at a different endpoint
(e.g. a local model server), add a `pion` block to
**`~/.pion/agent/settings.json`**:

```json
{
  "pion": { "llmBaseUrl": "http://localhost:1234/v1" }
}
```

Resolution order (first non-empty wins): `PION_LLM_BASE_URL` env var →
`settings.json` `pion.llmBaseUrl` → the package's `org-config.json` default.

### Model selection

`pion` auto-discovers whatever models your endpoint serves (the `pion-org`
provider); list them with `pion --list-models`. Pick a default in the same
`~/.pion/agent/settings.json` — note that **both** keys are required and
`defaultModel` is the bare model id (no `pion-org/` prefix):

```json
{
  "defaultProvider": "pion-org",
  "defaultModel": "your-model-id",
  "pion": { "llmBaseUrl": "http://localhost:1234/v1" }
}
```

The scaffolded file defaults to `qwen3.6-27b` on a local LM Studio server, so
a fresh local install talks to your local model out of the box. If the default
model isn't available, pi falls back to the first model with a usable key —
which in Pion's isolated config is always a `pion-org` model.

You almost never need `models.json` — leave the scaffolded `{ "providers": {} }`
as-is unless you're hand-defining models.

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
