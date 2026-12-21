# Contributing

## Setup

- Follow the [requirements](docs/reference.md#requirements) and the [clone, build, and link steps](docs/reference.md#install-a-clone-for-development). For a PR, clone from your fork's URL instead.
- For watch builds, use the development link:

```bash
pnpm run dev:link
pnpm run dev
```

- The development shim is `~/.pi/agent/extensions/spider-dev.ts`. It loads the same bundle as the stable shim and removes the stable shim. To remove the development shim, run `pnpm run dev:unlink`.
- See [Linked shims](docs/architecture/runtime-lifecycle.md#linked-shims) for loading precautions, how to move a checkout, and how reload behaves.

## Write a release note

For each user-facing commit, add one `Release-note:` trailer after the commit body, separated by a blank line. Write one plain sentence that says what users can do now or what works better. The [release editor](docs/release-process.md#write-and-review-the-notes) checks it against the change before writing the notes.

```text
fix(roam): retain the session after reconnecting

Release-note: Reconnecting no longer closes your active roaming session.
```

Keep private names, addresses, and paths out of both the subject and the trailer.

## Validation

- You can put temporary files, logs, and the package cache under `.spider/scratch/`. You do not need to export `TMPDIR`, `npm_config_cache`, or `npm_config_logs_dir`. Vitest sets up its own fixture roots inside the checkout.
- Before you run tests or probes, unset the child identity and database variables that your shell may have inherited:

```bash
env -u PI_SUBAGENT_CHILD -u PI_SUBAGENT_RUN_ID \
  -u PI_SPIDER_DB_PATH -u PI_SPIDER_SESSION_ID \
  pnpm test packages/host/src/__tests__/config-reader-guard.test.ts
```

- Run targeted tests while you work. To run the full gate locally when needed:

```bash
pnpm run check:lockfile
pnpm run typecheck
env -u PI_SUBAGENT_CHILD -u PI_SUBAGENT_RUN_ID \
  -u PI_SPIDER_DB_PATH -u PI_SPIDER_SESSION_ID pnpm test
pnpm run build
```

- `vitest.setup.ts` also clears all nine child identity variables before each test file, including the four that the commands above unset. Tests that need child mode set it themselves.
- Setup sets `SPIDER_GLOBAL_ROOT`, `PI_CODING_AGENT_DIR`, and `SPIDER_TEST_FIXTURE_CHECKOUT` to fixture-only values. Do not point them at real user data.
- Fixtures create databases and config in the checkout's scratch directory. Close handles and stop fixture processes in teardown.
- Vitest uses fork workers to keep native SQLite safe. `pnpm run test:watch` runs watch mode.
- `pnpm run build` builds the extension, then the dashboard, then runs `scripts/assert-bundle.mjs`. The output is `dist/extension.js`, plus `dist/dashboard/index.html` and hashed JavaScript and CSS files in `dist/dashboard/assets/`. The guard checks the layout and the dashboard size, and checks that the dashboard loads its scripts and styles only from external files. It also checks for a valid build marker, for native and pi modules left external, and for a default function that can be imported natively. Source maps and the development states page are not packaged.
- `pnpm run bundle` builds only the extension. `pnpm run dev` watches only the extension, so rebuild after dashboard edits with `pnpm run build:dashboard`. `pnpm run dev:dashboard` starts the browser development server with synthetic fixture APIs. Development and e2e dashboard builds need an explicit absolute output directory under `.spider/scratch/`. Production dashboard builds can write only to `dist/dashboard/`.
- `pnpm run test:e2e` runs the installed browser headless: Edge locally, Chrome in CI. `SPIDER_PLAYWRIGHT_CHANNEL` overrides the channel, and `SPIDER_PLAYWRIGHT_PORT` overrides the fixture server port. You do not need to download a browser.
- `SPIDER_PLAYWRIGHT_WORDMARK_FONT` is optional. Set it to the absolute path of a local Bebas Neue WOFF2 file. The wordmark test then serves that file to the browser without a network request and checks that its ink lines up with the web glyph. The repository stores no font binary. Without the variable, the test uses an installed face if there is one, or else the system fallback. CI runs the fallback-face check with external requests blocked. A separate platform-font check confirms, offline, that regular and bold resolve to the same usable family.
- Code at the bundle's top level must not open a database or start optional model setup.
- For changes to interactive rendering, follow [UI testing](docs/dev-ui-testing.md) and the [Output guidelines](docs/output-ui-guidelines.md).

### CI checks

Build and test jobs use Node `26.4.0`. On a pull request, `pr.yml` runs `select tests` once beside `compile`. After selection, five test runners receive its manifest as a job output. Each ARM runner validates the manifest and runs its assigned group with four fork workers. The required `typecheck · test · build` check requires successful selection, compile, all five groups, and R24 when selected.

The workflow tests the PR merge commit and uses its first parent as the
base for `select.mjs`, `run.mjs`, and `manifest.mjs`. Before main has the
runner scripts, the workflow uses a pinned, reviewed revision instead.

Dispatch `lockfile.yml` on the default branch to produce lockfile changes and
audit reports as a `lockfile` artifact. It does not push changes.

The selector finds the newest usable main map whose commit is an ancestor
of the tested merge's first parent. It reports the PR's changes against that
parent. Selection also covers changes from the map commit to the tested merge
so an older map cannot hide affected tests. The selector combines recorded
reads, static imports, paths named by tests, and the base version of
`scripts/test-resources.json`. It always runs new, failed, skipped, and
incompletely recorded tests.

CI runs the full root Vitest suite if the base selector is missing or fails,
no map is usable, or the PR changes the toolchain or selection infrastructure.
A selector exit error, including a failed map API request, discards any
partial selection and gives the fallback reason in the step summary. A fix
for a broken base selector can pass after running the full suite. A selection
that is too large for the job output also falls back to the full root suite.
The workflow runs every selected test, including all matches of `required`
policy rules. It does not defer tests or cut the list to a time budget.

The `save selection for main audit` job uploads `test-selection.json` from the
shared job output. An upload failure does not block the required check. The
artifact records the map run and commit, changed files, selection reasons, five test
groups, and the selection hash. The longest test files are assigned first;
files with no recorded time get the median. Without a map, CI uses the checked-in
main shard weights for the full fallback.

`ci.yml` runs the full root suite in five ARM shards with four fork workers each. It also runs Chrome, packed Herdr acceptance, and the default headless stories. `main` runs full CI after every merge. Main pushes use the same queue as map recording. A new push does not cancel an active or queued run.

Before merging, require a passing full `ci.yml` run on the current PR head or merge result only if the PR changes CI, test selection or its toolchain, build configuration or build scripts, packaging or release inputs, Chrome test inputs, or the Herdr harness or stories. The `full-ci` label also requires a full run. Add the `full-ci` label when a change alters behavior that a Herdr story checks, such as roam admission or relocation. See the `select tests` job summary for the changed-path decision and check the label at merge time. To check a PR branch locally, run `node scripts/selection/full-run-required.mjs --base "$(git merge-base origin/main HEAD)" --head HEAD`. Pass `--label full-ci` if the PR has that label.

The default story set includes both the R19 compatibility control and R24. The non-required `selection audit` compares main failures with the merged PR's selection. On a miss, the audit fails and writes the changed files, failed tests, and their records to the job summary and log. Chrome, acceptance, and stories are not part of PR test selection. R24 runs on PRs that change paths in `packages/herdr/e2e/controls/roam-story-gate.json`.

To run full CI on a branch or commit explicitly, dispatch it:

```bash
gh workflow run ci.yml --ref <head-branch> -f force_full=true
```

A dispatch always runs full CI, regardless of the `force_full` value. Reusable
calls also run full CI.

To refresh the main shard weights, download `test-results-*` from a completed
full run:

```bash
gh run download RUN_ID --pattern 'test-results-*' --dir .spider/scratch/ci-reports
node scripts/update-test-durations.mjs .spider/scratch/ci-reports/test-results-*/shard-*.json
```

The refresh uses file start/end timestamps, including hooks. It takes the
largest observation for each file and leaves unobserved weights alone. Use
reports from the same revision. The weights measure file time, not runner wall
time, which also includes setup and process startup.

### Selection map

The `selection map` workflow starts after full CI completes for a push to
`main`. It skips recording if that commit is no longer the tip of `main`.
It records the root Vitest suite in six shards. Missing records or recorder
errors prevent publication. To refresh main's map without waiting for another
push, run `gh workflow run selection-map.yml --ref main`. The dispatch joins
the main queue and skips recording if main has advanced. You can also dispatch
on another branch for a canary.

PR selection accepts only successful map runs on `main` in this repository
whose run SHA matches the map's commit.

GitHub keeps `selection-map.json` in the `selection-map` artifact for 30 days.
Schema v2 records the test result and duration, source indices, unresolved
bundle paths, whether the test built or ran a bundle, and whether its record
is incomplete. Maps without the completeness flag are unusable. When an
unresolved bundle's inputs cannot be identified, non-doc source changes also
select its test.

`node scripts/selection/sweep.mjs` checks that changes to a tracked path select
every test that names it, without relying on a recording. The `compile` job
runs the sweep on main pushes and on PRs that edit the selector or resource
policy.

## Package map and dependency rules

| Package | Responsibility |
| --- | --- |
| [`@spider/db-core`](packages/db-core/README.md) | Database tiers, paths, migrations, events, thinking policy. |
| [`@spider/models`](packages/models/README.md) | Model catalog, selection, and completion. |
| [`@spider/ui`](packages/ui/README.md) | Themed renderers, screens, and TUI components. |
| [`@spider/memory`](packages/memory/README.md) | Memory review storage, snapshots, scanning, embeddings. |
| [`@spider/ledger`](packages/ledger/README.md) | Session workstreams, evidence, status publications, and bounded reads. |
| [`@spider/context`](packages/context/README.md) | Search, execution, indexing, fetch, transcript import. |
| [`@spider/subagents`](packages/subagents/README.md) | Dispatch, process lifecycle, RPC, and messaging. |
| [`@spider/organism`](packages/organism/README.md) | Background passes, skill review, curation, insights. |
| [`@spider/superpowers`](packages/superpowers/README.md) | Bundled skills, managed instructions, upstream watch. |
| [`@spider/pstack`](packages/pstack/README.md) | Bundled pstack skills. |
| [`@spider/host`](packages/host/README.md) | Tool schema, action wiring, slash commands, hooks. |

- Package dependencies form a DAG (a graph with no cycles): `host -> subagents -> db-core`, and `host -> ui`. The host also brings in the other feature packages.
- UI refers to database and model types only, and never imports db-core at runtime. Keep persistence and model calls out of UI components.
- Memory must not import models or host. The host passes in completion callbacks.
- Import pi packages from their public roots, not from internal deep paths.
- Keep native modules and the pi dependencies that the host provides out of the single bundle.
- See the [Architecture overview](docs/architecture/README.md) for how the packages interact.

## Lockfile and local state

- Use the pnpm version pinned in `package.json`. `pnpm-workspace.yaml` declares the local packages, overrides and permitted native builds. The hoisted linker keeps the root dependency paths used by the test harness and release checks. The hard-link import method shares files between installs and the store on the same volume. Do not edit files under `node_modules` in place.
- Commit `pnpm-lock.yaml` with SHA-512 integrity and no registry URLs. Use `workspace:*` between packages. At the root, use the exact local version (`workspace:0.0.0`) so parallel workspace lookups do not reorder dependencies in the packed manifest.
- Keep the generated `package-lock.json` and npm overrides for release and native dependency packaging. Run `pnpm run check:lockfile` after installing. It checks tracked `.npmrc` files, public tarball URLs, package versions, SHA-512 digests and dependency edges offline. Update both locks together. Do not run npm install in the pnpm checkout.
- Never commit `.spider/` databases, scratch files, logs, local config, or `.pi-subagents/` files. Read your diff and stage only the files you mean to commit.

## Pull requests

- File bugs and feature requests in [GitHub issues](https://github.com/guru-irl/spider/issues). Include steps to reproduce and the relevant versions.
- Fork the repository, clone your fork, and create a feature branch. Push the branch to your fork and open a PR against this repository.
- Write commit subjects as `type(scope): subject` or `type: subject`, for example `fix(subagents): handle cancellation` or `ci: update checks`.
- Target `main`. Keep each change focused, and explain any change in behavior and how you verified it.
- Add regression tests for code fixes, and update the documentation for changes users can see.
- The required CI check is `typecheck · test · build`, and the branch must be up to date with `main`.
- PRs from contributors need one approving review from the maintainer.
- A new push dismisses earlier approvals. Resolve all review conversations before merging.
- History is linear, so merge only by squash or rebase.
- See [Release process](docs/release-process.md) for tagged builds and publishing. Routine PRs do not need it.
