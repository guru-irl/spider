import fs from "node:fs";
import childProcess from "node:child_process";
import moduleApi, { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";

const checkout = process.env.SPIDER_TEST_FIXTURE_CHECKOUT!;
const files = [
  "scripts/generate-roam-sql.mjs",
  "packages/db-core/src/roam/generate.ts",
  "packages/db-core/src/roam/descriptors.ts",
  "packages/db-core/src/roam/ledger-descriptors.ts",
  "packages/db-core/src/roam/generated.ts",
  "packages/db-core/src/roam/generated-v15.ts",
  "packages/db-core/src/schema-version.ts",
  "packages/db-core/src/session-row-keys.ts",
  "packages/db-core/src/ledger-row-keys.ts",
  "packages/db-core/src/ledger-schema.ts",
  "packages/db-core/src/ledger-review-schema.ts",
  "packages/db-core/src/ledger-snapshot-schema.ts",
  "packages/db-core/src/ledger-publication-schema.ts",
];
const v14 = "packages/db-core/src/roam/generated.ts";
const v15 = "packages/db-core/src/roam/generated-v15.ts";
const descriptors = "packages/db-core/src/roam/descriptors.ts";

function fixture() {
  const root = fs.mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "roam-generator-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    fs.mkdirSync(dirname(join(root, file)), { recursive: true });
    fs.copyFileSync(join(checkout, file), join(root, file));
  }
  return root;
}

function contents(root: string, file: string) {
  return fs.readFileSync(join(root, file), "utf8");
}

function replace(root: string, file: string, before: string, after: string) {
  const text = contents(root, file);
  expect(text).toContain(before);
  fs.writeFileSync(join(root, file), text.replace(before, after));
}

// A fresh import executes the actual CLI with a fresh disposable source tree.
// Its builtin guards are installed before import and always restored afterwards.
async function run(root: string, check: boolean, writes: string[] = []) {
  const argv = process.argv;
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  const register = moduleApi.registerHooks;
  const hooks: ReturnType<typeof moduleApi.registerHooks>[] = [];
  const forbidden = () => { throw new Error("unexpected process or network access"); };
  const spies = [
    vi.spyOn(fs, "writeFileSync").mockImplementation((target, ...args) => {
      if (typeof target !== "string" || relative(root, target).startsWith("..")) throw new Error("write outside fixture");
      writes.push(relative(root, target));
      return Reflect.apply(write, fs, [target, ...args]);
    }),
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (typeof from !== "string" || typeof to !== "string" || relative(root, from).startsWith("..") || relative(root, to).startsWith("..")) {
        throw new Error("rename outside fixture");
      }
      return Reflect.apply(rename, fs, [from, to]);
    }),
    vi.spyOn(moduleApi, "registerHooks").mockImplementation((options) => {
      const hook = register(options);
      hooks.push(hook);
      return hook;
    }),
    vi.spyOn(childProcess, "spawn").mockImplementation(forbidden),
    vi.spyOn(childProcess, "spawnSync").mockImplementation(forbidden),
    vi.spyOn(childProcess, "exec").mockImplementation(forbidden),
    vi.spyOn(childProcess, "execSync").mockImplementation(forbidden),
    vi.spyOn(childProcess, "execFile").mockImplementation(forbidden),
    vi.spyOn(childProcess, "execFileSync").mockImplementation(forbidden),
    vi.spyOn(childProcess, "fork").mockImplementation(forbidden),
    vi.spyOn(net, "connect").mockImplementation(forbidden),
    vi.spyOn(net, "createConnection").mockImplementation(forbidden),
    vi.spyOn(http, "request").mockImplementation(forbidden),
    vi.spyOn(http, "get").mockImplementation(forbidden),
    vi.spyOn(https, "request").mockImplementation(forbidden),
    vi.spyOn(https, "get").mockImplementation(forbidden),
    vi.spyOn(globalThis, "fetch").mockImplementation(forbidden),
  ];
  syncBuiltinESMExports();
  try {
    const script = join(root, files[0]);
    process.argv = ["node", script, ...(check ? ["--check"] : [])];
    // Re-execution is the behavior under test; the unique URL avoids the module cache.
    await import(/* @vite-ignore */ `${pathToFileURL(script).href}?run=${check ? "check" : "write"}`);
  } finally {
    process.argv = argv;
    for (const hook of hooks.reverse()) hook.deregister();
    for (const spy of spies.reverse()) spy.mockRestore();
    syncBuiltinESMExports();
  }
}

