# Per-source pane package updates

## Goal

The Mac is the operator's machine. In the first release, an operator can admit a single enrolled source from a plain shell and refresh its pane code without upgrading the source's roam release or restarting its owner sessions. The Mac requires the exact SHA-256 of its endpoint on each request. A source's own presentations continue to use its roam release.

## What exists today

The Mac hashes `dist/herdr/pane-endpoint.mjs` in `packages/host/src/herdr/pane-runtime.ts:54–60`. `packages/host/src/herdr/pane-transport.ts:10–46` sends the bootstrap, pin, protocol, and request as separate Node arguments. The bootstrap checks the current admission, hashes the staged endpoint before and after import, and passes the registry's `packageRoot` to the endpoint factory. It also anchors lazy SQLite resolution at that root's `package.json`. See `packages/herdr/src/panes/bootstrap.ts:18–45`.

`createProductionPaneEndpointPorts` passes the package root to `createPaneSourceEffects`. The effects launch `viewer.mjs` on the source and read `remote-runtime.mjs` to choose the digest-named console runtime. This read does not upload that runtime to the console target. See `packages/host/src/herdr/bin/pane-endpoint.ts:49–67` and `packages/host/src/herdr/pane-source.ts:70–110,125–140`.

`viewer.mjs` imports its sibling `viewer-pi.mjs`. The launcher only adds `--pi-root` when the caller supplies a Pi package root. The pane source does not supply one today. Without it, the viewer tries `SPIDER_VIEWER_PI_ROOT` and then resolves Pi relative to the bundle. If Pi loads, a Node hook resolves Pi and TypeBox imports from Pi's package. See `packages/herdr/src/viewers/register.ts:93–100`, `packages/herdr/src/bin/viewer.ts:25–38`, `packages/herdr/src/viewers/pi-loader.ts:12–32,45–62`, and `packages/herdr/src/viewers/pi-main.ts:6–11`.

`stagePaneEndpointInstallation` stages the local endpoint under `herdr/endpoints` and writes the registry. Mount calls `recordPaneInstallation` and reports a mismatched root rather than changing it. Roam presentation ports read the top-level root to load their own endpoint and companions. See `packages/host/src/herdr/pane-installation.ts:97–129,201–252`, `packages/host/src/herdr/mount.ts:590`, and `packages/host/src/herdr/roam-presentations.ts:50–56`. The Mac must not repoint the top-level root.

## Design

### Package

The pilot assumes one exported, sorted file set, `PANE_PACKAGE_FILES`. It contains `package.json` plus `pane-endpoint.mjs`, `viewer.mjs`, `viewer-pi.mjs`, and `remote-runtime.mjs` under `dist/herdr`. The packer, installer, inspector, bootstrap preflight, and tests use that set. There is no dependency tree. The package key is the lowercase hex SHA-256 of the UTF-8 JSON array of `[path, size, sha256]` rows sorted by path. The endpoint pin is the hash of the endpoint file alone. A viewer-only change creates a new key even if the pin does not change.

The ruling specified the whole Mac package. The review found that the source never runs `cli.mjs`, `feed-reader.mjs`, or `subagent-supervisor.mjs`. Those three bundles account for about 64 percent of the measured bytes. The smaller set is pending confirmation from the roaming runtime maintainer. Selecting all eight files instead changes only the constant, its tests, and the size bounds and estimates. Frame and header sizes derive from the selected file set, within the transport ceilings below.

The source stores packages at `<globalRoot>/herdr/packages/<key>`. The installer checks every file, then writes `.complete.json` with the full manifest. A published package is immutable. The package and its subdirectories are mode `0700`. The bundles, manifest, and registry are mode `0600`. Existing state ancestors must be real, owned, and not writable by other users.

### Registry entry

The JSON format stays at version `1`. The legacy record is `{ version: 1, packageRoot, endpoint?: { file, digest, protocol: 1 }, previousDigest? }`. Its endpoint file is exactly `endpoints/pane-endpoint-<digest>.mjs`, relative to `herdr`. A record without an endpoint has no admission. `previousDigest` retains a file but cannot admit it.

A managed record has `{ version: 1, packageRoot, endpoint: { package: "packages/<key>", file: "dist/herdr/pane-endpoint.mjs", digest, protocol: 1 }, previousEndpoint? }`. Both managed references have the same shape and name different keys. The managed file is relative to the named package. The writer preserves the UTF-8 bytes of the top-level `packageRoot` value. It can reserialize the enclosing JSON. The roam release updater owns that field and must preserve both managed endpoint fields when it advances the release root.

`endpoint.package` must match `^packages/[0-9a-f]{64}$` exactly. Absolute paths, dot segments, backslashes, trailing separators, and symlinks are invalid. The package must be a canonical direct child of the real package store. An invalid managed field cannot be interpreted as legacy. Keep existing staged legacy files during the transition.

New source-side setup and local doctor report that a managed record is managed by a Mac pane package and do not suggest local setup. Older source-side setup can replace it with a legacy record, including when an older doctor tells the operator to rerun setup. That replacement revokes managed admission. The Mac's pinned read refuses a mismatched endpoint, and refresh fails closed on any legacy record. Repair by running the named `--admit` command from the Mac.

