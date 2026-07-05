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
pi login, custom models, or global skills — it uses the org provider
(configured by env) and Pion's bundled skills. That isolation is the point.

## Install

    git clone <this-repo> pion && cd pion
    sh install.sh

The bootstrap installs pi + context if missing (from `$PION_REGISTRY` when
set), installs Pion's pinned dependencies, links `pion` into `~/.local/bin`
(override with `$PION_BIN_DIR`), and writes the restricted sandbox profile into
Pion's own config dir (`~/.pion/agent`, override with `$PION_AGENT_DIR`). It
does not touch `~/.pi` at all.

Then:

    export PION_LLM_API_KEY=...   # from the org portal
    pion

Local dev override (e.g. LM Studio): `export PION_LLM_BASE_URL=http://localhost:1234/v1`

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

## Modes

| | restricted (default) | open |
|---|---|---|
| bash network | org LLM + internal mirrors only | + duckduckgo.com |
| websearch tools | **not loaded** | loaded (DuckDuckGo) |
| docs lookup (context) | works (offline) | works |
| bash/file gating | active | **still active** |

`/mode open` (asks confirmation) — persists **for the current repo** until
`/mode restricted`. A repo can forbid open mode entirely with
`.pi/policy.json`: `{"allowOpenMode": false}`.

One-off network needs in restricted mode (e.g. `context install`) don't need a
mode switch: the sandbox prompts for a per-domain allowance.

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

## Offline docs

    context list
    context query 'npm/react@19.1.0' 'useEffect cleanup'
    context install npm/<lib> <version>   # triggers a sandbox domain prompt

`.db` doc packages are portable — commit them to your repo to share.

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
