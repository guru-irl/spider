---
name: upstream-watch
description: Use when checking a vendored subsystem for new upstream commits to review and cherry-pick, never a live merge
---

# Upstream Watch

Spider watches five packages by default (`superpowers`, `memory`, `context`, `subagents`, `pstack`). Review upstream changes and port the ones you need. Never merge an upstream branch directly into Spider.

## When to Use

- Periodically, or when you suspect an upstream fix or feature matters.
- Before a spider release, to decide what to pull forward.

## What the Command Actually Checks

`spider control upstream-watch` reads each package's `upstream_repo` and
`upstream_ref` from the global `upstream_refs` table. It fetches each source into a bare mirror under `~/.pi/agent/spider/upstream/`. Most mirrors use the package name.

It resolves the upstream ref and computes `last_reviewed_commit..<head>` **in
that mirror**, never in spider's own checkout or `packages/<package>`.

For `pstack`, use the official `cursor/plugins` repository. The first watch replaces the previous default source and baseline, not custom repositories or branches. It uses a separate `cursor-plugins/pstack` mirror and lists only commits that touch `pstack/`. Run the watch before marking a commit. Follow the official workflows, including removed steps and files. Translate tools and subagents for Spider.

Each package has one truthful state:

- `NO BASELINE`: the upstream was fetched, but no reviewed commit is recorded.
  This is not an all-clear.
- `FETCH FAILED / UNREACHABLE`: the source could not be fetched. The report
  includes the reason and does not call the package up to date.
- `UNREACHABLE`: the configured ref or recorded baseline cannot be resolved in
  the fetched mirror.
- `up to date`: a baseline exists and the range contains no commits in scope.
- `candidates`: the range contains commits to review as findings.

One package's failure does not hide results for other packages. Older installations may still watch a saved `todo` entry. The watch ignores a saved `db-core` entry because Spider owns that code. It leaves both entries in the database.

## Workflow

1. Run:

   ```text
   spider control upstream-watch
   ```

   This fetches every configured upstream, records `last_checked_at` and the result in the global database, and reports candidate commits as findings. It does not create a workstream. Deliberately add a commitment to the Ledger only when the parent decides to track one.

2. If a package says `NO BASELINE`, inspect its upstream history and choose the
   commit or tag that represents the last version already reviewed or vendored.
   Do not infer a vendoring baseline from today's branch head or from a local
   spider commit. If no immutable upstream source ref is recorded, report the
   missing provenance and leave the baseline unset until a review establishes
   one. Once a baseline is known, establish it exactly as the report instructs:

   ```text
   spider control upstream-watch --mark <package> <ref>
   ```

   Example:

   ```text
   spider control upstream-watch --mark superpowers v6.1.0
   ```

   `--mark` validates the ref in that package's fetched mirror and stores its
   resolved full commit SHA. It rejects typos, unknown refs, and first-party
   packages such as db-core, even if an old mirror exists. Run the normal watch
   first so the mirror exists and is freshly fetched.

3. Run `spider control upstream-watch` again. The report now shows either a
   genuine `up to date` state or the commits after the selected baseline.

4. Review each candidate finding. For candidates worth taking, cherry-pick when histories permit or port the change into `packages/<subsystem>/`, following `test-driven-development` for behavior changes.

5. After reviewing all candidates for a package, advance its baseline with:

   ```text
   spider control upstream-watch --mark <package> <reviewed-ref-or-sha>
   ```

   Marking means “reviewed through this commit,” not “merged everything.”
   Baselines live in the global database, not in a tracked repository file.

## Rules

- **Never** auto-merge or blind-apply upstream. Every candidate is a human or
  agent decision.
- Never interpret `NO BASELINE`, `FETCH FAILED`, or `UNREACHABLE` as up to date.
- Do not edit an upstream URL merely because it is surprising. Verify it with
  read-only evidence and report what the configured source actually does.
- Keep the fork's structure aligned with upstream so diffs stay clean (the
  `superpowers` package deliberately keeps the upstream name).
- A port that changes behavior gets a failing test first (TDD).
