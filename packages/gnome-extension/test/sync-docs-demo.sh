#!/usr/bin/env bash
# Keep the self-contained docs demo engine in sync with the extension engine.
set -euo pipefail
cd "$(dirname "$0")/.."

src=ui/hud/engine.js
themes=(ui/hud/theme-braid.js ui/hud/theme-ribbon.js ui/hud/theme-bloom.js ui/hud/theme-reel.js)
demo=../../docs/interactive-demo.js
begin='// BEGIN SYNCED: packages/gnome-extension/ui/hud/engine.js'
end='// END SYNCED: packages/gnome-extension/ui/hud/engine.js'

emit_synced() {
  echo "$begin"
  local theme
  for theme in "${themes[@]}"; do
    echo "// --- ${theme} ---"
    awk '
      /^export default [A-Za-z][A-Za-z0-9_]*$/ { next }
      { print }
    ' "$theme"
  done
  echo "// --- ${src} ---"
  awk '
    /^import .*theme-.*[.]js/ { next }
    { sub(/^export /, ""); print }
  ' "$src"
  echo "$end"
}

if [ "${1:-}" = "--render" ]; then
  emit_synced
  exit 0
fi

if [ "${1:-}" = "--check" ]; then
  if [ ! -f "$demo" ]; then
    echo "skipped: $demo not present"
    exit 0
  fi
  block=$(mktemp)
  actual=$(mktemp)
  trap 'rm -f "$block" "$actual"' EXIT
  emit_synced > "$block"
  if ! awk -v begin="$begin" -v end="$end" '
    $0 == begin {
      if (seen) exit 1
      seen = 1
      inside = 1
      print
      next
    }
    $0 == end {
      if (!seen || !inside) exit 1
      inside = 0
      done = 1
      print
      next
    }
    inside { print }
    END { if (!seen || inside || !done) exit 1 }
  ' "$demo" > "$actual"; then
    echo "invalid sync markers in $demo" >&2
    exit 1
  fi
  if diff -u "$block" "$actual" >/dev/null; then
    exit 0
  fi
  echo "out of sync: $demo (run ./test/sync-docs-demo.sh)" >&2
  diff -u "$block" "$actual" | sed -n '1,40p' >&2 || true
  exit 1
fi

if [ ! -f "$demo" ]; then
  echo "skipped: $demo not present"
  exit 0
fi

grep -Fqx "$begin" "$demo" || { echo "missing begin marker in $demo"; exit 1; }
grep -Fqx "$end" "$demo" || { echo "missing end marker in $demo"; exit 1; }

block=$(mktemp)
tmp=$(mktemp)
trap 'rm -f "$block" "$tmp"' EXIT
emit_synced > "$block"
awk -v begin="$begin" -v end="$end" -v block="$block" '
  $0 == begin {
    if (seen) {
      failed = 1
      exit 1
    }
    seen = 1
    while ((getline line < block) > 0) print line
    close(block)
    skipping = 1
    next
  }
  $0 == end {
    if (!seen || !skipping) {
      failed = 1
      exit 1
    }
    skipping = 0
    next
  }
  !skipping { print }
  END {
    if (failed || !seen || skipping) exit 1
  }
' "$demo" > "$tmp"
cat "$tmp" > "$demo"
echo "synced $src and its themes -> $demo"
