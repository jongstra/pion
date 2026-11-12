# Pion reference

Everything beyond getting started: configuration, modes in depth, offline docs,
skills, the security model, and developing Pion. New here? Start with the
[README](../README.md).

**Contents:** [Platform notes](#platform-notes) · [Install details](#install-details) ·
[Updating](#updating) · [Diagnostics](#diagnostics-and-release-checks) ·
[Configuration](#configuring-your-pion-install) · [Modes](#modes) ·
[Offline docs](#offline-documentation-lookup) · [Skills](#adding-skills) ·
[Threat model](#what-the-sandbox-does-and-does-not-protect-against) ·
[Uninstall](#uninstall) · [Developing](#developing-pion) · [Built on](#built-on)

## Platform notes

### Why the prerequisites are mandatory

Pion needs **Node ≥ 22.19** (with **npm** — `install.sh` uses `npm ci`) and a few
binaries. The sandbox ones are **mandatory**: **ripgrep** everywhere, plus
**bubblewrap** and **socat** on Linux/WSL (macOS uses its built-in
`sandbox-exec`, so it needs neither). `pion` refuses to start if any are
missing — it won't run unsandboxed. Pion uses ripgrep for file search too.
**fd** is optional: pi uses it for file-path lookups and, when it is missing,
downloads a copy from GitHub on first use. Installing it from your package
manager avoids that download. The Node floor is pi's, not Pion's, so it can't
be lowered.

### RHEL UBI containers

RHEL UBI note: UBI's repositories may not include bubblewrap. Prefer an
organization-approved repository or mirror that provides it for your image.
For a **UBI 10 development container** where CentOS Stream packages are
appropriate, the following adds a repository restricted to bubblewrap, with
package signature verification enabled. Run the package setup as root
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

When DNF asks to import the key, verify its fingerprint against the
[CentOS official signing-key page](https://www.centos.org/keys/):
`99DB70FAE1D7CE227FB6488205B555B38483C65D`. The extra repository is disabled
for ordinary DNF operations and only supplies bubblewrap when explicitly
enabled. For another UBI major version, use a matching approved repository;
CentOS packages are additional software, outside the UBI package set.

### Linux / WSL user namespaces

WSL / Linux: run Pion as an **ordinary user**, with **unprivileged user namespaces**
enabled. The pinned seccomp helper cannot map UID 0 after Bubblewrap drops
capabilities, so running as root can fail with `write /proc/self/uid_map`.
`unshare -Ur true` checks basic namespace support; `npm run test:release`
verifies the complete sandbox. `bwrap --help` alone proves neither. WSL2 kernels
allow it by default; it's usually restricted only on locked-down machines — e.g.
`kernel.apparmor_restrict_unprivileged_userns=1` on Ubuntu 24.04, or the older
`kernel.unprivileged_userns_clone=0` (that sysctl is gone on current kernels).
If namespaces are blocked, use a host that supports the sandbox or ask IT to
allow Bubblewrap under the host's security policy.

## Install details

The bootstrap **copies the Pion runtime to `~/.pion/dist`** (override with
`$PION_DIST_DIR`) with **its own pinned pi and context vendored inside**
(fetched from `$PION_REGISTRY` when set), links `pion` and `pion-context`
into `~/.local/bin` (override with `$PION_BIN_DIR`), and writes the
closed sandbox profile into Pion's own config dir (`~/.pion/agent`,
override with `$PION_AGENT_DIR`). It does not touch `~/.pi` at all — and it
neither uses nor modifies any `pi`/`context` you have via npm or brew: pion
always runs its own pinned copies (inside pion sessions they shadow PATH, so
the tested configuration is enforced, not advised).

Then configure your endpoint + key (see below) and run `pion`.

In a terminal, the installer offers any missing collections from the default
offline documentation bundle after the runtime is installed. It lists what will
be downloaded and asks `Install these docs now? [y/N]`; Enter skips. No prompt
appears when the bundle is already installed, input or output is redirected,
or `CI` is set. Scripts skip docs unless explicitly requested.

Skipping prints a copyable command to add the default bundle later using the
installed runtime. With the default installation path, it is:

    node "$HOME/.pion/dist/bin/install-docs.mjs" default

This installs missing doc collections without rebuilding Pion. Individual
collections can also be added inside Pion with `/context install python`.

To choose without prompting, use the same catalog names as `/context`:

    sh install.sh --docs python,node    # selected collections (aliases work)
    sh install.sh --docs default        # the existing seven-collection bundle
    sh install.sh --docs none           # runtime only, no prompt
    sh install.sh --help

Invalid names are reported before the installed runtime is changed. Runtime
validation finishes before optional docs downloads start; a failed collection
prints a retry command and leaves the completed runtime installation usable.

Notes:

- Needs the prerequisites above; `install.sh` re-checks them and prints the
  exact install command if any are missing.
- `pion` runs from the installed copy at `~/.pion/dist`, **not** from the
  checkout — after installing you can move or delete the checkout. The flip
  side: edits to the checkout (or a `git pull`) do nothing until you re-run
  `sh install.sh` (see [Updating](#updating)).
- `pion` sessions, project modes and grants, and the sandbox profile live under
  `~/.pion/agent`, separate from your `~/.pi` history. The launcher keeps
  that dir `chmod 700` and denies the agent all access to it — session
  transcripts contain everything the model saw.
- `~/.pion/dist/BUILD_INFO` records the installed Pion version/commit
  (`pion --version` reports versions and this build stamp).
- Hacking on Pion itself, or want to verify it on your machine? See
  [Developing](#developing-pion).

## Diagnostics and release checks

`pion doctor` gives a readable summary of versions, configuration paths,
dependencies and permissions without contacting endpoints. `/doctor` inside
a session also shows the active model, loaded tools, session exceptions and
startup discovery results. It distinguishes unreachable endpoints, rejected
credentials, invalid responses and empty model lists, with a suggested next
step. Discovery results are from startup; restart Pion after repairing an
endpoint or its credentials. Use `pion doctor --json` or `/doctor --json` for
the full diagnostic report and rule lists.

Pion runs a harmless command through its actual OS sandbox before showing
**sandbox on**. The check uses the same runner as agent tools and has a
10-second timeout. Dependency availability alone does not prove the sandbox
can run: `pion doctor` cannot verify a different process or running session.
If startup fails, tools and model requests stay blocked; `/doctor` shows the
failure and `/sandbox-enable` retries after you repair the environment.

Failed sandbox initialization or reinitialization blocks tools and model
requests. Pion omits `--no-sandbox`, `/sandbox-disable` and the disable hotkey.
Its mandatory preload validates required extensions and enforces authorization
in the request runtime, rather than using hooks whose errors Pi can swallow.

Restricted mode exposes DuckDuckGo search with checked destinations and
redirects. `web_fetch` requires open mode; explicit domain denies still apply.

**Local and private addresses.** The `*` of open mode covers the public
internet only. This machine (`localhost`, `127.0.0.1`), private networks
(`10.x`, `172.16–31.x`, `192.168.x`) and their IPv6 equivalents need a rule
that names the host; link-local and cloud-metadata addresses (`169.254.x`)
cannot be allowed at all. The rule is the same for both routes:

| Route | Not allowed by name | Allowed by name |
|-------|---------------------|-----------------|
| `web_search`, `web_fetch` (host process) | Pion asks, with the usual session / project / all-projects choice | reachable |
| Shell, a private-network *name* (`wiki.corp.example`) | Pion asks before the command runs | reachable through the proxy |
| Shell, `localhost` or a loopback address | macOS: Pion asks for local ports (below); refused in `closed` mode. Linux: the command runs, and reaches only servers it started itself | a host rule does not help: these connections go direct, not through the proxy |
| Shell, a literal private address (`10.0.0.5`) | refused, no prompt | reachable only through the proxy (`curl --noproxy ''`) |

**Local ports (macOS).** The `localhost` row can be opened with one grant: when a
command names `localhost` or a loopback address, Pion asks "Allow local
ports?", for this session or this project. You can also ask yourself:

    /sandbox-allow local
    /sandbox-revoke session local
    /sandbox-revoke project local

It is all or nothing. Commands may then listen on and connect to every port
on the machine: a dev server the agent starts, but also any model server,
database or dev tool already running. If one of those is a proxy or tunnel,
traffic can leave the machine through it, in `restricted` mode too. The grant
is off by default, suspended in `closed` mode, saved outside the repository
and shown by `/sandbox`. On Linux it does not exist: the sandbox has its own
loopback, so a server started inside a command is reachable within that
command, and services on the host are not. Pion therefore neither asks about
nor refuses a command that names `localhost` there.

The sandbox proxy is never handed `*`. It puts every host that no named rule
covers to Pion, which admits public hosts and refuses the rest with the
`/sandbox-allow domain <host>` command in the reason. A grant is by host name
and applies to every port and to both routes.

Limits: for a name, Pion checks the addresses it resolves to before the
request and does not pin them, so a host that answers with a public address
first and a private one a moment later is not caught on private ranges.
Loopback, link-local and metadata answers are pinned and refused by the
sandbox runtime for shell traffic; web tools have no such second check.

Web requests time out and responses are bounded. Model requests and discovery
reject redirects entirely, so an approved endpoint cannot forward a prompt to
another destination.

Run `npm run test:release` on **both macOS and Linux** before release. It runs
types, tests and the real OS suite; unavailable OS isolation is a failure.
GitLab CI runs this gate on Linux with Node 22.19 and 24, then checks the
production dependency layout. CI installs OS packages as root, then runs npm
and the release checks as the image's ordinary `node` user. macOS verification
runs locally. The Linux job requires a runner that permits Bubblewrap user
namespaces; it fails rather than skipping sandbox checks when isolation is
unavailable. The registered-tool acceptance suite also tests project shells,
inherited credentials and recursive searches.
A loopback-only launcher test verifies an authorized model response without
using an external LLM or real credentials.
`npm run test:security` runs fake-data regressions for paths, redirects,
sandbox faults, model fallback and credentials. These are not OS validation.

The active runtime and docs store are agent-write-protected. Develop Pion
using the installed runtime against a separate source checkout; running a
checkout as its own runtime intentionally prevents self-modification.

## Updating

    cd pion && git pull && sh install.sh

Both steps are required: pulling updates the checkout, and `install.sh`
rebuilds the installed runtime at `~/.pion/dist` from it — a pull alone
changes nothing about what runs. (Deleted your checkout? Just `git clone`
again and run `sh install.sh` — your config and sessions live in
`~/.pion/agent` and are untouched.)

Everything `install.sh` does is idempotent: it rebuilds `~/.pion/dist` with
the pinned dependencies (pi and context are vendored inside, so version
drift is impossible by construction), re-links the launchers, and seeds any
config or doc packages you don't have yet (never overwriting ones you've
edited). The launcher self-heals the rest on every start: sandbox profiles —
the global one and each repo's — are reconciled with the current org
defaults while preserving grants you made. (Because grants are preserved,
merely *deleting* a domain from the org config cannot revoke it on existing
installs — the merge can't tell an org leftover from a user grant. To
retract a domain fleet-wide, list it under `retractedDomains` in
`org-config.json`.)

One thing deliberately does **not** auto-propagate: your edited config files
(`models.json`, `auth.json`, `settings.json`). If a new Pion version changes
the scaffolds, diff yours against [`templates/agent/`](../templates/agent/) and
merge by hand. `AGENTS.md` is the exception: `install.sh` replaces it with the
new default when it is an unchanged older Pion default, and leaves it alone
(with a note) when you edited it.

## Configuring your Pion install

The mental model is small: **you define one or more endpoints in `models.json`;
Pion discovers each endpoint's models for you; `auth.json` holds each
endpoint's key; `settings.json` picks the default and (optionally) curates the
list; `AGENTS.md` holds instructions the agent reads.** Four files, one job
each, all in **`~/.pion/agent/`** — Pion's own config home, separate from
your personal `~/.pi/agent`.

`install.sh` copies them from [`templates/agent/`](../templates/agent/) in this
repo (review them there) with working local-LM-Studio values, and never
overwrites files you've edited:

| File | Holds | Scaffolded default |
|---|---|---|
| `models.json` | endpoint URLs (one provider per URL) | `lmstudio` → `localhost:1234` |
| `auth.json` | one API key per provider id | both `"unused"` |
| `settings.json` | default model + model allowlist | `lmstudio` / `sharp-spark-x2.6-4b`, sessions limited to your endpoints |
| `AGENTS.md` | global agent instructions, injected into **every** session's context | what is blocked and how to hand blocked actions to the user, closed-mode hint, context-docs reminder (kept short on purpose — it costs context tokens every session) |

A repo's own `AGENTS.md`/`CLAUDE.md` still loads *in addition* to the global
one — keep repo files for repo-specific knowledge, the global file for
machine/org posture.

The `pion` launcher re-seeds any of these that are missing (never overwriting
existing files), so even a dev checkout run via `$PION_DIR` works when
`install.sh` was skipped.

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

The scaffold ships `lmstudio` only (your local server), so a fresh local
install just works. Adding an organization endpoint takes three edits: a
provider line with its `baseUrl` here (as `your_org` above), its key in
`auth.json`, and its `provider/**` pattern in `enabledModels` in
`settings.json` (otherwise its models stay out of scope).
Add, rename, or delete providers freely; `pion --list-models` shows what each
one served.

**Only configure local or org-internal endpoints here.** Everything the agent
works with — your prompts, file contents, diffs — is sent to whatever endpoint
serves the model, and pi's LLM calls are host-process requests that the bash
sandbox's network allowlist does not cover. Pointing Pion at a public provider
routes org code outside and defeats its purpose; use plain `pi` for that.

Discovery also picks up each model's **context window** when the server
reports one: LM Studio's native API (`/api/v0/models`, queried automatically
alongside `/v1/models`) and servers that attach `context_length`,
`context_window`, or `max_model_len` to their `/models` entries (vLLM,
mlx-serve, OpenRouter, Together, Mistral, Groq). Models that report nothing get a
conservative 8k default. Max *output* tokens is not advertised by any of
these APIs, so it defaults to 8192, capped at one quarter of the context window. Both knobs can be pinned per provider —
an explicit value beats discovery:

```jsonc
"your_org": { "baseUrl": "https://…/v1", "contextWindow": 200000, "maxTokens": 16384 }
```

Prefer omitting `contextWindow` when the server reports its live limit. Pion
re-discovers it on every startup, so changing an mlx-serve `--ctx-size` (or an
equivalent server setting) takes effect after restarting Pion without another
config edit. Pin it only when an endpoint omits or misreports that metadata.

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
secret-manager CLI. The agent can never read `auth.json`: the secret guard
blocks the file tools, and the OS sandbox denies bash reads of the whole
`~/.pion/agent` dir (reads are otherwise default-allow — see Known gaps).
The launcher also keeps the dir `chmod 700` and the file `chmod 600`, so
other local users can't read them either. (When no stored key is configured, discovery accepts `<PROVIDER>_API_KEY`, e.g. `YOUR_ORG_API_KEY`. Stored keys take precedence, matching inference.)

### Default model and curation (`settings.json`)

```json
{
  "defaultProvider": "lmstudio",
  "defaultModel": "sharp-spark-x2.6-4b",
  "enabledModels": ["lmstudio/**"],
  "httpIdleTimeoutMs": 3600000,
  "retry": {
    "enabled": true,
    "maxRetries": 0,
    "provider": { "timeoutMs": 3600000, "maxRetries": 0 }
  }
}
```

- `defaultProvider` + `defaultModel` — the startup model. Both are required
  (pi ignores one without the other), and `defaultModel` is the **bare model
  id** (no `lmstudio/` prefix) as shown by `pion --list-models`. For a local
  LM Studio endpoint this is the model's **API Model Identifier** (the string
  LM Studio shows in its server/Developer panel, and what `lms ps` prints) —
  the scaffold ships `sharp-spark-x2.6-4b`. The model must be **loaded in LM Studio (or
  JIT-loadable) with the server running** for it to be available; if it isn't,
  Pion selects another approved model, or reports no model available. Change this line to use a
  different local model.
- `enabledModels` — a glob allowlist gating which models sessions may use
  (it feeds both the `/model` picker and the session's model scope). Patterns
  match case-insensitively against both `provider/id` and the bare id. Use the
  **globstar** `provider/**`, not `provider/*`: pi matches with minimatch,
  whose `*` does not cross a `/`, so `lmstudio/*` silently excludes namespaced
  ids like `lmstudio/google/gemma-4-12b` (common for LM Studio's HF-style
  repos). An excluded model can't be your default — pi drops it from scope and
  starts on the first in-scope model instead, with no warning. The launcher
  auto-migrates any lingering single-star entries to globstars on start.

  The scaffold ships only `["lmstudio/**"]`; when you wire up an org endpoint
  in `models.json`, add its `provider/**` pattern here too, or its models stay
  out of scope. Pi's picker scope alone is not an authorization boundary.
  Pion's mandatory runtime independently filters available models and checks
  the provider, exact endpoint base URL, and **global** `enabledModels` on
  every request, including restored sessions and authentication URL overrides.
  Stray public-provider keys cannot enable fallback. Authorization is captured
  at startup: restart after changing endpoints or model patterns. Project
  settings and live picker changes cannot broaden that startup policy.
- `httpIdleTimeoutMs` and `retry.provider.timeoutMs` — the scaffold allows up
  to one hour for both an idle HTTP stream and the complete provider request.
  This accommodates long local-model prefill without Pi aborting a healthy
  request. Both retry counts are zero so an expensive prompt is never submitted
  again automatically after a timeout or transient failure; retry it manually
  after checking the local server.

## Modes

There are **three** modes, a ladder of network reach. Each repo remembers its
own; the default is `closed`.

|                                           | closed (default)                    | restricted                                                                 | open                                          |
| ----------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------- |
| Web search & fetch tools                  | not available                       | `web_search` (DuckDuckGo; policy checked)                                 | `web_search` + `web_fetch` (DuckDuckGo)       |
| What the agent can reach over the network | org endpoints only (LLM + any registries the org added) | the same **plus** a curated dev/data set: GitHub + GitLab, PyPI (+ pythonhosted, pytorch), Hugging Face, Google Drive | **everything** (`*`) — any host |

The curated set lives in `org-config.json` (`openModeExtraDomains`) — edit it
to fit your org; add on request. It covers the common cases (clone a public
repo, `pip`/`uv` install, pull a dataset from Drive or Hugging Face) without
per-command prompts. **`open` adds `*`, so the agent can reach any host** —
maximal convenience, maximal exfiltration exposure.

The guards are identical in all three modes and always on: the bash +
filesystem sandbox, the secret-file guard, and offline docs (`context`). Modes
change only *where the agent can reach on the network*, never the guards — a
fetched page is untrusted input, so bash stays sandboxed. The network
allowlist is the one thing bounding exfiltration, which is why `restricted`
keeps it to accountable, auditable services and `closed` stays the default for
sensitive work; `open`'s `*` gives that up deliberately. **`restricted` is
not leak-proof either:** anyone can upload to GitHub, GitLab, Hugging Face or
Google Drive with their own account or token, so a misled agent could send
project files there. Only `closed` confines the agent to organization hosts. A few honest limits
once you're reaching out: `git push` needs an HTTPS token via env/helper (SSH
keys and `~/.git-credentials` are denyRead); `apt`-style system installs won't
work (they need root and write outside the sandbox); and in `restricted`, a
tool that discovers a blocked domain internally can fail without a prompt.
Use `/sandbox-allow domain <host>` in restricted mode, then retry.

- **`/mode`** shows the current mode; **`/mode closed|restricted|open`**
  switches. Widening access asks for confirmation (`open`'s is a stronger
  warning). Narrowing access, including `open` → `restricted`, switches
  without asking.
- A repo can forbid the unbounded `open` mode with `.pi/policy.json`:
  `{"allowOpenMode": false}` (it falls back to `restricted`).
- Switching restarts pi under the hood: a running pi cannot load or unload
  launcher-passed extensions, so `pion` writes a restart marker in its own config folder (carrying the
  live session's id), pi shuts down, and the launcher relaunches with the new
  extension set and resumes **exactly that session** — a couple of seconds,
  same conversation. (If the session had no messages yet, you get a fresh one
  with your current `settings.json` defaults.)

In restricted mode, one-off access to a specific URL can be granted: when the agent
runs a command that literally names a URL (e.g. `curl https://host/…`), the
sandbox asks whether to allow that domain. (Tools that reach a domain
*internally*, like a package install against a non-allowlisted registry, don't
name a URL in the command, so they're blocked with no prompt — allowlist the
domain with `/sandbox-allow domain <host>` and retry.)
Closed mode suspends all domain exceptions, including saved ones, and does not
offer domain grants. Switch to restricted mode to use them. Configured model
endpoints retain their separate model-authorization rules. Explicit network
denials win in every mode.

Permission messages identify the blocked target and whether an exception is
possible. The dialog offers **session** access until Pion exits or restarts,
**project** access saved for future sessions in this repo, or **all projects**
access saved globally. Persistent choices require a second confirmation showing
the rule, scope and removal command; they last until revoked. Cancellation or
timeout adds no exception. In a noninteractive run, Pion blocks the request
and explains how to review it interactively. Explicit policy denials cannot
be overridden by a permission grant.

### Adding allowed domains by hand

To make a domain reachable **permanently**, edit the `network.allowedDomains`
array in `~/.pion/agent/sandbox.json` (Pion's global profile):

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

The launcher **reconciles** this file on every start: it re-adds the org base
entries and repairs the deny lists, but **preserves any domains you added** —
so your host survives updates and mode switches. The interactive "Allow for
all projects" button writes to this same file and is equally durable.

A malformed edit preserves organization defaults but can lose custom rules.
A value of
the wrong shape (`"allowedDomains": "example.com"` instead of a list) is simply
dropped, and the launcher carries on with the mode's own domains. A file that
does not parse at all (a stray trailing comma) cannot be repaired, so it is
rebuilt from the base profile and **everything you added is lost** — the
launcher prints a notice saying so. Organization defaults still apply, but
custom grants and denials may be lost. Neither case stops Pion from starting.
Saved domain exceptions apply in **restricted/open** and are suspended in
**closed** without being deleted. For a host that must be reachable while
closed, add it to the organization `restrictedDomains` list. For a project-only
exception, choose "Allow for this project" or edit the project's
`sandbox.json` under `~/.pion/agent/projects/` (`/sandbox` and the permission
dialog show the exact folder).
Use `/mode open` for unrestricted domains; a `*` exception cannot bypass that
mode's confirmation and organization policy.
A rule such as `*.example.com` covers subdomains only; add `example.com`
separately to include the apex host. IP addresses require exact rules.

`/sandbox` lists effective domains, denials, and session/project/global
exceptions. Remove a saved or session exception with, for example:

    /sandbox-revoke project domain example.com
    /sandbox-revoke session write /absolute/path
    /sandbox-revoke session secret ~/.npmrc

Secret-file allowances (see below) exist for the session only. `/sandbox`
lists them under the session exceptions, per tool; after a restart or resume
Pion asks again by itself the first time a tool needs the file.

Revocation removes that exact rule in that scope. Organization rules and other
matching grants still apply. Restart other running sessions after revoking a
saved grant; their existing sandbox policy is not updated automatically.

### Where commands may write

By default a command can write in the project folder and the temp folders
(`/tmp`), and nowhere else. Anything more is a grant: Pion asks when a file
tool needs one, and `/sandbox-allow write <folder>` adds one by hand.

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

Upgrading: earlier versions made all of `~/.cache` writable. That entry is
removed from saved profiles on the next start, so expect the question once
per tool.

### Machine-wide policy

An administrator can tighten every project on a machine with
`/etc/pion/policy.json`. It takes the same two settings as a project's own
`.pi/policy.json`:

    { "allowOpenMode": false, "secretGuard": "block" }

Both files can only tighten. Open mode is forbidden when either file forbids
it, and secret files are blocked without a prompt when either asks for
`"block"`; neither file can undo the other. A file that does not parse stops
Pion with an error instead of being ignored. Keep the file root-owned; Pion
only reads it. `/sandbox` shows the limits in force.

### Audit log

Pion appends one line to `~/.pion/agent/audit.log` for every permission event:
a grant, a declined prompt, a refusal, a revocation, a secret-file allowance
and a mode switch. Each line is JSON with the time, the project folder and the
target (a path or host name):

    {"time":"2026-11-12T16:02:11.412Z","project":"/work/app","event":"grant","kind":"domain","target":"example.com","scope":"session"}

The agent can neither read nor write that folder. The log never contains
command text or file contents. It stays on the machine; at 5 MB it is renamed
to `audit.log.1` and a new one starts. Writing it is best effort: a log that
cannot be written does not stop a session.

### Secret files: prompt by default, hard-block by policy

Explicit `denyRead` and `denyWrite` rules are hard denials across the file
tools and shell policy. A permission prompt cannot override them. This includes
`.env`, protected credential directories, Pion configuration and custom denials.
A `denyRead` rule also stops the `edit` and `write` tools and any write grant
for that path: what may not be read may not be changed either.

Other secret-looking paths require confirmation for direct file-tool access:
package and build settings that can hold a password (`~/.npmrc`,
`~/.m2/settings.xml`, `~/.gradle/gradle.properties`, `~/.config/pip/pip.conf`,
`~/.pip/pip.conf`, `~/.yarnrc.yml`, `~/.condarc`) and key files outside denied
regions. Builds must read those settings files, so the shell can. Grants are per path
and per tool, remain in memory, and reset when Pion exits. Without a UI, access
is refused. `secretGuardMode: "block"` in org config, or `secretGuard: "block"`
in `.pi/policy.json` or the machine-wide policy file, makes these checks
unconditional denials. `/sandbox` lists the allowances of the current session. A repository's
`policy.json` can only tighten: `"prompt"` there does not relax an org `"block"`,
just as it can forbid open mode but never grant it.

`grep` and `find` run through Pion's sandbox runner with mandatory secret and
custom-deny exclusions, including hidden and nested files. User-supplied search
globs cannot remove exclusions. `ls` filters protected entries before returning
names. Search does not follow directory symlinks.

Agent commands always use `/bin/bash`; project `shellPath` and interpreter
startup hooks are not honored. Commands receive a small environment allowlist
(standard path, locale, temporary-directory and common toolchain settings),
not the host's provider keys, cloud tokens or arbitrary variables. Keep model
credentials in `auth.json` or the host environment; they stay in the host.
The allowlist is maintained in `lib/sandbox-exec.mjs`.
For a shell write blocked outside the allowed directories, use
`/sandbox-allow write <path>` and retry the command. Pion does not automatically
rerun a partially executed shell command after granting access.

Filesystem policy paths treat `?`, `[` and `]` as literal filename characters,
including in project/config directory names and alongside `*` wildcards. No
escaping is needed for these characters. Search patterns and shell globs keep
their usual syntax. A literal `*` still cannot be represented in policy paths:
avoid it in project/config directory names, and deny a literal parent directory
when a filename contains it.

Separately, the pinned Pi extension loader cannot load Pion from a runtime
directory containing `?`; keep `$PION_DIR`/`$PION_DIST_DIR` free of that
character. Brackets in runtime paths and `?` in project/config paths work.

### Project dotfiles and Linux sandbox artifacts

Ordinary project configuration such as `.bashrc`, `.gitconfig`, `.ripgreprc`
and `.mcp.json` can be created and edited like other project files. Pion does
not manufacture those names as sandbox mount points. A file's creation time
never grants access: credential rules apply to files discovered after startup
too. On Linux, mounts are rebuilt for each command; see the creation-time limit
below. Home shell/Git configuration is protected from writes,
and a project's `.pi/` directory is read-only to the agent, so it cannot edit
a policy file. Where a project has no `.pi/`, macOS also stops the agent from
creating one. Linux does not: blocking a path that does not exist would mean
leaving a placeholder file in the project, and a `.pi/` the agent creates
gains it nothing (see the next section). Explicit user/org denials still apply.

`npm install`/`npm ci` applies small, version- and SHA-256-checked edits via
`lib/sandbox-patch.mjs`: preserve literal `?`/brackets in policy paths, and
remove the runtime's built-in project-dotfile, `.vscode`/`.idea` and any-depth
git denials. Pion supplies the explicit policy. Startup refuses an unpatched or
unexpected runtime. Do not use `--ignore-scripts` unless you subsequently run
`node lib/sandbox-patch.mjs`. Runtime upgrades must review this patch; no new
patching dependency or runtime fork is required.

Linux can still create temporary mount points for explicit denied paths that
do not exist. Redundant child rules under protected directories are omitted,
so older profiles listing individual `.pi/` files do not create extra artifacts.
Pion cleans remaining mount points after commands settle, including failed
starts, cancellation and timeouts. Cleanup waits for overlapping commands in
the same session and removes child mounts before parents. Searches retain
partial results with a notice if a mount or another unreadable path prevents a
complete scan; malformed patterns still fail. A hard kill can still leave
artifacts; do not bulk-delete empty dotfiles. Tests inspect discovery output
during execution as well as checking for leftovers afterward.

### Extension loading is closed-world

The launcher starts pi with `--no-extensions`, so the **only** code that
loads is what the launcher (`lib/launcher.mjs`) itself passes: Pion's package, plus the bundled
Pion web extension (`extensions/web.ts`) when — and only when — the repo is in
`restricted` or `open` mode (never `closed`; `open`'s unbounded reach also
needs `.pi/policy.json` to allow it). Packages registered in any
`settings.json` (your personal `~/.pi`, Pion's own config home, or the
repo's `.pi/`) and extensions dropped into a repo's `.pi/extensions/` are
never auto-discovered — a cloned repo cannot smuggle unsandboxed extension
code into the harness, and nothing you install into plain `pi` can leak
websearch into closed mode.

**A repository cannot configure Pion or pi.** The launcher also starts pi
with `--no-approve`, so pi ignores the repository's own pi files and never
asks whether to trust them: `.pi/settings.json`, system prompt files
(`.pi/SYSTEM.md`, `.pi/APPEND_SYSTEM.md`), skills (`.pi/skills`,
`.agents/skills`), prompt templates and themes. There is no switch to load
them: `pion --approve` is refused. What a repository can do:

- give the agent instructions in `AGENTS.md`, which is project content like
  any other file;
- tighten the rules with `.pi/policy.json`, which Pion reads itself (see
  [Machine-wide policy](#machine-wide-policy) for what it may contain).

Pion never writes inside a repository's `.pi/` and never creates one. Skills
you want in every project go in `~/.agents/skills`, skills for the whole
organization in Pion's own `skills/` folder (see [Adding skills](#adding-skills)).

A repository cannot move your session transcripts either. pi reads the
`sessionDir` setting from a project's `.pi/settings.json` before it applies
`--no-approve`, so the launcher overrules it. Transcripts stay in the folder you
chose yourself (`sessionDir` in `~/.pion/agent/settings.json`, the
`PI_CODING_AGENT_SESSION_DIR` variable, or `--session-dir`), and otherwise in
`~/.pion/agent/sessions`. Pion prints a note at start when it does this. In
such a repository pi's "resume from any project" list shows that project's
sessions only.

### Guardrails against agent mistakes

Two tool-level guards, adapted from
[little-coder](https://github.com/itayinbarr/little-coder) (MIT), keep local
models from the most common self-inflicted failures:

- **Overwrite guard** — replacing an existing file requires a complete,
  untruncated read of its current contents. Partial reads and edits alone do
  not authorize replacement. Hashes detect intervening edits; session switches
  and compaction clear remembered reads. Successful writes establish a current
  version too. Creating new files remains allowed.
- **Output budget** — text from read, grep, bash, and web tools is limited by
  the remaining context budget, reserving response space. Long lines are
  bounded too, including the explanatory notice. With unknown current usage,
  the limit is half the context window.

## Offline documentation lookup

Pion vendors a **local, offline** docs tool (`context`, pinned inside
`~/.pion/dist`) so the agent looks up **real library APIs instead of guessing
them** — that's the whole point of installing doc packages: the model reads
actual signatures and semantics for your language/framework and produces more
robust code. Doc packages are portable SQLite files; a query is a local read
the agent runs through bash inside the sandbox — **no network**, so it works
even in closed mode. A bundled skill tells the agent to consult it before
using an unfamiliar API, so once packages are present the agent uses them on
its own.

`sh install.sh --docs default` adds the **bundled doc set** from
[`templates/context-packages.txt`](../templates/context-packages.txt): Python,
Go, Rust, Node.js, pandas, Kubernetes, and Helm. `--docs python,pandas` selects
individual collections from the existing [catalog](../templates/context-catalog.txt),
including its aliases. Plain `sh install.sh` offers the missing default
collections in a terminal, with No as the default; scripts skip them. An explicit
`--docs` selection or legacy skip/refresh setting bypasses the prompt. The
installer prints the installed list when it finishes. Edit the bundle and catalog
together to match your org's stack.

Already-installed versions are kept unless refresh is requested. Each failed
collection prints its `/context install <name>` retry command; other selected
collections continue. These optional downloads do not change runtime install
success. For older scripts, `PION_SKIP_DOC_PACKAGES=1` still skips downloads,
explicit `PION_SKIP_DOC_PACKAGES=0` selects the bundle, and
`PION_REFRESH_DOC_PACKAGES=1` refreshes the bundle unless `--docs` selects
something else. Command-line selection takes precedence over these defaults.

Doc packages are **point-in-time snapshots**: a package contains the docs as
they were when it was built and never updates itself (deliberate — the
agent's doc store is read-only, and fetching new docs is user-initiated
egress, exactly like installing). Refreshing is the same command as
installing; a rebuild replaces the `.db` in place:

- one package: run `/context install <name>` again (e.g. `/context install
  node`), or `pion-context add …` for sources outside the catalog;
- selected collections: `PION_REFRESH_DOC_PACKAGES=1 sh install.sh --docs python,node`;
- the whole bundle: `PION_REFRESH_DOC_PACKAGES=1 sh install.sh --docs default`.

There's no need for a schedule: docs for the library version your project
pins stay correct regardless of age. Refresh a language's docs after a major
release, or when the agent cites something you know has changed.

Two ways to run the CLI (same vendored binary, same `~/.context` store):

- **inside pion**: the `/context` command — works in **any mode, any repo**.
  Slash commands are user-typed and run outside the agent sandbox, so
  installs have your normal network access; the *agent* still can't install
  anything (it only gets offline reads). Completion chains: Tab on
  `/context` shows the subcommands, Tab on a subcommand shows the package
  list (catalog languages for `install`, installed packages for
  `query`/`remove`) — `/context install typescript` is three Tabs. Enter on
  a bare subcommand opens the same choice as a picker dialog instead.
- **outside pion**: `pion-context` (installed next to `pion`) for shell use.

Everyday use:

    /context list                                     # what's installed
    /context query python/docs@main 'asyncio task groups'
    /context query pip/pandas@main 'dataframe groupby'

Query with the exact `name@version` id that `list` prints. Versions are real:
`install <package> [version]` pins one (libraries whose API shifted between
majors can be installed at the version your project actually uses); omitted,
you get the latest the registry has.

### Getting docs for your language: the catalog first

Managing doc coverage is the user's one job here (the agent does the
querying), so the primary route is by name, no research required:

1. **The catalog** — `/context install` + Enter opens a picker of languages
   and tools Pion knows how to set up (python, go, rust, java, node,
   typescript, csharp, react, vue, kubernetes, …); each resolves to a
   maintained, known-good recipe. Or skip the picker:

       /context install typescript         # one command, done

   The catalog ships in
   [`templates/context-catalog.txt`](../templates/context-catalog.txt) — orgs
   extend it with their stack (verify a recipe's repo/path before adding).

2. **The registry** for *libraries* by package name
   (`react`, `fastapi`, `npm/next` — not topics or languages):

       /context search fastapi             # is it on the registry?
       /context install pip/fastapi

   Full index online:
   [github.com/neuledge/context → `registry/`](https://github.com/neuledge/context/tree/main/registry).
   Coverage is curated, not complete — a miss tells you which of these
   routes to try instead (including "it's in the catalog" when it is).

3. **Any git repo's docs folder** — the escape hatch that covers everything
   else (it's how the catalog's own source builds work):

       /context add <git-url> --path <docs-dir> --name <group>/<name> --tag <branch>

   `--tag` (a branch or tag) is required non-interactively; `--name` is the
   id you'll query by. Find `<docs-dir>` by looking for the folder of `.md`
   files in the repo (e.g. `Doc` in cpython, `content/en/docs` in
   kubernetes/website). Websites that publish `llms.txt` work too:
   `/context add https://example-docs.dev`.

Doc packages land in `~/.context` as portable SQLite `.db` files — installed
once, available in **every** repo and session. You can also **commit them to
a repo** so teammates get the docs with zero indexing. Orgs with a docs
mirror: `context` supports per-server config (`--server`); see its docs.

## Adding skills

Skills are markdown instruction files (`SKILL.md`) that pi advertises to the
model (name + description in every session's system prompt; the model reads
the full file when a task matches). Pion bundles its own in
[`skills/`](../skills/) — org-reviewed, shipped with the runtime. To add more —
your own, or ecosystem ones via the [`skills` CLI](https://github.com/vercel-labs/skills)
(`npx skills add <owner>/<repo>`) — pion reads these locations:

| Where | Scope | Notes |
|---|---|---|
| `~/.agents/skills/` | every pion **and** plain-pi session | **the recommended personal route** — `npx skills add -g <repo>` lands here (it's the CLI's canonical store, whatever agent you pick), and `skills update`/`ls -g`/`remove` manage it |
| `.agents/skills/` or `.pi/skills/` in a repo | nowhere in Pion | **not loaded**: a repository cannot configure Pion. Plain pi and other harnesses still read them |
| `skills/` in this repo | every install, org-wide | the reviewed-and-pinned route, like `context-docs` |

The sharing semantics of `~/.agents/skills` cut **both ways** — that's the
price of the convenience: a skill you install globally *for any other
harness* also appears in every pion session (the CLI always materializes the
skill in the canonical store), and skills you add "for pion" feed plain pi
and other `.agents`-reading harnesses. On sensitive machines, review
`npx skills ls -g` now and then, prune what you don't use, and never approve
a write prompt into a skills directory (a written skill would reload in
every future session).

Three locations deliberately do **not** work:

- a repository's own `.agents/skills/` or `.pi/skills/` — anyone who can
  commit to a repository could otherwise steer every Pion session in it. To
  share a skill with a team, add it to this repo's `skills/`.

- `~/.pion/dist/skills/` — that's the installed runtime, rebuilt from
  scratch by every `sh install.sh`: anything you add there is silently wiped
  on update. Org skills go in this repo's `skills/` and arrive via install.
- `~/.pion/agent/skills/` — the config-home lockdown gates every read there
  (the model gets a secret-file prompt per skill file, and skill scripts are
  unreadable from bash).

Why skills are user-manageable while extension loading is closed-world: an
extension is code running **unsandboxed in the pi host process**; a skill is
instructions. A malicious skill can steer the model — treat installing one
like adding an `AGENTS.md` you didn't write, and skim what you install — but
everything it makes the model do still runs through the sandbox and guards.
Also mind the context budget: each skill costs system-prompt tokens in every
session (name + description), which adds up fast on small local models.
Skills written for other harnesses may reference tools pi doesn't have
(subagents, plugin commands); plain instruction-style skills port cleanly.

## What the sandbox does and does not protect against

It **does** mitigate: agent mistakes (deleting/reading/overwriting the wrong
files), casual data exfiltration (network allowlist), secret exposure
(`.env`, keys, `~/.ssh` are gated by Pion's guard on the file tools — a
session prompt by default, an unconditional block when policy says so).

It does **not** defend against: kernel exploits (process-level isolation, not
a VM), a malicious extension (extensions run unsandboxed in the pi host
process — that's why every bundled package is pinned and reviewed), you
granting broad allowances at prompts, or deliberately widening
`enabledModels` to external providers (pi's LLM calls are host-process
requests outside the bash sandbox's network allowlist). Fetched web content in open mode is
untrusted input; bash gating stays on for that reason.

One runtime option is **switched on** in every mode:
`enableWeakerNetworkIsolation`. On macOS it lets sandboxed programs reach the
system certificate service, which tools written in Go (`gh`, `terraform`,
`kubectl`) need to verify TLS, even against organization hosts. The runtime
documents that service as a possible exfiltration route; Pion accepts it so
those tools work.

Two upstream conveniences are **switched off** in every Pion profile, because
they trade away exactly what this layer exists to enforce. `sshProxy` installs an `ssh()` shell function inside
sandboxed bash that tunnels SSH through the sandbox proxy; Pion assessed
agent-driven SSH and declined it, since an SSH key is an account-wide push
identity. `allowUnauthenticatedSocksProxy` (on by default on macOS) removes
authentication from that proxy so the built-in `nc` can use it — which also
lets **any** other local process borrow the sandbox's allowlisted egress for
as long as a session runs. Both are forced to `false` by `lib/profiles.mjs`
and cannot be re-enabled from a profile on disk. (Anthropic's runtime, which
Pion now uses, has neither option: its SOCKS proxy always requires
authentication.)

pi's built-in MCP support (pi 1.x) is switched off: MCP stdio servers would run
as unsandboxed host processes, configured by `~/.pion/agent/mcp.json` or a
repo's `.pi/mcp.json`. `--no-extensions` already keeps pi's built-in extensions
(MCP, codemode, tool search, llama.cpp) out, and the launcher passes `--no-mcp`
as well; the launcher acceptance test checks that configured servers never start.

pi's `powershell` tool (added in pi 0.85) is likewise **never enabled**: it is
a second shell, and Pion registers its secured runner for `bash` only, so it would be an
unsandboxed command runner sitting beside the sandboxed one. The launcher
passes `--exclude-tools powershell`, and `test/tool-coverage.test.mjs` fails
if a pi bump introduces any built-in tool Pion has not ruled on.

### Known gaps and limitations

**macOS `.env` and `.env.*` bash reads:** The engine fixed concrete `.env`
denial precedence in 0.0.70. Broad read allowances could still expose `.env.*`
files. Pion now omits OS read exceptions because ordinary reads are already
allowed, and filters write grants that would reopen a read-denied path. Explicit
read denials remain effective; the OS acceptance suite checks both `.env` and
`.env.*` files.

**Wildcard secret-name denies:** bare wildcard names in the profile
(`*id_rsa*`, `*.pem`, `*.key`, `.env.*`, …) apply to files with that name
anywhere in the project, matching how Pion's file-tool guards read them.
(Before, they resolved to the project's top level only, so `deploy/server.key`
was writable from bash on macOS too.) On macOS, Seatbelt enforces them as
patterns: creating and overwriting matches are both blocked. On Linux, bwrap
can only protect concrete paths, so when the sandbox starts (and on every mode
switch or permission refresh) Pion searches the project with ripgrep — hidden
and git-ignored files included, `node_modules` and `.git` skipped — and
protects each existing match by its path. Remaining Linux gap: a **new**
matching file created during the session is not OS-protected until the next
refresh. The search stops at 1,000 matches or after 5 seconds, with a warning
saying so. The agent's own write/edit tools are gated by Pion's guards
regardless, and exfiltration still has to cross the network allowlist.
Nested `.env` and `.env.*` reads and writes are blocked on both platforms
(Linux expands them to existing files before every command). This also applies
to programs the agent starts: an app that loads `apps/web/.env` cannot read it
inside the sandbox. The adversarial suite checks all of this, keeping the
Linux new-file case as a labeled KNOWN GAP.

**Environment templates:** `.env.example`, `.env.sample` and `.env.template`
are exempt from the `.env.*` rule (the list is `ENV_TEMPLATES` in
`lib/guard.mjs`). They are committed to git and hold no secrets by convention.

| Route | Templates |
|-------|-----------|
| File tools (`read`, `write`, `edit`, `ls`) | allowed |
| Shell reads (`cat .env.example`) | allowed |
| Shell writes | refused: the OS sandbox has no exception for write denials. Use the file tools |
| `grep` / `find` | still skip them, like every `.env.*` file |

A template-named symlink to `.env` is still `.env`, and a rule that names a
template (`.env.example` in a deny list) still denies it. One imprecision:
the shell read exception also applies to a template inside a project
directory you denied yourself; the file tools honour that denial.

**Git hooks and config of the project repository:** hooks and git config
(`core.hooksPath`, `core.fsmonitor`, aliases, filters) run **outside** the
sandbox the next time you use git in the project. Pion's runtime patch
removes the runtime's own (any-depth) version, so Pion adds its own: the agent cannot
write `.git/hooks`, `.git/config` (including submodule and worktree git dirs),
or rename/replace `.git` itself, from bash or from the write/edit tools. The
sandbox runtime blocks renaming or removing the parent folders of protected
paths on both platforms, so `.git` cannot be swapped out. Ordinary git work
(add, commit, branch, checkout) keeps working. What the agent cannot do:
`git init` in the project root (macOS), and anything that writes git config —
adding remotes, `git push -u`, `git config`. Do those yourself. Repositories
the agent creates or clones in subfolders are not protected (cloning must keep
working); don't run git in those before reviewing their hooks. On Linux, a
repository created after the sandbox starts is protected from the next
refresh. Project files that run code by design (`package.json` scripts, a
`.husky/` hooks directory, Makefiles) remain the agent's to edit: review them
before running them.

**Bash reads are default-allow outside denied regions:** The OS sandbox
denies reads only inside the explicit `denyRead` regions; everything else on
disk is readable from bash. The denied regions are `.env`, `.env.*` and the
home credential stores in `CREDENTIAL_PATHS` (`lib/guard.mjs`):

| Kind | Paths |
|---|---|
| Keys and cloud | `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.azure`, `~/.config/op`, `~/.vault-token`, `~/.terraform.d/credentials.tfrc.json` |
| Git and registries | `~/.git-credentials`, `~/.config/git/credentials`, `~/.config/gh`, `~/.config/glab-cli`, `~/.config/github-copilot`, `~/.netrc`, `~/.pypirc`, `~/.cargo/credentials.toml`, `~/.gem/credentials`, `~/.config/containers/auth.json` |
| Data tools | `~/.cache/huggingface/token`, `~/.cache/huggingface/stored_tokens`, `~/.huggingface`, `~/.kaggle`, `~/.config/kaggle`, `~/.config/rclone`, `~/.databrickscfg` |
| Databases | `~/.pgpass`, `~/.my.cnf`, `~/.psql_history`, `~/.mysql_history` |
| Password stores | `~/.password-store`, `~/.local/share/keyrings` |
| Shell history | `~/.bash_history`, `~/.zsh_history`, `~/.local/share/fish/fish_history` |
| Coding agents | `~/.pion/agent`, `~/.pi/agent`, `~/.claude`, `~/.codex`, `~/.gemini` |
| Keychains and browsers | `~/Library/Keychains`, `~/Library/Cookies`, Chrome and Firefox profile folders |

The same paths are write-denied: a read denial alone does not stop writes on
macOS, so a home write grant could otherwise append to
`~/.ssh/authorized_keys`. A home write grant also cannot reach files that run
code later: shell start-up files, `~/Library/LaunchAgents`, systemd user units,
`~/.local/bin`, and the package settings that decide where an install fetches
its code (`~/.npmrc`, pip's `pip.conf`, `~/.yarnrc.yml`, `~/.condarc`).
`/sandbox` prints the full lists.

**No Hugging Face login inside Pion.** The token file is denied, and commands
are pointed at an empty one (`HF_TOKEN_PATH=/dev/null`), because the library
stops with an error on a token file it cannot read. Public models download as
usual once the cache folder is allowed (see "Where commands may write");
gated or private ones fail in Pion, so fetch those yourself. The reason:
`huggingface.co` is reachable in restricted mode, and a token would let a
misled agent upload files as you.

Anything not listed (a company-specific credentials folder, for example) is
readable from bash; add it to `denyRead` in `~/.pion/agent/sandbox.json`. The `*.pem`/`*.key`-style name patterns are deliberately
**tool-layer only** — an OS-level glob deny would break legitimate builds
that read their own certificates — so a shell command can read key files
that live outside the denied directories. Corollary for sensitive work: keep
live secrets out of working trees and inside the denied regions.

**Linux files appearing during a command:** Bubblewrap mounts are established
when each command starts. An absent read-denied path is skipped until it exists
at a later command's setup; a secret created there by another host process
during an already running command may therefore be readable by that command.
Existing masked directories cover new contents too. The regression test creates
a credential between commands; it does not establish continuous protection for
initially absent paths. The direct file tools check policy on each access.

**Symlinked dotdirs (WSL2) are denied via their realpath:** bwrap cannot
mount over a path whose final component is a symlink — on WSL2 setups where
e.g. `~/.aws` is a symlink into `/mnt/c/Users/…/.aws`, a literal `~/.aws`
deny entry would abort **every** sandboxed command with `bwrap: Can't mount
tmpfs on /newroot/…: No such file or directory`. Pion therefore resolves
concrete symlinked profile entries to their realpath when materializing
profiles (`resolveProfileSymlinks`); the realpath mount masks reads through
both the symlink and the target (verified on WSL2, pinned by the adversarial
suite). Side effect: the materialized project `sandbox.json` shows the resolved
`/mnt/c/…` path instead of the `~/…` form on such machines.

**File path protection:** Pion normalizes URL, `@`, tilde and Unicode-space
forms, checks lexical names and symlink targets, and passes the resolved path
to the executor. New files resolve through existing parents. Writes to `.pi`
and the active configuration directory are blocked, including a custom
`PION_AGENT_DIR`. This does not defend against a concurrent hostile host
process changing the filesystem.

**Policy changes:** malformed `.pi/policy.json` is an error, not an absent
policy. Web requests re-check effective mode and every redirect destination.
Restart after changing bash profiles or model authorization; global model
authorization is deliberately a startup snapshot.

**Mode and permissions are not stored in the repository.** They live in
`~/.pion/agent/projects/<folder name>-<hash of the path>/` (`pion.json`,
`sandbox.json`), which the agent can neither read nor write. A cloned
repository therefore always starts in closed mode with no extra permissions,
whatever its `.pi/` folder contains. Moving or renaming a project folder
starts it fresh. Older Pion versions kept these two files in `.pi/`; they are
now ignored, and Pion says so once per project. Delete them when convenient.

**Pion creates nothing in the project.** The only Pion file it reads from a
project's `.pi/` folder is an optional `policy.json` you put there yourself;
plain `pi` ignores it. The `.pi/` folder stays write-protected from the agent
whether or not it exists. Older Pion versions also wrote `packages` entries into
`.pi/settings.json` (which plain pi *would* load); current Pion loads
websearch via launcher `-e` flags instead and removes any such legacy
entries automatically on session start.

## Uninstall

    sh ~/.pion/dist/uninstall.sh            # removes the launcher + runtime (keeps your config)
    sh ~/.pion/dist/uninstall.sh --purge    # also deletes ~/.pion/agent (keys, sessions, sandbox profile)

A copy of `uninstall.sh` ships inside the installed runtime, so you don't
need a checkout to uninstall — and it always matches the layout of the
version you actually installed. (Running `sh uninstall.sh` from a checkout
works too.)

Plain uninstall removes the `pion` and `pion-context` launchers and the
installed runtime (`~/.pion/dist`) — which contains the vendored pi and
context, so **everything Pion installed goes in one go**. It keeps
`~/.pion/agent` (config, sessions) so reinstalling later picks up where you
left off, and `~/.context` (the doc store, shared with any context CLI). It
never touches your `~/.pi` (plain pi) or any pi/context you installed
yourself. (Older Pion versions installed pi + context as npm globals; if
yours came from that era and nothing else needs them:
`npm rm -g @earendil-works/pi-coding-agent @neuledge/context`.) A Pion
checkout, if you kept one, you delete by hand.

If you installed with custom `PION_DIST_DIR`, `PION_BIN_DIR` or `PION_AGENT_DIR`,
pass the same values to uninstall. `--purge` removes that configuration directory;
it leaves other installations alone and removes `~/.pion` only when empty.

## Developing Pion

The invariants to keep, each with its reason, are in
[developing.md](developing.md); `CLAUDE.md` is their one-line summary.

Work happens in the checkout; the installed runtime never changes until you
re-run `install.sh`:

    npm ci                           # clean, reproducible dependency install
    PION_DIR=$PWD pion               # run the checkout in place (edit → relaunch)
    npm test                         # lib units + UX tests against the real pinned pi
    npx tsc --noEmit                 # typecheck (run bare — don't pipe it)
    npm run adversarial              # OS-sandbox drills — real host only
    sh install.sh                    # deploy your changes to ~/.pion/dist

Pion owns the sandbox manager, execution, policy conversion and permission prompts.
It uses `@anthropic-ai/sandbox-runtime` directly; no pi-sandbox dependency or peer
override is needed. Permission prompts use Pi's native dialogs, support editable
rules and session/project/global grants, and abort after ten minutes. Persistent
grants show their destination and require confirmation. Re-run the full release
gate for Pi or sandbox runtime updates. `install.sh` validates the staged runtime
before replacing the old one.

The runtime policy patch must also be reviewed when updating sandbox-runtime:
inspect upstream policy matching, deny-list behavior and mount cleanup; update
the reviewed edits and hashes in `lib/sandbox-patch.mjs`, then run clean
development and production installs and `npm run test:release` on macOS and
Linux. Do not simply regenerate
hashes to bypass a mismatch. When changing `templates/agent/AGENTS.md`, add the
outgoing version's SHA-256 to `PREVIOUS_DEFAULTS` in `lib/agent-instructions.mjs`
(a test fails until you do), so `install.sh` can update unedited copies.

**LM Studio is the default test backend for now.** The scaffolded config
points `pion` at a local [LM Studio](https://lmstudio.ai) server
(`localhost:1234`), and that's what Pion development and manual end-to-end
testing run against. The test suite above needs no live LLM — but to try
`pion` interactively, LM Studio must be **running with its local server
started and a model loaded** — see [Set up a model](../README.md#3-set-up-a-model-lm-studio)
for the recommended `sharp-spark-x2.6-4b` and the LM Studio settings. If the
`lms` CLI is installed, the launcher starts the server for you on launch
(disable with `PION_AUTOSTART_LMS=0`) — but it does not load a model, so either
load one in LM Studio or enable its Just-in-Time model loading so the first
request loads it. Running Pion in WSL against LM Studio on Windows is covered in
the README's [troubleshooting](../README.md#wsl-pion-cant-reach-lm-studio-on-windows).

**Dev container → LM Studio on Windows.** Inside a container (e.g. a VS Code
dev container), `localhost` is the container itself — a `localhost` baseUrl
can never reach the host, and WSL mirrored networking doesn't help (it shares
localhost between WSL and Windows, not with containers). `install.sh` handles
this when it seeds `models.json`: in a container (detected via `/.dockerenv` /
`/run/.containerenv`) it **probes** candidate URLs and takes the first whose
`/models` answers — the **pion relay** (next paragraph) on the container's own
gateway, the relay on the docker default-bridge gateway `172.17.0.1` (also
reachable from compose/custom networks), then Docker Desktop's
`host.docker.internal:1234` host proxy. It probes rather than detects because
name-based detection lies: Docker Desktop's Windows hosts-file entry for
`host.docker.internal` leaks through WSL DNS even when the engine is
docker-in-WSL. If nothing answers (LM Studio off during install) it defaults
to the relay URL and prints a note. Set `PION_LMSTUDIO_URL` to force any URL
instead; an existing `models.json` is never modified (edit the baseUrl by
hand). Verify from inside the
container with `curl <baseUrl minus /v1>/v1/models` before launching pion.
Only the LLM endpoint is involved — pi calls it from the host process, so no
sandbox/mode change is needed or effective for it.

The relay (engine-in-WSL case) is a one-time setup in the WSL distro that
runs the docker engine, and lets LM Studio stay **loopback-only** — "Serve on
Local Network" stays off, nothing is exposed to the LAN, no firewall rule:

    mkdir -p ~/.config/systemd/user
    cp templates/lmstudio-relay.service ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now lmstudio-relay
    loginctl enable-linger    # start at boot, not at first login

It relays `172.17.0.1:11234` (docker bridge gateway) → `127.0.0.1:1234`,
where mirrored networking delivers the Windows LM Studio. Port 11234 because
mirrored networking reserves Windows-bound ports on every address in the
stack — binding 1234 fails even on `172.17.0.1`. The no-relay alternative is
enabling **"Serve on Local Network"** (binds `0.0.0.0`) and pointing the
baseUrl at the Windows LAN IP — but that exposes the server to the LAN,
needs a firewall allowance, and breaks when DHCP changes the IP.

[`CLAUDE.md`](../CLAUDE.md) documents the invariants that are easy to break
(extension ordering, the single editor-component owner, why dist installs
with `--omit=peer`, the completion keystroke-path rule) and the pi pin-bump
checklist — read it before touching `extensions/`, `bin/pion` or `lib/launcher.mjs`.

## Built on

Pion is a thin org layer over these projects — everything security-relevant is
pinned and reviewed. Follow the links to their upstream docs and source:

| Component                                                                                                        | Version | What it does in Pion                                                                                                   | License    |
| ---------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- | ---------- |
| [pi (`@earendil-works/pi-coding-agent`)](https://github.com/earendil-works/pi) · [pi.dev](https://pi.dev)        | 1.5.2  | The base coding agent (read/write/edit/bash + extensions). Pion is a Pi package.                                       | MIT        |
| [`@anthropic-ai/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime)                                 | 0.0.82  | The sandbox engine Pion uses directly (sandbox-exec on macOS, bubblewrap on Linux), with a small checked patch. | Apache-2.0 |
| [Context (`@neuledge/context`)](https://github.com/neuledge/context) · [registry](https://neuledge.com/context/) | 1.4.3   | Offline, local documentation lookup (portable SQLite `.db` packages).                                                  | Apache-2.0 |

Pion's own code lives in this repo: the `pion` launcher, org provider,
`/mode` toggle, `/context` doc manager + catalog, secret guard, read/write
guards, sandbox profiles, completion chaining and slash-menu ordering
(`extensions/`), and the skill and prompt templates.
