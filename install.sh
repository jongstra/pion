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

# Offer missing default docs in a terminal; explicit choices never prompt.
# Command-line selection takes precedence over legacy environment defaults.
DOCS=default
DOCS_PROMPT=--prompt
if [ "${PION_SKIP_DOC_PACKAGES:-}" = "1" ]; then
  DOCS=none; DOCS_PROMPT=
elif [ "${PION_SKIP_DOC_PACKAGES:-}" = "0" ] || [ "${PION_REFRESH_DOC_PACKAGES:-0}" = "1" ]; then
  DOCS_PROMPT=
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    --docs)
      if [ "$#" -lt 2 ]; then echo 'ERROR: --docs needs none, default, or comma-separated catalog names.' >&2; exit 1; fi
      DOCS="$2"; DOCS_PROMPT=; shift 2 ;;
    --help|-h)
      echo 'Usage: sh install.sh [--docs none|default|python,node,...]'
      echo 'Default: offer missing bundled docs in a terminal (No by default); skip docs in scripts and CI.'
      echo 'Use --docs default for the bundled seven collections, or choose names from templates/context-catalog.txt.'
      echo 'PION_REFRESH_DOC_PACKAGES=1 rebuilds selected docs; otherwise installed versions are kept.'
      exit 0 ;;
    *) echo "ERROR: unknown option '$1'. Use sh install.sh --help." >&2; exit 1 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js not found. Install Node >= 22.19 with npm first." >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: npm not found. Install npm alongside Node before running this installer." >&2
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||a===22&&b>=19?0:1)'; then
  echo "ERROR: Node >= 22.19 required (found $(node --version))." >&2
  exit 1
fi

