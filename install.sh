#!/bin/sh
# Pion bootstrap — builds the Pion runtime from this checkout and installs it.
# Linux / macOS / WSL2. POSIX sh. Run from the repo root: sh install.sh
#
# Model: the runtime is COPIED to ~/.pion/dist with its own pinned pi and
# context vendored inside (package.json dependencies — single source of
# truth). Nothing is installed globally and any pi/context you have via
# npm/brew stays untouched and unused by pion. After installing you can move
# or delete this checkout. Updating = git pull here, then re-run sh install.sh
# (edits to the checkout do NOT take effect until you do). For development,
# PION_DIR=<checkout> pion runs the checkout in place instead (needs
# `npm install` there). Optional: set PION_REGISTRY to install from an
# internal npm mirror.
set -eu

BIN_DIR="${PION_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js not found. Install Node 22+ first." >&2
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||a===22&&b>=19?0:1)'; then
  echo "ERROR: Node >= 22.19 required (found $(node --version))." >&2
  exit 1
fi

PION_DIR="$(node -e 'const p=require("path"),f=require("fs");console.log(p.dirname(f.realpathSync(process.argv[1])))' "$0")"
echo "==> Pion bootstrap from $PION_DIR"

# Older Pion versions installed pi and context as npm globals; pion now runs
# its own vendored copies and never uses the globals. Mention leftovers once
# so nobody wonders what they are — but never remove them (they may be the
# user's own tools).
if command -v pi >/dev/null 2>&1; then
  echo "NOTE: a global 'pi' is on your PATH. Pion no longer uses it (it vendors its own"
  echo "      pinned copy). If nothing else needs it: npm rm -g @earendil-works/pi-coding-agent"
fi
if command -v context >/dev/null 2>&1; then
  echo "NOTE: a global 'context' is on your PATH. Pion no longer uses it (it vendors its own"
  echo "      pinned copy). If nothing else needs it: npm rm -g @neuledge/context"
fi

# Build the installed runtime: pion runs from $PION_DIST_DIR, not from this
# checkout. Staged build + swap keeps the old runtime intact if npm ci fails,
# and the dist path stays stable across updates (materialized sandbox profiles
# embed its path). Production installs omit dev tools and optional peer packages;
# all runtime dependencies are declared directly.
PION_DIST_DIR="${PION_DIST_DIR:-$HOME/.pion/dist}"
DIST_NEW="$PION_DIST_DIR.new"
DIST_OLD="$PION_DIST_DIR.old"
echo "==> Building Pion runtime at $PION_DIST_DIR"
rm -rf "$DIST_NEW" "$DIST_OLD"
mkdir -p "$DIST_NEW"
# uninstall.sh ships in the runtime so uninstalling never needs a checkout —
# and always matches the layout of the version actually installed.
for item in bin lib extensions skills prompts templates uninstall.sh \
            org-config.json package.json package-lock.json tsconfig.json; do
  cp -R "$PION_DIR/$item" "$DIST_NEW/$item"
done
# The launcher may be checked in without a git-tracked execute bit (and cp -R
# preserves whatever the checkout has); force it so the installed copy is
# runnable regardless of how the tree was obtained (clone, tarball, zip).
chmod +x "$DIST_NEW/bin/pion"
echo "==> Installing Pion's pinned runtime dependencies (incl. vendored pi + context)"
(cd "$DIST_NEW" && npm ci --omit=dev --omit=peer --no-audit --no-fund --loglevel=error \
  ${PION_REGISTRY:+--registry "$PION_REGISTRY"})

# Safety net: some npm versions (seen on 9.x) with --omit=peer skip creating the
# vendored pi bin shim even though the package installs fine — context/srt/etc.
# get linked, .bin/pi silently does not — which breaks the sanity check below
# and the launcher's PI_BIN check. Recreate it from the package's own bin
# manifest when missing; a no-op on npm versions that link it correctly.
if [ ! -e "$DIST_NEW/node_modules/.bin/pi" ]; then
  echo "==> Repairing missing pi bin shim (npm --omit=peer quirk)"
  PI_PKG="$DIST_NEW/node_modules/@earendil-works/pi-coding-agent"
  PI_REL="$(node -p 'const b=require(process.argv[1]+"/package.json").bin; typeof b==="string"?b:b.pi' "$PI_PKG" 2>/dev/null || true)"
  if [ -n "$PI_REL" ] && [ -f "$PI_PKG/$PI_REL" ]; then
    chmod +x "$PI_PKG/$PI_REL"
    ln -sf "../@earendil-works/pi-coding-agent/$PI_REL" "$DIST_NEW/node_modules/.bin/pi"
  else
    echo "    WARNING: could not resolve pi's bin path — re-run install or check npm." >&2
  fi
