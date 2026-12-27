#!/usr/bin/env bash
# Keep the self-contained docs demo engine in sync with the extension engine.
set -euo pipefail
cd "$(dirname "$0")/.."

src=ui/matrix-hud.js
demo=../../docs/interactive-demo.js
begin='// BEGIN SYNCED: packages/gnome-extension/ui/matrix-hud.js'
end='// END SYNCED: packages/gnome-extension/ui/matrix-hud.js'

if [ ! -f "$demo" ]; then
  echo "skipped: $demo not present"
  exit 0
fi

grep -Fqx "$begin" "$demo" || { echo "missing begin marker in $demo"; exit 1; }
grep -Fqx "$end" "$demo" || { echo "missing end marker in $demo"; exit 1; }

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
awk -v begin="$begin" -v end="$end" -v src="$src" '
  $0 == begin {
    if (seen) {
      failed = 1
      exit 1
    }
    seen = 1
    print
    while ((getline line < src) > 0) {
      sub(/^export /, "", line)
      print line
    }
    close(src)
    print end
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
echo "synced $src -> $demo"