### Bootstrap

The Mac sends the bootstrap with each call. The new bootstrap reads both record formats. With no own `endpoint.package` field, it uses the existing staged-file and package resolution path. If the field is present, the bootstrap checks the managed paths and completion marker, then imports the endpoint only from the named package. It keeps the protocol check and hashes the endpoint before and after import. It passes the named package to the factory for the viewer and runtime. The bootstrap re-hashes only the endpoint. At use, companion bytes rely on checked directory ownership and modes, publication by atomic rename, and the hashes checked at publication. This is not protection against mutation by the same user. The bootstrap does not install packages or add a probe command.

For a managed package, the bootstrap resolves the endpoint's lazy `better-sqlite3`, `better-sqlite3/package.json`, and `sqlite-vec` imports from the top-level roam package. Before a source operation it verifies that these entries resolve inside the release installation. Handshake does not require native resolution or a database open. For a canonical root matching `^((/.+)/spider-releases/[a-f0-9]{64})/node_modules/@guru-irl/spider$`, use the first capture's `node_modules` and the second capture as the Pi prefix. For a plain npm or checkout root, use `<packageRoot>/node_modules`. A single exported layout regex supplies this rule and the Pi prefix to the bootstrap, installer, inspector, and viewer. The managed hook does not fall back to ancestor modules. A valid digest and handshake do not prove that a source can list its rows.

The source viewer runs in a separate Node process. Its launch passes the validated roam package root as `--dependency-root`, so its lazy SQLite reads use the same release. Provisioning installs Pi at `<prefix>/lib/node_modules/@earendil-works/pi-coding-agent`. See `packages/roam/src/provision-config.ts:25–34` and `packages/roam/src/provision-remote-script.ts:934–960,1019`. The launcher passes `--pi-root` only for that canonical installation if it is safe and supported. The viewer constrains Pi and TypeBox resolution to the prefix's global module tree. It does not select the release's peer copy, an environment override, or an ambient install. If the global Pi cannot load, the viewer prints `Pi view unavailable` and uses the text view.

### Push

For the pilot, run `node <package>/dist/herdr/cli.mjs update-source <machine> --admit` from a plain shell. Omit `--admit` for a named refresh, or use `update-source --all` to refresh opted-in sources. Refresh can run from an agent. `--dry-run` selects local targets without remote calls. A legacy record is not consent for a managed write. Connected sources without managed admission get the named `--admit` instruction. A missing or dangling roam release root yields `pane-source-release-unavailable`. The release owner must repair it before the Mac tries again. Neither a connection, inventory, nor a failed handshake grants admission.

Select a unique opted-in source in the Mac config and bind it to the observed core of the enrolled peer. The row and peer must agree on machine ID when either supplies one. The configured root and Node path must agree with enrollment. Recheck the route before each call. Run the fixed installer as `[node, '-e', installer, root, mode, packageKey]` through `hc exec --stdin`, where mode is `refresh` or `admit`. Pass bytes on stdin, not in argv. Do not use `hc file write`, which cannot enforce the package's modes or whole-directory publication. The installer and inspector check `process.versions.node` and refuse versions older than 22.19 with `pane-package-node-unsupported`. The installer accepts at most 6 MiB of frame data and a 4 KiB header, and has a 60 s budget. Each emitted program is under 64 KiB. The bootstrap is under 8 KiB.

The Mac inspects before and after transfer with `[node, '-e', inspector, root, 'inspect']`, no stdin, a 5 s budget, and at most one 4 KiB LF-terminated JSON record. Inspection checks the registry, marker, and current package files without importing a bundle, creating a directory, or taking a lock. A missing or corrupt owned pane package yields no usable manifest. A dangling recorded roam root returns the owner-repair refusal before the Mac checks admission. An unsafe path is a refusal, not an invitation to overwrite it. Inspection can check that provisioned Pi has a supported name and version, a Node resolve hook, and resolvable entries without evaluating a viewer. It cannot prove that Pi's component APIs render a session.

A full frame starts with a four-byte big-endian header length and a strict UTF-8 JSON manifest. All listed bytes follow in manifest order. The installer validates the entire frame before creating a candidate. It verifies the files, writes the marker last, and syncs the candidate bottom-up. Native smoke and candidate import run before the registry lock. Under the lock, the installer rereads admission, rechecks previously verified filesystem identities by `lstat`, publishes or reuses the directory, runs the cheap factory probe with the named package and roam root, and commits the registry once by atomic rename. The installer returns one LF-terminated receipt within 4 KiB with the package key, endpoint digest, reuse flag, and prune count. The Mac checks the receipt against its local package, sends a pinned handshake and `list`, then inspects the current key on the same route. That key check catches companion-only changes the endpoint pin cannot detect.

Explicit rollback is deferred. If added, the Mac will invoke `[node, '-e', installer, root, 'rollback', expectedCurrentKey, expectedPreviousKey]` with zero stdin from a named plain-shell `--rollback` command. Both keys come from checked inspection, and the installer must refuse if either changes. Verify the result against the previous reference, not the current Mac bundle.

