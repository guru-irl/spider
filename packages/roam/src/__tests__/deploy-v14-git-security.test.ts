import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
// @ts-expect-error The release script is an untyped JavaScript module.
import { buildV14Helper } from "../../../../scripts/release/build-v14-sync.mjs";

async function buildFixture(source: string, out: string, revision: string) {
  return (await buildV14Helper(source, out, revision)).sha256;
}

function git(source: string, ...args: string[]) {
  return execFileSync("git", ["-C", source, ...args], { encoding: "utf8", env: {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: source, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  } }).trim();
}

function fixture(kind: "normal" | "raw" | "workspace" | "dynamic" | "external" = "normal", setup?: (source: string) => void) {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "pinned-git-"));
  // These cases inspect completed files, not crash durability; skip only fixture flushes.
  const descriptors = new Set<number>();
  const open = nodeFs.openSync, close = nodeFs.closeSync, flush = nodeFs.fsyncSync;
  const openSpy = vi.spyOn(nodeFs, "openSync").mockImplementation(((file: nodeFs.PathLike, flags: string | number, mode?: nodeFs.Mode) => {
    const fd = open(file, flags, mode);
    if (typeof file === "string" && (file === dir || file.startsWith(`${dir}/`))) descriptors.add(fd);
    return fd;
  }) as typeof nodeFs.openSync);
  const closeSpy = vi.spyOn(nodeFs, "closeSync").mockImplementation(fd => { descriptors.delete(fd); return close(fd); });
  const flushSpy = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => { if (!descriptors.has(fd)) return flush(fd); });
  syncBuiltinESMExports();
  onTestFinished(() => {
    openSpy.mockRestore(); closeSpy.mockRestore(); flushSpy.mockRestore(); syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  const source = join(dir, "source"), out = join(dir, "sync.mjs");
  mkdirSync(join(source, "packages/roam/src/relocate"), { recursive: true });
  mkdirSync(join(source, "packages/db-core/src"), { recursive: true });
  writeFileSync(join(source, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(source, "packages/db-core/src/index.ts"), "export const SCHEMA_VERSION = 14;\n");
  writeFileSync(join(source, "packages/roam/src/relocate/runtime.ts"), kind === "raw"
    ? "import text from './input.txt?raw'; export function createV0Runtime() { return text; }\n"
    : kind === "workspace" ? "import { SCHEMA_VERSION } from '@spider/db-core'; export function createV0Runtime() { return SCHEMA_VERSION; }\n"
    : kind === "dynamic" ? "export async function createV0Runtime() { return (await import('./lazy')).value; }\n"
    : kind === "external" ? "import value from 'v14-sync-entry.js'; export function createV0Runtime() { return value; }\n"
    : "export function createV0Runtime() {}\n");
  if (kind === "dynamic") writeFileSync(join(source, "packages/roam/src/relocate/lazy.ts"), "export const value = 14;\n");
  if (kind === "raw") writeFileSync(join(source, "packages/roam/src/relocate/input.txt"), "pinned raw content\n");
  if (kind === "workspace") {
    writeFileSync(join(source, "packages/db-core/package.json"), '{"name":"@spider/db-core","type":"module","exports":"./src/index.ts"}\n');
    writeFileSync(join(source, "packages/db-core/src/alternate.ts"), "export const SCHEMA_VERSION = 15;\n");
  }
  writeFileSync(join(source, "packages/roam/src/local-diagnostics.ts"), `
    import {readFileSync} from 'node:fs';
    import {join} from 'node:path';
    export function runLocalStatus({root}) { return JSON.parse(readFileSync(join(root,'health.json'),'utf8')); }
  `);
  writeFileSync(join(source, "packages/roam/src/local-identity.ts"), "export function readLocalRoamIdentity() {}\n");
  writeFileSync(join(source, "packages/roam/src/provision-input.ts"), "export function parseEnrollmentReservation() {}\n");
  setup?.(source);
  git(source, "init", "-q");
  git(source, "add", ".");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const revision = git(source, "rev-parse", "HEAD");
  if (kind === "workspace") {
    mkdirSync(join(source, "node_modules/@spider"), { recursive: true });
    symlinkSync("../../packages/db-core", join(source, "node_modules/@spider/db-core"));
  }
  const node = { sha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
    version: process.versions.node, abi: process.versions.modules, platform: process.platform, arch: process.arch };
  const machine = "00000000-0000-4000-8000-000000000001";
  writeFileSync(join(dir, "v14-fleet-pins.json"), JSON.stringify({ version: 1, revision, protocol: 1,
    installedBuilds: [{ machine, core: "fixture", tree: "a".repeat(64), handler: "b".repeat(64), node }] }), { mode: 0o600 });
  return { dir, source, out, revision, config: join(source, ".git/config") };
}

it("produces a reproducible neutral helper without embedding this machine's Node pin", async () => {
  const { dir, source, revision } = fixture("dynamic");
  const first = join(dir, "neutral-a.mjs"), second = join(dir, "neutral-b.mjs");
  rmSync(join(dir, "v14-fleet-pins.json"));
  const a = await buildV14Helper(source, first, revision);
  const b = await buildV14Helper(source, second, revision);
  expect(a).toEqual(b);
  expect(a.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(a.treeSha256).toMatch(/^[a-f0-9]{64}$/);
  const bytes = readFileSync(first);
  expect(bytes).toEqual(readFileSync(second));
  expect(a.size).toBe(bytes.length);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(a.sha256);
  expect(bytes.toString()).not.toContain(process.execPath);
  expect(bytes.toString()).not.toContain(createHash("sha256").update(readFileSync(process.execPath)).digest("hex"));
  expect(existsSync(`${first}.closure`)).toBe(false);
  // Import behavior is under test: the generated entry must not expose unqualified operations.
  const entry = await import(pathToFileURL(first).href);
  expect(Object.keys(entry)).toEqual(["loadV14Helper"]);
});

it("rejects a changed source tree when producing a neutral core", async () => {
  const { dir, source, revision } = fixture();
  appendFileSync(join(source, "packages/db-core/src/index.ts"), "// changed\n");
  const out = join(dir, "neutral.mjs");
  await expect(buildV14Helper(source, out, revision)).rejects.toThrow("source-tree-mismatch");
  expect(existsSync(out)).toBe(false);
});

it("accepts a clean pinned synthetic checkout", async () => {
  const { dir, source, out, revision } = fixture();
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
  expect(readdirSync(dir).filter(name => name.startsWith(".v14-source-"))).toEqual([]);
});

function gitInput(source: string, input: string, ...args: string[]) {
  return execFileSync("git", ["-C", source, ...args], { encoding: "utf8", input, env: {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: source, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  } }).trim();
}

function replaceObject(source: string, original: string, replacement: string) {
  const objects = join(source, ".git/objects");
  const object = (id: string) => join(objects, id.slice(0, 2), id.slice(2));
  chmodSync(object(original), 0o644);
  writeFileSync(object(original), readFileSync(object(replacement)));
}

it("rejects a forged nested tree even when the index and file match it", async () => {
  const { source, out, revision } = fixture();
  const path = "packages/roam/src/relocate/runtime.ts";
  writeFileSync(join(source, path), "export function createV0Runtime() { return 'forged'; }\n");
  const blob = git(source, "hash-object", "-w", join(source, path));
  const original = git(source, "rev-parse", `${revision}:packages/roam/src/relocate`);
  const listing = git(source, "ls-tree", original).split("\n")
    .map(line => line.endsWith("\truntime.ts") ? `100644 blob ${blob}\truntime.ts` : line).join("\n") + "\n";
  const forged = gitInput(source, listing, "mktree");
  expect(forged).not.toBe(original);
  replaceObject(source, original, forged);
  git(source, "update-index", "--cacheinfo", `100644,${blob},${path}`);
  expect(git(source, "rev-parse", "HEAD")).toBe(revision);
  await expect(buildFixture(source, out, revision)).rejects.toThrow("unsafe-pinned-tree");
  expect(existsSync(out)).toBe(false);
});

it("rejects a replacement of the pinned commit when the index matches it", async () => {
  const {source,out,revision}=fixture();
  writeFileSync(join(source,"packages/roam/src/relocate/runtime.ts"),"export function createV0Runtime() { return 'forged'; }\n");
  git(source,"add","-A");
  const root=git(source,"write-tree");
  const commit=git(source,"cat-file","commit",revision).replace(/^tree [0-9a-f]{40}/,`tree ${root}`)+"\n";
  const replacement=gitInput(source,commit,"hash-object","-t","commit","-w","--stdin");
  git(source,"replace",revision,replacement);
  expect(git(source,"rev-parse","HEAD^{tree}")).toBe(root);
  await expect(buildFixture(source,out,revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});

it("rejects changed commit bytes even when Git replacement disabling is present", async () => {
  const {source,out,revision}=fixture();
  const original=childProcess.execFileSync;
  let substituted=false;
  const spy=vi.spyOn(childProcess,"execFileSync").mockImplementation(((file:any,args:any,options:any)=>{
    const value=original(file,args,options) as unknown as Buffer | string;
    if (file==="git" && args.includes("cat-file") && args.includes("commit") && args.includes(revision)) {
      expect(options.env.GIT_NO_REPLACE_OBJECTS).toBe("1");
      if (!Buffer.isBuffer(value)) throw Error("expected commit bytes");
      substituted=true;
      return Buffer.concat([value,Buffer.from("forged\n")]);
    }
    return value;
  }) as typeof childProcess.execFileSync);
  onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  syncBuiltinESMExports();
  await expect(buildFixture(source,out,revision)).rejects.toThrow("source-revision-mismatch");
  expect(substituted).toBe(true);
  expect(existsSync(out)).toBe(false);
});

it("rejects a forged commit object", async () => {
  const { source, out, revision } = fixture();
  writeFileSync(join(source, "packages/roam/src/relocate/runtime.ts"), "export function createV0Runtime() { return 'forged'; }\n");
  git(source, "add", "-A");
  const root = git(source, "write-tree");
  const commit = git(source, "cat-file", "commit", revision).replace(/^tree [0-9a-f]{40}/, `tree ${root}`) + "\n";
  const forged = gitInput(source, commit, "hash-object", "-t", "commit", "-w", "--stdin");
  expect(forged).not.toBe(revision);
  replaceObject(source, revision, forged);
  await expect(buildFixture(source, out, revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});

it("accepts pinned trees with executable files and Git byte ordering", async () => {
  const { source, out, revision } = fixture("normal", root => {
    mkdirSync(join(root, "sort"));
    writeFileSync(join(root, "sort", "nested"), "nested");
    writeFileSync(join(root, "sort.c"), "file");
    writeFileSync(join(root, "sort0"), "file");
    writeFileSync(join(root, "é-file"), "unicode");
    writeFileSync(join(root, "executable"), "executable", { mode: 0o755 });
  });
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("builds a clean checkout with a configured Git abbreviation", async () => {
  const { source, out, revision, config } = fixture();
  appendFileSync(config, "\n[core]\n abbrev = 9\n");
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("builds a source tree containing an inlined dynamic import", async () => {
  const { source, out, revision } = fixture("dynamic");
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("does not publish an unresolved external named like the entry chunk", async () => {
  const { source, out, revision } = fixture("external");
  await expect(buildFixture(source, out, revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});

it("accepts raw imports whose content matches the pinned tree", async () => {
  const { source, out, revision } = fixture("raw");
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("accepts an ordinary remote URL", async () => {
  const { source, out, revision, config } = fixture();
  appendFileSync(config, '\n[remote "origin"]\n url = https://example.invalid/repo.git\n');
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("refuses a remote URL that names an external helper", async () => {
  const { source, out, revision, config } = fixture();
  appendFileSync(config, '\n[remote "origin"]\n url = ext::sh -c false\n');
  await expect(buildFixture(source, out, revision)).rejects.toThrow("unsafe-git-config");
  expect(existsSync(out)).toBe(false);
});

it("refuses a configured filesystem monitor without running it", async () => {
  const { dir, source, out, revision, config } = fixture();
  const marker = join(dir, "monitor-ran"), script = join(dir, "monitor.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`); chmodSync(script, 0o700);
  appendFileSync(config, `\n[core]\n fsmonitor = ${script}\n`);
  const error = await buildFixture(source, out, revision).then(() => null, (error: unknown) => error);
  expect(existsSync(marker)).toBe(false);
  expect(error).toMatchObject({ message: "unsafe-git-config" });
  expect(existsSync(out)).toBe(false);
});

it("refuses a configured hooks path", async () => {
  const { dir, source, out, revision, config } = fixture();
  appendFileSync(config, `\n[core]\n hooksPath = ${dir}/hooks\n`);
  await expect(buildFixture(source, out, revision)).rejects.toThrow("unsafe-git-config");
  expect(existsSync(out)).toBe(false);
});

it("refuses a configured filter without running its clean command", async () => {
  const { dir, source, out, revision, config } = fixture();
  const marker = join(dir, "filter-ran"), script = join(dir, "filter.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`); chmodSync(script, 0o700);
  writeFileSync(join(source, ".git/info/attributes"), "*.ts filter=fixture\n");
  const tracked = join(source, "packages/db-core/src/index.ts");
  writeFileSync(tracked, readFileSync(tracked));
  appendFileSync(config, `\n[filter "fixture"]\n clean = ${script}\n`);
  const error = await buildFixture(source, out, revision).then(() => null, (error: unknown) => error);
  expect(existsSync(marker)).toBe(false);
  expect(error).toMatchObject({ message: "unsafe-git-config" });
  expect(existsSync(out)).toBe(false);
});

it.each([
  ["assume-unchanged", "--assume-unchanged"],
  ["skip-worktree", "--skip-worktree"],
])("refuses a modified source hidden by %s", async (_label, flag) => {
  const { source, out, revision } = fixture();
  const file = "packages/db-core/src/index.ts";
  git(source, "update-index", flag, file);
  writeFileSync(join(source, file), "export const SCHEMA_VERSION = 15;\n");
  await expect(buildFixture(source, out, revision)).rejects.toThrow("source-index-mismatch");
  expect(existsSync(out)).toBe(false);
});

it.each([
  ["include", '[include]\n path = /nonexistent\n'],
  ["conditional include", '[includeIf "gitdir:~/example/"]\n path = /nonexistent\n'],
  ["alias", '[alias]\n status = !touch /nonexistent\n'],
  ["text converter", '[diff "example"]\n textconv = false\n'],
  ["custom transport command", '[core]\n sshCommand = false\n'],
  ["external attributes", '[core]\n attributesFile = /nonexistent\n'],
  ["external diff", '[diff]\n external = false\n'],
  ["credential helper", '[credential]\n helper = !false\n'],
  ["merge driver", '[merge "example"]\n driver = false\n'],
])("refuses checkout-local %s configuration", async (_label, contents) => {
  const { source, out, revision, config } = fixture();
  appendFileSync(config, `\n${contents}`);
  await expect(buildFixture(source, out, revision)).rejects.toThrow("unsafe-git-config");
  expect(existsSync(out)).toBe(false);
});

it("refuses a hidden modification to a resolution manifest", async () => {
  const { source, out, revision } = fixture();
  git(source, "update-index", "--assume-unchanged", "package.json");
  writeFileSync(join(source, "package.json"), '{"type":"commonjs"}\n');
  await expect(buildFixture(source, out, revision)).rejects.toThrow("source-index-mismatch");
  expect(existsSync(out)).toBe(false);
});

it("checks file bytes even when Git reports a clean unflagged index", async () => {
  const { source, out, revision } = fixture();
  const name = "packages/db-core/src/index.ts", file = join(source, name);
  git(source, "config", "core.trustctime", "false");
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(file, old, old);
  git(source, "update-index", "--refresh");
  writeFileSync(file, "export const SCHEMA_VERSION = 15;\n");
  utimesSync(file, old, old);
  expect(git(source, "ls-files", "-v", name)).toBe(`H ${name}`);
  expect(git(source, "status", "--porcelain", "--untracked-files=no")).toBe("");
  await expect(buildFixture(source, out, revision)).rejects.toThrow("source-tree-mismatch");
  expect(existsSync(out)).toBe(false);
});

it("accepts a pinned workspace package manifest", async () => {
  const { source, out, revision } = fixture("workspace");
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("does not consume a transient workspace manifest change", async () => {
  const { source, out, revision } = fixture("workspace");
  const manifest = join(source, "packages/db-core/package.json"), safe = readFileSync(manifest);
  const original = nodeFs.realpathSync;
  let changed = false, restored = false;
  const spy = vi.spyOn(nodeFs, "realpathSync").mockImplementation(((file: nodeFs.PathLike, options?: nodeFs.EncodingOption) => {
    const result = original(file, options as BufferEncoding);
    if (typeof file === "string" && file.endsWith("/node_modules/@spider/db-core") && !changed) {
      writeFileSync(manifest, '{"name":"@spider/db-core","type":"module","exports":"./src/alternate.ts"}\n'); changed = true;
    } else if (typeof file === "string" && changed && !restored &&
      (file.endsWith("/packages/db-core/src/index.ts") || file.endsWith("/packages/db-core/src/alternate.ts"))) {
      writeFileSync(manifest, safe); restored = true;
    }
    return result;
  }) as typeof nodeFs.realpathSync);
  onTestFinished(() => { spy.mockRestore(); writeFileSync(manifest, safe); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const pins = await buildV14Helper(source, out, revision);
  expect(changed).toBe(true);
  expect(restored).toBe(true);
  expect(pins.inputs.map((input: { file: string }) => input.file)).not.toContain("packages/db-core/src/alternate.ts");
});

it("refuses an untracked nested manifest that redirects a workspace import", async () => {
  const { dir, source, out, revision } = fixture("workspace");
  const fake = join(source, "packages/roam/src/relocate/node_modules/@spider/db-core");
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, "package.json"), '{"name":"@spider/db-core","exports":"./index.ts"}\n');
  symlinkSync(join(source, "packages/db-core/src/alternate.ts"), join(fake, "index.ts"));
  await expect(buildFixture(source, out, revision)).rejects.toThrow("v14-workspace-resolution-mismatch");
  expect(existsSync(out)).toBe(false);
  expect(readdirSync(dir).filter(name => name.startsWith(".v14-source-"))).toEqual([]);
});

it("refuses an untracked package manifest beside pinned sources", async () => {
  const { source, out, revision } = fixture();
  writeFileSync(join(source, "packages/roam/src/relocate/package.json"), '{"type":"commonjs"}\n');
  await expect(buildFixture(source, out, revision)).rejects.toThrow("untracked-v14-manifest");
  expect(existsSync(out)).toBe(false);
});

it("accepts a clean linked worktree", async () => {
  const { dir, source, out, revision } = fixture();
  const linked = join(dir, "linked");
  git(source, "worktree", "add", "--detach", linked, revision);
  expect(await buildFixture(linked, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("refuses executable settings in a linked worktree config", async () => {
  const { dir, source, out, revision } = fixture();
  git(source, "config", "extensions.worktreeConfig", "true");
  const linked = join(dir, "linked");
  git(source, "worktree", "add", "--detach", linked, revision);
  const gitdir = readFileSync(join(linked, ".git"), "utf8").trim().slice("gitdir: ".length);
  writeFileSync(join(gitdir, "config.worktree"), "[core]\n hooksPath = /nonexistent\n");
  await expect(buildFixture(linked, out, revision)).rejects.toThrow("unsafe-git-config");
  expect(existsSync(out)).toBe(false);
});

it("does not inherit ambient Git command settings", async () => {
  const { dir, source, out, revision } = fixture();
  const marker = join(dir, "ambient-ran"), script = join(dir, "ambient.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`); chmodSync(script, 0o700);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "core.fsmonitor");
  vi.stubEnv("GIT_CONFIG_VALUE_0", script);
  vi.stubEnv("GIT_DIR", "/nonexistent");
  expect(await buildFixture(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
  expect(existsSync(marker)).toBe(false);
});

it.each(["--assume-unchanged", "--skip-worktree"])("refuses %s even on an unchanged file", async flag => {
  const { source, out, revision } = fixture();
  git(source, "update-index", flag, "package.json");
  await expect(buildFixture(source, out, revision)).rejects.toThrow("source-index-mismatch");
  expect(existsSync(out)).toBe(false);
});

it("refuses a staged change even if the working file is restored", async () => {
  const { source, out, revision } = fixture();
  const file = join(source, "package.json"), original = readFileSync(file);
  writeFileSync(file, '{"type":"commonjs"}\n');
  git(source, "add", "package.json");
  writeFileSync(file, original);
  await expect(buildFixture(source, out, revision)).rejects.toThrow("source-index-mismatch");
  expect(existsSync(out)).toBe(false);
});
