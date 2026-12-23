---
name: simplify-code
description: Use when asked to simplify code, delete dead code or cut complexity, and when a change is about to add a second path, a mode, a guard, a retry or a layer to code that is already hard to follow.
---

# Simplify code

The aim is fewer things to understand, with the same behavior for the user. Fewer lines usually follow. Moving code between files, splitting it, or renaming it isn't simplifying.

Builds on `principle-subtract-before-you-add`, `principle-laziness-protocol`, `principle-minimize-reader-load`, `principle-migrate-callers-then-delete-legacy-apis`, `principle-boundary-discipline` and `principle-prove-it-works`.

## 1. Ask what it would be today

Before reading closely, write five lines: who uses this, what they do with it, and what you'd build now for exactly those users. The gap between that and the code is your list. Skipping this step leads to tidying code that should not exist.

## 2. Find what to cut, biggest first

Work down this list. Stop at the first level that has enough to do.

1. **Features nobody uses.** Check real usage: logs, config on the machines, workflow history. Being tested isn't being used.
2. **The old way, after the new one shipped.** Look for `v0`, `v2`, `legacy`, `min` or `next` beside an older twin.
3. **Code no shipped program reaches.** Trace from the entry points. Dynamic imports, worker files and paths built from strings count as reaching it.
4. **One-time code that already ran.** Migrations, cutovers and importers, once every install has passed them.
5. **Layers and wrappers** with one caller or one implementation.
6. **Long functions.** Only now, and only if the pieces make sense alone.

## 3. Know the patterns

Each of these came from this codebase.

| Pattern | What it looked like | Do this |
|---|---|---|
| Replaced but not removed | A 2,000-line deploy command shipped beside the 37,000 lines it replaced | Delete the old path, its tests, docs and scripts in the change that switches over |
| One-time check made permanent | A conversion proof ran for every database in every sync, for good | Record that it finished. Routine code never calls it |
| Frozen copy of a changing list | The machine list from upgrade day blocked every new machine | One list, with one owner |
| Checking again, just in case | The same facts read three times inside one lock | Check once, in the transaction that writes |
| One fact in many places | Seven records of where a session lives, and four functions to reconcile them | Pick one. Derive the rest |
| One remote call per item | Four processes started for each of 624 databases, with nothing to send | Ask once for everything, then act on the differences |
| Preventing nothing, detecting everything | Checks for stale files, because deploy didn't install them | Fix the cause, then delete the detectors |
| A mode instead of a better default | `--replace-changed`, `--adopt-existing`, then `--local-mods` to turn those off | Make the default right |
| Shipping the recipe | 256 text patches applied to our own source at install time | Commit the finished file |
| Committed generated output | 3,144 lines that 206 lines produce in a millisecond | Generate it when needed. Keep one hash test |
| Old format to new format, both ours | An adapter between two halves that always upgrade together | Change both sides |
| Errors with no cause | One message for 150 different failures, then more guards because nobody could tell which | Name the cause |
| Testing the test tools | 6,771 lines of tests for a test runner | Use a standard runner |
| Pinning text | Tests that match source, SQL or YAML | Test what a user or caller sees |
| A rule per incident | A new guard after every failure, none ever removed | Replace a guard, don't add one |

## 4. Know what to leave

Some code is complex because the problem is. Before you delete a check, finish this sentence: "If this goes, the failure it caught is now caught by ___." If you can't, keep it. Usually worth keeping: checks that protect data on arrival, one running copy of a process, process identity before a signal, replay-safe writes, crash recovery records, and anything that keeps secrets or private data in.

Don't trust a comment, a test name or an audit for this. Read the callers.

## 5. Cut

- One idea per commit, and each commit builds. Then a bad cut can be dropped alone.
- Delete whole files, then features, then branches, then lines.
- Take everything with it: tests, fixtures, docs, scripts, flags, config keys, exports and dependencies.
- Move a housekeeping job before deleting its host. Cleanup code often lives in the part you're removing.
- A failing test means one of two things: you broke something real, or the test only guarded what you removed. Decide which before you touch it.
- Don't leave a stub, an alias, a flag or a "deprecated" note.
- If the simpler version needs more new code than it removes, stop.

## 6. Prove it, then count

Run the real command or screen the code serves, not only the tests. Then report lines removed (product and tests apart), what the user will notice, and what you left and why.

## Signs you've gone wrong

- The diff adds an option, an interface or a helper file.
- You're explaining why both versions need to stay for now.
- You kept something because deleting it felt risky, without naming the failure.
- You're making the tests pass by changing what they expect, without knowing why they failed.
