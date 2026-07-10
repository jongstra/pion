#!/bin/sh
# Pion bootstrap — builds the Pion runtime from this checkout and installs it.
# Linux / macOS / WSL2. POSIX sh. Run from the repo root: sh install.sh
#
# Model: plain `pi` stays vanilla; the `pion` command launches the sandboxed
# org harness (pi -e ~/.pion/dist). The runtime is COPIED to ~/.pion/dist —
# after installing you can move or delete this checkout. Updating = git pull
# here, then re-run sh install.sh (edits to the checkout do NOT take effect
# until you do). For development, PION_DIR=<checkout> pion runs the checkout
# in place instead (needs `npm install` there). Nothing is registered in pi's
# global settings. Optional: set PION_REGISTRY to install packages from an
# internal npm mirror.
set -eu

CONTEXT_VERSION="1.2.0"
BIN_DIR="${PION_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js not found. Install Node 22+ first." >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "ERROR: Node >= 22 required (found $(node --version))." >&2
  exit 1
fi

PION_DIR="$(node -e 'const p=require("path"),f=require("fs");console.log(p.dirname(f.realpathSync(process.argv[1])))' "$0")"
echo "==> Pion bootstrap from $PION_DIR"

# The pi pin lives in package.json (devDependencies) — single source of truth.
PI_VERSION="$(node -p 'require(process.argv[1] + "/package.json").devDependencies["@earendil-works/pi-coding-agent"]' "$PION_DIR")"

if ! command -v pi >/dev/null 2>&1; then
  echo "==> Installing pi ${PI_VERSION}"
  # shellcheck disable=SC2086
  npm install -g ${PION_REGISTRY:+--registry "$PION_REGISTRY"} "@earendil-works/pi-coding-agent@${PI_VERSION}"
fi
if ! command -v context >/dev/null 2>&1; then
  echo "==> Installing context ${CONTEXT_VERSION}"
  # shellcheck disable=SC2086
  npm install -g ${PION_REGISTRY:+--registry "$PION_REGISTRY"} "@neuledge/context@${CONTEXT_VERSION}"
fi

# A pre-existing pi of a different version is kept (we never touch a working
# install), but the pin is load-bearing — Pion's extensions and its pi-sandbox
# regression tests are verified against exactly this version. So warn loudly.
INSTALLED_PI="$(pi --version 2>/dev/null || echo unknown)"
case "$INSTALLED_PI" in
  *"$PI_VERSION"*) ;;
  *)
    echo "WARNING: installed pi reports '$INSTALLED_PI' but Pion is pinned to $PI_VERSION." >&2
    echo "         Pion is only tested against the pin. Align with:" >&2
    echo "         npm i -g @earendil-works/pi-coding-agent@$PI_VERSION" >&2
    ;;
esac

# Build the installed runtime: pion runs from $PION_DIST_DIR, not from this
# checkout. Staged build + swap keeps the old runtime intact if npm ci fails,
# and the dist path stays stable across updates (materialized sandbox profiles
# embed its skills/ path). Only runtime deps are installed (--omit=dev): the
# pi APIs extensions import are aliased to the running pi by pi's own loader.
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
echo "==> Installing Pion's pinned runtime dependencies"
(cd "$DIST_NEW" && npm ci --omit=dev --no-audit --no-fund --loglevel=error \
  ${PION_REGISTRY:+--registry "$PION_REGISTRY"})
[ -d "$PION_DIST_DIR" ] && mv "$PION_DIST_DIR" "$DIST_OLD"
mv "$DIST_NEW" "$PION_DIST_DIR"
rm -rf "$DIST_OLD"

echo "==> Linking pion launcher into $BIN_DIR"
mkdir -p "$BIN_DIR"
ln -sf "$PION_DIST_DIR/bin/pion" "$BIN_DIR/pion"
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
  USERNS="$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)"
  if [ "$USERNS" != "1" ]; then
    echo "WARNING: unprivileged user namespaces disabled — bash sandbox will NOT work. Contact IT." >&2
  fi
fi
if [ -n "$MISSING" ]; then
  echo "WARNING: missing sandbox dependencies:$MISSING" >&2
  if [ "$(uname -s)" = "Linux" ]; then
    echo "         pion will refuse to start until you run: sudo apt install bubblewrap socat ripgrep" >&2
  else
    echo "         pion will refuse to start until you run: brew install ripgrep" >&2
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
# Config lives in three files under ~/.pion/agent (review them in
# templates/agent/): models.json (LLM endpoint URLs), auth.json (keys per
# endpoint), settings.json (default model + curation). Models are discovered
# from each endpoint automatically. Defaults target a local LM Studio server
# (http://localhost:1234/v1) so a fresh install works immediately; pointing
# at the org is a two-line edit (models.json URL + auth.json key).
echo "==> Copying config templates from templates/agent/ into $PION_AGENT_DIR (edit these)"
for f in models.json auth.json settings.json; do
  if [ ! -f "$PION_AGENT_DIR/$f" ]; then
    cp "$PION_DIST_DIR/templates/agent/$f" "$PION_AGENT_DIR/$f"
    echo "    $PION_AGENT_DIR/$f"
  else
    echo "    $PION_AGENT_DIR/$f exists, leaving untouched"
  fi
done

# Seed default offline doc packages for the `context` CLI (best-effort — a
# failure warns and continues; re-run install.sh to retry). The set lives in
# templates/context-packages.txt: edit it to match your org's stack, or skip
# with PION_SKIP_DOC_PACKAGES=1. Source builds clone real repos, so the first
# run can take a few minutes and needs github.com (or your org's mirror).
DOCS_FILE="$PION_DIST_DIR/templates/context-packages.txt"
if [ "${PION_SKIP_DOC_PACKAGES:-0}" != "1" ] && [ -f "$DOCS_FILE" ]; then
  echo "==> Installing offline doc packages from templates/context-packages.txt"
  INSTALLED_DOCS="$(context list 2>/dev/null || true)"
  while IFS= read -r entry; do
    case "$entry" in ""|"#"*) continue ;; esac
    # Name as `context list` shows it: the --name value for `add` entries,
    # the id without its ecosystem prefix for registry `install` entries.
    case "$entry" in
      *" --name "*) pkg="${entry##* --name }"; pkg="${pkg%% *}"; listed="$pkg" ;;
      *) pkg="$(printf '%s' "$entry" | awk '{print $2}')"; listed="${pkg#*/}" ;;
    esac
    if printf '%s' "$INSTALLED_DOCS" | grep -qF "$listed@"; then
      echo "    $pkg already installed"
      continue
    fi
    echo "    context $entry"
    # shellcheck disable=SC2086
    context $entry >/dev/null 2>&1 || \
      echo "    WARNING: '$pkg' failed — retry later with: context $entry" >&2
  done < "$DOCS_FILE"
fi

echo "==> Sanity checks"
pi --version
context --version
"$BIN_DIR/pion" --version

echo "==> Done. Configure your endpoint + key in $PION_AGENT_DIR (models.json + auth.json), then run: pion"
echo "    (plain 'pi' remains your unmodified upstream pi, using ~/.pi/agent)"
echo "    Pion runs from $PION_DIST_DIR — this checkout may be moved or deleted."
echo "    To update later: git pull in the checkout, then re-run sh install.sh."
