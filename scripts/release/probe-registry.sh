#!/usr/bin/env bash
set -euo pipefail

checkout=$1
tarball=$2
scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/spider-registry-smoke.XXXXXX")
mkdir -p "$scratch/home" "$scratch/tmp" "$scratch/project"
export HOME="$scratch/home" TMPDIR="$scratch/tmp" PI_CODING_AGENT_DIR="$scratch/home/.pi/agent"
unset PI_SUBAGENT_CHILD ONNXRUNTIME_NODE_INSTALL ONNXRUNTIME_NODE_INSTALL_CUDA
registry=http://127.0.0.1:4873
package_url=$registry/@guru-irl%2fspider
version=$(tar -xOzf "$tarball" package/package.json | jq -er 'select(.publishConfig.registry == null) | .version')
tar -xOzf "$tarball" package/npm-shrinkwrap.json > /dev/null

cd "$scratch"
verdaccio=$(npm exec --yes --ignore-scripts --registry=https://registry.npmjs.org --package=verdaccio@6.2.0 -- sh -c 'command -v verdaccio')
cat > registry.yml <<'YAML'
storage: ./registry-storage
auth:
  htpasswd:
    file: ./registry-htpasswd
uplinks:
  npmjs:
    url: https://registry.npmjs.org/
packages:
  '@guru-irl/spider':
    access: $all
    publish: $authenticated
  '**':
    access: $all
    proxy: npmjs
YAML

start_registry() {
  "$verdaccio" --config "$scratch/registry.yml" --listen 127.0.0.1:4873 >> "$scratch/registry.log" 2>&1 &
  registry_pid=$!
  for ((i=0; i<30; i++)); do
    if curl --silent --fail --max-time 2 "$registry/-/ping" >/dev/null; then return; fi
    if ! kill -0 "$registry_pid" 2>/dev/null; then break; fi
    sleep 1
  done
  tail -30 "$scratch/registry.log"
  return 1
}
stop_registry() {
  if [[ -n ${registry_pid:-} ]]; then
    kill "$registry_pid" 2>/dev/null || true
    wait "$registry_pid" 2>/dev/null || true
    unset registry_pid
  fi
}
trap stop_registry EXIT
start_registry

password=$(openssl rand -hex 24)
token=$(jq -n --arg password "$password" '{name:"release-smoke",type:"user",roles:[],password:$password}' |
  curl --silent --show-error --fail --max-time 15 -X PUT -H 'Content-Type: application/json' --data-binary @- \
    "$registry/-/user/org.couchdb.user:release-smoke" | jq -er .token)
printf '//127.0.0.1:4873/:_authToken=%s\n' "$token" > publish.npmrc
npm publish "$tarball" --registry="$registry" --userconfig="$scratch/publish.npmrc" --ignore-scripts --access=public --provenance=false

manifest_flag() {
  curl --silent --show-error --fail --max-time 10 -H 'Accept: application/vnd.npm.install-v1+json' "$package_url" |
    jq -r --arg version "$version" '.versions[$version]._hasShrinkwrap // false'
}
echo "npm $(npm --version), install strategy $(npm config get install-strategy)"
flag=$(manifest_flag)
echo "Verdaccio's published manifest _hasShrinkwrap: $flag"
if [[ $flag != true ]]; then
  # Verdaccio does not necessarily emit all metadata npmjs adds on publish.
  # Reproduce npmjs's publish metadata for this already-verified tarball.
  stop_registry
  metadata=registry-storage/@guru-irl/spider/package.json
  jq --arg version "$version" '.versions[$version]._hasShrinkwrap = true' "$metadata" > manifest.json
  mv manifest.json "$metadata"
  start_registry
fi
flag=$(manifest_flag)
echo "Registry manifest _hasShrinkwrap before Pi install: $flag"
[[ $flag == true ]]

export npm_config_registry=$registry
cd "$scratch/project"
"$checkout/node_modules/.bin/pi" install --no-approve npm:@guru-irl/spider
node "$checkout/scripts/release/runtime-lock.mjs" "$PI_CODING_AGENT_DIR/npm"
node "$checkout/scripts/release/smoke.mjs"
PI_SUBAGENT_CHILD=1 node "$checkout/scripts/release/smoke.mjs"