### Incremental upload

The pilot sends a full frame on every admit or refresh, including when the installer reuses the existing directory. The recommended file set measures about 940 KB, or about 8 s of transfer at 120 KB/s before validation and verification. There is no pilot delta format, base copy, or automatic second upload.

If incremental upload is added, the inspected manifest can select the changed files by size and hash. The installer can copy omitted bytes from checked base files only after matching them to the target manifest. The base is a byte source, not admission authority. A safe base read or hash failure can permit one full transfer after rechecking the route. Missing routes, unsafe paths, lost receipts, and timeouts never permit a second write.

### Pruning

Keep the current and immediately previous managed package. A same-key refresh keeps the previous key. After commit and under the registry lock, detach a doomed key with a rename to `.prune-<uuid>` before recursive removal. Failure during removal cannot leave a partial package under a usable key. At the same time, identify recognized dead-process temporaries and old quarantines to clean up safely. Only touch checked, owned store entries. Never follow a link or use a registry value as a deletion path. Keep the quarantine created by the current operation until a later successful sweep. Leave unsafe entries for inspection. Do not prune the roam release or legacy endpoint files.

## What crosses versions

The endpoint, viewer, Pi viewer bundle, and console runtime bytes come from the same Mac package. The viewer argv, console binding, and display lease formats do not need translation within that set. Console targets still need the matching digest-named runtime where the existing console setup expects it.

The ruling counted three crossings. That count was low. The Mac endpoint reads the older release's owner feed and freshness files, presence and terminal registry records, `session_homes` in `spider.db`, and the roam catalog, including session store placement and cutover records. The endpoint and viewer read project `runs` rows for launch authorization and saved status. The viewer decodes the older owner's `steerRun` replies and `subscribeRun` stream, and uses the source's Pi packages for transcript rendering. `RUN_VIEW_PROTOCOL` handles rich transcript downgrade, not these other reader contracts or native and Pi API compatibility.

## Security

The package key and endpoint pin protect integrity relative to the installed Mac build. They do not attest a source or its Node binary. Trust the enrolled source, its release and process environment, the Mac installation, and the owner's state directory. Validate registry and transport input at their boundaries. Use no-follow opens and exact file shapes, bound input and output, and refuse unknown paths or unexpected modes before import. Source replies never supply an executable, command, or destination for a later write. Before any write to a source machine, review the exact emitted bootstrap, inspector, and installer, along with registry shape, framing, route joins, and update call sequence.

## Failure and rollback

An interruption before package publication leaves at most a temporary directory. An interruption after package publication but before registry publication leaves an unused complete package. In both cases the registry remains unchanged. A failure after registry publication, including a lost receipt, does not prove the old package is still current. Inspect before taking another action. A busy registry reports a busy error and stays unchanged.

To roll back during the pilot, refresh from an older Mac build that supports managed packages and uses the same file set. If the matching key is retained and intact, the installer reuses it and makes the replaced key the previous one. This does not update the Mac or the roam release. There is no explicit `--rollback` command in the pilot, and no automatic replay of an ambiguous update.

A Mac build that predates this feature sends a bootstrap that accepts only the legacy staged-file spelling. It refuses a managed entry even if the endpoint digest happens to match. It cannot combine a managed endpoint with older companions. To return to such a build, restore an independently verified matching legacy admission under the registry lock or leave the source unavailable. The system does not try a legacy file as a fallback for a managed entry.

## Tests

Exercise the actual Node bootstrap, inspector, and installer text against local private fixtures. Check the emitted byte limits, both registry formats, old-bootstrap refusal, paths, modes, hashes, interrupted writes, contention, unchanged registry bytes on refusal, unchanged roam root, retention, and pruning. Verify that connections, setup, and ordinary refresh cannot admit a source. Include the hoisted roam release layout, the global Pi with nested peers, and a plain npm or checkout layout. Use different global and release peer Pi copies to prove which one the viewer selects.

The separate release N fixture plan uses release `987f24eb9` on invented data to pin the feed, presence and terminal records, database reads, `steerRun`, and `subscribeRun`. Do not use a captured session feed. Require those tests on the same base before approving the shipped-program proof. Built checks in CI use real Mac bundles with fixture dependencies and prove the bootstrap, read-only `list`, and viewer resolution. The pilot separately checks the source's real native modules and Pi view.

## Rollout

First ship the roam release change that refreshes its package root and preserves both managed endpoint fields, or obtain owner approval for a separate repair. The Mac never repairs a dangling roam root. After the security gates and owner approval, explicitly admit the pilot machine. Check the read-only pinned `list` and exercise a live and a saved viewer with throwaway session data before wider admission. A known offline source is logged as `stale (offline)` and skipped.

Forwarding through `spider herdr`, explicit rollback, incremental upload, doctor advice, the sidebar, setup refresh, and automatic deploy refresh are not in the pilot. A future setup refresh can update only existing admissions. A future deploy step must report update failures without blocking the service restart. No change to polling, lease clocks, or close behavior is part of either rollout.
