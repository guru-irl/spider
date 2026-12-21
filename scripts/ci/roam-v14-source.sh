#!/usr/bin/env bash
set -euo pipefail

roam_commit=62f020da4ba6af7d4712ec601bb98aad1080b20c
ledger_commit=7c8308feff55f2ecf7375f66f2fcb82b606f4657
scratch="$PWD/.spider/scratch"
offline=0
case "${1:-}" in
  '') ;;
  --offline) offline=1 ;;
  --ledger-revision) [[ $# == 1 ]]; printf '%s\n' "$ledger_commit"; exit 0 ;;
  *) echo "Usage: bash scripts/ci/roam-v14-source.sh [--offline|--ledger-revision]" >&2; exit 2 ;;
esac
if (( $# > 1 )); then
  echo "Usage: bash scripts/ci/roam-v14-source.sh [--offline|--ledger-revision]" >&2
  exit 2
fi

export GIT_NO_LAZY_FETCH=1
missing=()
for commit in "$roam_commit" "$ledger_commit"; do
  if ! git cat-file -e "$commit^{commit}" 2>/dev/null; then
    missing+=("$commit")
  fi
done

mkdir -p "$scratch"
archive_repo=""
if (( ${#missing[@]} )); then
  if [[ "$offline" == 1 ]]; then
    printf 'Missing local commit objects: %s\n' "${missing[*]}" >&2
    echo 'Obtain the objects, then run bash scripts/ci/roam-v14-source.sh --offline.' >&2
    exit 1
  fi
  archive_repo=$(mktemp -d "$scratch/roam-v14-git.XXXXXX")
  trap 'rm -rf -- "$archive_repo"' EXIT
  git init -q "$archive_repo"
  for commit in "${missing[@]}"; do
    git -c gc.auto=0 -c maintenance.auto=false -C "$archive_repo" fetch --depth=1 --no-tags "$(git remote get-url origin)" "$commit"
  done
fi

roam_source=$(mktemp -d "$scratch/roam-v14-$roam_commit.XXXXXX")
ledger_source=$(mktemp -d "$scratch/ledger-v14-$ledger_commit.XXXXXX")
for pair in roam ledger; do
  if [[ "$pair" == roam ]]; then
    commit="$roam_commit"; source="$roam_source"
  else
    commit="$ledger_commit"; source="$ledger_source"
  fi
  repo="$PWD"
  if ! git cat-file -e "$commit^{commit}" 2>/dev/null; then repo="$archive_repo"; fi
  git -C "$repo" archive "$commit" packages/db-core/package.json packages/db-core/src | tar -xf - -C "$source"
done

if [[ "$offline" == 1 ]]; then
  printf '%s\n%s\n' "$roam_source" "$ledger_source"
elif [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'ROAM_V14_SOURCE=%s\nLEDGER_V14_SOURCE=%s\nROAM_V14_REQUIRED=1\n' "$roam_source" "$ledger_source" >> "$GITHUB_ENV"
else
  printf 'ROAM_V14_SOURCE=%s\nLEDGER_V14_SOURCE=%s\nROAM_V14_REQUIRED=1\n' "$roam_source" "$ledger_source"
fi
