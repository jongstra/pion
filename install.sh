#!/bin/sh
# Pion bootstrap — Linux / macOS / WSL2. POSIX sh.
set -eu

REGISTRY="${PION_REGISTRY:-https://NPM-REGISTRY.PLACEHOLDER.internal}"
PI_VERSION="0.80.3"
CONTEXT_VERSION="1.2.0"
PION_VERSION="0.1.0"

echo "==> Pion bootstrap (registry: $REGISTRY)"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js not found. Install Node 22+ first." >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "ERROR: Node >= 22 required (found $(node --version))." >&2
  exit 1
fi

echo "==> Installing pi and context from internal registry"
npm install -g --registry "$REGISTRY" \
  "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  "@neuledge/context@${CONTEXT_VERSION}"

echo "==> Installing the Pion pi package"
npm_config_registry="$REGISTRY" pi install "npm:@yourorg/pion@${PION_VERSION}"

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
# NOTE: pi lays out npm-installed packages at ~/.pi/agent/npm/node_modules/<name>.
# For scoped packages this becomes ~/.pi/agent/npm/node_modules/@yourorg/pion.
# This path is unvalidated — @yourorg/pion is not yet published to the internal registry.
PION_DIR="$HOME/.pi/agent/npm/node_modules/@yourorg/pion"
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
if [ -f "$GLOBAL_SETTINGS" ] && node -e "
  const s = require('$GLOBAL_SETTINGS');
  const pkgs = (s.packages || []).map(function(p) { return typeof p === 'string' ? p : p.source; });
  process.exit(pkgs.some(function(p) { return /pi-native-search/.test(p); }) ? 1 : 0);
" 2>/dev/null; then
  :
else
  if [ -f "$GLOBAL_SETTINGS" ]; then
    echo "WARNING: ~/.pi/agent/settings.json lists pi-native-search as a GLOBAL package." >&2
    echo "         This loads websearch in ALL repos and defeats Pion restricted mode." >&2
    echo "         Remove it from the global 'packages' array; Pion loads websearch per-repo via /mode open." >&2
  fi
fi

echo "==> Sanity checks"
pi --version
context --version
[ -d "$PION_DIR" ] || { echo "ERROR: Pion package not found at $PION_DIR" >&2; exit 1; }

echo "==> Done. Set \$PION_LLM_API_KEY (org-issued) and run: pi"
