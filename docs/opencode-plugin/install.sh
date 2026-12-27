#!/usr/bin/env bash
set -euo pipefail

ARCHIVE_URL="https://github.com/zce/toas/archive/refs/heads/main.tar.gz"
CONFIG_ROOT="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
TARGET_DIR="$CONFIG_ROOT/plugins/toas"

TEMP_DIR=""
STAGING_DIR=""
BACKUP_DIR=""
REPLACEMENT_STARTED=false

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    if [[ -n "$BACKUP_DIR" && ( -e "$BACKUP_DIR" || -L "$BACKUP_DIR" ) ]]; then
      rm -rf -- "$TARGET_DIR"
      mv -- "$BACKUP_DIR" "$TARGET_DIR" || echo "Could not restore previous plugin installation: $BACKUP_DIR" >&2
    elif [[ "$REPLACEMENT_STARTED" == true ]]; then
      rm -rf -- "$TARGET_DIR"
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
  if [[ -d "$CANDIDATE/packages/opencode-plugin" && -d "$CANDIDATE/packages/core" ]]; then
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

PLUGIN_DIR="$SOURCE_ROOT/packages/opencode-plugin"
if [[ ! -d "$PLUGIN_DIR" ]]; then
  echo "The toas source is missing packages/opencode-plugin." >&2
  exit 1
fi
for required in plugin.toml init.js icons/mic.svg locales/en.json locales/zh.json; do
  if [[ ! -e "$PLUGIN_DIR/$required" ]]; then
    echo "The toas plugin is missing $required. Build the bundle before installing." >&2
    exit 1
  fi
done

PARENT_DIR="$(dirname "$TARGET_DIR")"
mkdir -p "$PARENT_DIR"
STAGING_DIR="$(mktemp -d "$PARENT_DIR/.toas-plugin-staging.XXXXXX")"

# Copy only the runtime plugin files, not tests or development tooling.
cp "$PLUGIN_DIR/plugin.toml" "$STAGING_DIR/"
cp "$PLUGIN_DIR/init.js" "$STAGING_DIR/"
for optional in package.json README.md; do
  [[ -f "$PLUGIN_DIR/$optional" ]] && cp "$PLUGIN_DIR/$optional" "$STAGING_DIR/"
done
cp -R "$PLUGIN_DIR/icons" "$STAGING_DIR/"
cp -R "$PLUGIN_DIR/locales" "$STAGING_DIR/"

if [[ -e "$TARGET_DIR" || -L "$TARGET_DIR" ]]; then
  BACKUP_DIR="$(mktemp -d "$PARENT_DIR/.toas-plugin-backup.XXXXXX")"
  rmdir "$BACKUP_DIR"
  mv -- "$TARGET_DIR" "$BACKUP_DIR"
fi
REPLACEMENT_STARTED=true
mv -- "$STAGING_DIR" "$TARGET_DIR"
STAGING_DIR=""

echo "Installed OpenCode plugin: $TARGET_DIR"
echo
echo "Restart OpenCode Desktop, enable Toas when prompted,"
echo "then open Settings > Toas to configure transcription and providers."
