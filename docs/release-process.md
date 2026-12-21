# Release process

[Release cadence](../.github/workflows/release-cadence.yml) checks `main` every Tuesday and Friday at 17:00 UTC. A successful live run pushes a public tag and stops at a draft. The release owner reviews the notes and publishes the release. Cadence skips tagging if a draft is waiting, there are no unreleased user-facing commits or the latest `CI` push run for the exact `main` commit has not succeeded. Read the run summary for the reason.

A feature or breaking change bumps the minor version. A fix, performance change, or revert bumps the patch version. Cadence starts from the latest stable `vMAJOR.MINOR.PATCH` tag on `main`. It does not push a version commit to `main`.

## Preview or release off-cycle

1. Open **Actions** and select **Release cadence**.
2. Select **Run workflow** and choose `main`. You can also select a branch for a dry run.
3. Leave **dry_run** on to preview. The preview reports the version and CI status. It builds and checks the package, then tests both Pi install paths in isolated homes. Only a live run checks for waiting drafts before tagging. Download `prepared-release` from the run for the draft, evidence and checksums. A dry run never creates a tag or release.
4. To create a draft, dispatch on `main` with **dry_run** off. Leave **bump** at `auto` unless you need to choose `patch` or `minor`. The override does not bypass eligibility checks.

To preview a specific version without the cadence planner, run `gh workflow run release.yml --ref <branch> -f preview_tag=v0.2.0`. A direct dispatch never creates a tag, publishes a GitHub release, or writes to the public npm registry.

Cadence pushes an annotated tag for the verified commit. It calls [Release](../.github/workflows/release.yml) within the same run because a tag push by the repository token does not start workflows. A manual push of a stable version tag still starts Release directly. If you need that path, tag only a verified commit on `main`.

## Write and review the notes

The workflow stops at a GitHub **draft**. It attaches the verified packages and checksums. The latest-release URL still points to the release marked Latest.

1. Download `prepared-release` from the run for the tag. Give the agent the repository, tag and artifact and run [`/skill:release-notes`](../packages/superpowers/spider-skills/release-notes/SKILL.md). If your installed Spider predates the skill, follow the linked file in the checkout.
2. Review the summary, grouped changes and upgrade steps against the agent's evidence. `evidence.md` lists commit subjects, release trailers and links to likely commits and merged PRs since the preceding tag. Include changes since the last published release if any tags were skipped. Check the install commands in `notes.md` against the actual assets.
3. Save the final text as `release-notes.md`. Run `node scripts/release/notes.mjs --check release-notes.md` in the checkout. This checks structure, length and restricted terms, not accuracy.
4. As the release owner, replace `<tag>` with the version tag and set the draft body: `gh release edit <tag> -R guru-irl/spider --notes-file release-notes.md`. Preview the page. Keep the packages and checksums unchanged. Do not attach the notes or evidence.
5. Check the current Latest tag with `gh release view -R guru-irl/spider --json tagName --jq .tagName`. After review, publish a new Latest release with `gh release edit <tag> -R guru-irl/spider --draft=false --latest`. For an older tag, use `gh release edit <tag> -R guru-irl/spider --draft=false --latest=false` instead.

Publishing with `--latest` moves the latest-release URL to that release's tarball. Users who installed from that URL get the new version the next time they run `pi update npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz`. Publishing with `--latest=false` leaves that URL unchanged.

## Install or verify the release

