#!/bin/sh
# Pion bootstrap — installs the `pion` launcher from this checkout.
# Linux / macOS / WSL2. POSIX sh. Run from the repo root: sh install.sh
#
# Model: plain `pi` stays vanilla; the `pion` command launches the sandboxed
# org harness (pi -e <this checkout>). Nothing is registered in pi's global
# settings. Optional: set PION_REGISTRY to install pi/context from an
# internal npm mirror.
set -eu

PI_VERSION="0.80.3"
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

echo "==> Installing Pion's pinned dependencies"
(cd "$PION_DIR" && npm install ${PION_REGISTRY:+--registry "$PION_REGISTRY"})

echo "==> Linking pion launcher into $BIN_DIR"
mkdir -p "$BIN_DIR"
ln -sf "$PION_DIR/bin/pion" "$BIN_DIR/pion"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "NOTE: $BIN_DIR is not in your PATH — add it to your shell profile." >&2 ;;
esac

if [ "$(uname -s)" = "Linux" ]; then
  if ! command -v bwrap >/dev/null 2>&1; then
    echo "WARNING: bubblewrap missing — bash sandbox will NOT work." >&2
    echo "         Install: sudo apt install bubblewrap socat ripgrep" >&2
  fi
  USERNS="$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)"
  if [ "$USERNS" != "1" ]; then
    echo "WARNING: unprivileged user namespaces disabled — bash sandbox will NOT work. Contact IT." >&2
  fi
fi

GLOBAL_SANDBOX="$HOME/.pi/agent/sandbox.json"
if [ ! -f "$GLOBAL_SANDBOX" ]; then
  echo "==> Writing global restricted sandbox profile"
  node --input-type=module -e "
    import { baseProfile, loadOrgConfig } from '$PION_DIR/lib/profiles.mjs';
    import { writeJson } from '$PION_DIR/lib/settings.mjs';
    writeJson('$GLOBAL_SANDBOX', baseProfile('restricted', loadOrgConfig()));
  "
else
  echo "==> Global sandbox profile exists, leaving untouched: $GLOBAL_SANDBOX"
fi

echo "==> Verifying websearch is not globally enabled (would defeat restricted mode)"
GLOBAL_SETTINGS="$HOME/.pi/agent/settings.json"
if [ -f "$GLOBAL_SETTINGS" ] && ! node -e "
  const s = require('$GLOBAL_SETTINGS');
  const pkgs = (s.packages || []).map(function(p) { return typeof p === 'string' ? p : p.source; });
  process.exit(pkgs.some(function(p) { return /pi-native-search/.test(p); }) ? 1 : 0);
" 2>/dev/null; then
  echo "WARNING: ~/.pi/agent/settings.json lists pi-native-search as a GLOBAL package." >&2
  echo "         This loads websearch in ALL sessions and defeats Pion restricted mode." >&2
  echo "         Remove it from the global 'packages' array; Pion loads websearch per-repo via /mode open." >&2
fi

echo "==> Sanity checks"
pi --version
context --version
"$BIN_DIR/pion" --version

echo "==> Done. Set \$PION_LLM_API_KEY (org-issued) and run: pion"
echo "    (plain 'pi' remains your unmodified upstream pi)"
