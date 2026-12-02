#!/usr/bin/env bash
# Build the pinned pre-link package for the compatibility stories.
set -euo pipefail

checkout=$(git rev-parse --show-toplevel)
revision=$(node -e 'process.stdout.write(require(process.argv[1]).legacyIntercom.revision)' "$checkout/packages/herdr/e2e/controls/ci-stories.json")
[[ "$revision" =~ ^[a-f0-9]{40}$ ]] || { echo 'Invalid compatibility revision' >&2; exit 1; }
source=${1:-"$checkout/.spider/scratch/pre-link-source"}
target=${2:-"$checkout/.spider/scratch/compat-intercom"}
if [ ! -e "$source" ]; then
  mkdir -p "$(dirname "$source")"
  git clone --quiet --no-checkout -- "$checkout" "$source"
  git -C "$source" checkout --quiet --detach "$revision"
fi
[ "$(git -C "$source" rev-parse HEAD)" = "$revision" ] || { echo 'Compatibility source has the wrong revision' >&2; exit 1; }
[ -z "$(git -C "$source" status --porcelain --untracked-files=no)" ] || { echo 'Compatibility source has tracked changes' >&2; exit 1; }
mkdir -p "$(dirname "$target")"
target="$(cd "$(dirname "$target")" && pwd -P)/$(basename "$target")"
[ ! -e "$target" ] && [ ! -L "$target" ] || { echo "Compatibility target already exists: $target" >&2; exit 1; }
stage=$(mktemp -d "$(dirname "$target")/.compat-intercom.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
export ONNXRUNTIME_NODE_INSTALL=skip NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
(
  cd "$source"
  npm ci
  # The packaged extension needs the runtime and peer dependencies, not the
  # checkout's build and test tools. The story runs the pruned package in CI.
  npm prune --omit=dev --ignore-scripts
  npm pack --ignore-scripts --pack-destination "$stage"
  tar -xzf "$stage"/*.tgz -C "$stage"
  rm -- "$stage"/*.tgz
  mv node_modules "$stage/node_modules"
)
# Workspace links point to source files that are not part of the package.
rm -rf -- "$stage/node_modules/@spider"
printf '%s\n' "$revision" > "$stage/revision"
ln -s "$target/node_modules" "$stage/package/node_modules"
mv "$stage" "$target"
trap - EXIT
printf 'Compatibility package: %s\n' "$target"
