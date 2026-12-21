import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const script = join(root, "scripts/check-lockfile-registry.mjs");
const scratch = join(root, "packages/host/.spider/scratch", String(process.pid), "lockfile-registry");
mkdirSync(scratch, { recursive: true });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let fixture: string;
let bin: string;

beforeEach(() => {
  fixture = mkdtempSync(join(scratch, "fixture-"));
  bin = join(fixture, "bin");
  mkdirSync(bin);
  // Only replace Git's read-only tracked-file listing. No fixture changes a Git index.
  const git = join(bin, "git");
  writeFileSync(git, `#!/bin/sh
files=0
nul=0
for arg in "$@"; do
  case "$arg" in ls-files) files=1 ;; -z) nul=1 ;; esac
done
[ "$files" = 1 ] && [ "$nul" = 1 ] || exit 2
exec /bin/cat tracked-npmrc.paths
`);
  chmodSync(git, 0o755);
  writeFileSync(join(fixture, "tracked-npmrc.paths"), "");
});

function run(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: fixture,
    env: { ...process.env, PATH: bin },
    encoding: "utf8",
  });
}
function npmrc(path: string, text: string, tracked = true): void {
  mkdirSync(dirname(join(fixture, path)), { recursive: true });
  writeFileSync(join(fixture, path), text);
  writeFileSync(join(fixture, "tracked-npmrc.paths"), tracked ? `${path}\0` : "");
}

const sha512 = "sha512-tGkquRVyKSGx17hbG575VLtf5JYk7MjOcXxRMazBLMIy90/alr3NzLU/3LH75ybQESKP0uJg0Kzjwg6sGUNOyg==";

const valid = {
  lockfileVersion: "9.0", importers: { ".": {}, "packages/herdr": {} },
  packages: { "@scope/widget@1.0.0": { resolution: { integrity: sha512 } } },
  snapshots: { "@scope/widget@1.0.0(peer@2.0.0)": {} },
};
const widget = { version: "1.0.0", resolved: "https://registry.npmjs.org/@scope/widget/-/widget-1.0.0.tgz", integrity: sha512 };
function releaseLock(entry: object) {
  writeFileSync(join(fixture, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/@scope/widget": entry } }));
}
const write = (lock: unknown) => writeFileSync(join(fixture, "pnpm-lock.yaml"), JSON.stringify(lock));

beforeEach(() => {
  writeFileSync(join(fixture, "pnpm-workspace.yaml"), "packages: [packages/*]\n");
  releaseLock(widget);
  write(valid);
});

describe("pnpm registry policy", () => {
  it("accepts scoped registry packages with peer snapshots offline", () => {
    const result = run();
    expect(result.status, result.stderr).toBe(0);
  });

  it("rejects a non-public release tarball before install without printing it", () => {
    releaseLock({ ...widget, resolved: "https://example.invalid/secret.tgz" });
    const result = run("--preinstall");
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("secret");
  });

  it("rejects a release digest that differs from the workspace", () => {
    releaseLock({ ...widget, integrity: sha512.replace("tG", "uG") });
    expect(run().status).toBe(1);
  });

  it("rejects a missing optional release edge even when every digest matches", () => {
    releaseLock({ ...widget, optionalDependencies: { missing: "1.0.0" } });
    expect(run().status).toBe(1);
  });

  it("rejects a different workspace target even when the registry inventory matches", () => {
    write({ ...valid, importers: { ...valid.importers, ".": { dependencies: { "@scope/widget": { version: "2.0.0" } } } } });
    expect(run().status).toBe(1);
  });

  it("rejects a workspace package missing from the release lock", () => {
    write({ ...valid, packages: { ...valid.packages, "extra@1.0.0": { resolution: { integrity: sha512 } } },
      snapshots: { ...valid.snapshots, "extra@1.0.0": {} } });
    expect(run().status).toBe(1);
  });

  it.each([{}, { integrity: "sha1-weak" }, { integrity: "sha512-short" }, { integrity: sha512, directory: "../widget" },
    { integrity: sha512, tarball: "https://example.invalid/secret.tgz" }])("rejects invalid resolution %j", resolution => {
    write({ ...valid, packages: { "@scope/widget@1.0.0": { resolution } } });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("sha512");
    expect(result.stderr).not.toContain("secret");
  });

  it.each([{ packages: {} }, { snapshots: { "unknown@1.0.0": {} } }, { importers: { ".": {} } }])("rejects incomplete locks", change => {
    write({ ...valid, ...change });
    expect(run().status).toBe(1);
  });

  it("rejects URLs before install without printing the source or parsing YAML", () => {
    writeFileSync(join(fixture, "pnpm-workspace.yaml"), "registry: https://example.invalid/secret");
    const result = run("--preinstall");
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("secret");
  });

  it.each(["registry", "proxy", "_authToken", "cafile", "replace-registry-host", "unknown"])("rejects tracked nested npmrc key %s", key => {
    npmrc("packages/example/.npmrc", `${key}=secret`);
    const result = run("--preinstall");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("packages/example/.npmrc:1");
    expect(result.stderr).not.toContain("secret");
  });

  it("ignores untracked settings and accepts comments and harmless settings", () => {
    npmrc(".npmrc", "registry=secret", false);
    npmrc("packages/example/.npmrc", "# registry=secret\nfund=false\naudit=false");
    expect(run().status).toBe(0);
  });

  it("fails closed when Git cannot list tracked files", () => {
    rmSync(join(fixture, "tracked-npmrc.paths"));
    expect(run().stderr).toContain("tracked");
  });
});
