#!/usr/bin/env bash
set -euo pipefail

CONFIG_ROOT="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
TARGET_DIR="$CONFIG_ROOT/plugins/toas"

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      echo "Usage: $0"
      echo
      echo "Removes the installed Toas OpenCode plugin files."
      echo "Plugin settings in OpenCode and API keys in the OS keychain are left untouched."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0" >&2
      exit 2
      ;;
  esac
done

if [[ -e "$TARGET_DIR" || -L "$TARGET_DIR" ]]; then
  rm -rf -- "$TARGET_DIR"
  echo "Removed OpenCode plugin: $TARGET_DIR"
else
  echo "OpenCode plugin was not installed at: $TARGET_DIR"
fi

echo "Plugin settings in OpenCode and API keys in the OS keychain were left untouched."
