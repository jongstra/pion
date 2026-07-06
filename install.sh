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
  node --input-type=module -e "
    import { baseProfile, loadOrgConfig } from '$PION_DIR/lib/profiles.mjs';
    import { writeJson } from '$PION_DIR/lib/settings.mjs';
    writeJson('$PION_SANDBOX', baseProfile('restricted', loadOrgConfig()));
  "
else
  echo "==> Pion sandbox profile exists, leaving untouched: $PION_SANDBOX"
fi

# Scaffold editable config templates (never overwrite existing files).
echo "==> Scaffolding config templates in $PION_AGENT_DIR (edit these)"
if [ ! -f "$PION_AGENT_DIR/auth.json" ]; then
  cat > "$PION_AGENT_DIR/auth.json" <<'EOF'
{
  "_help": "Your org LLM API key goes under 'pion-org'. Replace the empty key. The value may be a literal, or a !command (e.g. \"!security find-generic-password -s pion -w\").",
  "pion-org": { "type": "api_key", "key": "" }
}
EOF
fi
if [ ! -f "$PION_AGENT_DIR/settings.json" ]; then
  cat > "$PION_AGENT_DIR/settings.json" <<'EOF'
{
  "_help": "pi settings. Set 'defaultModel' after you know your model ids (pion --list-models). Override the endpoint with the 'pion' block if it is not the org default.",
  "pion": { "llmBaseUrl": "" }
}
EOF
fi
if [ ! -f "$PION_AGENT_DIR/models.json" ]; then
  cat > "$PION_AGENT_DIR/models.json" <<'EOF'
// Optional. Pion auto-discovers models from the endpoint, so this is usually
// left as-is. Add custom models under a provider here if you need them.
{
  "providers": {}
}
EOF
fi

echo "==> Sanity checks"
pi --version
context --version
"$BIN_DIR/pion" --version

echo "==> Done. Set \$PION_LLM_API_KEY (org-issued) and run: pion"
echo "    (plain 'pi' remains your unmodified upstream pi, using ~/.pi/agent)"
