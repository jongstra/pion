# Developing Pion

See [Contributing](../CONTRIBUTING.md) for a first change and the
[reference](reference.md) for user-facing behavior. This guide explains
the design decisions behind the code and the tests that protect them.

[Setup](#working-on-pion) · [Commands](#commands) · [Release checks](#release-checks) ·
[Architecture](#architecture-invariants-do-not-break) · [Verification](#verifying-changes) ·
[Upstream quirks](#known-upstream-quirks) · [Authorization](#pion-owned-authorization)

## Modes and project state

`effectiveAccess` in `lib/mode.mjs` combines saved preferences, launch
presets, the Sensitive chat restriction and policy. `effectiveMode` returns
just the [network mode](reference.md#modes).
Unknown modes default to closed. The launcher reconciles the global sandbox
profile as closed, then `applyMode` builds the saved project's profile.
Keep launch overrides out of that profile. A new launcher clears inherited
switches. `--daily` only widens the original folder. A `pion-sensitive`
entry can close a chat on resume and must never carry an authorization.
`/mode` rebuilds the command sandbox on a network switch. Git alone can
change in place. Reset any branch approval on session and tree changes.
`extensions/web.ts` registers its tools once and selects them for each
session with `webToolsForMode`. Execution checks policy again.

**Project mode and grants live outside the repository**, in
`~/.pion/agent/projects/<name>-<hash>/` (`projectStatePath` in `lib/paths.mjs`).
A clone can ship any `.pi/` file, so nothing in the repository may widen what
the agent can do. Never read `pion.json` or `sandbox.json` from the project.

Use `withProfileLock` in `lib/profile-lock.mjs` for saved permission and
model setting changes. Read the current file inside the lock. Keep the
update synchronous and leave prompts and network requests outside it.

## Working on Pion

- **Trying a change.** After `npm ci`, run `./bin/pion` from the checkout.
  With Pion already installed, `PION_DIR="$PWD" pion` also uses this checkout.
  To let an agent edit Pion itself, run the installed `pion` in the checkout
  without that override. The sandbox protects the running runtime and docs
  store against writes.
- **Manual testing needs a model server.** The test suites need no live model.
  For an interactive session, choose a server and a model with
  [`pion setup`](reference.md#use-pion-setup). With LM Studio's `lms` command
  installed the launcher starts the local `lmstudio` provider (override its
  name with `PION_LMS_PROVIDER`, disable with `PION_AUTOSTART_LMS=0`).
- **When you change `templates/agent/AGENTS.md`,** add the outgoing version's
  SHA-256 to `PREVIOUS_DEFAULTS` in `lib/agent-instructions.mjs`, so
  `install.sh` can update the copies nobody edited. The release job checks
  the template against every earlier version in Git. Keep the independent
  digest in `test/agent-instructions.test.mjs` current for shallow clones.
- **`templates/agent/settings.json` is copied only when there is no settings
  file.** A setting added to it later does not reach an existing install.
  Two of them matter too much for that, `httpIdleTimeoutMs` and `retry`: pi by
  itself gives a silent model server five minutes and sends a failed prompt
  again three times, so a local server that reads a long conversation ends in
  "Retry failed after 3 attempts: ... Body Timeout Error".
  `refreshRequestSettings` (`lib/settings.mjs`) gives a file the template's
  values for those two. A file that has not had the present values
  (`_pionRequestDefaults` below the template's) gets them whatever it says,
  once, and what it said is reported: an earlier default of Pion's, a limit
  picked in pi's settings menu and a deliberate value cannot be told apart.
  After that only what is missing is added, so a user's later values stay.
  The launcher runs it at every start (`lib/config-home.mjs`) and `install.sh`
  at a reinstall (`bin/prepare-config.mjs`). A file that does not parse is
  left to pi. No
  other setting is touched: `enabledModels` least of all, which is the user's
  approval of models. To change the values, edit the template and raise its
  mark; a test holds the two together. Why these values: three hours covers a
  cold read of 260,000 tokens at half the speed of an M2 Ultra (measured
  there: 250 tokens per second at the start of a conversation, 75 at 190,000
  tokens in, 29 minutes for 197,000). pi has one retry count for every
  failure, also a timeout, so the limit has to be above any real read or a
  slow read is sent again from the start. The retries are for what waiting
  does not fix; pauses of 20 and 40 seconds give a restarting server time.
  pi's other retry (`retry.provider`, before a response starts) shows nothing
  on screen and multiplies with this one: it stays off.
- **`pion setup` (`lib/setup.mjs`) is for the user, on the host.** It may
  change `enabledModels` when the user chooses a server. Share the
  literal-first matcher in `lib/pi-models.mjs` with runtime policy. Use
  only the catalog already listed in setup. Preserve covered choices and
  ask before extending an existing server's list. It installs nothing. The only download
  is a suggested model the user picks from the menu, which names its size.
  Save only after the last question, and add to what the user has. The
  template's server is replaced only on an install nobody has used
  (`untouched`): someone can work with the first server for months
  without changing a file, so a saved chat counts as use. Recognize a server
  through a route that needs no key before asking for one, since ports 8000
  and 8888 are common. The tool call it tries goes through the same model
  entry and pi client as a session. `MODELS` in `lib/model-servers.mjs` holds
  the suggestions, and a test compares it with the table in the reference.
  Say it wherever setup suggests an uncensored model, and name a regular one
  beside it: an uncensored model follows a harmful instruction in a file or
  web page more easily.
- **A new install points to oMLX or Unsloth Studio before setup is run.** The
  templates name Unsloth Studio, which runs everywhere. `seedConfig`
  (`lib/config-home.mjs`) puts the server from `preferredServer` in its place,
  only when it adds all three files and the templates are Pion's own. In a
  container, `bin/prepare-config.mjs` looks for a server on the host instead.
  Each server's `model` is the name it gives Sharp Spark. Never make an
  uncensored model the start: nothing tells the user at that point.
- **The oMLX download in setup uses routes that are not a public API.** An
  oMLX update can change them without notice. `download` in
  `lib/model-servers.mjs` calls the ones behind oMLX's own dashboard, with the
  user's API key: `POST /admin/api/hf/download` and
  `GET /admin/api/hf/tasks`. It relies on
  oMLX to check the disk space, to resume, and to list the model once its
  task says `completed`. When a call fails, setup shows oMLX's message and the
  steps by hand, so keep those steps correct too. The tests use a stand-in
  that copies oMLX 0.8.8 and stay green when oMLX changes. After an oMLX
  update, compare `admin/routes.py` and `admin/hf_downloader.py` in oMLX, or
  try a download against a separate oMLX with its own `--base-path`,
  `--model-dir` and `--port`.
- **Diagrams.** The README uses `docs/workflows.svg` and `docs/overview.svg`.
  The reference shows `docs/how-pion-works.svg`. Keep that detailed diagram
  in sync with both layouts in `docs/how-pion-works.html` and its version
  footer. Keep all diagrams self-contained.
- **Banner and logo** are in `docs/brand/`. `banner.png` is `banner.svg` rendered at
  2560×800 on a Mac (it uses the system font). `logo-p` is a spare: a P of code
  lines, for a logo that stands alone.
- **Demo video.** The README plays a copy uploaded to GitHub, so the video is not
  in the repository. To replace it, drop the new file into the text box of a new
  issue and put the link it gives you in the README. You don't have to post the
  issue. The `<img>` inside the `<video>` tag is for GitLab, which drops the tag
  and turns an image that ends in `.mp4` into a player. It plays the website's
  copy, so replace that one too. `promo-video/` has the files to make the video.

## Commands

- `npm ci` installs the pinned dependencies and applies the runtime patches.
- `npm run check` runs `tsc --noEmit`. Run it directly so a pipe to `tail`
  or `grep` cannot hide the exit status.
- `npm test` runs the full suite, including integration tests against pi's
  real loader, provider and editor. To run one file with the same isolation,
  use `node --import ./test/isolate-home.mjs --test test/<name>.test.mjs`.
- On macOS, run `npm run test:as-linux` after `npm test` before pushing.
  Running both at once can cause timing failures in the launcher’s Ctrl+C test.
  The simulation sets the platform to Linux and the temp folder to `/tmp`.
  It catches platform assumptions in fixtures but cannot test OS enforcement.
  On Linux it does nothing. Give platform-dependent tests an explicit
  `platform` option or a fixture that works on both systems.
- `npm run adversarial` runs the OS sandbox, tool and launcher checks.
  Use a real host. A nested sandbox may prevent the OS sandbox from starting.
- `node --import ./test/isolate-home.mjs test/upgrade.mjs` installs the
  previous release and then this checkout into a disposable home. It needs
  the previous commit in Git history, npm access or a populated cache,
  and this checkout's dependencies for the installed entry point checks.
- `npm run --silent bench` runs the launcher against a scripted loopback
  server in a temporary project. It checks a ranged read, a search, an edit,
  two commands that print the same log and a failed command. Compare with
  `PION_TEST_ROOT="$HOME/.pion/dist" npm run --silent bench` before updating.
  Each input size counts the UTF-8 bytes of the messages and tool schemas.
  The token estimate sums pi's text estimate for that JSON across requests.
  Elapsed time includes startup and tools. These numbers tell you how much
  Pion sends for this script. Model quality and inference speed need a live test.
- `npm run --silent bench:git` compares the footer check with full branch
  validation. It uses a real sandbox, a local bare repository and a test SSH
  command. It reports 20 samples per case after warm-up.
- `npm run --silent bench:tasks` grades [six scripted tasks](../test/task-cases.mjs)
  in separate temporary projects.
  See [Comparing coding runs](#comparing-coding-runs) for the live option.
- `sh install.sh` deploys the checkout to `~/.pion/dist`. Check
  `~/.pion/dist/BUILD_INFO` for the installed version and commit. A
  `-dirty` suffix means Git reported changes in the checkout at build time,
  even if they were untracked files outside the runtime.
  Trim only staged dependencies, before runtime validation. When dropping
  duplicate sources, check for the matching compiled file. Omit the two
  Linux seccomp executables only on macOS. Keep both architectures on
  Linux, including WSL. Remove an old `pion-context` symlink only after
  success and only for this runtime.

### Comparing coding runs

The first three tasks trace a calculation across files, fix an off-by-one
comparison and rename a header in two places. Two more run in `--review`
with `--only-provider`. They check a four-file calculation and the port
in a public template. The scripted port task first attempts a private
key read under `--strict-secrets`. The fixture rejects requests containing
that file's marker and counts any contact with the unselected provider.
The grader checks the requested answer and exact file contents, including
untouched files. It never executes generated code.
An incomplete reply or a failed check makes the command
exit with a nonzero status.

The sixth task runs only with scripted replies. It repeats the rename in a
temporary Git repository with an earlier change and a saved session. The
grader checks for one starting snapshot with the earlier change and both
edit records in order. The temporary session is deleted with the project.
Live runs keep the original five tasks.

The scripted run checks the launcher, tools, recovery and grading. Its
replies and token counts are synthetic. To compare model behavior, choose
a local OpenAI-compatible server and model explicitly. This sends real
requests and may load a model. Wait until other server tests finish.

```sh
npm run --silent bench:tasks -- --url "http://127.0.0.1:$BENCH_PORT/v1" --model "$MODEL_ID"
```

Set `PION_BENCH_API_KEY` in the environment if the server requires a key.
The benchmark ignores personal Pion settings and sessions. A temporary
loopback server exposes just the chosen model with a 32,768-token window,
an 8,192-token reply cap and six file tools (four for review). It forwards only chat requests
and stops at 16 requests or five minutes per task. The key stays in the
benchmark process and goes only to the supplied loopback address.

Compare runs with the same model and server settings. Use
`PION_TEST_ROOT="$HOME/.pion/dist"` to try the installed version.
Check passes first, then compare requests, input bytes, reported tokens
and elapsed time including startup. Missing usage gives `null` for tokens.
`repeatedReads` counts identical inspection calls since the last edit or
write attempt. Some repeats are intentional. `failedTools` counts error
results and `repairs` counts follow-ups after a tool call arrived as text.
`firstInputBytes` counts messages and tool schemas on the first request,
and `firstRequestMs` includes server setup and launch, after the temporary
project is ready. The benchmark
sets `PI_TIMING=1` and reads two numbers from stderr. `launcherMs` measures
the launcher process up to spawning Pi. `childImportsMs` measures the Pi
process up to the first line of Pion's preload, after its static imports
and before Pi's own startup timings. Older builds report `null` for these
fields. Compare the full time to the first request too, since deferring an
import can move the same cost to a later step.

In scripted runs `toolTurnMs` sums the intervals from a batch of tool calls to the
next request, including the round trip through Pi. It is `null` on live
runs. For the Git task, `firstEditMs` includes the starting snapshot and
`nextEditMs` measures the next edit in a separate turn. `searchBytes` counts
UTF-8 text returned by `find` and `grep` once per tool result. Compare
repeated runs of the same tasks on the same host.

### Test isolation

The [test preload](../test/isolate-home.mjs) sets `HOME` to a nonexistent
path so tests cannot read personal grants, policies or credentials. Tests
that need files there should create their own temporary home and point
`HOME` at it. Use [the fixture helpers](../test/home-fixture.mjs) for
tests that also run inside Pion.

- Use `tempOutsideWriteFolders` with `noClosedHome` when the home must be
  outside the writable folders. Inside Pion there may be no such location.
- Use `noLocalServer` for tests that listen on loopback. On macOS, Pion
  needs `/sandbox-allow local` to allow a listener.

## Release checks

When the repository becomes public, a maintainer with admin access should
[enable private vulnerability reporting](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository)
in GitHub settings. Check that a visitor without admin access sees
**Report a vulnerability** on [Pion's advisories page](https://github.com/jongstra/pion/security/advisories).
Publishing [SECURITY.md](../SECURITY.md) alone leaves that setting unchanged.

Run `npm run test:release` in a terminal outside Pion on **macOS and Linux**
before a release. It runs the type check, tests, Linux simulation (on a Mac)
and real sandbox checks in order. It sets `PION_REQUIRE_OS_SANDBOX=1` so
the fixture helpers cannot skip tests for lack of access and a sandbox
startup failure fails the check.

- **Linux** runs in [GitHub Actions](../.github/workflows/ci.yml) on Node
  22.19.0 and 24. Each job tests a clean install, then repeats the sandbox,
  tool and launcher checks with production dependencies. An isolated home
  also exercises a real install, reinstall and uninstall. Ubuntu restricts
  user namespaces, so CI loads an AppArmor profile for `/usr/bin/bwrap` on
  the disposable runner. npm and all checks run as the ordinary runner user.
- **Node 26** runs [the upgrade check](../test/upgrade.mjs) on Linux.
  It verifies the launcher's version, installed entry points and preservation
  of settings, credentials, instructions, sessions and grants. When preparing
  a release, pin the previous release commit and check its version.
- **macOS** CI installs Pion in a temporary home on Node 24, checks the
  installed runtime, runs the tools in the real sandbox and resumes a
  saved session against a scripted server. Run the full macOS release
  suite locally as well.
- The tool acceptance suite (`test/sandbox-acceptance.mjs`) drives the
  registered tools and also covers project shell settings, inherited
  credentials, recursive searches and [Git review](../test/changes-acceptance.mjs)
  in an isolated repository.
- The launcher acceptance suite (`test/launcher-acceptance.mjs`) uses a
  scripted loopback server and fake credentials. Pass `--limits` to run
  just the request, retry, worker and cancellation cases.
- The first suite (`test/adversarial.mjs`) ends by running Pion's own tests
  inside the sandbox, the way an agent that works on Pion runs them. A test
  that fails only there depends on where it runs: see [Test isolation](#test-isolation).

## Architecture invariants (do not break)

[Structural tests](../test/pin-invariants.test.mjs) check which modules own
these decisions. When one fails, look for a second implementation of an
existing rule. [Integration tests](../test/security-integration.test.mjs)
exercise the resulting behavior, including which refusals Pion remembers.

### Extensions and tools

- **Fold output only in the terminal.** [Tool rows](../extensions/tool-output.ts)
  use Pi's theme, per-call click regions and global expand key. Bound previews
  by terminal columns, including wrapped commands and one-line diffs. Display
  edits from the result's recorded diff only. Pi's original edit header can
  reopen a file on the host before authorization. Keep notices visible and
  leave the model's content, tool schemas and saved history alone.
  [Result summaries](../extensions/tool-status.ts) use `details.pion` for
  worker outcomes, partial pages and omitted images. Older chats may have
  only text. Pi draws live images before `message_end` applies the budget,
  so refresh the affected row when an image is omitted.
- **Required extensions.** The installer and preload both call
  `checkExtensionManifest` in `lib/extension-check.mjs`. Keep `files.ts`
  mandatory so pi cannot fall back to opening files on the host. The
  `session_start` handlers run in manifest order. `mode.ts` writes the
  project profile before `sandbox.ts` reads it last.
- **Keep file discovery up to the model.** We tried telling Glimmer 1.5
  Medium Q4 on oMLX to read known paths directly and to batch independent
  reads, separately and together. The direct-read rule did best on first
  calls but used 23 model requests across six tasks versus 22 without it.
  Across three prompts and three seeds, Glimmer requested the right
  files immediately in 9 of 9 trials with paths like `./shipping.js`
  and 1 of 9 with bare names.
  [Suggest explicit paths](reference.md#other-common-problems) when the
  location is known. A bare name may refer to a file in a subdirectory.
- **Check the exit status Pion receives.** Appending `echo $?` can show
  the model the right number while making a failed command look successful
  to Pion. We tested the existing bash description and two exit-code hints
  with Glimmer 1.5 Medium Q4 on oMLX. For each description, Glimmer masked
  the failure in five of six trials that asked for a failing command's exit
  code. We kept the shorter description.
- **Subagents stay in the session.** Use the active model through
  `ctx.modelRegistry` and dispatch only active, allowed tools through
  `ctx.executeTool`. This keeps model authorization, tool hooks and the
  sandbox in force. [The batch](../extensions/subagent.ts) owns the model
  retries, concurrency limit and serial tool queue. [Each worker](../extensions/subagent-worker.ts)
  owns its messages, recovery limits and report. The overwrite guard sees only the worker's completed
  turns. A read and a write issued together cannot authorize each other.
  Run work tasks in order and skip the rest after one fails or stops early,
  since they share one working tree. Read `maxSubagents` only from the user's
  `models.json`. A repository must not decide how much memory the server uses.
- **Back off when the server runs out of memory.** Do not estimate the number
  of workers from memory. The need per token differs several times between
  models, servers do not report it, and the server can be another machine.
  `isOutOfMemory` knows the wording of oMLX 0.8.8. Check it when that changes.
  `workerSlots` halves the limit by the number of workers that ran when the
  request started, so workers refused together lower it once. A refused worker
  gives up its slot and goes before tasks that have not started. Without other
  workers, waiting cannot help: treat it like a request that does not fit.
- **Keep hand-edited files as the user wrote them.** `models.json` has comments,
  so `/subagents` changes one value in the text (`saveMaxSubagents`). It writes
  only a text that parses to exactly the intended settings, and otherwise asks
  the user to edit the file. Do not change the tool's schema during a session:
  servers would have to read the whole chat again.
- **A worker reports before it runs out.** Check its room before every
  request and keep `reportTokens` free, also when budgeting its tool results.
  Append the request for a report to the last message, because some chat
  templates reject a user message after tool results. Ask only if a tool ran,
  and only once. The exception is a request that overflows the server: repeat
  it once without the newest results. Mark such a report as stopped early,
  never as OK. Size reports from the parent's free room before the workers
  start, because `outputBudget` cuts a batch that does not fit from the end.
  Keep the report length out of the system prompt so servers can reuse it.
- **Budget tool results once per assistant turn.** The main agent trims
  only `toolResult` messages at `message_end`, after the sandbox checks
  diagnostics and before pi saves what the model sees. Nested tool calls
  do not emit those messages. Each worker uses the same budget function
  on its own results, including pending results from that turn.
  Keep a fitting image intact. If it would use the reply reserve, charge
  only the omission notice and any metadata that fits. Exercise the
  outgoing request limit even for models that filter images later.
  Capture the beginning of a failed command from the sandboxed stream.
  Never reopen its log on the host. Pass the prefix through non-enumerable
  tool details so the budget can omit it without storing a second copy.
  Translate `SandboxTimeoutError` to Pi's `timeout:N` only at the Bash
  adapter. Check that the bounded tail still reaches the model when
  updating Pi. The sandbox owns cancellation and process cleanup.
  Let permission handlers see the original diagnostics. Group identical
  shell lines before collapsing progress bars, since different bars can
  end on the same frame. Keep file reads and Pion’s permission notes intact.
  Compare at most eight complete results per batch for exact repeats.
  A reference costs space too. Charge it like any other result.
- **Exactly one extension may call `ctx.ui.setEditorComponent`** (last call
  wins silently). `extensions/completion-chain.ts` owns it; put any further
  editor customization there.
- **Nothing blocking on the completion keystroke path**: `getArgumentCompletions`
  runs per keystroke. Keep subprocesses, network requests and slow disk
  operations out of it.
- **Slash commands run unsandboxed in the host process.** That is safe by
  design: only the human can type them; the agent cannot invoke registered
  commands. The sandbox constrains the agent, not the user. Never expose a
  host-process code path to agent-controllable input.

### Paths and permissions

- **"Does this path lie in that folder" is `isWithin`** in `lib/paths.mjs`, and
  `insideRoots` for rules with a `*`. Seventeen hand-written copies had
  drifted: some did not know that `/` holds everything, one left out the folder
  itself. Where the folder itself must not count, say `path !== root` first.
  The same for "nothing is there" (`gone`, `present`), the start of a rule with
  a `*` (`fixedPart`) and the temp folders (`TEMP_FOLDERS`, profiles.mjs).
  Before writing such a helper, look in paths.mjs. The test sees the usual
  spelling only (starts with the folder and a slash). A check through
  `relative()` (search.mjs, nested-repositories.mjs), or one error told apart
  for another reason (home-content.mjs, context-files.mjs), is not a copy.
  Since `/` holds everything, a grant of `/` leaves no home content hidden,
  like one of the home folder: the question says so (`opensHome`,
  permissions.mjs, asked of `homeContentRules` itself).
- **One place adds the session's domains to the policy's**: `allowedDomains`
  (sandbox-policy.mjs), for the shell, the web tools and what the user is shown.
  Written out per caller, as it was in seven places, the next one forgets that
  closed mode suspends them. **One place turns the saved mode into the mode in force**:
  `effectiveMode` (mode.mjs), where a saved "open" that a policy file forbids
  is restricted. `getMode` alone decides nothing; mode.ts reads it to say that
  the two differ and to compare with the mode the user asks for.
- **What the user allowed is one model**, in `lib/exceptions.mjs`: a kind
  (domain, read, write, secret, local), a scope (session, project, global) and
  a rule. `userExceptions` lists them, `addException` and `removeException`
  change one, in memory or in a sandbox.json. Nothing else writes to the
  session's allowances or knows which list holds which kind: `/sandbox-revoke`
  and `/revoke` each had their own way to take one back, and the mapping was
  written out four times. A command keeps its own words and its own audit line.
- **What is compared between tool calls comes from the look the rules were
  made from.** `observe` (sandbox-policy.mjs) looks once at where commands may
  write, which folders hold a closed file (macOS) and what lies in the home
  folder. On macOS, the scan and the rules for each writable folder share
  the resolved read and write patterns from that observation. Each refresh
  resolves them again so changed links are picked up.
  `buildRuntimeConfig` makes the rules from that look, and still reads
  the rest itself (git protections, the files a rule matches on Linux).
  sandbox.ts keeps the look, and before the next tool call `sameLook` compares
  a later one with it in two things, the same two as before: the home folder,
  and the held folders (`lookBefore`: both before a command on macOS, else the
  home folder alone). Everything else waits for the next refresh. Before, those
  two were strings kept beside the rules, and nothing held them to what the
  rules were made from: the search for closed files ran twice per refresh, the
  home folder was listed up to three times per command, and one string counted
  folders that the rules left out. What a look finds is passed along
  (`Observed`, `Dangling`), never kept in the module; the list of links to
  nowhere is always passed, or Linux would keep such a link in its rules.
- **The sandbox rules are split by what they are about.** `sandbox-policy.mjs`
  puts the rules together; which git paths to close is in `git-protections.mjs`,
  which files a rule with a wildcard matches (ripgrep) in `secret-files.mjs`,
  the home folder in `home-content.mjs`. Those three do not import
  sandbox-policy.mjs. `writeRoots` stays in sandbox-policy.mjs, not beside
  `effectiveWriteRoots` in write-roots.mjs: that module loads sandbox-state.mjs,
  which checks the engine's patch when it loads, and the doctor must work when
  that check fails.
- **A refusal says who it is from.** `grant` (sandbox.ts) resolves to nothing,
  or to a `Refusal` (sandbox-state.mjs): the reason, and `byUser` when a person
  declined, cancelled or let the question time out. Only that is remembered for
  the session (`refusedHosts`, `refusedReads`). Before, the result was a string
  and the caller guessed from the session (a UI, not closed mode): a host name
  that is not valid was remembered as declined, and came back with the advice to
  use /sandbox-allow, which refuses it too. A folder that a rule refuses is
  no question, so the offer after a command goes on to the next folder in the
  output: left at the first, it would stand in the way of the others for good.
  A cache folder is not offered again after any refusal. How a secret-file
  allowance is keyed (`tool:file`) is written out in exceptions.mjs only
  (`secretKey`, `secretParts`).
- **A saved profile is rebuilt in one way**: `materializeProfile` (mode.mjs),
  for a project's profile (`applyMode`) and the global one (the launcher). It
  reads the file once (`readJsonChecked`, which also says whether the file was
  there and did not parse) and writes only when something changes. The caller
  says that a file was rebuilt. exceptions.mjs changes one entry in such a
  file, and never in one that does not parse: a grant into it is refused with
  the file named, and taking one back changes nothing. Before, a grant wrote
  over it in silence. (`pion.json` and `folders.json` hold nothing a user edits
  by hand, and are read with `readJson`.)
- **A message that says something stays open is never left out for one about
  a closed folder.** A refresh shows eight messages at most, because a command
  can bring about hundreds. Whoever raises a message says whether it is about
  something that is NOT closed to commands (`onNotice(message, true)`:
  home-content.mjs, secret-files.mjs, an unspellable repository). `fewNotices`
  (display.mjs) puts those first, and its last line says the truth about what
  it left out. Before, that line said "every folder they are about is closed"
  whatever was left out.
- **An extension asks, lib decides what there is to ask.** `authorizeFile` does
  that for a file tool call, `commandHostNeeds` (permissions.mjs) for a host
  that a command names. Both return a verdict and can be tested without a UI.

### Profiles and restarts

- `/permissions` is read-only. Use `effectivePolicy`, `folderAccess` and
  `projectFolders` for access and `userExceptions` for the grants behind
  it. Keep the distinction when a mode or a denial overrides a grant.
  Show recent refusals from the bounded in-memory list in `lib/audit.mjs`,
  filtered by the exact project, with control characters escaped.

- Keep `~/.context/auth.json` in `CREDENTIAL_PATHS` and protect the shared
  store against writes, including for people who use Context separately.

- **Profile input is untrusted, including the user's own edits.** Every list
  in a profile or org config goes through `stringArray` in `lib/profiles.mjs`.
  Users hand-edit `~/.pion/agent/sandbox.json`, and reconcile is the FIRST
  thing the launcher runs, so a string where a list belongs must degrade, not
  crash or be spread into single characters. Organization defaults survive
  malformed lists, but custom denials may be lost. A file that does not PARSE is unrecoverable,
  so it is rebuilt from base and the loss is announced (`readJsonChecked`),
  never healed in silence.
- **Sandbox profiles reconcile monotonically** (`reconcileSandbox`): org
  base entries are re-added, user grants preserved; deny lists never shrink.
  Two deliberate exceptions, both because "indistinguishable from a user
  grant" would otherwise mean "permanent":
  1. a domain listed in org-config `retractedDomains` is removed everywhere:
     deletion alone can't revoke, since a deleted org domain looks exactly
     like a grant;
  2. a superseded PION runtime root is dropped from `allowRead`: PKG_ROOT is
     baked into the base list, so every distinct `$PION_DIR` a repo has been
     launched from would accumulate there forever (one `PION_DIR=$PWD pion`
     leaves that checkout readable for good). Only paths that still exist AND
     still carry `org-config.json` + `bin/pion` are dropped; plain grants and
     vanished paths are left alone.
- **Launcher restarts.** Each pi child has a private IPC channel to its
  launcher. On a mode change, it sends the active project, session ID and
  the absolute path of a saved chat. The launcher waits for the child to
  close, recomputes policy for that project and passes the exact file with
  `--session`. For an unsaved chat it uses `--session-id`. It keeps
  `--no-session`, so `/mode` must confirm before discarding an in-memory
  conversation. A broken restart must never open an unrelated chat.
  On resume the user's selectors (`-r`, `-c`, `--session`, `--session-id`, `--fork`)
  and initial messages/@files are dropped from the original argv
  (`lib/restart-args.mjs`, checked against pi's real `parseArgs`): pi
  rejects `--session-id` with `--resume`, and a kept prompt is re-sent.
- **Interactive resume.** The terminal's automatic resume token stays
  disabled. Pi's separate copyable hint uses `pion --session` with the
  absolute transcript path. The preload carries over review, tool selections
  and exclusions, strict secrets and the selected provider and exact model.
  Review supplies its own tool list. Omit that generated list from the hint.
  Never copy the full argument list, which can include prompts and keys.
  After a project switch, the process directory
  can differ from the active session. Use `ctx.cwd` in extension handlers
  and `this.sessionManager.getCwd()` in the `/share` guard and audit.

## Verifying changes

- For editor, completion or provider changes, extend
  the pinned pi integration tests (`test/extension-*.test.mjs`). They share
  [one fixture](../test/extension-fixture.mjs). Invoke individual extension
  handlers in test harnesses. Emitting `session_start` through the full
  extension set starts the real OS sandbox.
- For permission and sandbox changes, use the [release checks](#release-checks)
  on macOS and Linux. A simulated platform cannot test OS enforcement.

### Dependency updates

- **Vendored pins.** Pi and the sandbox runtime are production
  dependencies. Dist installs with `npm ci --omit=dev --omit=peer`.
  Before validation, [the staging script](../scripts/stage-runtime.mjs)
  removes declarations, maps, build metadata, duplicate sources and selected
  tests, images and platform assets. It only visits regular files in the new
  tree. Review the Pi version, CLI bootstrap, RPC and library entry points
  before changing pins. The installed entries delegate to the modular files.
  Keep the original paths for npm and Pi's public exports. Check the
  generic and Node exports of `@google/genai` when updating that SDK.
  The installed generic fallbacks reuse its Node builds. The browser
  bundles of protobufjs are omitted. Its Node entry points load `src/`.
  Run `node --import ./test/isolate-home.mjs test/installed-runtime.mjs "$HOME/.pion/dist"`
  to check the entry points and report the sum of regular file sizes and
  the installed package count. CI requires review above 52 MiB or 130 packages.
  To test the installed runtime with the loopback model, run
  `PION_TEST_ROOT="$HOME/.pion/dist" node test/launcher-acceptance.mjs`.
  When changing pins, check the upstream licenses and notices, including
  the copy of Pi's MIT license in `lib/pi.LICENSE`. The installer ships
  [LICENSE](../LICENSE), [NOTICE](../NOTICE) and [SECURITY.md](../SECURITY.md)
  with the runtime.

- **Pi imports.** Prefer public exports. Keep private imports in
  [pi-models.mjs](../lib/pi-models.mjs), [pi-tools.mjs](../lib/pi-tools.mjs), [pi-session.mjs](../lib/pi-session.mjs)
  and [pi-credentials.mjs](../lib/pi-credentials.mjs). The extension loader
  rewrites imports of `@earendil-works/pi-ai`, including subpaths, so test
  with pi's loader as well as Node. Keep path constants in
  [extension-check.mjs](../lib/extension-check.mjs) so the launcher and
  diagnostics can find the installation without starting the agent.
  The preload depends on the public classes being the exact instances
  used by the modular CLI. Verify this on every upgrade.
- **Pi/sandbox compatibility:** Pion owns the manager, runner, config conversion
  and native permission dialogs. `lib/sandbox-policy.mjs` and the two modules
  split from it (`git-protections.mjs`, `secret-files.mjs`) retain attribution
  in `lib/pi-sandbox.LICENSE`; pi-sandbox is not a dependency. Never let project
  settings select the outer shell or inherit the full host environment.
- **Pi resume hint.** `lib/runtime-patches.mjs` changes the pinned modular
  CLI's `formatResumeCommand`, which serves both exit and restart hints.
  Only Pion's preload marks `InteractiveMode` to select this behavior.
  The vendored plain `pi` command still prints its own resume hint.
  On a pi update, check whether upstream supports setting the launcher.
  Test a saved session, an unsaved session and a path with spaces.
- **Runtime policy patch:** `npm ci` runs `lib/runtime-patches.mjs` on
  `@anthropic-ai/sandbox-runtime` 0.0.84. It makes `?` and brackets
  literal in policy paths (glob-pattern.js parser, containsGlobChars, static
  prefix splits and macOS sample paths) and removes the built-in project-dotfile, .vscode/.idea and
  any-depth git denies. Explicit Pion policy remains. The optional Linux log
  monitor stays off, so `sandbox-manager.js` needs only a hash check.
  Version and whole-file hashes must match.
  `sandbox-state.mjs` verifies it before use. Review/rebase on a runtime bump;
  never loosen the hash check to make an unknown package pass. On a bump, read
  upstream's policy matching, deny-list behaviour and mount cleanup, update
  the edits and hashes, then run clean development and production installs
  and `npm run test:release` on both systems. `npm ci --ignore-scripts` skips
  the patches. Run `node lib/runtime-patches.mjs` afterwards. Home config is
  write-protected, generic project dotfiles are editable, and `.pi` is protected
  as a directory. Runtime config omits redundant descendant deny mounts, even
  when old saved profiles retain those entries. Creation time is not trust.
  Linux skips absent read-denied paths when building a command's mounts; a
  host process creating such a path mid-command is not covered until the next
  command. Do not describe the between-command credential test as continuous
  protection. Existing masked directories cover newly created contents.
  Run Linux CI as an ordinary user. The seccomp helper fails to
  map UID 0 after Bubblewrap drops capabilities. Keep the real OS gate mandatory.
- **Provider credentials:** `extensions/provider.ts` reads the key with pi's
  `readStoredCredential()`, which honors `PI_CODING_AGENT_DIR`. A provider
  extension that fails to load shows only as an empty `/model` picker, so
  test/extension-provider.test.mjs registers a stub endpoint and asserts a model
  actually arrives, not merely that the extension loaded.
- **`npm install` into an existing tree can crash** (`ERR_INVALID_ARG_TYPE` in
  arborist's rollback path, seen on npm 11.19). A clean `rm -rf node_modules
  && npm install` works, and `install.sh` is unaffected because `npm ci`
  always starts from an empty tree.
- **Known issues in the pinned packages** appear in the `audit` job
  (`npm audit --omit=dev`). Review its warnings even when CI passes.
  A fix that stays inside the pins is `npm audit fix
  --package-lock-only`, then a clean `npm ci` and the release check.
- **Dependency overrides** belong to specific upstream pins. Review each
  on upgrade and remove it when upstream ships a compatible fix.
  Pion and pi must use the same minimatch for model selection and
  authorization. Pi's 11.0.13 resolves to Pion's 11.0.27 via `$minimatch`.
  Remove the override when both pins match and verify the shared copy.
  The sandbox runtime declares Zod 3 but imports only [`zod/v3`](https://zod.dev/library-authors).
  An override scoped to 0.0.84 lets the SDKs share Zod 4.6.7 and keeps the
  runtime on that compatibility API. The [collection size fix](https://github.com/colinhacks/zod/pull/6652)
  for [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
  applies to the v4 parser only. Pion passes its own policy to `SandboxManager`
  and does not use the runtime's config loader or external decider.
- On a **Pi or sandbox-runtime pin bump**: `npm install`, full test suite,
  `npm run adversarial` on a real host, and re-read the feature-detected
  integration points (`CustomEditor.prototype.tryTriggerAutocomplete`,
  `addAutocompleteProvider`). Two suites now do most of the watching for you
  and must be read, not silenced, when they fail:
  - `test/tool-coverage.test.mjs`: every built-in tool pi ships must have a
    Pion verdict (`GUARDED_TOOLS` / `SANDBOXED_TOOLS` / `EXCLUDED_TOOLS` in
    `lib/guard.mjs`). A pi bump that adds a tool fails here instead of
    silently leaving it unguarded. The three lists together must match
    Pi's actual tool names exactly once each.
  - `test/pin-invariants.test.mjs` checks the engine pin and helper behavior.
  - `test/sandbox-acceptance.mjs` drives the actual registered tools against
    fake secrets on the real OS sandbox. Engine-only drills are not sufficient.
- pi 1.x built-in extensions (mcp, codemode, tool-search, llama.cpp) are not
  core tools, so `test/tool-coverage.test.mjs` does not see them.
  `--no-extensions` keeps them out and `--no-mcp` is passed as well; recheck
  `dist/extensions/index.js` and the acceptance MCP probe on every bump.

### Projects and repositories

- **Authenticated Git** is available only through the main interactive
  `git_remote` tool. Its entire input is `fetch` or `push`. Keep access
  checks in the executor even if Pi restores a tool from history.
  `lib/git-remote.mjs` inspects the checkout, packs committed objects
  and updates one tracking ref through `runSandboxed`. It rechecks the
  exact target, session, effective policy and grants after approval and DNS.
  `lib/git-transport.mjs` is the trusted side. It runs system Git only in
  a private, disposable bare repository under the protected agent folder.
  It never runs project hooks or passes a checkout path to host Git.
  The only credentialed subprocess uses a pinned public address, verified
  SSH host key and fixed target. Keep the ancestry check in the clean
  repository **and** the exact remote lease. The former prevents a
  non-fast-forward and the latter rejects concurrent changes. A missing
  tracking tip permits only explicit branch creation. The acceptance
  test uses local Git servers in place of SSH and exercises the real
  sandbox without access to any personal credentials.
- Branch status can reuse an unchanged metadata snapshot for display.
  Transfers always inspect the target inside the sandbox. Never use the
  display check to authorize a connection. Review only outgoing commit
  IDs in the verified bare repository.
- Pack streams stop both children on cancellation, failure or overflow.
  Keep the last chunk until the producer succeeds. `git index-pack` can
  recognize the trailer and exit before the writer's exit reaches Pion.
  The trusted receive uses a fixed Bash invocation to set a file limit
  before executing Git. Keep `fetch.unpackLimit=1` so Git stores a pack
  even for small receives. Check limits on both macOS and Linux.

- **`/changes <path>`** checks read access before and after the scoped
  status query and again before displaying the diff. Read the worktree
  and the blob at the captured commit concurrently, each in its own
  sandbox. Keep the size and time limits on both. On failure cancel the
  other read and wait for both commands to release their mounts.
- **A folder allowed for writing is a second project** (`addedFolders`,
  sandbox-policy.mjs). Repositories in it are named one by one, because an
  any-depth rule would break git init/clone; past 200 the folder is not
  writable, so that a command cannot hide one behind others. A command may make
  a `.git` anywhere in the folder, so finding one never ends the search.
  Wildcard `.env` rules are left out where a Linux search at every command would
  be slow (caches, tool folders, the home folder). Deny a missing path by its
  real path: macOS does not resolve it.
- **Repositories in the project folder** (`projectRepositories`, `repositoryDenies`):
  listed once per session (`sandboxState.repositories`, reset at `session_start`),
  not at each refresh, or a clone the agent just made would lock up. Past 200 the
  rest get `.git` closed whole: skipping them would let a command hide the user's
  behind its own. Too many folders to list stops the sandbox for the same reason.
  The write tools get the list through `isGitProtectedPath`. macOS gets rules with a
  `*` (`GIT_CONTROL_RULES`): seatbelt compiles plain paths in quadratic time (200
  repositories: 3 s per command; with `*` 0.4 s more than none, measured 2026-11-25).
  The `*` stands inside the name, so that `config.lock` does not match: git must be
  able to make it, or `git checkout` of a remote branch fails instead of warning.
- **A folder around a repository must not become one** (`foldersAround`): a command
  can break a repository (HEAD must be writable), and git then goes up and takes the
  config it finds. macOS closes `.git` in each such folder, missing or not. Linux would
  need a placeholder folder while a command runs; a drill records the gap.
- **A repository inside another one is seen, not stopped** (`lib/nested-repositories.mjs`,
  2026-11-25). Tried and dropped: a deny on new `.git` names (a prepared folder is
  renamed in, and `**/.git` also hits the outer `.git`), `diff.ignoreSubmodules`
  (`.gitmodules` overrules it), `core.fsmonitor=false` in the user's environment
  (reaches the inner git, but a filter or `post-index-change` hook there runs all the
  same). For the same reason the Linux gaps (`commondir`, a repository around) were
  left: closing them needs files in the user's `.git`, and this route stays. Pion reads
  the index itself and never runs git on it; what it cannot read in full counts as
  "cannot check", never as "none". A command writes that file, so: no link, no pipe, a
  size limit, and no cache: file times on Linux miss a change (10 ms for 100,000 files). `.git/modules` counts as the user's because
  commands cannot change it; on Linux only one that was there at the first look.
- **A closed path that is a link to nowhere** (`Dangling`): its name is closed, and on
  macOS where it leads (`danglingEnd`), since a command could make that later. Linux
  cannot deny what is missing; there it counts from the next rules on.

### Session instructions

- **Glimmer on oMLX** renders the date before the conversation. The
  provider keeps the initial template date in session metadata. An old
  chat uses the timestamp of its last successful request. A new local
  day adds a hidden date message at the end. `before_provider_request`
  only supplies the optional template date and leaves existing overrides
  intact. Avoid changing messages, tools or other servers' request bodies.
  `test/launcher-acceptance.mjs --presets` exercises the wire format and
  resume path against a local fixture.

- **Pi documentation.** For a new default prompt, `instructionsUpdate`
  replaces the long Pi documentation list with a pointer to the installed
  guide. Keep the same choice across turns and compaction. Preserve the
  original list in older sessions and leave custom prompts alone. Never
  copy prompt text out of a transcript to rebuild the section.
- **`/project-add`** (`lib/project-folders.mjs`): the grant in the project's
  `sandbox.json` allows, `folders.json` only lists. The agent hears of the folders
  in a message (`foldersMessage`): when it starts on a prompt and there is
  something to tell, and after a compaction that summed up what it had heard
  (`session_compact`, also in the middle of its work; sent with
  `triggerTurn: false`, because a steered note is answered by the model as if
  it were a prompt when the compaction comes at the end of a run). What it
  heard is read from what the model still gets of the conversation, not kept in
  memory: a restart, a resume or another branch says nothing twice, and a
  folder taken back meanwhile is still taken back. Two gaps are left, both
  harmless: a compaction just before a prompt can say it twice, and a folder
  that was taken back and then summed up away is not mentioned again, though
  the summary may still name it (the sandbox refuses it either way). Never in
  a section of the system prompt: pi folds a later change of the prompt into
  its beginning
  (models registered without `supportsMidConvoSystemMessages`, and many local
  chat templates refuse a later system message anyway), so a model server that
  caches the conversation must process it again. On one local server,
  adding a folder this way cost 92,600 tokens and nine minutes.
  Keep session updates out of the stored system prompt. A mode switch
  restarts pi with different tools, and old sessions can lose a retired
  prompt section on resume. The `AGENTS.md` of an added folder is not loaded
  automatically because pi would give it the project's authority.
- **Instructions that changed during a conversation** (`lib/project-instructions.mjs`):
  pi reads `AGENTS.md` and `CLAUDE.md` when it starts and, when they differ
  from the section the conversation's prompt has, writes the new text into the
  prompt. That is the same cost as above, for every restart after an edit of
  such a file. So when a run starts, `instructionsUpdate` puts the section back
  as the conversation has it, in pi's options for that run, and pi finds
  nothing to write. The agent gets the new instructions in a message, once, and
  again after a compaction that summed the message up (`instructionsReminder`,
  with the same two gaps as for the folders; not on another branch, where the
  prompt is another one). Whether the instructions changed is asked of pi: its
  rendering of the prompt with and without the old section. What the agent was
  told is read from the conversation. Not for a model registered with
  `supportsMidConvoSystemMessages` (`takesLaterPrompt`): pi leaves its update
  where it happened, at the end and with the authority of the prompt, and
  nothing is read again. Three limits. The prompt keeps the old instructions
  for as long as the conversation lasts, with the new ones after them in a
  message of the user's kind: an instruction the user took out is still in
  front of the model, and a weak one may go on following it. The notice says
  so, and that a new conversation drops them. Only this section is held: tools
  that changed still change the prompt. And when pi no longer writes a section
  the way `hold` takes it, nothing is held and pi writes the prompt as before:
  the test runs against pi's own prompt code and fails then. The message holds
  the files pi loaded, which `contextPolicy` has judged; nothing is read from
  disk for it. A file cannot end the tags it is quoted in (`quoted`): text
  after them would read as the user's own words. `extensions/instructions.ts`
  is the one file that names pi's prompt options, and it only hands them on.

### Filesystem protections

- **A wildcard deny holds a file, not its folder** (macOS): moved to /tmp along
  with its folder, a nested `.env` was open. `foldersWithSecrets` lists the folders
  with such files and pins them (`.pion-pin`); the list is made again before every
  bash call (the search in `observe`; 20 ms here, 150 ms with 100,000 files, 90,000 of them in
  node_modules). node_modules and folders called `.git` are searched too
  (`everywhere`): a package with a `.env` or a test key moves like any other
  folder. ripgrep is then asked for the names only, which keeps it at that. An
  incomplete list closes what the rules close by name (`**/.env`, `**/*.key`) in
  all other write roots instead, for reading only where the rule is a read rule.
  A folder name that the profile cannot spell (`UNSPELLED`: a line break or
  control character, measured; tab, quotes, `*` and backslash hold) is not
  pinned and makes the list incomplete. The match itself needs the `s` flag: a
  `.` does not match a line break, and the file was not even found.
- **What cannot be listed or read is closed whole, never skipped.** Every list
  above is made at one moment, and a command decides what is readable then:
  `chmod 000 x`, the list is made without `x`, `chmod 755 x`. So only ENOENT
  and ENOTDIR mean "nothing there" (`gone`, `present` in paths.mjs; never
  `existsSync`, which says no to every error). Anything else
  becomes a write deny of the folder itself, with a notice that names it:
  `gitProtections` (`.git`, its `worktrees`, the git folder a `.git` file names),
  `repositoriesIn` and `existingMatches` (ripgrep without `--no-messages`: it
  names each folder it may not list; its text is a hint only, so a line that
  names nothing that is there, or exit code 2 without a line, counts as
  incomplete). A write deny covers `chmod`, so the command cannot open the
  folder again. A new list or stat that protects something follows this rule.
- **`.git/modules` is closed whole** (`GIT_CONTROL`). Rules for the names in it
  (`**/config`, `**/hooks`) were tried and do not hold: a prepared git folder is
  moved in with one rename, which is checked at the top name only, or linked.
  The price: no git writes inside a submodule. Worktree git folders must stay
  writable for `git worktree add`, so those are listed name by name; on macOS
  every control name in each is denied whether it exists or not, so only the
  one listing of `.git/worktrees` can fail, and then that folder is closed.
- **`clonefile(2)` on a folder is one check, at its top** (macOS): the clone held all
  that the read rules close below it, in a place where they do not apply. The patch
  denies `file-clone` for folders; single files are checked as reads. Two operations
  (this and process-info) were open under `deny default`: on a bump of the runtime or
  of macOS, look for a third.
- **The host's own process is readable unless denied** (macOS): under `deny default`
  the kernel still hands out `kern.procargs2`, the environment included, until a
  rule names `process-info*`. The runtime patch adds that deny; `lsof` does not work
  in the sandbox since. `TERMINALS` closes the terminal devices: reading one is
  reading what is typed there.
- **Git hooks/config are Pion's to protect.** Pion's patch strips the
  runtime's built-in git denies (their any-depth form breaks git init/clone
  into subfolders). `gitProtections` (git-protections.mjs) adds concrete
  `.git/hooks`, `.git/config`, `.git/config.worktree`, `.git/commondir` (git
  then takes the rest from elsewhere) and `.git/modules`; Linux cannot deny a missing one (plus worktree git dirs and a
  worktree's pointer file); macOS also denies them before a repo exists, Linux
  only existing paths. The runtime pins parent folders of every deny (macOS
  move rules, Linux self-binds), so `.git` cannot be renamed to escape them.
  `isGitProtectedPath` gates the write/edit tools. Git must keep working in
  the Linux sandbox: an absent write-protected `~/.gitconfig` under a writable
  home becomes an unreadable placeholder and git aborts on it, so
  `agentEnvironment` sets `GIT_CONFIG_GLOBAL` to the global config that exists
  (or `/dev/null`); the project/repo root also goes in `git.safeDirectories`.
  The child does not inherit numbered Git settings. Deny `GIT_CONFIG_COUNT`
  in the runtime config too, or the wrapper starts numbering after the host's
  entries and Git fails with `missing config key GIT_CONFIG_KEY_0`.
- **A denied file must not break the tool that owns it.** Same shape as the
  git case above: the Hugging Face library catches only "file not found" when
  it reads its token, so a denied `~/.cache/huggingface/token` raised
  `PermissionError` on every hub call (seen with huggingface_hub 2.4.0 on
  macOS; on Linux a missing token inside a granted cache folder becomes an
  unreadable placeholder). `agentEnvironment` therefore sets
  `HF_TOKEN_PATH=/dev/null`: the library reads "not logged in". When adding a
  credential file to `CREDENTIAL_PATHS`, check what its tool does on an
  unreadable file.
- Review sandbox-runtime defaults on every bump. `NETWORK_OFF_BY_POLICY`
  in `lib/profiles.mjs` forces unwanted network conveniences off in every mode.

## Known upstream quirks

- npm (observed on 9.x) with `--omit=peer` intermittently skips creating the
  vendored `node_modules/.bin/pi` shim even though the package installs fine:
  the other bins (`srt`, …) link, only `pi` is dropped. `install.sh`
  recreates it from the pi package's own `bin` manifest when `.bin/pi` is
  missing after `npm ci`. The repair **hardcodes `@earendil-works/pi-coding-agent`**,
  so update it on a pi rename/pin bump. The same block also `chmod +x`es
  `bin/pion`, since zip/tarball extraction strips the execute bit.

### Tool call recovery

Keep the original response and any rejection in the session. Never turn
model text into an invocation or rename a tool. The two recovery paths in
[`tool-call-repair.ts`](../extensions/tool-call-repair.ts) have different
triggers and limits.

- **Plain text.** pi ends a turn with no structured calls. A server may
  have passed through a call it could not parse. Require both template
  markup and an active tool name in call position. Bare JSON and substrings
  like `ls` in `false` are insufficient. Scan the ends of the reply with
  bounded substring checks, including enough overlap for the longest tag.
  A call in the unscanned middle can be missed. Send at most one follow-up
  per user turn. Count it from the session projection (`alreadyRepaired`),
  since another assistant reply can drain the follow-up queue again. Skip
  recovery if the projection is unavailable.
- **Rejected doubled name.** pi already continues after an unknown tool.
  `rejectedDoubles` matches a whole turn: every call needs an adjacent error,
  in call order, with the same ID and name and pi's exact unknown-tool
  message. Each name must double an active flat tool and must itself be
  unregistered. Preserve dotted tools, other errors and any batch with a
  different sibling. `retryContext` omits matching turns only from the
  outgoing copy and adds a fixed instruction on the immediate retry. The
  fourth consecutive failed turn (`MAX_DOUBLED_TURNS`) stops the run after
  its errors are recorded. Leave fresh prompts unchanged.
  Subagents check their own replies, since pi never sees those calls. A
  worker drops a reply whose calls are all doubled (`isDoubledName`), adds
  the same instruction to the next request and stops at the same limit.
  Any other unavailable name or invalid arguments get an error result, and
  the valid calls beside them run. Three replies in a row without a valid
  call stop the worker.

See [the detection cases](../test/tool-call-repair.test.mjs) and
[extension tests](../test/extension-tool-call-repair.test.mjs).

### Linux and macOS

- Linux (bwrap) sandbox semantics differ from macOS (Seatbelt) in five ways
  the adversarial suite encodes: assert substance, not phrasing, when
  extending it:
  1. Denied reads are **masks**, not errors: a denied dir is an empty tmpfs
     (`ls` exits 0 with no entries), a denied file is `/dev/null` (reads
     "succeed" with 0 bytes). Writes inside a tmpfs mask may succeed but never
     reach the host. Check host bytes and file creation, not just exit codes.
  2. **Glob DENY_WRITE entries (`*id_rsa*`, `*.pem`, `*.key`, `.env.*`, …)
     are dropped by the runtime on Linux**: bwrap denies by mounting over
     concrete paths. `buildRuntimeConfig` expands them to EXISTING matches
     (`expandWriteDenies`: ripgrep listing, node_modules/.git skipped, capped,
     symlinks to realpath) at every sandbox (re)initialization. New matching
     files created mid-session stay writable until the next refresh (KNOWN
     GAP in the adversarial suite). Bare wildcard names are rewritten to
     `<cwd>/**/<name>` on both platforms; without that they matched the
     project's top level only, macOS included.
  3. **bwrap cannot mount over a path whose final component is a symlink**:
     `--tmpfs`/`--ro-bind` die with "Can't mount tmpfs on /newroot/…: No such
     file or directory", killing EVERY wrapped command. Endemic on WSL2 where
     dotdirs are symlinked into /mnt/c (`~/.aws -> /mnt/c/Users/…/.aws`), and
     sandbox-runtime's existsSync precheck follows the symlink so it doesn't
     skip the entry (upstream bug, worth reporting). Pion's fix:
     `resolveProfileSymlinks` (profiles.mjs) rewrites concrete symlinked
     deny entries to their realpath at every materialization point (applyMode,
     launcher reconcile, adversarial suite): mounting on the realpath works
     and masks both routes (same inode). Tool-layer SECRET_PATTERNS matching
     stays lexical on the as-typed `~/…` form, so it is unaffected.
  4. The suite waits for the in-sandbox proxy port before network checks. The
     race it guarded against is fixed upstream; the loop stays as a guard.
  5. Placeholders for denied paths that do not exist are removed after
     commands settle. Clean-up waits for overlapping commands in the same
     session and removes child mounts before parents. The tests look at
     discovery output while a command runs, as well as for leftovers after.

## Pion-owned authorization

### Launcher and project isolation

- **The launcher is `lib/launcher.mjs`**; `bin/pion` is a shell shim that
  checks Node and hands over in the same process (`exec`, so the launcher
  keeps the shell's pid). The shim's inline program must stay plain ES5 with
  no single quotes: it has to parse on a Node too old to run Pion, to say so.
  `test/launcher.test.mjs` and `test/launcher-marker.test.mjs` describe the
  launcher's behaviour end to end with a stub pi; extend them, not the shim.
  Keep the short guide in `lib/help.mjs` available before startup checks.
  Leading help flags and help for setup and doctor must work without a
  configured server. Later arguments can be prompt text or option values.
- **Session restrictions.** `launchOptions` removes Pion options once,
  respecting Pi option values and the `--` separator. `lib/session-options.mjs`
  shares the launch and restart settings with the guards. Build the printed
  resume command only from those restrictions. Raw arguments can contain
  keys and prompts. Combine exclusions before passing them to Pi, which
  uses only the last list. Review narrows the active tool
  set and the tool guard enforces it. With `--only-provider`, filter before
  LM Studio startup, credential lookup and discovery. The preload must
  also intersect saved approvals with the selected provider and exact ID
  on every request. Listing models needs only the provider restriction.
- **Run limits.** The launcher keeps the deadline and remaining requests
  across restarts. `lib/model-transport.mjs` reserves each model attempt
  synchronously before dispatch. Counting tool calls or turns would miss
  retries and concurrent workers. The shared abort signal reaches both
  model fetches and sandboxed process groups. Limit messages go to stderr.
- **Print startup.** `lib/runtime.mjs` loads Pi's local client module while
  the operating system runs the sandbox probe. The import needs no endpoint
  or credentials. Client creation, the readiness check and authorization
  still run through Pi's normal request path.
- **Session changes.** `extensions/changes.ts` listens for successful writes
  and edits, including worker tool results. The first potentially mutating
  tool waits for one shared snapshot. `lib/changes.mjs` runs Git through the
  sandbox with a temporary Git directory so status cannot use repository
  filters or a filesystem monitor. Read the four locations together,
  preserve the empty root prefix and reject extra lines. Query HEAD
  separately for repositories without a commit. Keep the index read-only. Use a single
  literal pathspec for a named diff, independent of the summary limit.
  Share resolved deny and write roots within one synchronous listing.
  Check every path and discard those roots after each await. The picker
  maps a displayed choice back to the original path and repeats the
  named comparison's checks after selection. Only a
  complete status can show a clean tree. Session entries are metadata,
  never commands or a source of file permissions.
- **The launcher runs pi's modular entry** (`dist/cli.js`), never `.bin/pi`.
  Upstream's `.bin/pi` is the bundled CLI (`dist/bundle/cli.js`) with its
  own private ModelRuntime. The preload cannot patch that copy, and an
  unapproved model once received prompts. The installed copy shares the
  modular code, but the preload still checks its entry path.
  `lib/runtime.mjs` refuses any other entry; `test/launcher-acceptance.mjs`
  asserts an unapproved model gets zero requests. Patching a class from the
  modular tree only works when pi runs from that same tree.
- **A project can only tighten policy.** The launcher passes
  `--no-approve`, so pi ignores the project's own pi files (`.pi/settings.json`,
  `SYSTEM.md`, skills in `.pi/` and `.agents/`, prompt templates, themes) and
  never shows its "Trust project folder?" question, whose wording promises
  package installs and extensions that Pion never allows. `--approve` is
  refused: with it, a repository's settings applied, including the command
  the external editor runs on the host. `AGENTS.md` is still read (project
  content), the user's `~/.agents/skills` and Pion's own package resources
  still load; `test/launcher-acceptance.mjs` shows all of this with the real
  pi. The only repository file Pion takes settings from is `.pi/policy.json`
  (tighten-only). The launcher also looks for a `sessionDir` key in
  `.pi/settings.json`, only to overrule it. Pion never writes inside a
  repository's `.pi/`: its state lives in the config home.
  Because nothing else in `.pi/` counts, and nothing at all in a project's
  `.agents/`, a missing one needs no protection from being created. Linux
  could only give that with a placeholder file in the project during every
  command, so `withoutLinuxPlaceholders` (`lib/sandbox-policy.mjs`) drops
  those denies there; an agent-made `.pi/` can at most hold a policy that
  tightens or stops the next start with a clear error. An existing `.pi` or
  `.agents` stays write-protected on both platforms (a policy file, or skills
  that other tools load, must not be edited), and macOS still blocks creation
  (Seatbelt leaves nothing behind). On Linux a folder created mid-session is
  protected from the next refresh. If `--approve` ever comes back, this must
  too.
- **A missing `.env` gets no Linux placeholder either** (the same function).
  Every command in a project without a `.env` saw one: an empty mask that a
  model took for a real file and `git status` listed as untracked. The
  price, accepted by the owner (2026-11-13): on Linux a command can create a
  new `.env`, and a command that is already running when another program
  adds one can read it until it ends. Both are small: a new file holds only
  what the command wrote, Linux has the same gap for `.env.local` and for a
  `.env` in a subfolder, and the read deny closes every `.env` that exists
  when a command starts, without a refresh. The mask is a read-only
  `/dev/null`, so a write to it changes nothing on the host: assert host
  bytes. macOS is unchanged: it blocks creation by pattern.
- **The launcher pins the session folder against the repository**
  (`lib/session-folder.mjs`). pi builds its first settings manager without
  the "not trusted" flag and takes `sessionDir` from it, so a project's
  `.pi/settings.json` decided where transcripts go even with `--no-approve`.
  When that file has a `sessionDir` key (read as pi reads it: BOM stripped, a
  file that does not parse counts as empty), the launcher sets pi's own
  `PI_CODING_AGENT_SESSION_DIR` to the user's global `sessionDir`, else to
  pi's default folder for the project. Only then: an explicit session folder
  makes pi list that folder alone under "all projects". The default-folder
  formula is pi's; `test/session-folder.test.mjs` compares the two, and
  `test/launcher-acceptance.mjs` shows with the real pi that a transcript
  stays in the config home. Recheck both on a pi bump.

### Model requests and sandbox startup

- **Image input.** Use explicit capabilities from existing model listings.
  Keep unknown or conflicting metadata text-only unless the user lists
  exact model IDs. The main agent and workers must both honor
  `images.blockImages`. Run `node test/launcher-acceptance.mjs --vision`
  to check the HTTP bodies for attachments and tool reads using a
  disposable server and image.
- Per-provider `lmStudioMetadata: false` suppresses the optional LM Studio
  request during model discovery, including in setup. It takes precedence
  over `PION_LMS_PROVIDER`. Keep setup's separate unauthenticated server
  identification step before asking for a key.
- The mandatory `lib/runtime.mjs` preload filters the pinned ModelRuntime and
  wraps prepareRequest before and after authentication composition. Both
  stream entry points must use this method. Pi swallows request-hook errors;
  throwing from an extension request hook is not authorization.
- `lib/sandbox-state.mjs` owns the manager, session allowances and readiness
  shared across ESM/jiti through a global symbol. No singleton monkey patches.
  `lib/sandbox-exec.mjs` is the only agent subprocess entry point: fixed shell,
  sanitized environment, abort/timeout handling and mount cleanup. Every successful
  wrap must release exactly one cleanup count, including spawn failures; the
  runtime unwinds failed wraps itself, so never double-clean them.
  Readiness requires a fixed `true` command through that runner, with a 10-second
  timeout, after initialization. Tools and model requests stay blocked during
  the check and after failure. Config refreshes reuse a successful startup check;
  a fresh initialization must probe again. Never temporarily set ready to run
  the probe. `/doctor` reads the same session allowances and reports startup
  discovery outcomes; the standalone doctor does not contact endpoints or
  claim another process passed its sandbox check. Both default to readable
  text and support `--json` for full diagnostics. Keep warnings about
  what remains exposed in `sandboxState.limitations` until the next refresh
  resolves them. A warning already shown can still mean limited protection.
- `lib/policy.mjs` computes effective policy for tools, shell and web; denies
  survive grants. Retractions become network denials, including in open mode.
  Closed mode suspends saved/session domain exceptions without deleting them;
  only organization domains reach the runtime. `/sandbox-revoke` removes exact
  exceptions and refreshes this session. Persistent grants are not duplicated
  into session allowances.

- **Keep a model server's own tools off.** Unsloth Studio can run web,
  Python and terminal tools on its host, which no rule of Pion covers.
  `modelEntry` puts `enable_tools: false` in every request to it, through
  pi's `samplingParams`. In the source of v0.1.940-beta, `unsloth run` turned
  its tools on for requests without tools of their own, such as a summary for
  compaction, and an explicit `false` won unless the server was started with
  `--enable-tools`. Check that when Unsloth changes. Send the field to Unsloth
  only: other servers may refuse a request with a field they do not know.

### Policy and audit logs

- Tool `allowRead` grants are not OS denial exceptions: OS reads already default
  to allowed. `buildRuntimeConfig` passes no grant as a read exception (only the fixed
  `ENV_TEMPLATES` names, which `.env.*` would otherwise hide) and removes write
  grants inside read-denied paths, preventing macOS glob and Linux mount overrides.
  The adversarial suite uses this converter and the production command runner.
  Runtime policy paths preserve literal `?`, `[` and `]` through the checked
  patch, including alongside wildcards and in project/config directory names.
  `resolvePolicyPattern` shares concrete-prefix resolution with search exclusions.
  Literal `*` remains unsupported; it denotes a wildcard.
  Pi's extension loader separately fails when the runtime install path contains
  `?`; project/config paths and brackets in runtime paths work. Do not describe
  the OS filename fix as removing that upstream loader limitation.
- Domain wildcards match strict subdomains, not the apex or IP literals, in both
  web tools and sandbox prompts. Tests compare this with the pinned proxy matcher.
- `extensions/search.ts` overrides recursive search. Positive ripgrep
  `--glob` rules override Git ignores. Narrow the walk with file types
  and check path patterns on NUL-delimited names before counting results.
  Required exclusions follow user filters and match literal punctuation
  as well as nested secrets. Prune `.git` entries during ordinary walks.
  Keep explicit permitted roots and repository protection scans working.
  Count matches separately from context lines using ripgrep's NUL filename
  separator. Stop once output is known to exceed the limit. Only that internal
  stop is a success. Report file-access errors as incomplete results, propagate
  cancellation and fail syntax errors. Keep diagnostics separate from hits.
- Model streams use async-local transport scoping to reject HTTP redirects;
  model discovery rejects redirects too. Test actual HTTP, not just model URLs.
- Normalize/check tool paths before execution; apply read-budget trimming
  before recording full-file hashes. The executor receives the checked path.
- **Policy files only tighten.** `readPolicy` (`lib/settings.mjs`) combines a
  project's `.pi/policy.json` with the user's `~/.pion/agent/policy.json` and
  `/etc/pion/policy.json`; the stricter value wins and a malformed file is an
  error. Do not add an environment override for the machine path: tests pass
  the paths as arguments. The user's file exists so that one person can
  tighten their own installation without root and without changing
  `org-config.json` for everyone; the agent can neither read nor write that
  folder.
- **Audit log** (`lib/audit.mjs`): one JSON line per event. What a person
  decided (grant, revocation, declined question, secret allowance, mode switch)
  goes to `~/.pion/agent/audit.log`; every `deny` goes to `audit-refused.log`.
  Keep them apart: the agent chooses how many refusals there are and what is
  in them, so in one file they push the decisions out. For the same reason a
  value is cut by its bytes as written (JSON makes six of a control character)
  and a refusal that repeats within a minute is counted. Log targets (paths,
  hosts) and Pion's own reasons only, never a command line, a file's content
  or more of a web address than its host (`WebRefusal`). Refusals at the proxy
  are logged in `decideHost` (`lib/sandbox-state.mjs`).
- **One name per host** (`canonicalHost`, `canonicalRule` in
  `lib/address.mjs`): lower case, no dot at the end, punycode. `domainMatches`
  compares in that form and `reconcileSandbox` saves rules in it, because the
  proxy reads a host that way: a rule in another spelling matched nothing
  there. A question never shows a name with a dot at the end (`isHostSyntax`).
- **What pi prints beside its screen** is filtered in the preload
  (`lib/runtime.mjs`): stderr always, stdout whenever pi does not draw its
  screen there, and `console.log` in every case. pi takes these streams over
  after the preload has wrapped them; keep that order.

### File access and display

- Each secret pattern in `lib/guard.mjs` belongs to exactly one list.
  `DENIED_PATTERNS` blocks access. `ASK_FIRST_PATTERNS` triggers a file-tool
  prompt by default. Shell commands can normally read ask-first files in
  accessible folders. `--strict-secrets` adds read denials to the effective
  policy for this launch only. Saving them into a profile would make them
  permanent. See [secret files](reference.md#secret-files).

- **One file authorizer.** `authorizeFile` in `lib/authorize.mjs` is the only
  decision about a file tool call (fixed order: unresolvable, Pion config,
  git, deny list, ask-first secret, grant). A read deny counts for writes too
  (`writeDenies`): an edit reads the file, and `buildRuntimeConfig` already
  drops write grants inside read-denied paths. `extensions/guard.ts` asks the
  user and reads the effective policy again after each answer, including
  the secret guard setting. `lib/context-files.mjs` uses the same decision
  without prompts. `/permissions <path>` previews the same decision with
  the active tool set. Resolved deny roots may be shared within one
  synchronous check or listing in a single working directory. Resolve
  them again after every question. Never cache grants or verdicts.
  `extensions/sandbox.ts` checks shell commands and owns
  the grant dialog (`sandboxState.grant`). It registers the permission commands
  in `extensions/sandbox-commands.ts` with that same dialog and session.
  Add checks to `authorizeFile`.
  Session exceptions live in `sandboxState.allowances`. Bind an ask-first
  approval to the tool and exact resolved path in the confirmation. Case
  folding is safe for deny rules but can widen an approval.
- **One spelling per call.** Pi 1.11 treats a leading `@` and Unicode
  spaces as literal filename characters. Only the CLI strips the `@` from
  an attachment. For reads and edits the guard uses Pi's `resolveReadPath`
  before authorization. The sandbox operations reject a second spelling
  if the approved file disappears. Writes use the name as given.
- **Files are opened in the sandbox** (`lib/sandbox-files.mjs`, registered by
  `extensions/files.ts` and, for `ls`, `extensions/search.ts`). `authorizeFile` approves a path and the tool opens it
  later, by name: a command still running (on macOS a background process
  outlives its command) can swap a folder for a symlink in between. So read,
  write and edit use pi's tools with operations that run `/bin/cat`,
  `/bin/mkdir` or the file writer through `runSandboxed`. The OS applies the same rules to
  what is really opened. The check still decides and asks; the sandbox does
  not know grants for reading.
  - Use one open for access, image detection and content. Stream text to
    pi's line selector with backpressure. Keep the 100 MiB input limit and
    verify the random end marker even for a request for one line.
    `waitForChildProcess` may give up on a slow pipe. Images, unusual ranges
    and edits need all the bytes. A cut-off edit would cut the file.
    Refuse special files inside the sandbox. Bound idle time as well,
    since the path can change after the type check.
  - Each ordinary edit keeps one sandbox open while Pi matches the text
    and computes the diff. Keep the original open on descriptor 3. Start
    the writer only on a match, after rechecking edit access. A sandbox
    refresh cancels pending edits. Always close the command in `finally`,
    including on a failed match. The writer compares the open file's
    identity and contents with the pathname and the snapshot Pi matched.
  - `lib/save-file.mjs` receives the bytes through stdin in the sandbox.
    Before replacing a regular file, check its writability, link count,
    identity and change time. Create a private sibling exclusively, check
    its size, retain ownership and ordinary permission bits, sync, then
    rename. A hard stop can leave a temporary sibling. Never fall back to
    truncating the destination when replacement fails.
  - `.env.example`, `.env.sample` and `.env.template` are opened for writing on
    the host, with no link followed anywhere (`writeTemplate`): the runtime's
    write denies have no exceptions, and `.env.*` is one.
  - Linux can only bind an existing path. `prepareGrantedTarget` creates
    missing granted folders. A single-file mount cannot be renamed over.
  - `ls` lists with bash alone (`listInSandbox`): a NUL after each name, because
    a name can hold a newline.
- **Context files are judged where they really are** (`lib/context-files.mjs`,
  installed by the `lib/runtime.mjs` preload on pi's `DefaultResourceLoader`).
  pi reads `AGENTS.md` and `CLAUDE.md` with the user's rights before the sandbox
  exists, and follows links; the text goes to the model without a tool call. A
  repository can ship such a link and a command can make one. `getAgentsFiles`
  is the one method everything asks, so it is the one replaced. It asks
  `authorizeFile` about the real path and reads that path again without
  following a link (`openRealPath`): what pi read itself is thrown away.
  - A link may stay in its own folder or repository (`CLAUDE.md` to
    `AGENTS.md`, also from a subfolder). A home folder kept in git is not a
    repository for this.
  - pi 1.10 keeps the nearest spelling of a file. If a link displaces an
    ancestor's own instructions, recover the original path and position only
    for the first eligible name in that folder. Skip recovery for a linked
    worktree, where pi may have deliberately hidden the main checkout's copy.
  - The global file is exempt: the agent cannot write in Pion's config folder.
  - `@file` arguments have the same problem and are checked in the preload
    (`linkRefusal`). Not in the launcher: that one must start, and report
    missing packages, without loading the sandbox runtime.
  - `test/launcher-acceptance.mjs` shows both with the real pi.
- **What reaches the terminal** (`lib/terminal-output.mjs`, installed by the
  preload). pi draws assistant text, tool headers and dialog titles with their
  escape sequences intact (tool results it strips). A model could redraw a
  question, set the clipboard (OSC 52) or the title. Since pi 1.10 the main
  screen caches individual rows. Filter them in `TuiMainScreen.prepareLine`
  before caching. The alternate screen uses `applyLineResets` both while
  drawing and on exit. Both paths allow colors, OSC 8 links and approved
  images. Filtering only `prepareTextLine` would skip image rows.
  - A sequence goes as a whole, as `extractAnsiCode` spans it: pi measured the
    line that way, and a line wider than the screen stops pi.
  - Images pass only when pi's `Image` component rendered them: a Kitty image by
    its random number, an iTerm2 image by its bytes.
  - A plain or colored line needs one regular expression test. Reuse an
    exact image line on redraw. Limit this cache to 64 rows and 16 MiB.
    Keep the ID or digest for validating images after eviction.
    A search for the end of a sequence that failed is not repeated.
  - Print mode writes directly; on a terminal its output is filtered too.
- **Values in a question** (`lib/display.mjs`): `shown()` for a path or host in a
  question, `visible()` for notices. Spaces are marked because a long value
  wraps at them, and the next screen line could then read like the question.
  `grant` refuses what `cannotBeShown`, and hosts that are not `isHostSyntax`:
  a command chooses the host it asks the proxy for.
- **The write guard reads on the host.** `inspectWriteTarget` opens the
  approved real path without following links or waiting on pipes. It
  reads a regular file once and only if its size matches content the
  model has seen. `writeHistory` reconstructs that content from full
  reads, writes and exact edits in the current conversation, including
  after a resume. A loose match requires another read.
  Keep the approved path and file version (including absence) in
  `approvedWrites`, keyed by the validated arguments Pi passes from
  `tool_call` to `execute`. Calls can reuse an ID. Consume each approval
  once, recheck access after queuing, and pass the version and cancellation
  signal to the writer. Compare the version before staging and check
  again before rename. Template creation needs an exclusive open.
  If the contents are unseen, `fileVersion` includes a digest of the
  same `fileStamp` the writer checks. Put it before the model-supplied
  path. A retry requires a matching warning from an earlier assistant
  turn. A replacement with the same size and timestamp, or an older
  warning without the digest, triggers a fresh warning. A model can
  still choose to overwrite the file after the warning. Pipes and
  folders have no file version and stay refused.
- `openRealPath` picks its flags by the kernel (`os.type()`), not by
  `process.platform`, which `test:as-linux` changes.
- **No edit preview:** pi's preview reads the file on the host while it draws the
  header, before the check. `files.ts` passes `argsComplete: false`.
- `guard.ts` resolves the read tool's path with pi's `resolveReadPath`, which
  also finds other spellings of a name, so check and opening mean one file.

### Network rules

- `lib/live-network.mjs` caps a live project's access at the last applied
  settings. Compare the effective network, including grants, before new
  operations. A local grant admits only the rule just confirmed. Session
  switches clear temporary permissions and retain the network ceiling.
- `lib/web.mjs` uses a fresh Undici dispatcher for each request and redirect.
  Supply only checked addresses to socket lookup. Keep the URL hostname for
  TLS and HTTP. Use the same Undici pin as Pi and load it on first use.
  Restricted mode offers DDG search. `web_fetch` requires open mode.
  Pi restores the tool list before `session_start` and `session_tree`.
  Reconcile the two web tools on both events, preserving other tools and CLI choices.
- **Open mode's `*` means public hosts only** (`lib/address.mjs`, one rule for
  web tools and shell). `startSandbox` strips `*` before the runtime sees it
  and installs `decideHost` as the ask callback; never pass `*` to the
  proxy, it also matches literal local addresses and `localhost`. Private
  hosts need a named rule; link-local/metadata cannot be granted. Do not add
  private ranges to `deniedResolvedAddresses`: the runtime has no per-name
  exemption, so organization endpoints on private addresses would break.
  The runtime's fixed `NO_PROXY` sends local literals direct, where the OS
  sandbox refuses them: do not prompt for something a grant cannot open.
- **A host no rule covers is the user's call, at the moment of the
  connection.** The runtime calls Pion's ask callback for every such host
  (`decideHost` in `lib/sandbox-state.mjs`, verdicts from `hostVerdict` in
  `lib/address.mjs`). When the session can ask, `sandboxState.ask`
  (`extensions/sandbox.ts`) raises the ordinary domain grant while the command
  waits on its connection, so hosts a command never named (a package install,
  a git fetch) no longer fail in silence. Rules: one question per host, one
  at a time; only a person's no is remembered, for the session; never in
  closed mode, never for link-local and metadata addresses, and without a
  UI the host is refused as before. The question goes to the context of the
  latest session event (`live`). pi has no guard against a dialog while a
  tool runs (its own subagent example asks from inside `execute`); this was
  not seen in a real terminal. The check of URLs named in the command stays:
  it asks before anything runs.
- **Local ports are one explicit grant** (`allowLocalBinding`, macOS only):
  session (`allowances.localPorts`) or project (the profile outside the
  repository), never global, never in closed mode, never a default. It opens
  every local port, including any local proxy, and the prompt must say so.
  On Linux the runtime ignores the switch; refuse the grant there. A command
  that names this machine is neither asked about nor refused on Linux
  (`loopbackNeeds` in `lib/address.mjs`): its sandbox has its own loopback.

### Writable folders and home protection

- **Default write roots are the project and the temp folders** (`ALLOW_WRITE`
  in `lib/profiles.mjs`). Not `~/.cache`: files there run later, outside the
  sandbox (a prompt file the shell sources, `pre-commit` hook environments,
  cached packages that reach other projects). Earlier versions shipped it;
  `RETIRED_ALLOW_WRITE` drops that literal `~/.cache` from saved profiles,
  while a user's own grant survives because grants are saved as absolute
  paths. Known rest: on Linux a profile in which `~/.cache` was a symlink
  holds its target instead, which is kept; `/sandbox` lists it.
- **An allowed folder can be swapped for a link** by a command that may write
  around it, and on macOS the folder itself by any command: `subpath` covers
  the folder, so it could be removed and a link to `~/Documents` put there.
  The next rules followed it. A write deny for a name in it (`.pion-pin`)
  makes the runtime refuse that; only where the folder exists, because the
  same rule stops making it. Linux refuses by itself (a mount). And
  `writeRoots` (`lib/sandbox-policy.mjs`) resolves every rule once and leaves
  out one that leads out of its own place (`ownPlace`) or of another one's;
  for the project that is an error. A left-out rule's place still counts as a
  command's (`places`): a read rule for it opens nothing. The sandbox rules,
  `authorizeFile`, `prepareGrantedTarget` and the cache offer use it, and
  compare with `insideRoots`, which looks nothing up again: the host writes
  `.env.example` files itself, so a second look was a write anywhere. It
  checks the roots once more right before that write. A rule with a `*` counts
  as what it matches (`leadsOut`): as the folder it starts in, `~/x*` made
  every link into the home folder stay inside. Rules that another one covers
  are not handed to the runtime, which looks them up again at each command. A
  profile keeps allowed paths as they were granted (`resolveProfileSymlinks`
  rewrites denies only), because the result is saved.
- **Commands get a temp folder that Pion makes** (`commandTempFolder` in
  `lib/sandbox-state.mjs`). The runtime sets `TMPDIR=/tmp/claude` for every
  command and never creates that folder; it exists only where Claude Code
  made it. Without it Go, Node's `os.tmpdir()` and `mktemp` fail, and so did
  70 of Pion's own tests inside the sandbox on a clean Linux machine. Pion
  makes one per session with `mkdtemp` under `/tmp` (owner only, a name
  nobody can predict), names it to the runtime through `CLAUDE_CODE_TMPDIR`,
  checks before every command that it is still a folder of the user's own
  (else it makes a new one: a command may have deleted or replaced it), and
  removes it at exit. On a runtime bump, check that the runtime still reads
  that variable: the drill "a command's temp folder exists" fails if not.
- **A cache folder is offered after the fact** (`lib/cache-offer.mjs`, the
  `tool_result` handler in `extensions/sandbox.ts`): the OS sandbox cannot ask
  mid-command, so Pion reads a refusal under `~/.cache` (macOS also
  `~/Library/Caches`) from the command's output and calls the ordinary write
  grant for the first folder below that root. Only when it is a folder for
  sure (a longer path, an existing folder, or an error about creating one):
  never the root, never a file directly in it, since those are what a shell
  loads on start-up. The output is the agent's to write, so the offer is no
  more than the prompt a `write` tool call could already raise; the user's
  answer is the control. A declined folder is not offered again that session.
  On Linux the runtime skips write paths that do not exist, so a granted
  cache folder is created (`prepareCacheFolder`); macOS needs nothing.
- **Protect home content is an allow list made of plain denies**
  (`lib/home-content.mjs`, `homeContentRules` in `lib/sandbox-policy.mjs`).
  Unless `org-config.json` says `"protectHome": false`, every entry of the home folder that is not hidden is
  read-denied for commands, except what must stay readable: the project and
  its git roots, the profile's read and write roots, the user's grants, and
  tool folders (`HOME_TOOL_FOLDERS`, the organization's `homeToolFolders`,
  the folders on `PATH`). Where a kept folder lies deeper, its ancestors are
  listed and its siblings denied instead. The rules:
  - Plain paths, listed at every refresh, and compared before every tool
    call: a change refreshes the sandbox. Never a read exception
    (`allowRead`): that would reopen the secret-file denies inside the
    folder. A granted folder outside the project gets its own `.env` denies.
  - Hidden top-level entries are never listed. Tools and their settings live
    there, and the credential list covers the secrets among them.
  - A tool folder counts only where it exists. A missing one would have its
    parent listed entry by entry. Grants and write roots always
    count: a granted folder may be created later.
  - A `bin` folder on `PATH` keeps the folder around it (an SDK needs more
    than its `bin`), unless that folder sits directly in the home folder:
    `~/Projects/bin` must not open every project.
  - On unless the organization says a plain `false`: a missing or wrong value
    means on. A policy file switches it on, never off (`readPolicy`). A user's
    way out is a read grant for `~`.
  - macOS: Seatbelt's start-up time grows with the square of the number of
    rules (600 neighbours: a second per command, 1,900: ten). `groupDenies`
    turns entries with a beginning of their own into one `prefix*` rule.
    Questions use the plain list. Linux keeps plain paths, because the runtime
    searches for every wildcard at each command.
  - The targets of the user's own links stay readable (`linkedTools`): git
    refuses every command when `~/.gitconfig` links into a closed folder.
  - Nothing a command can write widens what is readable. A path that passes
    through a writable place and leads out of it does not count (`leadsOut`).
    A path is resolved once, and what was judged is what is used: a command
    that keeps running swapped a folder for a link between two looks, and one
    in five tool calls read the target. A `.git` file counts only when the git directory outside the
    project names the checkout in return, as written (`gitReadRoots`), and a repository
    over the whole home folder does not open it.
  - The questions before a command (`pathsInCommand`, `protectedTarget`) and
    after a failed one (`blockedHomeReads`) are a convenience, like the check
    of URLs. The denies are the control. The output is the agent's to write,
    so: one question per command, only a person's no is remembered, and
    whether a path exists plays no part.
  - Files a command may have made are read with `readRealFile`: a pipe in
    place of `.git` or `gitdir` would keep the host waiting.
  - A listing that fails stops the command. Only a folder on the way that the
    user may not list is passed over, with a notice.
  - Linux: a denied folder is a mask and a denied file reads as empty, so
    assert host bytes. Links are skipped: bwrap cannot mount on one.

  Checked on macOS with real tools (git, node, npm, python, pip, uv, go,
  clang, ruby, pnpm, Poetry): none behaved differently with the setting on.
