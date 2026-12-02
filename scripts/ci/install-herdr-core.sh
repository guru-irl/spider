#!/usr/bin/env bash
set -euo pipefail

release=packages/herdr/e2e/controls/ci-stories.json
pin() {
  node - "$release" "$1" <<'NODE'
const [file, key] = process.argv.slice(2);
const value = require(`./${file}`)[key];
const valid = typeof value === 'string' && (key === 'sha256' || key === 'binarySha256'
  ? /^[0-9a-f]{64}$/.test(value) : value.trim().length > 0);
if (!valid) {
  console.error(`Invalid or missing core pin: ${key}`);
  process.exit(1);
}
process.stdout.write(value);
NODE
}

checksum=$(pin sha256)
binary_checksum=$(pin binarySha256)
url=$(pin url)
version=$(pin version)
if [[ ${1:-} == --archive-sha256 ]]; then
  printf '%s\n' "$checksum"
  exit 0
fi

directory="$PWD/.spider/scratch/herdr-ci"
archive="$directory/core.tar.gz"
mkdir -p "$directory"

check_sha256() { printf '%s  %s\n' "$1" "$2" | sha256sum -c -; }
if [[ -f "$archive" ]]; then
  check_sha256 "$checksum" "$archive"
else
  download=$(mktemp "$directory/core.tar.gz.XXXXXX")
  trap 'rm -f -- "$download"' EXIT
  curl --fail --location --silent --show-error --retry 2 "$url" -o "$download"
  check_sha256 "$checksum" "$download"
  mv "$download" "$archive"
fi

tar -xzf "$archive" -C "$directory"
check_sha256 "$binary_checksum" "$directory/herdr-core"
install -m 755 "$directory/herdr-core" "$directory/hc"
test "$("$directory/hc" --version)" = "hc $version"
