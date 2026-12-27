#!/usr/bin/env bash
set -euo pipefail

UUID="toas@zce.me"
ARCHIVE_URL="https://github.com/zce/toas/archive/refs/heads/main.tar.gz"
TARGET_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"

TEMP_DIR=""
STAGING_DIR=""
BACKUP_DIR=""
INSTALL_STARTED=false
REPLACEMENT_STARTED=false

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    if [[ -n "$BACKUP_DIR" && ( -e "$BACKUP_DIR" || -L "$BACKUP_DIR" ) ]]; then
      rm -rf -- "$TARGET_DIR"
      mv -- "$BACKUP_DIR" "$TARGET_DIR" || echo "Could not restore previous installation: $BACKUP_DIR" >&2
    elif [[ "$REPLACEMENT_STARTED" == true ]]; then
      rm -rf -- "$TARGET_DIR"
    fi
    if [[ "$INSTALL_STARTED" == true ]]; then
      gnome-extensions enable "$UUID" >/dev/null 2>&1 || true
    fi
  elif [[ -n "$BACKUP_DIR" ]]; then
    rm -rf -- "$BACKUP_DIR"
  fi
  [[ -n "$STAGING_DIR" ]] && rm -rf -- "$STAGING_DIR"
  [[ -n "$TEMP_DIR" ]] && rm -rf -- "$TEMP_DIR"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A local checkout installs from its own packages; the online one-liner
# downloads the current main snapshot and installs from that archive.
SOURCE_ROOT=""
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
  SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd)"
  CANDIDATE="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
  if [[ -d "$CANDIDATE/packages/gnome-extension" && -d "$CANDIDATE/packages/core" ]]; then
    SOURCE_ROOT="$CANDIDATE"
  fi
fi

if [[ -z "$SOURCE_ROOT" ]]; then
  for command_name in curl tar; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
      echo "Missing required command: $command_name" >&2
      exit 1
    fi
  done

  TEMP_DIR="$(mktemp -d)"
  ARCHIVE_PATH="$TEMP_DIR/toas.tar.gz"
  echo "Downloading toas from GitHub..."
  curl --fail --silent --show-error --location \
    --retry 3 --retry-delay 1 \
    "$ARCHIVE_URL" \
    --output "$ARCHIVE_PATH"
  tar --extract --gzip --file "$ARCHIVE_PATH" --directory "$TEMP_DIR"
  SOURCE_ROOT="$TEMP_DIR/toas-main"
fi

EXTENSION_DIR="$SOURCE_ROOT/packages/gnome-extension"
if [[ ! -d "$EXTENSION_DIR" || ! -d "$SOURCE_ROOT/packages/core" ]]; then
  echo "The toas source is missing packages/gnome-extension or packages/core." >&2
  exit 1
fi

for cmd in glib-compile-schemas gnome-extensions; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "Missing required command: $cmd" >&2
    exit 1
  }
done

if ! command -v pw-record >/dev/null 2>&1; then
  echo "Missing pw-record. On Fedora: sudo dnf install pipewire-utils" >&2
  exit 1
fi

PARENT_DIR="$(dirname "$TARGET_DIR")"
mkdir -p "$PARENT_DIR"
STAGING_DIR="$(mktemp -d "$PARENT_DIR/.toas-staging.XXXXXX")"

cp "$EXTENSION_DIR"/*.js "$STAGING_DIR/"
cp "$EXTENSION_DIR"/metadata.json "$STAGING_DIR/"
cp "$EXTENSION_DIR"/prefs.css "$STAGING_DIR/"
cp "$EXTENSION_DIR"/stylesheet.css "$STAGING_DIR/"
cp -R "$EXTENSION_DIR"/host "$STAGING_DIR/"
cp -R "$EXTENSION_DIR"/ui "$STAGING_DIR/"
cp -R "$EXTENSION_DIR"/schemas "$STAGING_DIR/"
mkdir -p "$STAGING_DIR/core"
cp "$SOURCE_ROOT"/packages/core/*.js "$STAGING_DIR/core/"
cp -R "$SOURCE_ROOT"/packages/core/providers "$STAGING_DIR/core/"

glib-compile-schemas --strict "$STAGING_DIR/schemas"

gnome-extensions disable "$UUID" >/dev/null 2>&1 || true
INSTALL_STARTED=true
if [[ -e "$TARGET_DIR" || -L "$TARGET_DIR" ]]; then
  BACKUP_DIR="$(mktemp -d "$PARENT_DIR/.toas-backup.XXXXXX")"
  rmdir "$BACKUP_DIR"
  mv -- "$TARGET_DIR" "$BACKUP_DIR"
fi
REPLACEMENT_STARTED=true
mv -- "$STAGING_DIR" "$TARGET_DIR"
STAGING_DIR=""

if gnome-extensions enable "$UUID" 2>/dev/null; then
  echo "Installed and enabled: $UUID"
elif [[ -n "$BACKUP_DIR" ]]; then
  echo "Could not enable the update; restoring the previous installation." >&2
  exit 1
else
  echo "Installed: $UUID"
  echo "GNOME may need to discover the new extension first."
  echo "Log out/in once, then run: gnome-extensions enable $UUID"
fi

CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/toas"
for previous in "$CACHE_DIR"/earcons-v[0-9]*; do
  [[ -e "$previous" || -L "$previous" ]] || continue
  rm -rf -- "$previous" || echo "Could not remove obsolete sound cache: $previous" >&2
done

echo
echo "Open preferences:"
echo "  gnome-extensions prefs $UUID"
