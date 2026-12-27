---
name: upstream-watch
description: Use when checking a vendored subsystem for new upstream commits to review and cherry-pick, never a live merge
---

# Upstream watch

Review upstream changes and port the ones Spider needs. Never merge an upstream branch directly into Spider.

## Sources and baselines

| Package | Default source | Ref | Scope |
| --- | --- | --- | --- |
| superpowers | https://github.com/obra/superpowers | main | whole repository |
| memory | https://github.com/guru-irl/pi-hermes-memory | main | whole repository |
| context | https://github.com/guru-irl/context-mode | main | whole repository |
| subagents | https://github.com/guru-irl/pi-subagents | main | whole repository |
| pstack | https://github.com/cursor/plugins | main | `pstack/` |

For superpowers, also check `dev` from the reviewed `dev` commit in `packages/superpowers/UPSTREAM.md`, regardless of the saved global row.

Use the last reviewed upstream commit as the baseline, not the current branch head. The comparison points for superpowers and pstack are also recorded in their `UPSTREAM.md` files. If you previously used `spider control upstream-watch`, its saved sources, custom refs, and baselines remain in the global database. Read them without changing them:

```sh
sqlite3 -readonly "${SPIDER_GLOBAL_ROOT:-$HOME/.pi/agent/spider}/spider.db" 'SELECT package, upstream_repo, upstream_ref, last_reviewed_commit FROM upstream_refs;'
```

The former default pstack source was `michael-denyer/pstack-claude`. For that default on `main`, use the official source above and baseline `37a77f767cd0a409a746e00bff005f6a9166d218`, as the former command did. Do not replace a custom source or branch. If no baseline is known, inspect the upstream history and establish one before reporting the package as up to date.

## Compare and review

For each package, set `url`, `ref`, `baseline`, and `mirror` to its source, branch, reviewed commit, and a distinct local path under `.spider/scratch/upstream/`. Clone once, then fetch and list commits since the baseline:

```sh
mkdir -p .spider/scratch/upstream
git clone --bare "$url" "$mirror" # first time only
git -C "$mirror" fetch --prune origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
git -C "$mirror" log --reverse --format='%H %s' "$baseline..refs/remotes/origin/$ref"
```

For pstack, append `-- pstack/` to the `git log` command. If the source uses a tag or full ref, use that ref instead of `refs/remotes/origin/$ref`. A failed fetch, missing baseline, or unreachable ref is not an all-clear.

Review each candidate before porting it. Use tests for behavior changes. After reviewing all commits through a chosen SHA, record that SHA alongside the source and ref in your local work notes for the next comparison. A reviewed commit need not have been ported.
