#!/usr/bin/env bash
set -euo pipefail

case "$REPEAT" in 1|2|3|4|5) ;; *) echo "repeat must be 1 to 5"; exit 1;; esac
set -f
count=0
root=false
for f in $FILES; do
  if ! printf '%s' "$f" | grep -Eq '^packages/[A-Za-z0-9_./-]+\.test\.(ts|mjs|js)$'; then
    echo "not a test file path: $f"; exit 1
  fi
  case "$f" in *..*) echo "path must not contain ..: $f"; exit 1;; esac
  test -f "$f" || { echo "missing: $f"; exit 1; }
  case "$f" in packages/herdr/e2e/*) ;; *) root=true;; esac
  count=$((count + 1))
done
test "$count" -gt 0 || { echo "no files given"; exit 1; }
echo "root=$root" >> "$GITHUB_OUTPUT"
