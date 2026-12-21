#!/usr/bin/env bash
# This gate stays closed until the pinned fleet input and helper are joined.
set -euo pipefail

if [[ "${CI:-}" != true ]]; then
  echo 'fleet-v14: CI only' >&2
  exit 1
fi
if (( $# != 2 )); then
  echo 'usage: build-fleet-v14.sh <source> <target>' >&2
  exit 2
fi
checkout=$(git rev-parse --show-toplevel)
config="$checkout/packages/herdr/e2e/controls/ci-stories.json"
revision=$(node -e '
  const pin = require(process.argv[1]).fleetV14?.revision;
  if (typeof pin !== "string" || !/^[a-f0-9]{40}$/.test(pin)) process.exit(1);
  process.stdout.write(pin);
' "$config") || { echo 'fleet-v14: missing full fleetV14 revision' >&2; exit 1; }
source=$1
target=$2
[[ "$source" == /* && "$target" == /* && ! -e "$target" && ! -L "$target" ]] || {
  echo 'fleet-v14: invalid source or target' >&2; exit 1;
}
[[ -d "$source" && "$(git -C "$source" rev-parse HEAD 2>/dev/null)" == "$revision" ]] || {
  echo 'fleet-v14: missing or mismatched source' >&2; exit 1;
}
[[ -z "$(git -C "$source" status --porcelain --untracked-files=no)" ]] || {
  echo 'fleet-v14: source has tracked changes' >&2; exit 1;
}
[[ -f "$checkout/scripts/release/build-v14-sync.mjs" ]] || {
  echo 'fleet-v14: missing pinned sync builder' >&2; exit 1;
}
# Do not build from source alone. The helper layout and archived per-platform
# package/dependency closures must be bound before this gate can produce bytes.
echo 'fleet-v14: archived fleet inputs and builder handoff are not joined' >&2
exit 1
