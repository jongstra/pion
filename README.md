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

    git clone <this-repo> pion && cd pion
    sh install.sh

The bootstrap installs pi + context if missing (from `$PION_REGISTRY` when
set), installs Pion's pinned dependencies, links `pion` into `~/.local/bin`
(override with `$PION_BIN_DIR`), and writes the restricted sandbox profile into
Pion's own config dir (`~/.pion/agent`, override with `$PION_AGENT_DIR`). It
does not touch `~/.pi` at all.

Then configure your endpoint + key (see below) and run `pion`.

Notes:
- Requires Node >= 22.
- The checkout is used in place — keep it, including its `node_modules/`
  (that's where the bundled `pi-native-search` loads from in open mode).
  Edits to the checkout take effect on the next `pion` launch.
- `pion` resolves its package dir through its own symlink; set `$PION_DIR`
  to point it elsewhere, and `$PION_AGENT_DIR` to relocate its config home.
- `pion` sessions, trust decisions, and sandbox profile live under
  `~/.pion/agent`, separate from your `~/.pi` history.
- Verify on your machine any time: `npm test && npm run adversarial`.

## Configuring your Pion install

Everything `pion` reads lives in **`~/.pion/agent/`** — its own config home,
separate from your personal `~/.pi/agent`. `install.sh` scaffolds editable
templates there; nothing is shared with plain `pi`. These are standard pi
files (no Pion-invented formats):

| File | What it's for |
|---|---|
| `auth.json` | **Your API key** — pi's native credential store |
| `settings.json` | pi settings: default model, theme, keybindings, and the endpoint URL override (`pion` block) |
| `models.json` | Optional: hand-defined models (usually left empty — Pion auto-discovers from the endpoint) |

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
`~/.pion/agent/settings.json`:

```json
{
  "defaultModel": "pion-org/your-model-id",
  "pion": { "llmBaseUrl": "http://localhost:1234/v1" }
}
```

You almost never need `models.json` — leave the scaffolded `{ "providers": {} }`
as-is unless you're hand-defining models.

## Modes

The mode toggles exactly one thing — **web search** — and, with it, whether the
search engine's domain is reachable:

| | restricted (default) | open |
|---|---|---|
| Web search & fetch tools | not available | `web_search` + `web_fetch` (DuckDuckGo) |
| What the agent can reach over the network | org LLM endpoint + internal package mirrors only | the same, **plus** `duckduckgo.com` |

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

## Requesting exceptions

Open-mode policy and additional allowed domains are decided by the security
team; file a ticket at TICKETS.PLACEHOLDER.internal.
