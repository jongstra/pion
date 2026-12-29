# Developing Pion

Start with [Contributing](../CONTRIBUTING.md) for a first change.
Use the [reference](reference.md) for user-facing behavior.

[Setup](#working-on-pion) · [Tests](#commands) · [Releases](#release-checks) ·
[Design rules](#architecture-invariants-do-not-break) · [Verification](#verifying-changes) ·
[Upstream](#known-upstream-quirks) · [Authorization](#pion-owned-authorization)

## Modes and project state

- `effectiveAccess` in [mode.mjs](../lib/mode.mjs) combines project settings,
  launch overrides, Sensitive chat restrictions and policy. Unknown modes
  close. Reconcile the global profile as closed and materialize project
  settings separately. Never persist launch overrides as project defaults.
- Keep project mode and grants in `~/.pion/agent/projects/<name>-<hash>/`.
  Use `projectStatePath`. Ignore repository copies of `pion.json` and
  `sandbox.json`. A repository can tighten policy only.
- Clear inherited switches at launch. `--daily` applies to the starting
  folder. A `pion-sensitive` entry can only restrict a chat. Keep its boolean
  marker for older readers. `pion-sensitive-strict` adds file denials on
  resume. Evaluate the latest marker on session changes. A launch-level
  `--strict-secrets` stays active even if the chat changes.
- A network switch restarts the sandbox. Git alone can change in place.
  Reset branch approvals on session and tree changes. Register web tools
  once, select per session with `webToolsForMode` and check again at use.
- For saved permissions and model settings, read current state **inside**
  `withProfileLock`. Keep updates synchronous. Prompt and connect outside
  the lock, then verify the approved state is still current.

## Working on Pion

`npm ci` installs pinned dependencies and applies runtime patches.
Use `./bin/pion` or `PION_DIR="$PWD" pion` to try the checkout. To let
Pion **edit itself**, run the installed `pion` in the checkout without the
override. Pion protects its running runtime against writes.

Interactive work needs [a model](reference.md#use-pion-setup). Tests use
fixtures. Set `PION_AUTOSTART_LMS=0` to disable LM Studio autostart.

| Changing | Preserve |
|---|---|
| `templates/agent/AGENTS.md` | Add the outgoing SHA-256 to `PREVIOUS_DEFAULTS` in `lib/agent-instructions.mjs`. Update the independent test digest. Replace only unchanged defaults. |
| Request settings | Change `httpIdleTimeoutMs` or `retry` with a bump to `_pionRequestDefaults`. `refreshRequestSettings` updates those fields once, then fills gaps. Long cold starts need time. Avoid multiplying provider and session retries. |
| Setup | Match approved models literal-first in `lib/pi-models.mjs`. Confirm a wider list or reuse of credentials at a new address. Save only after the last answer. Existing sessions count as use. |
| Model suggestions | Keep `MODELS` and the [reference table](reference.md#use-pion-setup) in sync. Offer a regular model alongside any labeled uncensored option. Never seed the latter. Only seed preferred servers for untouched installs using stock templates. |
| oMLX downloads | Dashboard endpoints can change. Test the download and task routes against a separate instance after updates. Retain manual steps. Fixture tests cover the recorded API only. |
| Diagrams | Keep `overview.svg`, `workflows.svg`, `how-pion-works.svg` and both layouts in the offline HTML consistent. Check its version footer. `brand/banner.png` is a 2560×800 Mac render of `banner.svg`. The README demo uses GitHub and website copies. |

## Commands

Run suites in order. Concurrent runs can distort timings and Ctrl+C tests.

| Command | Coverage |
|---|---|
| `npm run check` | TypeScript without emit. Preserve the exit status. |
| `npm test` | Unit and Pi loader, provider and editor integrations |
| `node --import ./test/isolate-home.mjs --test test/install.test.mjs` | One isolated suite |
| `npm run test:as-linux` | Linux path and fixture assumptions on macOS. Real enforcement needs Linux. |
| `npm run adversarial` | OS sandbox, registered tools and launcher on a real host |
| `npm run test:release` | All four main checks in order. Required sandbox checks cannot skip. |
| `node --import ./test/isolate-home.mjs test/upgrade.mjs` | Install the pinned previous version, then upgrade in a disposable home. Needs that commit in Git and npm access or a populated cache. |
| `npm run --silent bench` | Scripted reads, search, edit, duplicate logs and failure. Includes startup, UTF-8 request bytes and estimated text tokens. |
| `npm run --silent bench:git` | Footer check versus branch validation. Real sandbox, local bare Git, fake SSH and 20 samples after warm-up. |
| `npm run --silent bench:scan` | Linux wildcard write protection over 40,000 files. Compare filtered and full walks and require identical protected paths. |
| `npm run --silent bench:tasks` | [Six scripted tasks](../test/task-cases.mjs) in isolated projects |

### Comparing coding runs

Start with the scripted suite. It checks cross-file reasoning, a boundary
fix, a rename, two restricted reviews and a Git snapshot with earlier
edits. The grader compares answers and exact files without running
generated code. Failures exit nonzero. Replies and token counts are synthetic.

For **live** runs choose an idle loopback server and model. This sends real
requests and can load a model. Only the first five tasks run.

```sh
npm run --silent bench:tasks -- --url "http://127.0.0.1:$BENCH_PORT/v1" --model "$MODEL_ID"
```

Use `PION_BENCH_API_KEY` if needed. The isolated proxy forwards only chat
requests to that server. Per task it allows 16 requests or five minutes,
32,768 context tokens and an 8,192-token reply. It ignores personal settings.

Compare passes first on the same host, model and settings. Set
`PION_TEST_ROOT="$HOME/.pion/dist"` for the installed build. Compare request
count, bytes, reported tokens and full time to first request. A deferred
import can simply move startup time. Missing usage or timings give `null`.

- `launcherMs` measures through spawning Pi. `childImportsMs` ends at
  Pion's preload. `firstRequestMs` includes setup and launch.
- `repeatedReads` counts identical inspections since a write or edit
  attempt. `failedTools` counts errors and `repairs` counts follow-ups to
  text calls. `searchBytes` measures returned find and grep text.
- Scripted `toolTurnMs` includes Pi's round trip. `firstEditMs` includes
  the Git snapshot. `nextEditMs` measures a later turn.

### Test isolation

[The preload](../test/isolate-home.mjs) points `HOME` at a nonexistent
path. Create a temporary home when needed. Use [fixture helpers](../test/home-fixture.mjs)
for nested tests. Pair `tempOutsideWriteFolders` with `noClosedHome`.
Use `noLocalServer` for loopback fixtures. Never depend on personal keys,
model servers or grants.

## Release checks

1. Update package and lockfile versions, the [changelog](../CHANGELOG.md)
   and docs. Pin the previous release commit and version in [the upgrade test](../test/upgrade.mjs).
   Check the [compatibility promise](reference.md#version-compatibility)
   and [private reporting route](../SECURITY.md).
2. Run `npm run test:release` outside Pion on macOS and Linux. It sets
   `PION_REQUIRE_OS_SANDBOX=1`. Run the separate upgrade check. Verify
   `BUILD_INFO` in a clean install. Untracked files can add `-dirty`.
3. [CI](../.github/workflows/ci.yml) tests Linux on Node 22.19.0 and 24
   with development and production dependencies, plus install, reinstall
   and uninstall. Ubuntu grants Bubblewrap user namespaces on disposable
   runners. Node 26 covers both upgrade paths. macOS on Node 24 checks installed
   tools, folder scans, shell cancellation and saved-session replay.
4. Test `sh install.sh` from a clean checkout in a disposable home.
   [Release selection](../scripts/install-release.mjs) must fetch an exact
   tag and verify the package. Test `--tag` after publishing the tag.
   Mark candidates as prereleases. After publishing, verify `--stable` installs
   the latest full release, including when a newer candidate exists.

Trim only staged dependencies, before validation. Check compiled counterparts
and retain both Linux seccomp binaries on Linux and WSL. Remove a legacy
Context link only after success and only when it points into this runtime.

For failures, [adversarial](../test/adversarial.mjs) also runs tests inside
Pion. [Tool acceptance](../test/sandbox-acceptance.mjs) covers shell settings,
credential isolation, search and [Git review](../test/changes-acceptance.mjs).
[Launcher acceptance](../test/launcher-acceptance.mjs) uses loopback.
Pass `--startup` for early input, `--limits` for budgets and cancellation
or `--presets` for mode resume. The upgrade test starts with the previous
candidate. Run it again with `--stable` to cover the last stable release.

## Architecture invariants (do not break)

[Structural tests](../test/pin-invariants.test.mjs) enforce single ownership
of sensitive decisions. [Integration tests](../test/security-integration.test.mjs)
check the behavior. Look for duplicate implementations before changing a test.

### Extensions and tools

- **Extension order matters.** Installer and preload run `checkExtensionManifest`.
  Require `files.ts` so Pi cannot fall back to host file access. `mode.ts`
  applies the profile before `sandbox.ts` reads it last.
- **Keep previews in the UI.** [Tool rows](../extensions/tool-output.ts)
  measure columns including wraps and use Pi's theme, click regions and
  expand key. Use the recorded diff. Pi's original edit header can open
  a file on the host. Preserve notices, history, schemas and model output.
  [Summaries](../extensions/tool-status.ts) use `details.pion` with a text
  fallback. Refresh rows when budgeting removes an already drawn image.
- **The host owns slash commands.** Only human input can invoke them.
  [Tab completion](../lib/startup-editor.mjs) uses the existing editor so
  the cursor and undo history survive startup. Keep argument completion
  free of subprocesses, network and slow disk work.
- **Worker calls stay in-session.** Use `ctx.modelRegistry` and
  `ctx.executeTool` for active, allowed tools. The [batch](../extensions/subagent.ts)
  owns retries, slots and a serial tool queue. [Workers](../extensions/subagent-worker.ts)
  own messages, limits and reports. Only completed worker turns count
  toward overwrite checks. Stop serial editing after the first failure.
- **Limit workers per server.** Read `maxSubagents` only from user settings.
  `saveMaxSubagents` edits a single value and verifies the parsed result.
  Preserve comments and stable tool schemas for prompt reuse. On recognized
  memory errors halve slots from the starting concurrency once per group.
  Release the slot and retry ahead of new tasks. A lone worker cannot benefit
  from waiting. Recheck `isOutOfMemory` after server updates.
- **Reserve reporting space.** Check before every request. Budget worker
  results with `reportTokens` free. Ask once after a tool by appending to
  the last message. On overflow, retry once without the newest results
  and mark incomplete. Size all reports from the parent's remaining room.
  Keep changing budgets out of the system prompt.
- **Charge output once per assistant turn.** Trim only `toolResult` at
  `message_end` after diagnostics and before persistence. Nested calls
  need the same budget in the worker, including pending results. Keep a
  fitting image or charge its omission notice. Enforce the outgoing limit.
- **Preserve diagnostics.** Capture a failure prefix from the sandboxed
  stream in non-enumerable details. Never reopen logs on the host.
  Translate `SandboxTimeoutError` only at the Bash adapter. Test tail,
  cancellation and cleanup. Fold identical lines before progress frames.
  Compare at most eight complete results for repeats. Charge references.
  Keep reads and permission notes intact.
- **Measure prompt changes.** Explicit paths help discovery. Extra prompts
  to batch calls or explain exit codes haven't reliably helped. Test the
  actual status Pion receives. Appending `echo $?` masks a failed command.

### Paths and permissions

| Decision | Owner and rule |
|---|---|
| Containment | [paths.mjs](../lib/paths.mjs) owns `isWithin`, `insideRoots`, `fixedPart`, `gone` and `present`. Include the root and handle `/`. Use `TEMP_FOLDERS` from profiles. Warn when `opensHome` applies. |
| Network | `allowedDomains` in `sandbox-policy.mjs` merges session and policy rules for shell, web and display. Use `effectiveMode` for enforcement. `getMode` reads a saved preference. |
| Grants | [exceptions.mjs](../lib/exceptions.mjs) owns kinds, scopes, secret keys and storage. List, add and revoke through `userExceptions`, `addException` and `removeException`. |
| Authorization | `authorizeFile` and `commandHostNeeds` return testable verdicts. Extensions prompt only when allowed. |
| Refusals | `grant` returns a structured `Refusal`. Remember only `byUser` for hosts and reads. Skip ineligible paths to offer the next one. Cache refusals always suppress repeats. |
| Profiles | `materializeProfile` reads once with `readJsonChecked` and writes changes only. Warn on rebuild. Never silently replace malformed JSON while saving a grant. |
| Notices | `fewNotices` prioritizes exposures marked with `onNotice(message, true)`. Use `blockedWrite` for paths denied as a precaution. Keep print and JSON warnings on stderr and omit private names. |

`observe` supplies one filesystem observation to `buildRuntimeConfig` and
`sameLook`. Re-resolve links on refresh. Compare home and, before macOS
commands, protected ancestors. Pass dangling links explicitly. Avoid
reusing observations between commands or repeating scans in one evaluation.
Keep `!`, `!!` and model calls on the same check. Return shell operations
before waiting for checks or the `/changes` snapshot so Pi can track the
command. Use the shell's abort signal in `exec`. A slow macOS recheck may
use a worker with the original session repositories. Discard its result on
cancellation or changes to the session, policy or grants.

[Sandbox policy](../lib/sandbox-policy.mjs) composes Git, secret and home
rules. Keep those builders independent. Leave `writeRoots` here so
`doctor` can still run when loading the sandbox engine fails.

### Profiles and restarts

- Keep `/permissions` read-only. Distinguish effective access from grants.
  Use `effectivePolicy`, `folderAccess`, `projectFolders` and `userExceptions`.
  Show sanitized, bounded refusals for the exact project only.
- Validate profile and organization lists with `stringArray`. Reconciliation
  restores defaults, retains grants and preserves denials. Explicit
  `retractedDomains` and identifiable superseded runtime roots are deliberate
  exceptions. Keep `~/.context/auth.json` denied and protect the shared store.
- Send active project, session ID and absolute transcript path over the
  private child channel. Under the project lock, check the header ID,
  final newline and latest Sensitive marker before changing modes, enabling
  Git Ask or saving a marker. A failed marker write must restore the project
  settings. Always allow Git revocation. Check the chat again after child
  exit and before a fork or clone.
  Recompute policy and reopen that file.
  Before the first turn, carry the chat's Sensitive lock separately from
  launch-wide flags. Keep an absent `--session` destination across reloads
  of that chat only. Otherwise resume unsaved chats by ID.
  Preserve `--no-session` and confirm any unsaved loss. Never substitute a
  different chat. [Restart arguments](../lib/restart-args.mjs) strip old
  selectors, names, prompts and attachments. Only unsaved titles need to
  travel with the restart. Test with Pi's parser.
- If policy interrupts session startup, finish recording missing Sensitive
  markers for the same chat on a successful sandbox retry. Keep tools
  blocked if the transcript changed or saving fails.
- Disable automatic terminal resume tokens. Build the copyable `pion --session`
  hint from safe flags only. Retain review, tools, exclusions, strict secrets,
  provider and exact model. Omit review's generated tool list. Original
  arguments may include keys. Use `ctx.cwd` after project switches and
  `sessionManager.getCwd()` for share checks.

## Verifying changes

Test editor, completion and provider changes through Pi's loader and
[the extension fixture](../test/extension-fixture.mjs). Invoke individual
handlers unless you intend to start the real sandbox. Use both operating
systems for permission changes.

### Dependency updates

1. Review exact production pins, licenses, [notices](../NOTICE), the
   [reference table](reference.md#built-on), `lib/pi.LICENSE` and
   `lib/pi-sandbox.LICENSE`. Check `npm audit --omit=dev` and
   `npm audit --prefix scripts/typebox --omit=optional` even on green CI.
   Review overrides on every bump. Pi and Pion need the same
   minimatch for model policy and share a single Undici version. Check
   upstream advisories as well as npm audit. The sandbox pin uses `zod/v3` through
   Zod 4. Check the actual API in use.
2. Prefer public exports. Keep Pi internals in `lib/pi-{models,tools,session,credentials}.mjs`
   and paths in `extension-check.mjs`. Test the modular CLI's class identity,
   import rewriting under the loader, completion hooks and a registered
   model from `readStoredCredential`. A loading provider can still yield
   an empty picker.
3. Review [runtime patches](../lib/runtime-patches.mjs) against upstream.
   Verify exact versions and whole-file hashes before and after. Keep
   `?` and brackets literal, Pion in charge of dotfiles and Git rules,
   and Linux log monitoring off. Review matching, mounts, cleanup and
   default network options. Runtime verification must reject unknown code.
   After `npm ci --ignore-scripts` apply `node lib/runtime-patches.mjs`.
4. Test Pion's copyable resume hint on saved and unsaved chats and paths
   with spaces. Plain Pi must keep its own hint. Revisit upstream launcher
   support before carrying the patch forward.
5. [Classify every built-in tool](../test/tool-coverage.test.mjs) exactly
   once as guarded, sandboxed or excluded. Check bundled extensions
   separately, including MCP. Run [pin checks](../test/pin-invariants.test.mjs)
   and the real [release checks](#release-checks).
6. Test clean development and `npm ci --omit=dev --omit=peer` builds.
   [Staging](../scripts/stage-runtime.mjs) trims regular files only.
   [TypeBox](../scripts/bundle-typebox.mjs) uses a separate build lock
   in `scripts/typebox`. Keep all nine entry points, the license and
   shared type identities. Remove the bundler before the swap.
   Recheck CLI, RPC, library and Node SDK entry points, including
   `@google/genai` fallbacks and protobufjs. Review builds over 52 MiB
   or 130 packages. Test a disposable install with the commands below.

```sh
node --import ./test/isolate-home.mjs test/installed-runtime.mjs "$HOME/.pion/dist"
PION_TEST_ROOT="$HOME/.pion/dist" node test/launcher-acceptance.mjs
```

### Projects and repositories

- **Authenticated Git** belongs to the interactive parent's `git_remote`.
  Accept only `fetch` and `push`. Reauthorize in the executor. The
  [sandbox side](../lib/git-remote.mjs) inspects the checkout, packs
  commits and updates one tracking ref. Recheck exact target, session,
  policy and grants after approval and DNS. A footer snapshot is for
  display only.
- **[Trusted transport](../lib/git-transport.mjs)** runs Git in a disposable
  private bare repository under the protected agent folder. Never pass a
  checkout path or hooks to host Git. Pin the public address, verify the
  SSH host key and fix the target. Review outgoing commit IDs there.
  Require both ancestry and an exact remote lease. A missing tip allows
  explicit branch creation only.
- Stop both ends of a cancelled, failed or oversized pack stream. Hold
  the final chunk until producer success. `index-pack` can finish early.
  Enforce the receive file limit and `fetch.unpackLimit=1`. Exercise local
  Git fixtures without personal credentials on both systems.
- **`/changes <path>`** rechecks access around scoped status and before
  display. Read worktree and captured blob concurrently in separate
  bounded sandboxes. Cancel and await both on failure. For submodule
  pointers compare HEAD with the parent index only. Never enter a
  nested checkout for that comparison.
- **Repository discovery** runs once per session in the project. Reset
  `sandboxState.repositories` on start. Keep writable grants subject to
  [their own limits](reference.md#where-commands-may-write). Walk past
  detected repositories. Beyond 200, close extra project Git directories
  or refuse writes to an oversized added folder. Keep `config.lock` usable.
- Protect parents with `foldersAround` on macOS. Document absent-path
  limits on Linux. For [nested repositories](../lib/nested-repositories.mjs),
  parse a bounded, unlinked regular index directly each time. Incomplete
  means unknown. Warn about unexpected gitlinks. Never invoke host Git
  to check the working copy.

### Session instructions

Keep stable prefixes to preserve server caches. A hit still depends on
the server, model, tools and retained cache.

- For Glimmer on oMLX, keep the initial template date in session metadata.
  Older chats use the last successful request. Append a hidden update on
  a new local day. Respect existing template overrides and other providers.
  Check the wire format with `--presets`.
- `instructionsUpdate` shortens Pi's documentation list only for new
  default prompts. Preserve older choices across compaction and leave
  custom prompts alone.
- The grant in `sandbox.json` controls access. `folders.json` is discovery
  only. Send added folders and changed instructions as messages and remind
  after compaction with `triggerTurn: false`. Never automatically elevate
  an added folder's instructions to project authority.
- [Project instructions](../lib/project-instructions.mjs) compare Pi's
  rendering with the active conversation. Use only already checked files,
  quote them safely and respect `supportsMidConvoSystemMessages`. When
  holding a prompt section, the earlier text stays visible to the model.
  Offer a new chat for a clean start. Fall back to Pi's own prompt if its
  format changes. Test against the real renderer.

### Filesystem protections

- On macOS `foldersWithSecrets` pins ancestors against moves before each
  command. Include `node_modules` and `.git`. On an incomplete scan or
  unrepresentable path, extend filename denials across writable roots.
  Keep explicit protections for directory clones, process info and
  terminal devices. Test effects on a real host.
- A path is absent only for `ENOENT` or `ENOTDIR`. Treat unlistable trees
  as closed. Preserve ripgrep errors. Pass dangling links through the rule
  builders and protect future targets where supported.
- Protect Git config, hooks, common directories, linked worktrees and
  all of `.git/modules`. Use `isGitProtectedPath` in file tools. Keep
  `GIT_CONFIG_GLOBAL` pointed at an existing global config or `/dev/null`.
  Set safe directories explicitly and filter numbered Git settings together.
- Test the owning tool after adding a credential denial. For example
  `HF_TOKEN_PATH=/dev/null` allows anonymous downloads. Check
  `NETWORK_OFF_BY_POLICY` on each engine update.

## Known upstream quirks

A production install can omit `.bin/pi`. Rebuild the link from Pi's bin
manifest and restore executable mode on `bin/pion`. Recheck package names
on upgrades. If npm fails during rollback in an existing tree, reproduce
in a fresh checkout. The [earlier design notes](https://github.com/jongstra/pion/blob/v0.9.4/docs/developing.md)
include historical measurements and approaches already tried.

### Tool call recovery

Keep original messages and errors in the session. Never execute text or
rename a rejected tool. [Recovery](../extensions/tool-call-repair.ts)
distinguishes two paths.

- Text with call markup and a known active tool near either end gets one
  reminder per user turn. Consult the session projection across resumes.
- Only a fully rejected turn of doubled names with matching errors can
  be omitted from retry context. Stop after four consecutive turns.
  Workers check their own messages. Test [detection](../test/tool-call-repair.test.mjs)
  and [the extension](../test/extension-tool-call-repair.test.mjs).

### Linux and macOS

Test host contents and side effects. Linux can mask a file as empty or
a folder with a temporary filesystem. Successful writes there may vanish.
macOS often reports an error instead.

On Linux expand wildcard write denials to existing paths at refresh and
resolve final symlinks before mounting, including WSL links. Keep lexical
checks for file tools. Missing paths can appear during a command. Wait for
proxy readiness and clean child mounts before parents after overlapping
commands settle. Run Linux checks as an ordinary user. See
[platform limits](reference.md#known-gaps-and-limitations).

## Pion-owned authorization

### Launcher and project isolation

- Keep [the launcher](../lib/launcher.mjs) in Node. The shell checks Node
  and uses `exec`. Help works before configuration checks. Parse Pion flags
  once, respecting Pi's values and `--`. Combine exclusions before passing
  them on. Enforce review in both the tool set and guard.
- Launch modular `dist/cli.js` so the mandatory [preload](../lib/runtime.mjs)
  wraps the same instances. Refuse other entries. Only overlap local client
  imports with the sandbox probe. Authorization still precedes use.
- For a [fresh chat](../lib/startup-input.mjs), Pi owns raw mode from
  the start. The [preview](../lib/pi-input.mjs) uses Pi's key parser, undo
  groups and submit rules. Skip autocomplete scans until Pi installs a
  provider. Keep the first prompt independent of progress text.
  Replay input once, encoding a standalone Esc explicitly so it can't
  combine with the next letter. Never replay into a picker or a restart.
  Keep commands as drafts. Queue one cancellable message until Pi asks
  for input after initialization.
- Scope the optional Node bytecode cache to a private, marked install.
  Only interactive launches create it. Respect Node's own cache settings.
  Preserve the package root write deny,
  measure cold and warm starts separately and discard the cache on upgrade.
- A fresh [model list](../lib/model-discovery.mjs) can overlap Pi imports
  after policy validation. Wait for selection on `--resume`.
  Defer proxy settings and key commands to Pi.
  Discard the result if the profile, endpoints or credentials change.
- Filter `--only-provider` before startup, credentials and discovery.
  Intersect saved approvals with the provider and exact model on every
  request. Model lists need only the provider restriction.
- Carry budgets across restarts. [Transport](../lib/model-transport.mjs)
  reserves each attempt synchronously, including workers and retries.
  Propagate cancellation to fetches and sandboxed process groups. Report
  limits on stderr.
- Keep `--no-approve`, `--no-extensions` and `--no-mcp`. Refuse `--approve`.
  Only project `.pi/policy.json` can change settings, by tightening.
  [Pin session storage](../lib/session-folder.mjs) against project
  `sessionDir` because Pi reads it before checking trust. Linux omits
  placeholders for absent `.pi`, `.agents` and `.env`. Revisit this if
  repository resources ever become trusted.
- Check the recorded working directory on local chat lookup. Pi can map
  different projects to one folder. On a Pi upgrade, verify the [runtime
  patches](../lib/runtime-patches.mjs) against both local and global pickers.
  A fork or clone must retain the stronger Sensitive setting even when
  its copied history stops before that setting was recorded.
- [Changes](../lib/changes.mjs) uses a shared snapshot before the first
  mutating tool. Record successful edits including workers. Treat session
  entries as metadata only. Use sandboxed Git, a temporary Git directory,
  read-only index and literal pathspecs. Handle unborn HEAD, an empty
  prefix and incomplete status. Resolve and recheck paths after awaits
  and picker choices. Claim a clean tree only on complete status.

### Model requests and sandbox startup

- Use explicit capabilities for images. Unknown or conflicting metadata
  stays text-only unless configured by exact ID. Honor `images.blockImages`
  in workers too. Check actual requests with `--vision`.
- Respect `lmStudioMetadata: false` even with `PION_LMS_PROVIDER`.
  Identify the server before asking for credentials. Send
  `enable_tools: false` to Unsloth Studio only. Keep server-side tools off
  and recheck its defaults on upgrades.
- Filter the pinned ModelRuntime. Check `prepareRequest` before and after
  authentication for both streaming paths. Pi can swallow request-hook
  errors. Reject redirects within the model's async transport scope.
- [Sandbox state](../lib/sandbox-state.mjs) shares the manager, readiness
  and session allowances via a global symbol across loaders. Use
  [one runner](../lib/sandbox-exec.mjs) for agent subprocesses. Fix the
  shell, filter the environment and bound execution. Release each
  successful wrap exactly once, including launch failures. Failed wraps
  clean themselves up.
- The interactive [startup scan](../lib/sandbox-scan.mjs) builds rules in a
  worker. Keep the editor responsive and hold commands until binding finishes.
  Only the main thread applies the rules. Check early Enter, Tab completion
  and normal submission together when changing Pi.
- Require a fixed `true` probe through that runner within ten seconds of
  initialization. Block tools and requests until success. Refresh can reuse
  readiness. Reinitialization must probe again. `/doctor` reports the
  session's real status and unresolved limitations. Standalone `doctor`
  stays offline and cannot certify a live sandbox.

### Policy and audit logs

- `effectivePolicy` applies denials first. `readPolicy` combines organization,
  machine, user and project restrictions. A malformed policy stops startup.
  A read grant never becomes an OS exception to a denial. Only the fixed
  public environment templates get read exceptions. Exclude write grants
  inside read-denied paths.
- Resolve rule prefixes with `resolvePolicyPattern`. Only `*` is special.
  Keep Pi's own installation path free of `?`. Domain rules use
  `canonicalHost` and `canonicalRule`. A wildcard covers strict subdomains
  only. Compare and save the same normalized name.
- Search through `extensions/search.ts`. Positive ripgrep globs can defeat
  Git ignores. Narrow by type and filter matches. Apply exclusions to
  nested secrets, hidden paths and Git metadata.
- [Audit](../lib/audit.mjs) keeps human decisions separate from denials
  so repeated requests cannot displace them. Log proxy refusals too.
  Record bounded paths, hosts and Pion reasons. Exclude full URLs, commands
  and file contents. Keep logs local and rotation independent.

### File access and display

1. **Authorize one path.** [The authorizer](../lib/authorize.mjs) owns
   read, write and edit decisions, including read denials on writes.
   Use Pi's `resolveReadPath` for equivalent spellings. Only CLI attachments
   strip `@`. Recheck after each prompt and await. Scope secret allowances
   by tool and real path. Denied and ask-first patterns stay disjoint.
   Strict secrets also changes effective command rules.
2. **Check host reads separately.** [Context files](../lib/context-files.mjs)
   must pass policy at the real destination. Discard Pi's unchecked reads,
   reopen without links and check attachment targets. Use `os.type()` for
   kernel flags. Preserve raw paths for decisions.
3. **Open in the sandbox.** [File operations](../lib/sandbox-files.mjs)
   use one open for detection and content. Stream with backpressure.
   Verify the end marker and 100 MiB limit even for short reads. Bound idle
   time and reject special files. Keep listings NUL-delimited.
4. **Protect edits and replacements.** Hold the original descriptor while
   Pi matches. Recheck access, identity and bytes before writing. Cancel on
   refresh and close in `finally`. [The writer](../lib/save-file.mjs)
   verifies writability, link count, version and length. Stage a private
   sibling, preserve owner and ordinary mode, sync and rename. Never
   truncate on failure. Linux needs existing bind targets. A single-file
   mount cannot be replaced this way.
5. **Preserve overwrite evidence.** `inspectWriteTarget` checks a real
   regular file without following links. Reconstruct content from complete
   reads, writes and exact edits in the active history. Match warnings to
   the same file version in an earlier turn. Bind each one-use approval
   to validated arguments, path and version including absence. Call IDs can
   repeat. Recheck before staging and rename. Host-side `writeTemplate`
   must reject links throughout the path, detect competing changes and
   create exclusively.
6. **Filter before drawing.** Use [terminal filtering](../lib/terminal-output.mjs)
   for both screens, caches and side output. Handle whole control sequences
   and allow only Pi-rendered images. Use `shown` in questions, `visible`
   in notices. Refuse unrepresentable targets and invalid host syntax.
   Keep the host edit preview off with `argsComplete: false`.

### Network rules

- [Live network](../lib/live-network.mjs) caps access at the last applied
  settings. Compare effective rules before operations. A confirmed grant
  adds only that rule. A session switch drops temporary grants while
  retaining the ceiling.
- [Web requests](../lib/web.mjs) use a fresh dispatcher per redirect.
  Supply only checked addresses and retain the hostname for TLS and HTTP.
  Load Pi's pinned Undici on demand. Reconcile web tools on session start
  and tree changes without overriding CLI choices. Restricted allows
  search. Fetch requires Open.
- Open's `*` means public only. Strip it before the runtime. Route decisions
  through `decideHost` and [address rules](../lib/address.mjs). Handle
  unknown hosts at connection time. Serialize prompts and refuse without
  a UI. Never offer metadata or link-local targets. Closed suspends
  exceptions. Retain the [DNS caveat](reference.md#known-gaps-and-limitations).
- macOS local binding needs an explicit session or project grant. It covers
  all local ports. Suspend it in Closed. Linux has separate loopback.

### Writable folders and home protection

- Default to project and temporary writes. Make an owner-only session
  folder with `mkdtemp` under `/tmp`, set `CLAUDE_CODE_TMPDIR` and remove
  it on shutdown. Drop old blanket cache grants. [Cache offers](../lib/cache-offer.mjs)
  can propose a single subfolder after failure. Always require approval.
- A grant can be redirected. Validate `writeRoots` and `leadsOut` against
  physical locations, including wildcard matches. Pin roots. Share the
  resolved set across a synchronous check and verify again before host
  template writes. A redirected path cannot create a new exception.
- [Home protection](../lib/home-content.mjs) builds explicit denies and
  reevaluates before commands. Keep project, tools and approved folders
  reachable while protecting siblings along each path. Group only safe
  common prefixes on macOS. Avoid broad SDK exceptions for home-level
  directories. Maintain separate credential denials.
- Recheck tool links that cross writable locations. Require reciprocal
  worktree pointers and bounded regular-file reads. Command text and
  diagnostics help offer permissions. Only the effective rules and OS
  enforce access.
