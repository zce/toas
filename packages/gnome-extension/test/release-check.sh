#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/.."

rc=0
step() { echo; echo "== $1"; }

step "Package content"
for path in host core core/providers ui schemas; do
  [ -d "$path" ] || { echo "missing $path"; rc=1; }
done
for path in extension.js prefs.js prefs.css stylesheet.css metadata.json; do
  [ -f "$path" ] || { echo "missing $path"; rc=1; }
done
for path in lib install.sh uninstall.sh; do
  [ ! -e "$path" ] || { echo "unexpected legacy path: $path"; rc=1; }
done
[ "$rc" -eq 0 ] && echo "ok"

step "Schema compiles strictly"
tmp=$(mktemp -d)
cp -R schemas "$tmp/"
glib-compile-schemas --strict "$tmp/schemas" && echo "ok" || rc=1
rm -rf "$tmp"

step "Import graph"
gjs -m test/imports.test.js >/dev/null 2>&1 && echo "ok" || { echo "FAILED"; rc=1; }

step "Docs interactive demo sync"
demo="../../docs/interactive-demo.js"
if [ -f "$demo" ]; then
  begin='// BEGIN SYNCED: packages/gnome-extension/ui/matrix-hud.js'
  end='// END SYNCED: packages/gnome-extension/ui/matrix-hud.js'
  if diff -u <(sed 's/^export //' ui/matrix-hud.js) <(awk -v begin="$begin" -v end="$end" '
    $0 == begin { syncing = 1; next }
    $0 == end { syncing = 0; next }
    syncing
  ' "$demo") >/dev/null; then
    echo "ok"
  else
    echo "FAILED: docs/interactive-demo.js is out of sync with ui/matrix-hud.js (run ./test/sync-docs-demo.sh)"
    rc=1
  fi
else
  echo "skipped (standalone package)"
fi

step "Metadata"
gjs -m test/metadata.test.js >/dev/null 2>&1 && echo "ok" || { echo "FAILED"; rc=1; }

step "Headless test suite"
if test_output=$(./test/run-all.sh 2>&1); then
  echo "ok"
else
  echo "FAILED"
  printf '%s\n' "$test_output"
  rc=1
fi

echo
if [ "$rc" -eq 0 ]; then
  echo "RELEASE READINESS: all checks passed"
else
  echo "RELEASE READINESS: FAILURES"
fi
exit "$rc"
