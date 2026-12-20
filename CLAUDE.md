# Pion: agent notes

A sandboxed coding agent built on pi (a separate project), locked down by
default, security-relevant parts pinned. User story: `README.md`. Full
reference: `docs/reference.md`.

Each rule below is one line. **Its reason and details are in
`docs/developing.md`: read the matching part before changing that area.**

## Shape

- **Modes** (`lib/mode.mjs`): closed (default; org hosts only, no web search),
  restricted (+ curated `openModeExtraDomains`, web search), open (public
  internet, web search and fetch). Unknown modes mean closed. Decide by
  `effectiveMode`, never the saved mode: a forbidden open is restricted.
- **Project state lives outside the repository**, in
  `~/.pion/agent/projects/<name>-<hash>/` (`projectStatePath`): mode, grants,
  added folders. Never read `pion.json` or `sandbox.json` from a project;
  nothing in a repository may widen what the agent can do.
- **Policy files only tighten:** a project's `.pi/policy.json`, the user's
  `~/.pion/agent/policy.json` and `/etc/pion/policy.json` (`readPolicy`); the
  stricter value wins.
- **A repository cannot configure Pion or pi.** `.pi/policy.json` is the only
  repository file Pion takes settings from; pi runs with `--no-approve`, and
  `--approve` is refused. Pion never writes inside a repository's `.pi/` or
  creates one.
- **Launcher:** `lib/launcher.mjs`; `bin/pion` is a shim whose inline program
  must stay ES5 without single quotes. It runs pi's modular `dist/cli.js`
  (never `.bin/pi`) with the `lib/runtime.mjs` preload, `--no-extensions`,
  `--no-mcp`, `--no-approve` and the refused tools excluded.

## Commands

- `npm ci` (also applies the sandbox patch) · `npm test` ·
  `npx tsc --noEmit` (run it bare: piping hides the exit code)
- `npm test` gives every test file a home folder that does not exist
  (`test/isolate-home.mjs`); a test that needs one makes its own
  (`test/home-fixture.mjs`). It also runs inside Pion, where a few tests skip
  with their reason (`noClosedHome`, `noLocalServer`).
- `npm run test:as-linux`: the suite with the platform reported as Linux and
  `/tmp` as temp folder. Run it on a Mac before pushing: it catches tests
  that only hold on macOS. Part of `test:release`.
  Run it after `npm test`, not beside it: under that load the launcher's
  Ctrl+C test can fail on timing.
- `npm run adversarial`: real OS sandbox drills; self-skips when nested.
- `npm run test:release`: must pass on real macOS and Linux before a release.
  `PION_REQUIRE_OS_SANDBOX=1` turns skips into failures.
- `sh install.sh` deploys to `~/.pion/dist`. **Edits to the checkout do
  nothing until it runs.** Dev loop without it: `PION_DIR=$PWD pion`.

## Invariants (do not break)

Extensions
- In `package.json` `pi.extensions`, `mode.ts` comes before `sandbox.ts` (last).
- Only `completion-chain.ts` calls `ctx.ui.setEditorComponent`.
- Nothing slow in `getArgumentCompletions`: it runs per keystroke.
- Slash commands run unsandboxed in the host. Never expose a host code path
  to input the agent controls.
- `tool-call-repair.ts` answers an unparseable tool call with one message per
  user turn, never by rewriting the reply; detection needs a template tag and
  a live tool name IN CALL POSITION (a bare substring match narrows nothing:
  tool names are short English words), read from the reply's ends by substring
  only; the bound is counted from the conversation, and an unreadable
  projection counts as already repaired.

Authorization
- One file authorizer: `authorizeFile` (`lib/authorize.mjs`), called only by
  `guard.ts` (and `context-files.mjs`, at start). A new check is a step there, never a second tool_call handler.
- read, write, edit and ls open files inside the sandbox (`lib/sandbox-files.mjs`,
  `extensions/files.ts`): a path can be swapped between the check and the
  opening. Never go back to pi's own file operations.
