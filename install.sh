#!/bin/sh
# Pion bootstrap — builds the Pion runtime from this checkout and installs it.
# Linux / macOS / WSL2. POSIX sh. Run from the repo root: sh install.sh
#
# Install a self-contained copy with pinned pi. Re-run after git pull.
# PION_DIR=<checkout> pion runs a development checkout after npm ci.
# PION_REGISTRY can point to an internal npm mirror.
set -eu

while [ "$#" -gt 0 ]; do
  case "$1" in
    --docs)
      # Older unattended installers explicitly skipped documentation.
      if [ "${2:-}" != none ]; then
        echo 'ERROR: Pion no longer bundles docs. See "Standalone Context" in docs/reference.md.' >&2
        exit 1
      fi
      shift 2 ;;
    --help|-h)
      echo 'Usage: sh install.sh'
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
PION_SOURCE=$PION_DIR
. "$PION_DIR/lib/install-paths.sh"

# Build the installed runtime: pion runs from $PION_DIST_DIR, not from this
# checkout. Staged build + swap keeps the old runtime intact if npm ci fails,
# and the dist path stays stable across updates (materialized sandbox profiles
# embed its path). Production installs omit dev tools and optional peer packages;
# all runtime dependencies are declared directly.
# Keep our existing link across upgrades. Recheck before creating a new one.
check_link() {
  if [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; then return; fi
  if [ -L "$1" ] || [ -e "$1" ]; then
    install_error "$1 already exists and does not belong to this installation. Move it or set PION_BIN_DIR."
  fi
}
PION_TARGET="$PION_DIST_DIR/bin/pion"
check_link "$BIN_DIR/pion" "$PION_TARGET"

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
SWAPPING= CREATED_PION=
rollback() {
  trap - 0 HUP INT TERM
  # A cleanup error must not prevent restoring the previous runtime.
  set +e
  if [ -n "$CREATED_PION" ] && [ "$(readlink "$BIN_DIR/pion")" = "$PION_TARGET" ]; then
    rm -f "$BIN_DIR/pion"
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
echo "==> Installing Pion's pinned runtime dependencies"
(cd "$DIST_NEW" && npm ci --omit=dev --omit=peer --no-audit --no-fund --loglevel=error \
  ${PION_REGISTRY:+--registry "$PION_REGISTRY"})

# Work on regular files in the staged dependency tree. Never follow links.
# Native Windows is not a Pion target. WSL uses the Linux sandbox.
(
  if [ -L "$DIST_NEW/node_modules" ]; then install_error 'Expected a local dependency directory.'; fi
  cd "$DIST_NEW/node_modules"
  find . -type f \( \
    -name '*.d.ts' -o -name '*.d.[cm]ts' -o \
    -name '*.d.ts.map' -o -name '*.d.[cm]ts.map' -o \
    -name '*.js.map' -o -name '*.[cm]js.map' -o \
    -path './@anthropic-ai/sandbox-runtime/vendor/srt-win/arm64/srt-win.exe' -o \
    -path './@anthropic-ai/sandbox-runtime/vendor/srt-win/x64/srt-win.exe' \
  \) -exec rm -f {} +

  # These SDKs ship their TypeScript beside the compiled entry points.
  # Keep sources that lack a matching runtime file, and all other packages.
  find . -type f \( -path './openai/src/*.ts' -o -path './openai/src/*.cts' -o \
    -path './@anthropic-ai/sdk/src/*.ts' -o -path './@anthropic-ai/sdk/src/*.cts' \) \
    -exec node -e '
      const fs = require("node:fs");
      for (const file of process.argv.slice(1)) {
        const compiled = file.replace("/src/", "/").replace(/ts$/, "js");
        if (fs.statSync(compiled, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
      }
    ' {} +
)

# Safety net: some npm versions (seen on 9.x) with --omit=peer skip creating the
# vendored pi bin shim even though the package installs fine — other tools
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
node "$DIST_NEW/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" --version >/dev/null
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

echo "==> Linking pion into $BIN_DIR"
check_link "$BIN_DIR/pion" "$PION_TARGET"
if [ ! -L "$BIN_DIR/pion" ]; then
  ln -s "$PION_TARGET" "$BIN_DIR/pion"
  CREATED_PION=1
fi
echo "==> Runtime checks"
node "$PION_DIST_DIR/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" --version >/dev/null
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

# Pion uses its own config folder (~/.pion/agent): nothing in the user's ~/.pi
# is touched or read. Fill it from templates/agent/, never over a file, apart
# from Pion's own request settings and unedited older instructions.
FIRST_INSTALL=1
if [ -f "$PION_AGENT_DIR/models.json" ]; then FIRST_INSTALL=; fi
PI_CODING_AGENT_DIR="$PION_AGENT_DIR" node "$PION_DIST_DIR/bin/prepare-config.mjs"

# Remove the retired launcher only after a successful swap. Leave other
# installations, standalone tools and the user's documentation store alone.
trap - 0 HUP INT TERM
rm -rf "$DIST_OLD"
if [ -L "$BIN_DIR/pion-context" ] && [ "$(readlink "$BIN_DIR/pion-context")" = "$PION_DIST_DIR/node_modules/.bin/context" ]; then
  rm -f "$BIN_DIR/pion-context"
  echo "==> Removed Pion's old Context link. Existing docs are still in ~/.context."
fi

echo "==> Pion runtime installed."
echo
echo "==> Ready. Run pion in your project folder."
echo "    pion setup         Choose a model server and model"
echo "    pion doctor        Check your configuration"
echo "    pion --help        See commands and examples"
echo "    To update, run git pull and sh install.sh in this checkout."

# After everything else, because it may wait for a model server to be installed.
# Only for settings this run created, and not where the address of the server
# was given. Without a terminal or in a container it does nothing. Ctrl+C ends
# setup but not this script, so the lines below always come.
if [ -n "$FIRST_INSTALL" ] && [ -z "${PION_LMSTUDIO_URL:-}" ]; then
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
