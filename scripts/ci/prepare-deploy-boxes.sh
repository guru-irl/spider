#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${CI:-} == true && $# == 1 ]] || { echo 'deploy boxes: CI only' >&2; exit 1; }
checkout=$(git rev-parse --show-toplevel)
cd "$checkout"
base="$checkout/.spider/scratch/deploy-boxes"
mkdir -m 700 "$base" "$base/bin" "$base/candidate" "$base/v14" "$base/runtime"
mkdir -m 700 "$base/v14/bin"
install -m 700 "$(command -v node)" "$base/v14/bin/node"
cp "$1" "$base/bin/node"
chmod 700 "$base/bin/node"
revision=$(bash scripts/ci/roam-v14-source.sh --ledger-revision)
source="$base/source"
old="$base/v14"
git init -q "$source"
git -C "$source" fetch -q --depth=1 --no-tags "$(git remote get-url origin)" "$revision"
git -C "$source" checkout -q --detach "$revision"
[[ $(git -C "$source" rev-parse HEAD) == "$revision" ]]
(
  cd "$source"
  npm ci
  [[ -z $(git status --porcelain --untracked-files=no) ]]
  npm pack --silent --ignore-scripts --pack-destination "$old"
  mv "$old"/*.tgz "$old/package.tgz"
  tar -xzf "$old/package.tgz" -C "$old"
  # Compile the database initializer against this checkout, never the candidate.
  node --input-type=module - "$old" <<'JS'
import { build } from 'vite';
import { writeFileSync } from 'node:fs';
const entry = 'node_modules/.ledger-writers.mjs';
writeFileSync(entry, `export { SCHEMA_VERSION, migrate } from '@spider/db-core';`, { flag: 'wx' });
await build({ configFile: false, ssr: { noExternal: true }, build: {
  ssr: entry, target: 'node22', outDir: process.argv[2], emptyOutDir: false,
  rollupOptions: { output: { entryFileNames: 'stores.mjs', codeSplitting: false } },
} });
JS
)
node --input-type=module - "$source" "$old" "$revision" <<'JS'
import { buildV14Helper } from './scripts/release/build-v14-sync.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [source, root, revision] = process.argv.slice(2);
await buildV14Helper(source, `${root}/v14-sync.mjs`, revision);
const files = {};
for (const name of ['package.tgz', 'package/package.json', 'package/dist/extension.js', 'package/dist/roam/cli.mjs',
  'package/scripts/package-extension.ts', 'stores.mjs', 'v14-sync.mjs']) {
  files[name] = createHash('sha256').update(readFileSync(`${root}/${name}`)).digest('hex');
}
writeFileSync(`${root}/manifest.json`, JSON.stringify({version: 1, revision, node: process.version, files}), {flag: 'wx', mode: 0o600});
JS
(
  cd "$source"
  npm prune --omit=dev --ignore-scripts
  # Workspace links point outside the installation, and foreign native binaries
  # are not part of the Linux box runtime. Keep the pinned native modules physical.
  tar -cf - --exclude='node_modules/@spider' --exclude='node_modules/.bin' \
    --exclude='node_modules/onnxruntime-node/bin/*/darwin' --exclude='node_modules/onnxruntime-node/bin/*/win32' \
    --exclude='node_modules/onnxruntime-node/bin/*/linux/arm64' node_modules | tar -xf - -C "$old"
)
node scripts/release/shrinkwrap.mjs
node scripts/release/pack-deploy.mjs --state-root "$base/candidate" > "$base/ready.json"
sha=$(node -p 'require(process.argv[1]).archiveSha256' "$base/ready.json")
[[ $sha =~ ^[0-9a-f]{64}$ ]]
archive="$base/candidate/roam/deploy/packages/$sha/package.tgz"
# The Linux deploy ABI is Node 22. Install only the release lock's runtime
# dependencies in a separate directory, leaving the Node 26 test runner intact.
cp npm-shrinkwrap.json "$base/runtime/"
node -p 'JSON.stringify({ ...require("./npm-shrinkwrap.json").packages[""], overrides: require("./package.json").overrides })' > "$base/runtime/package.json"
(
  cd "$base/runtime"
  export PATH="$base/bin:$PATH"
  npm ci --omit=dev --legacy-peer-deps
  node "$checkout/scripts/release/deploy-platforms.mjs" --pack "$archive"
)
node --input-type=module - "$base" "$archive" "$revision" <<'JS'
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [base, archive, revision] = process.argv.slice(2);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inputs = JSON.stringify({revision, v14: digest(readFileSync(`${base}/v14/manifest.json`)),
  archive: digest(readFileSync(archive)), manifest: digest(readFileSync(`${archive}.deploy.json`)),
  linux: digest(readFileSync(`${archive}.linux-x64-127.deps.json`))});
writeFileSync(`${base}/inputs.json`, inputs, {flag:'wx',mode:0o600});
appendFileSync(process.env.GITHUB_ENV, `SPIDER_HERDR_E2E_BOX_INPUTS_SHA256=${digest(inputs)}\n`);
JS
