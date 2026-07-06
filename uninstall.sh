#!/bin/sh
# Pion uninstaller — reverses install.sh. POSIX sh. Run from the repo root.
#
# By default it only removes the `pion` launcher symlink (non-destructive) and
# tells you what else you can remove. It never touches your ~/.pi (plain pi),
# and never uninstalls pi or context (those are shared, general-purpose tools).
#
# Flags:
#   --purge   also delete Pion's config dir (~/.pion) — your API key, sessions,
#             sandbox profile. Irreversible. Also removes pi-mem data (~/.pi-mem).
set -eu

BIN_DIR="${PION_BIN_DIR:-$HOME/.local/bin}"
PION_AGENT_DIR="${PION_AGENT_DIR:-$HOME/.pion/agent}"
PION_HOME="$HOME/.pion"
PIMEM_DIR="$HOME/.pi-mem"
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

# 2. Config dir + memory (only with --purge).
if [ "$PURGE" -eq 1 ]; then
  echo "==> --purge: deleting Pion config and memory (irreversible)"
  if [ -d "$PION_HOME" ]; then
    rm -rf "$PION_HOME"
    echo "    removed $PION_HOME (config, auth.json, sessions, sandbox profile)"
  fi
  if [ -d "$PIMEM_DIR" ]; then
    rm -rf "$PIMEM_DIR"
    echo "    removed $PIMEM_DIR (pi-mem memory)"
  fi
else
  echo "==> Left in place (remove yourself if you want them gone):"
  [ -d "$PION_AGENT_DIR" ] && echo "    $PION_AGENT_DIR   (your API key, sessions, sandbox profile) — or re-run with --purge"
  [ -d "$PIMEM_DIR" ] && echo "    $PIMEM_DIR              (pi-mem memory; may be shared with plain pi)"
  echo "    the Pion checkout itself (this folder) — delete it manually"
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
