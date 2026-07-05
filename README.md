# Pion

Org-internal distribution of the [Pi](https://pi.dev) coding agent:
sandboxed, restricted-by-default, preconfigured for the org LLM endpoint.

## Install

Install from a checkout of this repo:

    git clone <this-repo> pion && cd pion
    npm install                                  # fetches pinned bundled deps
    npm test && npm run adversarial              # verify on your machine
    pi install /absolute/path/to/pion            # registers the package with pi

`pi install` adds the package to your global pi settings, so every subsequent
`pi` launch — in any directory — loads Pion (provider, sandbox, modes, guard,
skills, prompts). To trial-load for a single session instead:

    pi -e /absolute/path/to/pion

Then set your org-issued key and start:

    export PION_LLM_API_KEY=...   # from the org portal
    pi

Local dev override (e.g. LM Studio): `export PION_LLM_BASE_URL=http://localhost:1234/v1`

Notes:
- Requires Node >= 22 and pi (`npm i -g @earendil-works/pi-coding-agent@0.80.3`).
- `pi install` from a local path uses the checkout in place — keep it around,
  and keep `node_modules/` in it (that's where the bundled `pi-native-search`
  is loaded from in open mode). Edits to the checkout take effect on the next
  pi launch.
- Write the global restricted sandbox profile once, if you don't have one:

      node --input-type=module -e "
        import { baseProfile, loadOrgConfig } from '/absolute/path/to/pion/lib/profiles.mjs';
        import { writeJson } from '/absolute/path/to/pion/lib/settings.mjs';
        writeJson(process.env.HOME + '/.pi/agent/sandbox.json', baseProfile('restricted', loadOrgConfig()));
      "

(Planned, not set up yet: an org bootstrap one-liner serving `install.sh` from
an internal host, which automates all of the above plus registry pinning.)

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

### Websearch must not be installed globally

Pion loads the websearch package (`pi-native-search`) per-repo when you run
`/mode open`. If `pi-native-search` appears in the `packages` array of the
**global** `~/.pi/agent/settings.json`, it loads in every repo and defeats
restricted mode entirely — the "not loaded" invariant is broken. The bootstrap
installer warns about this, but users and admins must keep websearch out of
global settings.

Also: `/mode open` requires the repo to be **trusted**. Pi prompts to trust a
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
`~/.ssh` are hard-blocked by Pion's guard on the read/edit/write tools).

It does **not** defend against: kernel exploits (process-level isolation, not
a VM), a malicious extension (extensions run unsandboxed in the pi host
process — that's why every bundled package is pinned and reviewed), or you
granting broad allowances at prompts. Fetched web content in open mode is
untrusted input; bash gating stays on for that reason.

### Known gaps and limitations

**macOS Seatbelt `.env` bash reads:** On macOS, bash-level reads of `.env`
and files under the project directory succeed due to a Seatbelt
`allowWithinDeny` precedence limitation. The agent's read/edit/write **tools**
are still hard-blocked from secrets by Pion's guard (`extensions/guard.ts`),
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
