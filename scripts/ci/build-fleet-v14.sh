#!/usr/bin/env bash
set -euo pipefail

if [[ "${CI:-}" != true ]]; then
  echo 'fleet-v14: CI only' >&2
  exit 1
fi
if (( $# != 3 )); then
  echo 'usage: build-fleet-v14.sh <source> <target> <targets.json>' >&2
  exit 2
fi
checkout=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
config="$checkout/packages/herdr/e2e/controls/ci-stories.json"
revision=$(env -u NODE_OPTIONS -u NODE_PATH node -e '
  const pin = require(process.argv[1]).fleetV14?.revision;
  if (typeof pin !== "string" || !/^[a-f0-9]{40}$/.test(pin)) process.exit(1);
  process.stdout.write(pin);
' "$config") || { echo 'fleet-v14: missing full fleetV14 revision' >&2; exit 1; }
exec env -u NODE_OPTIONS -u NODE_PATH node "$checkout/scripts/release/build-fleet-v14.mjs" "$1" "$2" "$revision" "$3"