Follow the [install and update commands](reference.md#install-update-and-remove) in the reference. Since v0.2.0, each release has a versioned tarball and a `guru-irl-spider.tgz` alias with identical bytes. GitHub redirects the latest-release URL to that alias in the release marked Latest.

Pi treats a named tarball URL as an unpinned npm source. `pi update <source>` checks that configured URL for a newer package version and reinstalls it when the version increases. Bare `pi update` updates Pi itself. If you installed from a version-specific URL, run `pi install` with the latest-release URL to switch sources. Pi matches the two sources by package name.

To check the downloaded assets on Linux:

```bash
gh release download --repo guru-irl/spider --pattern '*.tgz' --pattern SHA256SUMS
sha256sum -c SHA256SUMS
```

On macOS, use `shasum -a 256 -c SHA256SUMS` instead.

## Recover from a failed run

- If cadence skipped, read the run summary. Review and publish any waiting draft, fix main CI or wait for the next user-facing change. Run a dry run to check packaging without passing live eligibility.
- If the tag exists but the release failed, inspect the run and the release page. For a transient failure, rerun the failed jobs in the original run. Starting a new cadence run does not retry the old tag. If an incomplete draft remains, remove the draft before retrying. Keep the tag for a retry of the same commit.
- If the tagged commit needs a fix, merge it to `main` and dispatch again for a new version. Never move a tag that users may have installed. Do not upload a hand-built tarball to bypass the checks.

## Keep npm publishing manual

[Publish to npm](../.github/workflows/publish.yml) runs only through `workflow_dispatch`. A GitHub release does not trigger it. Publish the GitHub release before you dispatch **Publish to npm**. Before the first npm publish:

1. Create a GitHub environment named `npm-publish` in the repository settings.
2. Add required reviewers. GitHub creates a missing environment without protection rules when the job first runs.
3. Configure the `NPM_TOKEN` secret and publishing permission for `@guru-irl/spider`.
4. Dispatch **Publish to npm** with the released tag, then approve the deployment.

[npm token check](../.github/workflows/npm-token-check.yml) signs in to npm with `NPM_TOKEN` every Monday and Thursday at 16:00 UTC, the day before each cadence slot. It fails when the token is missing, expired or revoked, so you can replace it before a publish. Dispatch it by hand after you replace the token. It runs no repository code and never publishes.

The workflow builds the root package and tests the exact tarball against a loopback registry. It verifies the tarball's checksum before publishing and refuses to publish without a release shrinkwrap. Older tags such as `v0.1.0` lack the shrinkwrap script, so the workflow stops rather than publishing an unchecked package. It also refuses a version that is already on npm.

The protected job publishes once under the `next` dist-tag. It waits up to two minutes for the public registry's install metadata for that version to report `_hasShrinkwrap: true`. Only then does the job move `latest`. If the check fails, the workflow reports an error and does not change `latest` itself. Inspect the npm dist-tags and deprecate the version if npm did not set the flag. Keep the GitHub tarball instructions and their CUDA workaround available. Fix the issue and release a new version instead of retrying the npm publish.

On the first npm publish, there is no previous `latest` to protect. The [npm CLI accepts `--tag next`](https://docs.npmjs.com/adding-dist-tags-to-packages/), but [npm's registry metadata contract describes `latest` as present for every package](https://github.com/npm/registry/blob/master/docs/responses/package-metadata.md#full-metadata-format). Treat the first version as publicly installable even if verification fails. The registry may assign `latest` itself, and an unpinned npm install can select a stable version when `latest` is absent.

## What the release jobs verify

The tag supplies the version for the build identity. After the build, CI stamps the package manifest and generates `npm-shrinkwrap.json` from `package-lock.json`. This generated release lock preserves npm platform metadata and nested dependency paths. CI checks it against the pnpm workspace before packaging. The checkout lockfile stays unchanged. The shrinkwrap excludes workspaces, development dependencies, and Pi's host dependencies. CI checks the tarball's contents, commit SHA, and version, then passes those bytes to Release. Live releases require the full CI gate. A dry run uses the same compile and package checks without the full test matrix.

Release checks the tarball version against the tag and loads the GitHub tarball through Pi. That smoke still skips the CUDA download because npm ignores the shrinkwrap for a tarball URL. Every prepared release, including a cadence preview, also installs by package name from a loopback registry. That probe leaves lifecycle scripts enabled and does not set CUDA skip variables. It checks the installed versions against CI, checks that Pi peers were not installed, and loads the extension in parent and child mode. The loopback probe supplies the shrinkwrap flag if the test registry omits it. The npm publish workflow checks the public registry's flag separately. The [`typecheck · test · build`](../.github/workflows/ci.yml) check retains its exact name for branch protection.

`scripts/check-package-files.cjs` checks the file list from `pnpm pack --config.ignore-scripts=true --json`. `scripts/assert-bundle.mjs --package <tarball> --commit <sha>` verifies the packed bytes and clean build identity. The documentation assets in `docs/assets/` do not ship in the package.

The pnpm packer keeps the npm archive paths. The root file list explicitly includes the package READMEs and selects only runtime files from the space icons. The `publishConfig.executableFiles` list keeps the skill scripts and runtime helpers executable. pnpm assigns mode `0755` to the six roaming entries and the intercom broker instead of `0700`. The packed manifest omits checkout-only workspace settings and the `prepare` build. Local development links become version numbers. The runtime dependencies, executable and `postinstall` check stay in the manifest. Pi and roaming destinations still install the tarball with npm. They do not install the checkout or need pnpm.

Deployment uses `npm pack` because its source inventory requires byte-for-byte equality with the original `package.json`. The package file checker receives the single packing result from npm. The deployment archive and the public release use the same shrinkwrap generator.