function blob(text: string) {
  const bytes = Buffer.from(text);
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

type Drift = "ordinary" | "optional";
function drift(root: string, kind: Drift, both: boolean) {
  if (kind === "ordinary") {
    replace(root, descriptors, 'columns: ["uuid", "category", "content", "link"', 'columns: ["uuid", "category", "contents", "link"');
  } else {
    replace(root, descriptors, 'decisions: sessionRow("decisions", [\n    "title",', 'decisions: sessionRow("decisions", [\n    "subject",');
  }
  if (!both) return;
  const text = contents(root, v14);
  const start = text.indexOf(kind === "ordinary" ? "  global: [" : "export const GENERATED_SESSION_ROW_TRIGGERS");
  const end = text.indexOf(kind === "ordinary" ? "  repo: [" : "export const GENERATED_CAPTURE_SQL", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const before = kind === "ordinary" ? "content" : "title";
  const after = kind === "ordinary" ? "contents" : "subject";
  let section = text.slice(start, end);
  for (const row of ["NEW", "OLD"]) {
    const from = `'${before}', ${row}.${before}`;
    expect(section).toContain(from);
    section = section.replaceAll(from, `'${after}', ${row}.${after}`);
  }
  fs.writeFileSync(join(root, v14), text.slice(0, start) + section + text.slice(end));
}

it.each([false, true])("never repairs altered v14 bytes (check=%s)", async (check) => {
  const root = fixture();
  const original = contents(root, v14);
  expect(blob(original)).toBe("a0058b0e0a26b3844ab9886e6f2c309c8e89a1b5");
  fs.writeFileSync(join(root, v14), original + "// altered\n");
  fs.writeFileSync(join(root, v15), "untouched\n");
  await expect(run(root, check)).rejects.toThrow(/v14|generated\.ts/);
  expect(contents(root, v14) === original + "// altered\n").toBe(true);
  expect(contents(root, v15)).toBe("untouched\n");
});

it.each([false, true])("does not recreate missing v14 evidence (check=%s)", async (check) => {
  const root = fixture();
  fs.rmSync(join(root, v14));
  fs.writeFileSync(join(root, v15), "untouched\n");
  await expect(run(root, check)).rejects.toThrow(/v14|generated\.ts/);
  expect(fs.existsSync(join(root, v14))).toBe(false);
  expect(contents(root, v15)).toBe("untouched\n");
});

it.each(["ordinary", "optional"] as const)("rejects %s descriptor drift against the historic bytes", async (kind) => {
  const root = fixture();
  const original = contents(root, v14);
  drift(root, kind, false);
  await expect(run(root, false)).rejects.toThrow(/v14|generated\.ts/);
  expect(contents(root, v14) === original).toBe(true);
});

it.each([
  ["ordinary", false], ["ordinary", true], ["optional", false], ["optional", true],
] as const)("rejects matching %s descriptor and file drift (check=%s)", async (kind, check) => {
  const root = fixture();
  drift(root, kind, true);
  const changed = contents(root, v14);
  expect(blob(changed)).not.toBe("a0058b0e0a26b3844ab9886e6f2c309c8e89a1b5");
  fs.writeFileSync(join(root, v15), "untouched\n");
  await expect(run(root, check)).rejects.toThrow(/v14|generated\.ts/);
  expect(contents(root, v14) === changed).toBe(true);
  expect(contents(root, v15)).toBe("untouched\n");
});

it("selects v14 and v15 explicitly even if the generator default changes", async () => {
  const root = fixture();
  const original14 = contents(root, v14);
  const original15 = contents(root, v15);
  fs.writeFileSync(join(root, "packages/db-core/src/schema-version.ts"), "export const SCHEMA_VERSION = 15 as const;\n");
  await expect(run(root, false)).resolves.toBeUndefined();
  expect(contents(root, v14) === original14).toBe(true);
  expect(contents(root, v15) === original15).toBe(true);
});

it.each(["hard link", "symbolic link"])("does not overwrite v14 through a v15 %s", async (kind) => {
  const root = fixture();
  const original14 = contents(root, v14);
  const original15 = contents(root, v15);
  fs.rmSync(join(root, v15));
  if (kind === "hard link") fs.linkSync(join(root, v14), join(root, v15));
  else fs.symlinkSync("generated.ts", join(root, v15));
  await expect(run(root, false)).resolves.toBeUndefined();
  expect(contents(root, v14) === original14).toBe(true);
  expect(contents(root, v15) === original15).toBe(true);
});

it("rejects v14 pointing at the v15 destination", async () => {
  const root = fixture();
  const original14 = contents(root, v14);
  fs.writeFileSync(join(root, v15), original14);
  fs.rmSync(join(root, v14));
  fs.symlinkSync("generated-v15.ts", join(root, v14));
  await expect(run(root, false)).rejects.toThrow(/v14|generated\.ts/);
  expect(contents(root, v14) === original14).toBe(true);
  expect(contents(root, v15) === original14).toBe(true);
});

it("checks v15 and regenerates only v15 when it is stale", async () => {
  const root = fixture();
  const original14 = contents(root, v14);
  const original15 = contents(root, v15);
  fs.writeFileSync(join(root, v15), "stale\n");
  await expect(run(root, true)).rejects.toThrow(/generated-v15\.ts/);
  expect(contents(root, v15)).toBe("stale\n");
  const writes: string[] = [];
  await expect(run(root, false, writes)).resolves.toBeUndefined();
  expect(writes).not.toContain(v14);
  expect(contents(root, v14) === original14).toBe(true);
  expect(contents(root, v15) === original15).toBe(true);
});
