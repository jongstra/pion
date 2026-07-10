#!/bin/sh
# Pion uninstaller — reverses install.sh. POSIX sh. Run it from a checkout
# (sh uninstall.sh) or from the installed runtime (sh ~/.pion/dist/uninstall.sh
# — no checkout needed; a copy ships with every install). Deleting the dist
# dir from within it is fine: the shell keeps the script's inode alive.
#
# By default it removes the `pion` launcher symlink and the installed runtime
# (~/.pion/dist) but keeps your config (~/.pion/agent). It never touches your
# ~/.pi (plain pi), and never uninstalls pi or context (those are shared,
# general-purpose tools). Installed with a custom $PION_DIST_DIR, $PION_BIN_DIR,
# or $PION_AGENT_DIR? Pass the same values when uninstalling.
#
# Flags:
#   --purge   also delete Pion's config dir (~/.pion) — your API keys, sessions,
#             sandbox profile. Irreversible.
set -eu

BIN_DIR="${PION_BIN_DIR:-$HOME/.local/bin}"
PION_AGENT_DIR="${PION_AGENT_DIR:-$HOME/.pion/agent}"
PION_DIST_DIR="${PION_DIST_DIR:-$HOME/.pion/dist}"
PION_HOME="$HOME/.pion"
LINK="$BIN_DIR/pion"
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

echo "==> Pion uninstall"

# 1. Remove the launcher symlink (only if it is ours).
if [ -L "$LINK" ]; then
  target="$(readlink "$LINK" 2>/dev/null || true)"
  case "$target" in
    */bin/pion)
      rm -f "$LINK"
      echo "    removed launcher: $LINK"
      ;;
    *)
      echo "    left $LINK alone (symlink does not point at a pion launcher: $target)" >&2
      ;;
  esac
elif [ -e "$LINK" ]; then
  echo "    left $LINK alone (not a symlink — not created by install.sh)" >&2
else
  echo "    no launcher symlink at $LINK"
fi

# 2. Installed runtime (always) — install.sh rebuilds it from a checkout.
for d in "$PION_DIST_DIR" "$PION_DIST_DIR.new" "$PION_DIST_DIR.old"; do
  if [ -d "$d" ]; then
    rm -rf "$d"
    echo "    removed runtime: $d"
  fi
done

# 3. Config dir (only with --purge).
if [ "$PURGE" -eq 1 ]; then
  echo "==> --purge: deleting Pion config (irreversible)"
  if [ -d "$PION_HOME" ]; then
    rm -rf "$PION_HOME"
    echo "    removed $PION_HOME (config, auth.json, sessions, sandbox profile)"
  fi
else
  echo "==> Left in place (remove yourself if you want them gone):"
  [ -d "$PION_AGENT_DIR" ] && echo "    $PION_AGENT_DIR   (your API key, sessions, sandbox profile) — or re-run with --purge"
  echo "    the Pion checkout, if you still have one — delete it manually"
fi

echo
echo "Not touched (shared / general-purpose):"
echo "    ~/.pi                    your personal pi config — untouched by design"
echo "    pi, context (global)     still installed; if you no longer use pi at all:"
echo "                             npm rm -g @earendil-works/pi-coding-agent @neuledge/context"
echo "    node, ripgrep,           left installed — general-purpose tools you may"
echo "    bubblewrap, socat        have had before Pion; remove them yourself only"
echo "                             if nothing else needs them."
echo "==> Done."
