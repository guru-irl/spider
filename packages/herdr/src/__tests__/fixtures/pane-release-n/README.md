# Release N pane fixtures

Release N is `987f24eb95fd7ec33721c80778ae7f1c5d29e134`. Every fixture value is invented. The owner paths under `/__synthetic__` do not refer to a real session. The feeds have no IPC descriptor or capability. The terminal socket is the invented relative placeholder `synthetic/core.sock`.

The first feed contains two running children and one finished child. The retained feed has the same owner and all three children as finished history. Release N writes the feed and registry records and emits the IPC reply and stream frames. The snapshot has a running child; the separate event frame carries transcript text. The wrapper supplies synthetic handler inputs to the release N server and captures its actual newline-terminated output.

`project-n.sql` contains the migrated worktree schema and a `runs` row. `global-n.sql` contains the migrated global schema and a `session_homes` row at epoch 17. Both include the migration's `roam_meta` row. The generator pins the stream ID, and the migration leaves capture disabled for these new databases. It exports the schema from SQLite and leaves out FTS shadow tables, which SQLite recreates from the virtual table declarations. Each dump can be executed in a separate empty SQLite database with journal mode DELETE.

## Regenerate

Set the variables to absolute paths. The scratch checkout must not exist, and its path must be short enough for a Unix socket. The controller scripts are the project's single-file test runner and dependency checker.

```sh
REPO='<repository checkout>'
FIXTURES="$REPO/packages/herdr/src/__tests__/fixtures/pane-release-n"
SCRATCH='<short scratch checkout>'
DEPLOYED_MODULES='<deployed node_modules>'
DEPS_CHECK='<path to deps-check.mjs>'
CTL_RUN='<path to ctl-run.sh>'

git -C "$REPO" worktree add --detach "$SCRATCH" 987f24eb95fd7ec33721c80778ae7f1c5d29e134
cp -cR "$DEPLOYED_MODULES" "$SCRATCH/node_modules"
node "$DEPS_CHECK" "$SCRATCH/package-lock.json" "$SCRATCH/node_modules"
```

Stop if the dependency check finds drift in a module imported by the driver. Do not install dependencies into the checkout. Copy the text files into the N checkout and run the wrapper twice with distinct, nonexistent output directories.

```sh
cd "$SCRATCH"
cp "$FIXTURES/generate.ts.txt" packages/herdr/src/__tests__/pane-release-n-generator.ts
cp "$FIXTURES/wrapper.test.ts.txt" packages/herdr/src/__tests__/pane-release-n-generate.test.ts
mkdir -p .spider/scratch
PANE_FIXTURE_OUTPUT="$SCRATCH/.spider/scratch/n-output-a" bash "$CTL_RUN" packages/herdr/src/__tests__/pane-release-n-generate.test.ts
PANE_FIXTURE_OUTPUT="$SCRATCH/.spider/scratch/n-output-b" bash "$CTL_RUN" packages/herdr/src/__tests__/pane-release-n-generate.test.ts
diff -ru "$SCRATCH/.spider/scratch/n-output-a" "$SCRATCH/.spider/scratch/n-output-b"
for f in "$SCRATCH"/.spider/scratch/n-output-a/*; do cmp "$f" "$FIXTURES/$(basename "$f")" || exit 1; done
```

The runner supplies a scratch home before Vitest loads its setup. The wrapper sets a per-case scratch home, global root, and socket before importing the generator. The endpoint socket and capability stay in scratch and are not copied into fixtures. The per-case state is removed after the wrapper finishes; the output folders and checkout remain.

## SHA-256 of generated files

```text
40dec477c127be07f1c6dfa0dca2cd321810d76af9efe07273995c6847878c54  global-n.sql
98f11b81caac8f5eeea878268398be2cf82c3751a418126e36973b7946fb44f2  live-feed.json
201f89526dffb2823d14b5f4c666919a88dcf9c8e745139e7e66e9ddd1bbaff1  presence-top-level.json
6e236ca6c3ad392f8bb461508b8c50465ef696ac24b152018d00c051567393bb  project-n.sql
07e15f21ef72dbd982d21b01574aae5f34e86cdae20ddae037d5cdd3cd508e1b  retained-feed.json
02bbcd16b8975242f324532ca2eb5aec76650d2b28d0830e377009f69209e1ca  steer-accepted.json
4adc15e4217bd7bc762028597621c63c00f5f3fcf60234933c80f15da57adbf5  steer-refused.json
2e91d28dd5e5ea0bcf06e3de4e90cb28679e295130730d8d8e9dfaa79556f0ca  subscribe-run-events.json
34e1ed5285d4f2b072b5e110a482131b7a2dfccba857ebd5534450b1ef8d6cc3  subscribe-run-snapshot.json
acdad3e3b96bef5b71eef2e0c9aa96dc0b717205efd0024f451fadb38f12daa6  terminal-owner.json
```
