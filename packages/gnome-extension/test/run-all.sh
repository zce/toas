#!/usr/bin/env bash
# Run the complete GJS test suite headless.
set -uo pipefail
cd "$(dirname "$0")/.."

rc=0
for f in test/*.test.js; do
  echo "== $f"
  gjs -m "$f" || rc=1
done

exit "$rc"
