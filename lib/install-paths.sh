# Shared by install.sh and uninstall.sh, including on machines without Node.
# Validate all destinations before either script changes files.
install_error() {
  echo "ERROR: $*" >&2
  exit 1
}

# Strip trailing slashes before checking links. Otherwise rm can descend
# into the target directory on macOS. Reject ambiguous paths before mkdir.
install_dir() {
  dir=$1
  while [ "${dir%/}" != "$dir" ]; do dir=${dir%/}; done
  case "$dir/" in
    */./*|*/../*|*//*) install_error "Use a dedicated directory without dot segments or repeated slashes: $1" ;;
    /*/) ;;
    *) install_error "Use an absolute directory path: $1" ;;
  esac
  if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
    install_error "Expected a directory, not a file or symlink: $dir"
  fi
  printf '%s\n' "$dir"
}

# Compare through linked ancestors, even on a first install where part of
# the path doesn't exist. Keep the original paths for the launcher links.
physical_dir() {
  parent=$1 rest=
  case "$parent" in /*) ;; *) parent=$PWD/$parent ;; esac
  while [ ! -d "$parent" ]; do
    rest="/${parent##*/}$rest"
    parent=${parent%/*}
    parent=${parent:-/}
  done
  CDPATH= cd -P "$parent" || exit 1
  # On a case-insensitive Mac the shell's pwd can retain the caller's
  # spelling. The external command returns the directory's actual name.
  physical=$(env pwd -P) || exit 1
  printf '%s\n' "${physical%/}$rest"
}

check_install_layout() {
  agent=$(physical_dir "$PION_AGENT_DIR")
  home=$(physical_dir "$HOME")
  bin=$(physical_dir "$BIN_DIR")
  for dir in "$PION_DIST_DIR" "$DIST_OLD" "$PION_DIST_DIR.new"; do
    path=$(physical_dir "$dir")
    case "$bin/" in "$path/"*) install_error "Keep PION_BIN_DIR outside the runtime and its backup: $BIN_DIR" ;; esac
    case "$agent/" in "$path/"*) install_error "Config overlaps runtime: $PION_AGENT_DIR" ;; esac
    case "$path/" in "$agent/"*) install_error "Runtime overlaps config: $PION_DIST_DIR" ;; esac
    case "$home/" in "$path/"*|"$agent/"*) install_error "Pion directories must not contain your home folder." ;; esac
  done
}

BIN_DIR=${PION_BIN_DIR:-"$HOME/.local/bin"}
PION_DIST_DIR=$(install_dir "${PION_DIST_DIR:-$HOME/.pion/dist}")
PION_AGENT_DIR=$(install_dir "${PION_AGENT_DIR:-$HOME/.pion/agent}")
DIST_OLD=$(install_dir "$PION_DIST_DIR.old")
install_dir "$PION_DIST_DIR.new" >/dev/null
check_install_layout
