# Contributing

## Setup

- Follow the [requirements](docs/reference.md#requirements) and the [clone, build, and link steps](docs/reference.md#install-a-clone-for-development). For a PR, clone from your fork's URL instead.
- Some tests require the `sqlite3` command-line program, version 3.42 or later. Check it with `sqlite3 --version`.
- For watch builds, use the development link:

```bash
npm run dev:link
npm run dev
```

- The development shim is `~/.pi/agent/extensions/spider-dev.ts`. It loads the same bundle as the stable shim and removes the stable shim. To remove the development shim, run `npm run dev:unlink`.
- See [Linked shims](docs/architecture/runtime-lifecycle.md#linked-shims) for loading precautions, how to move a checkout, and how reload behaves.

## Write a release note

For each user-facing commit, add one `Release-note:` trailer after the commit body, separated by a blank line. Write one plain sentence that says what users can do now or what works better. The [release editor](docs/release-process.md#write-and-review-the-notes) checks it against the change before writing the notes.

```text
fix(roam): retain the session after reconnecting

Release-note: Reconnecting no longer closes your active roaming session.
```

Keep private names, addresses, and paths out of both the subject and the trailer.

## Validation

- You can put temporary files, logs, and the npm cache under `.spider/scratch/`. You do not need to export `TMPDIR`, `npm_config_cache`, or `npm_config_logs_dir`. Vitest sets up its own fixture roots inside the checkout.
- Before you run tests or probes, unset the child identity and database variables that your shell may have inherited:

```bash
env -u PI_SUBAGENT_CHILD -u PI_SUBAGENT_RUN_ID \
  -u PI_SPIDER_DB_PATH -u PI_SPIDER_SESSION_ID \
  npm test -- packages/host/src/__tests__/config-reader-guard.test.ts
```

- Run the test files near the code you changed while you work. First, [prepare the compatibility sources](#run-compatibility-tests). You can also run named files on CI with `gh workflow run test-files.yml --ref <branch> -f files='<space-separated test paths>'`.
- The full suite can take an hour or more. Run the tests you need locally and let CI run the rest. CI runs roaming tests separately with one worker; for a full local run, use one worker to avoid interference:

```bash
npm run check:lockfile
npm run typecheck
env -u PI_SUBAGENT_CHILD -u PI_SUBAGENT_RUN_ID \
  -u PI_SPIDER_DB_PATH -u PI_SPIDER_SESSION_ID npm test -- --maxWorkers=1
npm run build
```

- `vitest.setup.ts` also clears all nine child identity variables before each test file, including the four that the commands above unset. Tests that need child mode set it themselves.
- Setup sets `SPIDER_GLOBAL_ROOT`, `PI_CODING_AGENT_DIR`, and `SPIDER_TEST_FIXTURE_CHECKOUT` to fixture-only values. Do not point them at real user data.
- Fixtures create databases and config in the checkout's scratch directory. Close handles and stop fixture processes in teardown.
- Vitest uses fork workers to keep native SQLite safe. `npm run test:watch` runs watch mode.
- `npm run build` builds the extension, dashboard, Herdr, roaming, and intercom programs, then checks the results. The output includes `dist/extension.js`, `dist/dashboard/index.html`, and hashed JavaScript and CSS files in `dist/dashboard/assets/`. The bundle guard checks the layout and dashboard size, and checks that the dashboard loads its scripts and styles only from external files. It also checks for a valid build marker, for native and pi modules left external, and for a default function that can be imported natively. Source maps and the development states page are not packaged.
- `npm run bundle` builds only the extension. `npm run dev` watches only the extension, so rebuild after dashboard edits with `npm run build:dashboard`. `npm run dev:dashboard` starts the browser development server with synthetic fixture APIs. Development and e2e dashboard builds need an explicit absolute output directory under `.spider/scratch/`. Production dashboard builds can write only to `dist/dashboard/`.
- `npm run test:e2e` runs the installed browser headless: Edge locally, Chrome in CI. `SPIDER_PLAYWRIGHT_CHANNEL` overrides the channel, and `SPIDER_PLAYWRIGHT_PORT` overrides the fixture server port. You do not need to download a browser.
- `SPIDER_PLAYWRIGHT_WORDMARK_FONT` is optional. Set it to the absolute path of a local Bebas Neue WOFF2 file. The wordmark test then serves that file to the browser without a network request and checks that its ink lines up with the web glyph. The repository stores no font binary. Without the variable, the test uses an installed face if there is one, or else the system fallback. CI runs the fallback-face check with external requests blocked. A separate platform-font check confirms, offline, that regular and bold resolve to the same usable family.
- Code at the bundle's top level must not open a database or start optional model setup.
- For changes to interactive rendering, follow [UI testing](docs/dev-ui-testing.md) and the [Output guidelines](docs/output-ui-guidelines.md).

### Run compatibility tests

Before `npm test` or an individual compatibility test, prepare both pinned schema 14 sources from local Git objects. Run these commands in Bash from the checkout root, then run tests in the same shell:

```bash
archives=$(GIT_NO_LAZY_FETCH=1 bash scripts/ci/roam-v14-source.sh --offline) || exit 1
{ read -r ROAM_V14_SOURCE && read -r LEDGER_V14_SOURCE; } <<< "$archives" || exit 1
export ROAM_V14_SOURCE LEDGER_V14_SOURCE ROAM_V14_REQUIRED=1
[[ -d "$ROAM_V14_SOURCE" && -d "$LEDGER_V14_SOURCE" && "$ROAM_V14_SOURCE" != "$LEDGER_V14_SOURCE" ]] || exit 1
```

The offline command never fetches. If a pinned commit is missing, replace the first line above with `archives=$(bash scripts/ci/roam-v14-source.sh) || exit 1`. That command fetches missing commits from `origin` into a temporary repository. Each run creates clean archives under the checkout's ignored `.spider/scratch` directory.

### CI checks

Build and test jobs use Node `26.4.0`. `ci.yml` runs for pull requests, pushes to main, and manual dispatches. It builds and typechecks each change, then runs the full root suite in six duration-balanced ARM shards, plus Chrome, Herdr acceptance, and the default headless stories. A pull request that changes only documentation skips the tests. The required `typecheck · test · build` check fails if a required job fails, is cancelled, or is skipped unexpectedly.

The root suite runs roaming tests in a separate serial phase to protect directory-time checks. Test fixtures share a build cache within each job. The default headless story set includes R19 and R24.

Dispatch `lockfile.yml` on the default branch to produce lockfile changes and audit reports as a `lockfile` artifact. It does not push changes.

To run full CI on a branch or commit explicitly, dispatch it:

```bash
gh workflow run ci.yml --ref <head-branch> -f force_full=true
```

A dispatch always runs full CI, regardless of the `force_full` value. Reusable calls also run full CI unless they request the release package only.

To refresh the main shard weights, download `test-results-*` from a completed full run and pass the JSON reports to `scripts/update-test-durations.mjs`. The refresh uses file start/end timestamps, including hooks. It takes the largest observation for each file and leaves unobserved weights alone.

## Package map and dependency rules

| Package | Responsibility |
| --- | --- |
| [`@spider/db-core`](packages/db-core/README.md) | Database tiers, paths, migrations, events, thinking policy. |
| [`@spider/models`](packages/models/README.md) | Model catalog, selection, and completion. |
| [`@spider/ui`](packages/ui/README.md) | Themed renderers, screens, and TUI components. |
| [`@spider/memory`](packages/memory/README.md) | Memory review storage, snapshots, scanning, embeddings. |
| [`@spider/ledger`](packages/ledger/README.md) | Session workstreams, evidence, status publications, and bounded reads. |
| [`@spider/context`](packages/context/README.md) | Search, execution, indexing, fetch, transcript import. |
| [`@spider/herdr`](packages/herdr/README.md) | Herdr integration, remote execution, and setup. |
| [`@spider/intercom`](packages/intercom/) | Messages between sessions. |
| [`@spider/roam`](packages/roam/README.md) | Moving sessions between machines. |
| [`@spider/subagents`](packages/subagents/README.md) | Dispatch, process lifecycle, RPC, and messaging. |
| [`@spider/organism`](packages/organism/README.md) | Background passes, skill review, curation, insights. |
| [`@spider/superpowers`](packages/superpowers/README.md) | Bundled skills and managed instructions. |
| [`@spider/pstack`](packages/pstack/README.md) | Bundled pstack skills. |
| [`@spider/host`](packages/host/README.md) | Tool schema, action wiring, slash commands, hooks. |

- Package dependencies form a DAG (a graph with no cycles): `host -> subagents -> db-core`, and `host -> ui`. The host also brings in the other feature packages.
- UI refers to database and model types only, and never imports db-core at runtime. Keep persistence and model calls out of UI components.
- Memory must not import models or host. The host passes in completion callbacks.
- Import pi packages from their public roots, not from internal deep paths.
- Keep native modules and the pi dependencies that the host provides out of the single bundle.
- See the [Architecture overview](docs/architecture/README.md) for how the packages interact.

## Lockfile and local state

- Registry tarballs in `package-lock.json` must use HTTPS `registry.npmjs.org` URLs with no credentials, and must have SHA-512 integrity. Workspace links are allowed.
- Run `npm run check:lockfile` before you submit. The check runs offline.
- If you installed through a mirror, run `npm run check:lockfile -- --fix`. It rewrites mirror URLs that use the `/npm/registry/` path layout. To upgrade a SHA-1 entry, it downloads and verifies the tarball before it records SHA-512.
- Mirror URLs with any other layout need a manual fix. Do not commit private registry URLs or credentials.
- The guard also checks tracked `.npmrc` files against its allowlist.
- Never commit `.spider/` databases, scratch files, logs, local config, or `.pi-subagents/` files. Read your diff and stage only the files you mean to commit.

## Pull requests

- File bugs and feature requests in [GitHub issues](https://github.com/guru-irl/spider/issues). Include steps to reproduce and the relevant versions.
- Fork the repository, clone your fork, and create a feature branch. Push the branch to your fork and open a PR against this repository.
- Write commit subjects and PR titles as `type(scope): what changes` or `type: what changes` in plain words and at most 72 characters, for example `fix(roam): move box sessions straight to another box`. Fill in the [PR template](.github/PULL_REQUEST_TEMPLATE.md) to pass the title and description check. Only "Additional notes" is optional.
- Target `main`. Keep each change focused, and explain any change in behavior and how you verified it.
- Add regression tests for code fixes, and update the documentation for changes users can see.
- The `typecheck · test · build` CI check must pass, and the branch must be up to date with `main`.
- PRs from contributors need one approving review from the maintainer.
- A new push dismisses earlier approvals. Resolve all review conversations before merging.
- History is linear, so merge only by squash or rebase.
- See [Release process](docs/release-process.md) for tagged builds and publishing. Routine PRs do not need it.
