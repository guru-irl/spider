#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${CI:-} == true && $(id -u) != 0 ]] || exit 1
[[ ${SPIDER_HERDR_E2E_BOX_INPUTS_SHA256:-} =~ ^[0-9a-f]{64}$ ]] || exit 1
cd "$(git rev-parse --show-toplevel)"
scratch="$PWD/.spider/scratch"
batch=$(mktemp -d "$scratch/deploy-boxes/sites.XXXXXXXX")
mkdir -p -m 700 "$scratch/e2"
# Each runner reconciles all ledgers it can see. Never share them across PID
# namespaces: PID 42 can belong to a different owner in the very next run.
failed=0
for n in {1..7}; do
  echo "R26-box: Linux site $n of 7"
  mkdir -m 700 "$batch/$n" "$batch/$n/manager"
  # The pinned core delegates startup outside the namespace if it sees
  # /run/user. Expose the native manager only at the observer's private path.
  # setsid gives the runner a visible group instead of a host-only PGID (0).
  sudo /usr/bin/unshare --pid --fork --mount-proc --kill-child --propagation private -- /bin/sh -ec '
    /usr/bin/mount --bind "$1" "$2"
    /usr/bin/mount --bind "/run/user/$3" "$2/manager"
    /usr/bin/mount -t tmpfs -o mode=755,nosuid,nodev,noexec tmpfs /run/user
    shift 3
    exec /usr/sbin/runuser "$@"
  ' site "$batch/$n" "$scratch/e2" "$(id -u)" -u "$(id -un)" -- /usr/bin/env -i \
    PATH="$PATH" HOME="$HOME" USER="$(id -un)" CI=true GITHUB_ACTIONS=true \
    SPIDER_HERDR_E2E_HC="$scratch/herdr-ci/hc" SPIDER_HERDR_E2E_BOX_INPUTS_SHA256="$SPIDER_HERDR_E2E_BOX_INPUTS_SHA256" \
    /usr/bin/setsid --wait /bin/sh -ec '
      umask 022
      test "$(/bin/ps -o pgid= -p $$ | tr -d " ")" = "$$"
      exec node scripts/herdr-e2e.mjs --built --tier headless --story R26-box
    ' || failed=1
done
node --input-type=module - "$batch" "$failed" <<'JS'
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
const rows = Array.from({length: 7}, (_, i) => {
  const evidence = `${process.argv[2]}/${i + 1}/_evidence/R26-box`;
  const ids = readdirSync(evidence);
  assert.equal(ids.length, 1);
  return JSON.parse(readFileSync(`${evidence}/${ids[0]}/after-staging.json`, 'utf8'));
});
for (const field of ['machine', 'root', 'core', 'session', 'pidNamespace', 'mountNamespace']) {
  assert(rows.every(row => row[field]));
  assert.equal(new Set(rows.map(row => row[field])).size, 7, field);
}
assert.equal(process.argv[3], '0', 'at least one isolated site failed');
console.log('R26-box: 7 isolated Linux stages, changed workers refused, 7 unchanged v14 owners and brokers. No fleet trial.');
JS
