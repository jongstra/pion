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
  source_dir=${PION_SOURCE:+$(physical_dir "$PION_SOURCE")}
  case "$source_dir/" in "$agent/"*) install_error "Config would contain the Pion checkout: $agent" ;; esac
  case "$bin/" in "$agent/"*) install_error "Keep PION_BIN_DIR outside the config: $bin" ;; esac
  for dir in "$PION_DIST_DIR" "$DIST_OLD" "$PION_DIST_DIR.new"; do
    install_dir "$dir" >/dev/null
    path=$(physical_dir "$dir")
    case "$source_dir/" in "$path/"*) install_error "Runtime would contain the Pion checkout: $dir" ;; esac
    case "$bin/" in "$path/"*) install_error "Keep PION_BIN_DIR outside the runtime and its backup: $BIN_DIR" ;; esac
    case "$agent/" in "$path/"*) install_error "Config overlaps runtime: $PION_AGENT_DIR" ;; esac
    case "$path/" in "$agent/"*) install_error "Runtime overlaps config: $PION_DIST_DIR" ;; esac
    case "$home/" in "$path/"*|"$agent/"*) install_error "Pion directories must not contain your home folder." ;; esac
  done
}

# Only an empty directory or a recognizable installation may be replaced.
# Older installations predate the markers. Never mistake a checkout for one.
check_owned() {
  [ -d "$1" ] || return 0
  entries=$(LC_ALL=C ls -Aq "$1") || install_error "Cannot inspect $1"
  [ -n "$entries" ] || return 0
  if [ -e "$1/.git" ] || [ -e "$1/install.sh" ]; then
    install_error "Refusing to replace a checkout: $1"
  fi
  marker="$1/.pion-$2"
  if [ -e "$marker" ] || [ -L "$marker" ]; then
    if [ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(cat "$marker")" = "pion-$2-v1" ]; then return 0; fi
  elif [ "$2" = runtime ]; then
    if [ -f "$1/BUILD_INFO" ] && [ -f "$1/bin/pion" ] && [ -f "$1/uninstall.sh" ] &&
       [ -f "$1/org-config.json" ] && [ -f "$1/package.json" ] &&
       grep -Eq '^  "name": "(@yourorg/)?pion",' "$1/package.json"; then return 0; fi
  elif [ -f "$1/sandbox.json" ] && [ -f "$1/models.json" ] && [ -f "$1/settings.json" ] &&
       [ -f "$1/auth.json" ] && [ -f "$1/AGENTS.md" ]; then return 0
  fi
  install_error "Unrecognized Pion $2 directory: $1. Inspect it and move it aside before retrying."
}

BIN_DIR=${PION_BIN_DIR:-"$HOME/.local/bin"}
case "$BIN_DIR" in /*) ;; *) install_error "Use an absolute directory path for PION_BIN_DIR: $BIN_DIR" ;; esac
PION_DIST_DIR=$(install_dir "${PION_DIST_DIR:-$HOME/.pion/dist}")
PION_AGENT_DIR=$(install_dir "${PION_AGENT_DIR:-$HOME/.pion/agent}")
DIST_OLD=$(install_dir "$PION_DIST_DIR.old")
check_install_layout
