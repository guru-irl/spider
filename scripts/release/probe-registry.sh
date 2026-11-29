#!/usr/bin/env bash
set -euo pipefail

checkout=$1
tarball=$2
scratch=$3
registry=http://127.0.0.1:4873
package_url=$registry/@guru-irl%2fspider
version=$(tar -xOzf "$tarball" package/package.json | jq -r .version)
has_shrinkwrap=false
if tar -xOzf "$tarball" package/npm-shrinkwrap.json > /dev/null 2>&1; then has_shrinkwrap=true; fi

cd "$scratch"
verdaccio=$(npm exec --yes --registry=https://registry.npmjs.org --package=verdaccio@6.2.0 -- sh -c 'command -v verdaccio')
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
for spec in @mariozechner/pi-coding-agent@0.60.0 @earendil-works/pi-coding-agent@1.2.0; do
  npm view "$spec" name version _hasShrinkwrap --json --registry=https://registry.npmjs.org || true
done
mkdir -p "$scratch/direct-pin"
(
  cd "$scratch/direct-pin"
  printf '%s\n' '{"name":"direct-pin","version":"1.0.0","dependencies":{"fastembed":"2.1.1","onnxruntime-node":"1.29.0","adm-zip":"0.6.1"}}' > package.json
  jq -c '{name,version,lockfileVersion:3,requires:true,packages:{"":.}}' package.json > npm-shrinkwrap.json
  npm install --package-lock-only --ignore-scripts --legacy-peer-deps --no-audit --no-fund --registry=https://registry.npmjs.org
  jq -c '.packages | to_entries | map(select(.key | endswith("/onnxruntime-node")) | [.key,.value.version])' npm-shrinkwrap.json
)
flag=$(manifest_flag)
echo "Verdaccio's published manifest _hasShrinkwrap: $flag"
if [[ $flag != true && $has_shrinkwrap == true ]]; then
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
[[ $flag == "$has_shrinkwrap" ]]

export npm_config_registry=$registry
cd "$scratch/project"
# First isolate dependency resolution from native lifecycle scripts. Then run
# the complete installation in a second clean Pi home with scripts enabled.
export npm_config_ignore_scripts=true
"$checkout/node_modules/.bin/pi" install --no-approve npm:@guru-irl/spider
node "$checkout/scripts/release/runtime-lock.mjs" "$PI_CODING_AGENT_DIR/npm"
unset npm_config_ignore_scripts
mkdir -p "$scratch/native-home"
export HOME="$scratch/native-home" PI_CODING_AGENT_DIR="$scratch/native-home/.pi/agent"
"$checkout/node_modules/.bin/pi" install --no-approve npm:@guru-irl/spider
node "$checkout/scripts/release/runtime-lock.mjs" "$PI_CODING_AGENT_DIR/npm"
node "$checkout/scripts/release/smoke.mjs"
PI_SUBAGENT_CHILD=1 node "$checkout/scripts/release/smoke.mjs"
