# V14 helper

`buildV14Helper(source, out, revision)` builds one JavaScript module from the pinned source tree. It does not embed a Node executable, fleet pins, or native files. The returned `sha256` and `size` describe the module. The returned `treeSha256` is the SHA-256 of UTF-8 JSON for an array of `[path, gitMode, fileSha256]` entries, sorted by the UTF-8 bytes of `path`. The inventory contains the tracked files in the pinned Git tree.

The module exports `loadV14Helper(options)`. The caller supplies:

- `machine`: the local machine ID.
- `nodePath` and `nodeSha256`: the approved absolute, canonical Node path and its digest.
- `native`: the local policy section `{ tree, files }`. `tree` is the absolute installed package directory. Each file has `relPath`, `sha256`, and `size`.
- `installedBuilds`: the approved fleet roster. Each entry has `machine`, `core`, `tree`, `handler`, and `node`. The `node` fields are `sha256`, `version`, `abi`, `platform`, and `arch`.

Before importing the module, the site must authenticate the helper digest and policy digest through the approved cut. It must independently verify the installed-tree pin and call `verifyPolicyNativeClosure` with the approved policy. The site must quiesce writers to the installed tree for the helper's lifetime. Hashing and module loading are separate filesystem operations, so hashing alone does not prevent a same-user writer from replacing a file between them.

Use a fresh dedicated Node process without preloads or an existing SQLite selection. `loadV14Helper` checks the current executable against the local fleet entry, verifies the fixed native file list, and returns `runV14Sync`, `checkV14Cohort`, `checkV14Handler`, and `classifyV14Changes`. Each operation checks the executable and native files again. The module-resolution hook checks the native files before resolving each native dependency and accepts only the fixed paths in the installed tree. The hook does not use `NODE_PATH` for native packages. Static native imports are rejected at build time because Node resolves them before the loader can verify the policy.

The loader checks file contents and paths. It does not authenticate the supplied policy, prove the installed-tree pin, or bind the helper digest to a cut. The site and cut approval must do those checks before use.
