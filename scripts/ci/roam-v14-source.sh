#!/usr/bin/env bash
set -euo pipefail

commit=62f020da4ba6af7d4712ec601bb98aad1080b20c
scratch="$PWD/.spider/scratch"
source="$scratch/roam-v14-source"
mkdir -p "$source"

archive_repo="$PWD"
if ! git cat-file -e "$commit^{commit}" 2>/dev/null; then
  archive_repo=$(mktemp -d "$scratch/roam-v14-git.XXXXXX")
  trap 'rm -rf -- "$archive_repo"' EXIT
  git init -q "$archive_repo"
  git -C "$archive_repo" fetch --depth=1 --no-tags "$(git remote get-url origin)" "$commit"
fi

git -C "$archive_repo" archive "$commit" packages/db-core/package.json packages/db-core/src | tar -xf - -C "$source"
if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'ROAM_V14_SOURCE=%s\nROAM_V14_REQUIRED=1\n' "$source" >> "$GITHUB_ENV"
else
  printf 'ROAM_V14_SOURCE=%s\nROAM_V14_REQUIRED=1\n' "$source"
fi