fi

# BUILD_INFO adds the build commit and timestamp to pion --version. A dirty tree gets a "-dirty" suffix so the stamp never
# claims commit X while shipping uncommitted code. Best-effort: a tarball
# without .git still installs.
PION_COMMIT="$(git -C "$PION_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
if [ "$PION_COMMIT" != "unknown" ] && [ -n "$(git -C "$PION_DIR" status --porcelain 2>/dev/null)" ]; then
  PION_COMMIT="$PION_COMMIT-dirty"
fi
{
  echo "version: $(node -p 'require(process.argv[1] + "/package.json").version' "$PION_DIR")"
  echo "commit: $PION_COMMIT"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$DIST_NEW/BUILD_INFO"

# Validate the actual production dependency layout before touching the old runtime.
"$DIST_NEW/node_modules/.bin/pi" --version
"$DIST_NEW/node_modules/.bin/context" --version
node "$DIST_NEW/bin/check-runtime.mjs"

[ -d "$PION_DIST_DIR" ] && mv "$PION_DIST_DIR" "$DIST_OLD"
if ! mv "$DIST_NEW" "$PION_DIST_DIR"; then
  [ ! -d "$DIST_OLD" ] || mv "$DIST_OLD" "$PION_DIST_DIR"
  exit 1
fi
# Retain .old through final checks so an interrupted install stays recoverable.

echo "==> Linking pion + pion-context into $BIN_DIR"
mkdir -p "$BIN_DIR"
ln -sf "$PION_DIST_DIR/bin/pion" "$BIN_DIR/pion"
# pion-context = the vendored context CLI for use outside pion sessions
# (inside them, /context does the same). Namespaced so it can never shadow a
# personal `context` install.
ln -sf "$PION_DIST_DIR/node_modules/.bin/context" "$BIN_DIR/pion-context"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "NOTE: $BIN_DIR is not in your PATH — add it to your shell profile." >&2 ;;
esac

# The sandbox engine needs ripgrep everywhere, plus bubblewrap + socat on
# Linux. The pion launcher refuses to start when any of these are missing.
MISSING=""
command -v rg >/dev/null 2>&1 || MISSING="$MISSING ripgrep"
if [ "$(uname -s)" = "Linux" ]; then
  command -v bwrap >/dev/null 2>&1 || MISSING="$MISSING bubblewrap"
  command -v socat >/dev/null 2>&1 || MISSING="$MISSING socat"
  # bwrap needs working unprivileged user namespaces. The old
  # kernel.unprivileged_userns_clone sysctl is gone on current kernels (incl.
  # WSL2) and Ubuntu 24.04 gates userns via AppArmor instead, so test the real
  # capability rather than a sysctl that may not exist.
  if command -v unshare >/dev/null 2>&1 && ! unshare -Ur true 2>/dev/null; then
    echo "WARNING: unprivileged user namespaces are blocked — the bash sandbox will NOT start." >&2
    echo "         Fix: Ubuntu 24.04 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0';" >&2
    echo "         older kernels 'sudo sysctl -w kernel.unprivileged_userns_clone=1'; or escalate to IT." >&2
  fi
fi
if [ -n "$MISSING" ]; then
  echo "WARNING: missing sandbox dependencies:$MISSING" >&2
  if [ "$(uname -s)" = "Linux" ]; then
    echo "         pion will refuse to start until you install these packages (apt/dnf/...):$MISSING" >&2
    echo "         (RHEL UBI containers: bubblewrap needs the CentOS Stream repo — see README Requirements.)" >&2
  else
    echo "         pion will refuse to start until you run: brew install ripgrep" >&2
  fi
fi

# fd powers the agent's file listing/search. Unlike the sandbox deps above it's
# optional, not fatal: when absent, pi fetches a pinned build from GitHub on
# first run (it accepts a system `fd` or Debian's `fdfind`). That download is
# egress a locked-down/offline machine may block, so flag it up front.
if ! command -v fd >/dev/null 2>&1 && ! command -v fdfind >/dev/null 2>&1; then
  if [ "$(uname -s)" = "Linux" ]; then
    echo "NOTE: fd not found — pi will download a pinned copy on first run. Avoid that egress by installing the fd-find package (apt/dnf)." >&2
  else
    echo "NOTE: fd not found — pi will download a pinned copy on first run. Avoid that egress with: brew install fd" >&2
  fi
fi

# Pion uses its own isolated config dir (~/.pion/agent), so nothing in the
# user's ~/.pi is touched or read. Seed the restricted sandbox profile there.
PION_AGENT_DIR="${PION_AGENT_DIR:-$HOME/.pion/agent}"
PION_SANDBOX="$PION_AGENT_DIR/sandbox.json"
mkdir -p "$PION_AGENT_DIR"
if [ ! -f "$PION_SANDBOX" ]; then
  echo "==> Writing restricted sandbox profile to $PION_SANDBOX"
  PION_DIR="$PION_DIST_DIR" PION_SEED_PATH="$PION_SANDBOX" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const lib = (f) => import(pathToFileURL(process.env.PION_DIR + "/lib/" + f).href);
    const [{ baseProfile, loadOrgConfig }, { writeJson }] = await Promise.all([lib("profiles.mjs"), lib("settings.mjs")]);
    writeJson(process.env.PION_SEED_PATH, baseProfile("restricted", loadOrgConfig()));
  '
else
  echo "==> Pion sandbox profile exists, leaving untouched: $PION_SANDBOX"
fi

# Scaffold editable config templates (never overwrite existing files).
# Config lives in four files under ~/.pion/agent (review them in
# templates/agent/): models.json (LLM endpoint URLs), auth.json (keys per
# endpoint), settings.json (default model + curation), AGENTS.md (global
# agent instructions pi injects into every session). Models are discovered
# from each endpoint automatically. Defaults target a local LM Studio server
# (http://localhost:1234/v1) so a fresh install works immediately; pointing
# at the org is a two-line edit (models.json URL + auth.json key).
echo "==> Copying config templates from templates/agent/ into $PION_AGENT_DIR (edit these)"
SEEDED_MODELS=""
for f in models.json auth.json settings.json AGENTS.md; do
  if [ ! -f "$PION_AGENT_DIR/$f" ]; then
    cp "$PION_DIST_DIR/templates/agent/$f" "$PION_AGENT_DIR/$f"
    echo "    $PION_AGENT_DIR/$f"
    if [ "$f" = "models.json" ]; then SEEDED_MODELS=1; fi
  else
    echo "    $PION_AGENT_DIR/$f exists, leaving untouched"
  fi
done
# auth.json holds the real org API key: owner-only, always (a plain cp
# inherits the umask — 644 on most machines). The dir itself too: session
# transcripts (everything the model saw) live here.
chmod 700 "$PION_AGENT_DIR"
chmod 600 "$PION_AGENT_DIR/auth.json"

# Inside a container, "localhost" is the container itself, so the scaffolded
# lmstudio baseUrl (http://localhost:1234/v1) can never reach LM Studio on the
# host. When models.json was seeded fresh inside a container, rewrite that one
# entry to a URL that crosses the boundary (README "Dev container → LM Studio
# on Windows"). PION_LMSTUDIO_URL overrides the choice everywhere; an existing
# models.json is never touched (edit it by hand instead).
if [ -n "$SEEDED_MODELS" ]; then
  LMS_URL=""
  if [ -n "${PION_LMSTUDIO_URL:-}" ]; then
    LMS_URL="$PION_LMSTUDIO_URL"
  elif [ -f /.dockerenv ] || [ -f /run/.containerenv ]; then
    # Which URL reaches the host's LM Studio depends on the engine (Docker
    # Desktop vs docker-in-WSL) and the container network (default vs compose
    # bridge) — and name-based detection lies: Docker Desktop's Windows
    # hosts-file entry for host.docker.internal leaks through WSL DNS even
    # when the engine is docker-in-WSL. So probe instead, most-preferred
    # first: the pion relay (templates/lmstudio-relay.service) on the
    # container's own gateway, the relay on the docker default-bridge gateway
    # (reachable from compose/custom networks too — verified empirically),
    # then Docker Desktop's host proxy. First /models that answers wins.
    GW="$(ip route 2>/dev/null | awk '/^default/{print $3; exit}')"
    RELAY_URL="http://${GW:-172.17.0.1}:11234/v1"
    for u in "$RELAY_URL" "http://172.17.0.1:11234/v1" "http://host.docker.internal:1234/v1"; do
      if node -e 'fetch(process.argv[1]+"/models",{signal:AbortSignal.timeout(1500)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "$u" 2>/dev/null; then
        LMS_URL="$u"
        break
      fi
    done
    if [ -z "$LMS_URL" ]; then
      # Nothing answered — LM Studio (or the relay) may simply be off right
      # now. Default to the relay convention, which is the documented setup.
      LMS_URL="$RELAY_URL"
      echo "    NOTE: no LM Studio endpoint answered from this container; defaulting to the relay URL." >&2
      echo "          See README 'Dev container → LM Studio on Windows' for the host relay setup + verification." >&2
    fi
  fi
  if [ -n "$LMS_URL" ]; then
    sed '/"lmstudio"/s|"baseUrl": *"[^"]*"|"baseUrl": "'"$LMS_URL"'"|' \
      "$PION_AGENT_DIR/models.json" > "$PION_AGENT_DIR/models.json.tmp" \
      && mv "$PION_AGENT_DIR/models.json.tmp" "$PION_AGENT_DIR/models.json"
    echo "    lmstudio baseUrl -> $LMS_URL (container/override detected)"
  fi
fi

# Seed default offline doc packages for the `context` CLI (best-effort — a
# failure warns and continues; re-run install.sh to retry). The set lives in
# templates/context-packages.txt: edit it to match your org's stack, or skip
# with PION_SKIP_DOC_PACKAGES=1. Source builds clone real repos (shallow), so
# the first run can take a few minutes and needs github.com (or your org's
# mirror). Doc packages are point-in-time builds and never auto-update;
# PION_REFRESH_DOC_PACKAGES=1 rebuilds every entry from today's docs (a
# re-add/re-install replaces the .db in place).
DOCS_FILE="$PION_DIST_DIR/templates/context-packages.txt"
CONTEXT_BIN="$PION_DIST_DIR/node_modules/.bin/context"
if [ "${PION_SKIP_DOC_PACKAGES:-0}" != "1" ] && [ -f "$DOCS_FILE" ]; then
  echo "==> Installing offline doc packages from templates/context-packages.txt"
  INSTALLED_DOCS="$("$CONTEXT_BIN" list 2>/dev/null || true)"
  while IFS= read -r entry; do
    case "$entry" in ""|"#"*) continue ;; esac
    # Name as `context list` shows it: the --name value for `add` entries,
    # the id without its ecosystem prefix for registry `install` entries.
    case "$entry" in
      *" --name "*) pkg="${entry##* --name }"; pkg="${pkg%% *}"; listed="$pkg" ;;
      *) pkg="$(printf '%s' "$entry" | awk '{print $2}')"; listed="${pkg#*/}" ;;
    esac
    if [ "${PION_REFRESH_DOC_PACKAGES:-0}" != "1" ] && \
       printf '%s' "$INSTALLED_DOCS" | grep -qF "$listed@"; then
      echo "    $pkg already installed"
      continue
    fi
    echo "    context $entry"
    # shellcheck disable=SC2086
    "$CONTEXT_BIN" $entry >/dev/null 2>&1 || \
      echo "    WARNING: '$pkg' failed — retry later with: pion-context $entry" >&2
  done < "$DOCS_FILE"