PION_DIR="$(node -e 'const p=require("path"),f=require("fs");console.log(p.dirname(f.realpathSync(process.argv[1])))' "$0")"
echo "==> Pion bootstrap from $PION_DIR"
node "$PION_DIR/bin/install-docs.mjs" "$DOCS" --check
PION_SOURCE=$PION_DIR
. "$PION_DIR/lib/install-paths.sh"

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
# Leave our existing links in place across upgrades. Check both destinations
# before staging, and use non-replacing link creation after the swap.
check_link() {
  if [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; then return; fi
  if [ -L "$1" ] || [ -e "$1" ]; then
    install_error "$1 already exists and does not belong to this installation. Move it or set PION_BIN_DIR."
  fi
}
PION_TARGET="$PION_DIST_DIR/bin/pion"
CONTEXT_BIN="$PION_DIST_DIR/node_modules/.bin/context"
check_link "$BIN_DIR/pion" "$PION_TARGET"
check_link "$BIN_DIR/pion-context" "$CONTEXT_BIN"

check_destinations() {
  if [ -d "$DIST_OLD" ] && [ -d "$PION_DIST_DIR" ]; then
    install_error "Found a runtime and a backup. Inspect both, then move $DIST_OLD aside before retrying."
  fi
  check_owned "$PION_DIST_DIR" runtime
  check_owned "$DIST_OLD" runtime
  check_owned "$PION_AGENT_DIR" agent
}
check_destinations
# A previous process may have stopped between the two renames.
if [ -d "$DIST_OLD" ]; then mv "$DIST_OLD" "$PION_DIST_DIR"; fi

echo "==> Building Pion runtime at $PION_DIST_DIR"
mkdir -p "$(dirname "$PION_DIST_DIR")"
DIST_NEW="$(mktemp -d "$PION_DIST_DIR.new.XXXXXXXX")"
SWAPPING= CREATED_PION= CREATED_CONTEXT=
rollback() {
  trap - 0 HUP INT TERM
  # A cleanup error must not prevent restoring the previous runtime.
  set +e
  if [ -n "$CREATED_PION" ] && [ "$(readlink "$BIN_DIR/pion")" = "$PION_TARGET" ]; then
    rm -f "$BIN_DIR/pion"
  fi
  if [ -n "$CREATED_CONTEXT" ] && [ "$(readlink "$BIN_DIR/pion-context")" = "$CONTEXT_BIN" ]; then
    rm -f "$BIN_DIR/pion-context"
  fi
  if [ -n "$SWAPPING" ]; then
    # If the staged directory is gone, it has become the active runtime.
    if [ ! -d "$DIST_NEW" ]; then mv "$PION_DIST_DIR" "$DIST_NEW"; fi
    if [ ! -d "$PION_DIST_DIR" ] && [ -d "$DIST_OLD" ]; then mv "$DIST_OLD" "$PION_DIST_DIR"; fi
  fi
  rm -rf "$DIST_NEW"
}
trap rollback 0
trap 'exit 1' HUP INT TERM
# uninstall.sh ships in the runtime so uninstalling never needs a checkout —
# and always matches the layout of the version actually installed.
for item in bin lib extensions skills prompts templates uninstall.sh LICENSE NOTICE SECURITY.md \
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
# get linked, .bin/pi silently does not — which leaves `pi` missing from PATH
# inside sessions (the launcher itself runs pi's modular dist/cli.js). Recreate it from the package's own bin
# manifest when missing; a no-op on npm versions that link it correctly.
if [ ! -e "$DIST_NEW/node_modules/.bin/pi" ]; then
  echo "==> Repairing missing pi bin shim (npm --omit=peer quirk)"
  PI_PKG="$DIST_NEW/node_modules/@earendil-works/pi-coding-agent"
  PI_REL="$(node -p 'const b=require(process.argv[1]+"/package.json").bin; typeof b==="string"?b:b.pi' "$PI_PKG" 2>/dev/null || true)"
  if [ -n "$PI_REL" ] && [ -f "$PI_PKG/$PI_REL" ]; then
    chmod +x "$PI_PKG/$PI_REL"
    ln -sf "../@earendil-works/pi-coding-agent/$PI_REL" "$DIST_NEW/node_modules/.bin/pi"
  else
    echo "    WARNING: could not resolve pi's bin path: re-run install or check npm." >&2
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
# The launcher runs pi's modular entry (see lib/launcher.mjs), so check that one.
node "$DIST_NEW/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" --version
"$DIST_NEW/node_modules/.bin/context" --version
node "$DIST_NEW/bin/check-runtime.mjs"
echo pion-runtime-v1 > "$DIST_NEW/.pion-runtime"

mkdir -p "$BIN_DIR" "$PION_AGENT_DIR"
# On a first install, these directories now have an on-disk spelling.
check_install_layout
check_destinations
if [ -d "$DIST_OLD" ]; then install_error "A backup appeared during installation. Inspect $DIST_OLD."; fi
SWAPPING=1
if [ -d "$PION_DIST_DIR" ]; then mv "$PION_DIST_DIR" "$DIST_OLD"; fi
mv "$DIST_NEW" "$PION_DIST_DIR"

echo "==> Linking pion + pion-context into $BIN_DIR"
check_link "$BIN_DIR/pion" "$PION_TARGET"
check_link "$BIN_DIR/pion-context" "$CONTEXT_BIN"
if [ ! -L "$BIN_DIR/pion" ]; then
  ln -s "$PION_TARGET" "$BIN_DIR/pion"
  CREATED_PION=1
fi
if [ ! -L "$BIN_DIR/pion-context" ]; then
  ln -s "$CONTEXT_BIN" "$BIN_DIR/pion-context"
  CREATED_CONTEXT=1
fi
echo "==> Runtime checks"
node "$PION_DIST_DIR/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" --version
"$CONTEXT_BIN" --version
PION_DIR= "$BIN_DIR/pion" --version

# The sandbox engine needs ripgrep everywhere, plus bubblewrap + socat on
# Linux. The pion launcher refuses to start when any of these are missing.
MISSING=""
command -v rg >/dev/null 2>&1 || MISSING="$MISSING ripgrep"
if [ "$(uname -s)" = "Linux" ]; then
  command -v bwrap >/dev/null 2>&1 || MISSING="$MISSING bubblewrap"
  command -v socat >/dev/null 2>&1 || MISSING="$MISSING socat"
  # AppArmor can grant namespaces specifically to Bubblewrap.
  if command -v bwrap >/dev/null 2>&1 && ! bwrap --unshare-user --unshare-net --ro-bind / / -- /bin/true 2>/dev/null; then
    echo "WARNING: Bubblewrap could not start a test sandbox. Run pion --doctor for details." >&2
    echo "         Run Pion as a regular user on a host that permits Bubblewrap user namespaces." >&2
    echo "         On a managed host, ask IT for the approved sandbox setup; see docs/reference.md, Platform notes." >&2
  fi
fi
if [ -n "$MISSING" ]; then
  # The last lines of this script say it again.
  echo "WARNING: missing sandbox dependencies:$MISSING" >&2
  if [ "$(uname -s)" = "Linux" ]; then
    echo "         pion will refuse to start until you install these packages (apt/dnf/...):$MISSING" >&2
    echo "         (RHEL UBI containers: bubblewrap needs the CentOS Stream repo: see docs/reference.md, Platform notes.)" >&2
  else
    echo "         pion will refuse to start until you run: brew install ripgrep" >&2
  fi
fi

# Pion uses its own isolated config dir (~/.pion/agent), so nothing in the
# user's ~/.pi is touched or read. Seed the closed sandbox profile there.
PION_SANDBOX="$PION_AGENT_DIR/sandbox.json"
chmod 700 "$PION_AGENT_DIR"
if [ ! -e "$PION_AGENT_DIR/.pion-agent" ]; then
  (set -C; echo pion-agent-v1 > "$PION_AGENT_DIR/.pion-agent")
fi
if [ ! -f "$PION_SANDBOX" ]; then
  echo "==> Writing closed sandbox profile to $PION_SANDBOX"
  PION_DIR="$PION_DIST_DIR" PION_SEED_PATH="$PION_SANDBOX" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const lib = (f) => import(pathToFileURL(process.env.PION_DIR + "/lib/" + f).href);
    const [{ baseProfile, loadOrgConfig }, { writeJson }] = await Promise.all([lib("profiles.mjs"), lib("settings.mjs")]);
    writeJson(process.env.PION_SEED_PATH, baseProfile("closed", loadOrgConfig()));
  '
else
  echo "==> Pion sandbox profile exists, leaving untouched: $PION_SANDBOX"
fi

# Scaffold editable config templates (never overwrite existing files; an
# existing settings.json is given Pion's request settings, once).
# Config lives in four files under ~/.pion/agent (review them in
# templates/agent/): models.json (LLM endpoint URLs), auth.json (keys per
# endpoint), settings.json (default model + curation), AGENTS.md (global
# agent instructions pi injects into every session). Models are discovered
# from each endpoint automatically. The templates name a local LM Studio
# server (http://localhost:1234/v1); on a first install in a terminal
# "pion setup" then asks which server and model to use (the last step below).
echo "==> Copying config templates from templates/agent/ into $PION_AGENT_DIR (edit these)"
SEEDED_MODELS=""
for f in models.json auth.json settings.json; do
  if [ ! -f "$PION_AGENT_DIR/$f" ]; then
    cp "$PION_DIST_DIR/templates/agent/$f" "$PION_AGENT_DIR/$f"
    echo "    $PION_AGENT_DIR/$f"
    if [ "$f" = "models.json" ]; then SEEDED_MODELS=1; fi
  elif [ "$f" = "settings.json" ]; then
    # One from before the template had the request settings leaves pi at five
    # minutes for a silent model server and three retries: a long conversation
    # on a local server then fails with a body timeout. It is given Pion's
    # present values for those, once; everything else in it is kept.
    node "$PION_DIST_DIR/bin/refresh-settings.mjs" "$PION_AGENT_DIR/$f" "$PION_DIST_DIR/templates/agent/$f" ||
      echo "    WARNING: could not bring $PION_AGENT_DIR/$f to Pion's request settings; compare it with $PION_DIST_DIR/templates/agent/$f by hand." >&2
  else
    echo "    $PION_AGENT_DIR/$f exists, leaving untouched"
  fi
done
# AGENTS.md: seeded like the others, and replaced when it is an unchanged
# older Pion default (never when you edited it) so instruction fixes reach
# existing installs.
node "$PION_DIST_DIR/lib/agent-instructions.mjs" "$PION_AGENT_DIR/AGENTS.md" "$PION_DIST_DIR/templates/agent/AGENTS.md" ||
  echo "    WARNING: could not check $PION_AGENT_DIR/AGENTS.md against the new default; compare it with $PION_DIST_DIR/templates/agent/AGENTS.md by hand." >&2
# auth.json holds the real org API key: owner-only, always (a plain cp
# inherits the umask — 644 on most machines). The dir itself too: session
# transcripts (everything the model saw) live here.
chmod 600 "$PION_AGENT_DIR/auth.json"

# Inside a container, "localhost" is the container itself, so the scaffolded
# lmstudio baseUrl (http://localhost:1234/v1) can never reach LM Studio on the
# host. When models.json was seeded fresh inside a container, rewrite that one
# entry to a URL that crosses the boundary (docs/reference.md "Dev containers and
# LM Studio on Windows"). PION_LMSTUDIO_URL overrides the choice everywhere; an existing
# models.json is never touched (edit it by hand instead).
LMS_URL=""
if [ -n "$SEEDED_MODELS" ]; then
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
      echo "          See docs/reference.md 'Dev containers and LM Studio on Windows' for the host relay setup + verification." >&2
    fi
  fi
  if [ -n "$LMS_URL" ]; then
    # Preserve the scaffold comments, and encode the URL as a JSON string.
    # A replacement callback keeps URL characters such as & and $ literal.
    node -e '
      const fs = require("fs"), path = process.argv[1], url = process.argv[2];
      const text = fs.readFileSync(path, "utf8");
      const next = text.replace(/("lmstudio"\s*:\s*\{\s*"baseUrl"\s*:\s*)"[^"]*"/,
        (_, prefix) => prefix + JSON.stringify(url));
      fs.writeFileSync(path, next);
    ' "$PION_AGENT_DIR/models.json" "$LMS_URL"
    echo "    lmstudio baseUrl -> $LMS_URL (container/override detected)"
  fi
fi

# Required checks and config setup succeeded. Optional docs are independent.
trap - 0 HUP INT TERM
rm -rf "$DIST_OLD"

echo "==> Pion runtime installed."
# DOCS_PROMPT is either the single internal flag or empty.
node "$PION_DIST_DIR/bin/install-docs.mjs" "$DOCS" ${DOCS_PROMPT:+"$DOCS_PROMPT"} || \
  echo 'WARNING: optional docs are incomplete; Pion is installed. Retry the failed collections with /context install.' >&2

echo "==> Ready. Choose a model server and model with: pion setup. Then start: pion"
echo "    (or edit models.json, auth.json and settings.json in $PION_AGENT_DIR yourself)"
echo "    (any pi/context you have via npm or brew stays untouched: pion runs its own pinned copies)"
echo "    Pion runs from $PION_DIST_DIR: this checkout may be moved or deleted."
echo "    To update later: git pull in the checkout, then re-run sh install.sh."
echo
# Offline API docs make the agent's code sturdier: it looks up real signatures
# instead of guessing them. Show what's covered so users don't go searching.
echo "==> Offline API docs available to the agent (queried locally, no egress):"
"$CONTEXT_BIN" list 2>/dev/null | sed 's/^/    /' || echo "    (none yet)"
echo "    Add more (any language/library, installed once, available in every repo):"
echo "      inside pion:  /context install <name>   e.g. /context install npm/react"
echo "      outside pion: pion-context install <name>"
echo "    Discover names: /context search <name>, or browse the registry online:"
echo "      https://github.com/neuledge/context/tree/main/registry"
echo "    Not in the registry? /context add <git-url|llms.txt-url> works too."

# After everything else, because it may wait for a model server to be installed.
# Only for settings this run created, and not where the address of the server
# was given or found above. Without a terminal it does nothing. Ctrl+C ends
# setup but not this script, so the lines below always come.
if [ -n "$SEEDED_MODELS" ] && [ -z "$LMS_URL" ]; then
  trap : INT
  PION_DIR= PION_AGENT_DIR="$PION_AGENT_DIR" "$BIN_DIR/pion" setup --offer || true
  trap - INT
fi

# The very last lines: what stops "pion" from starting. A new Mac does not have
# ~/.local/bin in its PATH, and anything said earlier has scrolled away.
ON_PATH=1
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) ON_PATH= ;; esac
if [ -n "$MISSING" ] || [ -z "$ON_PATH" ]; then
  echo
  echo "==> Before you can start Pion:"
  if [ -n "$MISSING" ]; then
    if [ "$(uname -s)" = "Linux" ]; then echo "    Install these packages:$MISSING"; else echo "    Run: brew install ripgrep"; fi
  fi
  if [ -z "$ON_PATH" ]; then
    case "${SHELL:-}" in
      */zsh) PROFILE="$HOME/.zshrc" ;;
      */bash) if [ "$(uname -s)" = "Darwin" ]; then PROFILE="$HOME/.bash_profile"; else PROFILE="$HOME/.bashrc"; fi ;;
      *) PROFILE="your shell's profile" ;;
    esac
    echo "    Add this line to $PROFILE and open a new terminal, or your shell won't find pion:"
    echo "      export PATH=\"$BIN_DIR:\$PATH\""
  fi
fi