- What pi loads by itself (`AGENTS.md`, `CLAUDE.md`, `@file`) is checked where a
  link really leads (`lib/context-files.mjs`, the runtime preload).
- Everything pi draws passes the terminal filter (`lib/terminal-output.mjs`). A
  path or host in a question goes through `shown()` (`lib/display.mjs`).
- No extension changes the system prompt: what changes in a session (the added
  folders, the project's instructions) is told in a message, and what the agent
  heard is read from the conversation (`foldersMessage`, `instructionsUpdate`).
  Only `extensions/instructions.ts` names pi's prompt options, to put back the
  instructions the conversation has. A changed prompt costs a local model
  server the whole conversation again.
- A notice that says something stays open is raised with `onNotice(message, true)`:
  those are shown first, and never left out for one about a closed folder.
- `lib/sandbox-exec.mjs` is the only agent subprocess entry point.
  `lib/sandbox-state.mjs` owns the manager, readiness and all session
  allowances; never set ready just to run the startup probe.
- Model authorization is the `lib/runtime.mjs` preload. Pi swallows
  request-hook errors, so a throwing hook is not authorization. Model streams
  and discovery reject redirects.
- Denies survive grants (`lib/policy.mjs`), and a read deny also stops
  writes (`writeDenies`). Closed mode suspends saved and session exceptions
  without deleting them: session domains count through `allowedDomains` only.
- What the user allowed is one model (`lib/exceptions.mjs`): the only place
  that lists, adds or takes back an exception, in the session or saved, and
  that knows how a secret-file allowance is keyed (`secretKey`, `secretParts`).
- What is compared before each tool call (home content, and on macOS the
  folders with a closed file) comes from the look the rules were made from
  (`observe`, `sameLook`), never from a list kept beside it. No state in
  `lib/sandbox-policy.mjs` between calls; the list of links to nowhere is passed.
- `lib/sandbox-policy.mjs` puts the rules together. Its parts (`git-protections.mjs`,
  `secret-files.mjs`, `home-content.mjs`) do not import it, and it never leads
  to `sandbox-state.mjs`: the doctor imports it.
- An extension asks; lib decides what there is to ask (`authorizeFile`,
  `commandHostNeeds` in `lib/permissions.mjs`), where it is tested without a UI.
- Every secret pattern is in `DENIED_PATTERNS` or `ASK_FIRST_PATTERNS`
  (`lib/guard.mjs`), never both. Ask-first files are readable from the shell.
- A denied credential file must not break its tool: `agentEnvironment` sets
  `HF_TOKEN_PATH=/dev/null` for that reason. Check this for every new path.
- `buildRuntimeConfig` passes no grant as a read exception (only `ENV_TEMPLATES`).

Profiles
- Profile and org-config input is untrusted, the user's own edits included:
  every list goes through `stringArray`. A file that does not parse is
  rebuilt and the loss announced, never healed in silence (`materializeProfile`).
  A grant is never saved into one that does not parse (`lib/exceptions.mjs`).
- `reconcileSandbox` is monotonic: deny lists never shrink. Two exceptions:
  `retractedDomains` and superseded Pion runtime roots.
- `~/.context/packages` is read-only. `~/.context/auth.json` and `~/.pion/agent` are private.
- Default write roots are the project and the temp folders, nothing in the
  home folder. A cache folder is a grant, offered after a command fails on
  one (`lib/cache-offer.mjs`): one folder below the cache root, never a file.
- Protect home content (`protectHome`, `lib/home-content.mjs`): plain read
  denies for the home entries that are not hidden, listed before every tool
  call; never a read exception. On unless `org-config.json` says `false`; a
  policy file switches it on, never off. Tool folders count only where they
  exist. What a command can write (a link, a `.git` file) never makes
  anything readable (`leadsOut`, `gitReadRoots`); resolve a path once and judge
  what you use. Write rules come from `writeRoots` only.

Network
- Open mode's `*` means public hosts only (`lib/address.mjs`). Never pass `*`
  to the proxy. No private ranges in `deniedResolvedAddresses`. Link-local and
  metadata addresses cannot be granted.
- A host no rule covers is asked about when a running command reaches it
  (`sandboxState.ask`): once per host, one question at a time, never in closed
  mode. Only a person's no is remembered (`Refusal.byUser`, never guessed).
- Local ports: one explicit grant, macOS only, session or project, never in
  closed mode, never a default.
- `NETWORK_OFF_BY_POLICY` stays off in every mode. Domain wildcards match
  strict subdomains only.

Sandbox runtime
- `@anthropic-ai/sandbox-runtime` 0.0.84, patched and hash-checked
  (`lib/sandbox-patch.mjs`). Never loosen the hash check; review on a bump.
- A folder allowed for writing is protected like the project (`addedFolders`):
  git, `.env`, `.pi`, `.agents`. A `.git` never ends the search for repositories.
- macOS: folders with a closed file are pinned (`foldersWithSecrets`), terminals and
  other processes are closed (`TERMINALS`, the patch). Keep all three.
- What cannot be listed or read is closed whole, never skipped (`gone`, `present`):
  a command can `chmod 000` a folder. Never `existsSync` for a protection.
- Git hooks and config are Pion's to protect (`gitProtections`,
  `isGitProtectedPath`); git must keep working inside the sandbox. So are those of
  repositories in the project folder (`projectRepositories`): listed once per session,
  none skipped past a limit. A repository inside another one is only seen
  (`lib/nested-repositories.mjs`): never run git on it outside the sandbox.
