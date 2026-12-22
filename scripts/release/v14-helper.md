# V14 helper

`buildV14Helper(source, out, revision)` builds one JavaScript module from the pinned source tree. It does not embed a Node executable, fleet pins, or native files. After verifying the source bytes, the builder replaces the pinned SQLite shim's top-level `require("node:process")` with the equivalent `globalThis.process`. The build fails if that source statement changes. The returned `sha256` and `size` describe the module. The returned `treeSha256` is the SHA-256 of UTF-8 JSON for an array of `[path, gitMode, fileSha256]` entries, sorted by the UTF-8 bytes of `path`. The inventory contains the tracked files in the pinned Git tree.

## Build the fleet manifest

In CI, run `scripts/ci/build-fleet-v14.sh <source> <target> <targets.json>` with absolute paths. The source must match `fleetV14.revision` in `packages/herdr/e2e/controls/ci-stories.json`. The target must not exist, and its parent must be an owned directory with mode `0700`. The target list must be an owned regular file with mode `0600` in an owned `0700` directory.

The target list has the form `{ "v": 1, "revision": "<revision>", "targets": [{ "machine": "<machine ID>", "platform": "linux", "arch": "x64", "nodePath": "/absolute/node" }] }`. `machine` is optional. Supported platforms are `darwin` and `linux`; supported architectures are `arm64` and `x64`. A target may also include `nodeSha256`, which the builder validates but does not copy into the manifest. The approved policy supplies the runtime Node digest and native file pins.

The target directory contains `v14-sync.mjs` and `v14-helpers.json`. The manifest names one JavaScript digest and size for all targets. Each helper row has `nativeFrom: "policy"` and no native file hashes. The command prints the manifest and JavaScript digests as JSON. Bind the manifest digest and JavaScript digest to the approved cut before use.

## Load the helper

The module exports `loadV14Helper(options)`. The caller supplies:

- `machine`: the local machine ID.
- `nodePath` and `nodeSha256`: the approved absolute, canonical Node path and its digest.
- `native`: the local policy section `{ tree, files }`. `tree` is the absolute installed package directory. Each file has `relPath`, `sha256`, and `size`.
- `installedBuilds`: the approved fleet roster. Each entry has `machine`, `core`, `tree`, `handler`, and `node`. The `node` fields are `sha256`, `version`, `abi`, `platform`, and `arch`.

Before importing the module, the site must authenticate the manifest, helper, and policy digests through the approved cut. It must select the matching manifest helper row and compare its platform, architecture, Node path, and any machine ID with the site and approved policy. It must independently verify the installed-tree pin and call `verifyPolicyNativeClosure` with the approved policy. The site must quiesce writers to the installed tree for the helper's lifetime. Hashing and module loading are separate filesystem operations, so hashing alone does not prevent a same-user writer from replacing a file between them.

Use a fresh dedicated Node process without preloads or an existing SQLite selection. `loadV14Helper` checks the current executable against the local fleet entry, verifies the fixed native file list, and returns `runV14Sync`, `checkV14Cohort`, `checkV14Handler`, `readV14Streams`, and `classifyV14Changes`. Each operation checks the executable and native files again. The verifier imports Node built-ins as ES modules. The module-resolution hook blocks every CommonJS `require` from the helper until the policy check succeeds. It then checks the native files before resolving each native dependency and accepts only the fixed paths in the installed tree. The hook does not use `NODE_PATH` for native packages. Static native imports are rejected at build time because Node resolves them before the loader can verify the policy.

The loader checks file contents and paths. It does not authenticate the supplied policy, prove the installed-tree pin, or bind the helper digest to a cut. The site and cut approval must do those checks before use.