fi

echo "==> Sanity checks"
"$PION_DIST_DIR/node_modules/.bin/pi" --version
"$CONTEXT_BIN" --version
"$BIN_DIR/pion" --version
rm -rf "$DIST_OLD"

echo "==> Done. Configure your endpoint + key in $PION_AGENT_DIR (models.json + auth.json), then run: pion"
echo "    (any pi/context you have via npm or brew stays untouched — pion runs its own pinned copies)"
echo "    Pion runs from $PION_DIST_DIR — this checkout may be moved or deleted."
echo "    To update later: git pull in the checkout, then re-run sh install.sh."
echo
# Offline API docs make the agent's code sturdier: it looks up real signatures
# instead of guessing them. Show what's covered so users don't go searching.
echo "==> Offline API docs available to the agent (queried locally, no egress):"
"$CONTEXT_BIN" list 2>/dev/null | sed 's/^/    /' || echo "    (none yet)"
echo "    Add more (any language/library — installed once, available in every repo):"
echo "      inside pion:  /context install <name>   e.g. /context install npm/react"
echo "      outside pion: pion-context install <name>"
echo "    Discover names: /context search <name>, or browse the registry online:"
echo "      https://github.com/neuledge/context/tree/main/registry"
echo "    Not in the registry? /context add <git-url|llms.txt-url> works too."