- Commands get a temp folder Pion makes (`commandTempFolder`,
  `CLAUDE_CODE_TMPDIR`): the runtime names `/tmp/claude` and never creates it.
- An existing `.pi` or `.agents` in a project is write-protected. A missing
  one gets no Linux placeholder (`withoutLinuxPlaceholders`): the agent may
  create it there, to no gain. The same for a missing `.env`: a command may
  create one on Linux; every `.env` that exists when a command starts is
  closed.
- Linux differs from macOS: denied reads are masks, wildcard write-denies
  cover existing files only, bwrap cannot mount on a symlink
  (`resolveProfileSymlinks`). Assert host bytes, not exit codes or phrasing.

Other
- Restart via the launcher’s private IPC channel. Resume a saved transcript
  by its path, an unsaved chat by ID. Never guess with `--continue`.
- A repository's `sessionDir` is overruled by the launcher
  (`lib/session-folder.mjs`): pi reads it before its trust check.
- Audit log (`lib/audit.mjs`): targets and Pion's own reasons, never command
  text or file content. Refusals go to `audit-refused.log`, never to
  `audit.log`: the agent chooses how many there are.
- Hosts are compared under one name (`canonicalHost`, `lib/address.mjs`).
  What pi prints beside its screen is filtered in the preload.
- "Lies in this folder" is `isWithin` or `insideRoots`, "nothing is there" is
  `gone` or `present` (`lib/paths.mjs`): use those, never a copy. `/` holds
  everything, so a grant of it opens the home folder; its question says so.

## Verifying changes

- Pi internals (editor, completions, providers): extend
  `test/extension-ux.test.mjs`. In ad-hoc harnesses never emit `session_start`
  through the full extension set: it starts the real OS sandbox.
- Launcher: `test/launcher.test.mjs` and `test/launcher-marker.test.mjs`, with
  a stub pi.
- The structural rules above (extension order, one editor owner, one file
  authorizer, who may start a process, one spelling of the path helpers, of the
  domains and of the mode in force, one model of the user's exceptions, one
  look for the sandbox rules and their split, one way
  to rebuild a profile) are checked by
  `test/pin-invariants.test.mjs`. A failure there is a design question.
  `test/security-integration.test.mjs` checks which refusals are remembered.
- Sandbox or policy: the real-OS suites, on macOS and Linux.
- Pin bump (pi or sandbox runtime): `npm install`, full suite, adversarial on
  a real host. Read failures in `tool-coverage`, `pin-invariants` and
  `sandbox-acceptance`; do not silence them. Recheck pi's built-in extensions.
- `npm install` into an existing tree can crash; `rm -rf node_modules` first.
