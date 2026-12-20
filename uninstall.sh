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
#   --purge   also delete Pion's config dir (~/.pion/agent) — your API keys, sessions,
#             sandbox profile. Irreversible.
set -eu

# Parse the whole command before touching any paths. In particular, extra
# arguments must never turn a request for help or a dry run into a purge.
usage() {
  echo 'Usage: sh uninstall.sh [--purge]'
  echo 'Removes Pion. Add --purge to permanently delete its config, keys and sessions.'
}
case "$#:${1:-}" in
  0:) PURGE=0 ;;
  1:--purge) PURGE=1 ;;
  1:-h|1:--help) usage; exit 0 ;;
  *) usage >&2; exit 1 ;;
esac

script_dir=$(dirname "$0")
# The installed copy can remove its own runtime. A checkout must survive.
PION_SOURCE=$script_dir
if [ ! -f "$script_dir/install.sh" ]; then PION_SOURCE=; fi
. "$script_dir/lib/install-paths.sh"
for d in "$PION_DIST_DIR" "$PION_DIST_DIR.new" "$DIST_OLD"; do check_owned "$d" runtime; done
if [ "$PURGE" -eq 1 ]; then check_owned "$PION_AGENT_DIR" agent; fi
LINK="$BIN_DIR/pion"

echo "==> Pion uninstall"

# 1. Remove the launcher symlinks (only if they are ours).
remove_link() {
  link="$1" expected="$2" what="$3"
  if [ -L "$link" ]; then
    target="$(readlink "$link" 2>/dev/null || true)"
    if [ "$target" = "$expected" ]; then
      rm -f "$link"
      echo "    removed $what: $link"
    else
      echo "    left $link alone (symlink does not point at this installation: $target)" >&2
    fi
  elif [ -e "$link" ]; then
    echo "    left $link alone (not a symlink, not created by install.sh)" >&2
  else
    echo "    no $what symlink at $link"
  fi
}
remove_link "$LINK" "$PION_DIST_DIR/bin/pion" "launcher"
remove_link "$BIN_DIR/pion-context" "$PION_DIST_DIR/node_modules/.bin/context" "context CLI link"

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
  if [ -d "$PION_AGENT_DIR" ]; then
    rm -rf "$PION_AGENT_DIR"
    echo "    removed $PION_AGENT_DIR (config, auth.json, sessions, sandbox profile)"
  fi
  # Remove the default parent only when empty; custom installs must not purge
  # another installation or unrelated files under ~/.pion.
  rmdir "$HOME/.pion" 2>/dev/null || true
else
  echo "==> Left in place (remove yourself if you want them gone):"
  [ -d "$PION_AGENT_DIR" ] && echo "    $PION_AGENT_DIR   (your API key, sessions, sandbox profile), or re-run with --purge"
  echo "    the Pion checkout, if you still have one: delete it manually"
fi

echo
echo "Not touched (shared / general-purpose):"
echo "    ~/.pi                    your personal pi config, untouched by design"
echo "    ~/.context               offline doc packages (shared store; delete it"
echo "                             yourself if nothing else uses the context CLI)"
echo "    pi, context (global)     if present, those are YOUR installs; Pion vendored"
echo "                             its own copies and never touched them. (Older Pion"
echo "                             versions installed them globally; if yours came from"
echo "                             that and nothing else needs them:"
echo "                             npm rm -g @earendil-works/pi-coding-agent @neuledge/context)"
echo "    node, ripgrep,           left installed: general-purpose tools you may"
echo "    bubblewrap, socat        have had before Pion; remove them yourself only"
echo "                             if nothing else needs them."
echo "==> Done."
