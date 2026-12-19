import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { appendFileSync, cpSync, linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { openDb } from "../db";
import { verifyV14Archive } from "./fixtures/v14-archive";

const prep = "bash scripts/ci/roam-v14-source.sh --offline";
const ledgerDigest = "6ed992e61792ff2b1f534ef02f0d069122d3db34e6d19ef95a9c9ff900f4d89c";
const ledgerArchive = process.env.LEDGER_V14_SOURCE;
// Refuse a missing or substituted required source before any test body runs.
verifyV14Archive(ledgerArchive, "LEDGER_V14_SOURCE", 118, ledgerDigest);
const fixture = fileURLToPath(new URL("./fixtures/ledger-v14-process.mjs", import.meta.url));
const machineId = "11111111-1111-4111-8111-111111111111";

type ClosedFile = { file: string; scope: string; machineId: string; stream: string; version: number };

function caseRoot(): string {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "ledger-v14-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function probe(archive: string, root: string): SpawnSyncReturns<string> {
  // The verifier must reject bad bytes even when no required flag is set.
  const env = { ...process.env };
  delete env.ROAM_V14_REQUIRED;
  return spawnSync(process.execPath, [fixture, archive, root, "probe"], { encoding: "utf8", env });
}

function closedFiles(child: SpawnSyncReturns<string>, root: string): ClosedFile[] {
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  const files: unknown = JSON.parse(child.stdout);
  assert(Array.isArray(files));
  assert.equal(child.stdout, `${JSON.stringify(files)}\n`, "unexpected child stdout");
  const base = realpathSync(root);
  for (const entry of files) {
    assert(entry && typeof entry.file === "string" && isAbsolute(entry.file));
    const path = resolve(entry.file);
    const inRoot = (candidate: string) => {
      const rel = relative(base, candidate);
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    assert(inRoot(path) && inRoot(realpathSync(path)), "child file outside case root");
    assert(lstatSync(path).isFile(), "child file must be regular");
  }
  return files as ClosedFile[];
}

it("pins both compatibility sources and refuses offline fetches", () => {
  const script = readFileSync(join(process.cwd(), "scripts/ci/roam-v14-source.sh"), "utf8");
  expect.soft(script).toContain("62f020da4ba6af7d4712ec601bb98aad1080b20c");
  expect.soft(script).toContain("7c8308feff55f2ecf7375f66f2fcb82b606f4657");
  expect.soft(script).toContain("--offline");
  expect.soft(script).toContain("GIT_NO_LAZY_FETCH=1");
  expect.soft(script).toContain("LEDGER_V14_SOURCE=");
  const offlineGuard = script.indexOf('if [[ "$offline" == 1 ]]');
  const fetch = script.indexOf(" fetch --depth=");
  expect.soft(offlineGuard).toBeGreaterThan(-1);
  expect.soft(fetch).toBeGreaterThan(offlineGuard);
  expect.soft(script.slice(offlineGuard, fetch)).toContain("exit 1");
});

it("uses two complete and distinct pinned compatibility archives", () => {
  expect(verifyV14Archive(process.env.ROAM_V14_SOURCE, "ROAM_V14_SOURCE", 86, "625fc49d7c362db15208b14ebe7579c4001efa10ec748bdae53306cb55d014a6")).toEqual({ count: 86, digest: "625fc49d7c362db15208b14ebe7579c4001efa10ec748bdae53306cb55d014a6" });
  expect(verifyV14Archive(process.env.LEDGER_V14_SOURCE, "LEDGER_V14_SOURCE", 118, "6ed992e61792ff2b1f534ef02f0d069122d3db34e6d19ef95a9c9ff900f4d89c")).toEqual({ count: 118, digest: "6ed992e61792ff2b1f534ef02f0d069122d3db34e6d19ef95a9c9ff900f4d89c" });
  expect(resolve(process.env.ROAM_V14_SOURCE!)).not.toBe(resolve(process.env.LEDGER_V14_SOURCE!));
});

it.each(["missing", "wrong"])("the existing opener rejects a %s archive before import", kind => {
  const root = mkdtempSync(join(process.cwd(), ".spider/scratch/v14-opener-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const archive = kind === "missing" ? join(root, "missing") : process.env.LEDGER_V14_SOURCE!;
  const fixture = fileURLToPath(new URL("./fixtures/roam-v14-open.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [fixture, archive, join(root, "unused.db"), "worktree", root], { encoding: "utf8" });
  expect(child.status).not.toBe(0);
  expect(child.stdout).toBe("");
  expect(child.stderr).toContain("ROAM_V14_SOURCE");
  expect(child.stderr).toContain(prep);
});

it("opens a real closed schema 14 file made by the deployed child", () => {
  const root = caseRoot();
  const child = probe(ledgerArchive!, root);
  expect(child.stderr).toBe("");
  const files = closedFiles(child, root);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({ file: join(root, "probe.db"), scope: "worktree", machineId, version: 14 });
  const db = openDb(files[0]!.file, { fileMustExist: true });
  try {
    expect(db.pragma("user_version")).toBe(14);
    expect(db.prepare("SELECT machine_id AS machineId, stream_id AS stream FROM roam_meta").get())
      .toEqual({ machineId, stream: files[0]!.stream });
    expect(files[0]!.stream).toMatch(/^[0-9a-f-]{36}$/);
  } finally { db.close(); }

  expect(() => closedFiles({ ...child, status: 1 }, root)).toThrow();
  expect(() => closedFiles({ ...child, stdout: `${child.stdout}extra\n` }, root)).toThrow();
  const escaped = [{ ...files[0], file: resolve(root, "../escape.db") }];
  expect(() => closedFiles({ ...child, stdout: `${JSON.stringify(escaped)}\n` }, root)).toThrow(/outside case root/);
});

it("refuses to reuse a case file created by an earlier probe", () => {
  const root = caseRoot();
  const first = probe(ledgerArchive!, root);
  const [file] = closedFiles(first, root);
  expect(file).toBeDefined();
  const before = readFileSync(file!.file);
  const second = probe(ledgerArchive!, root);
  expect(second.status).not.toBe(0);
  expect(second.stdout).toBe("");
  expect(second.stderr).toContain("Probe file already exists");
  expect(readFileSync(file!.file)).toEqual(before);
});

it.each(["old", "changed", "executable", "missing", "extra", "removed", "symlink", "hardlink", "root link"] as const)(
  "rejects a %s deployed archive before import", kind => {
    const root = caseRoot();
    let archive: string;
    if (kind === "old") archive = process.env.ROAM_V14_SOURCE!;
    else if (kind === "missing") archive = join(root, "missing");
    else if (kind === "root link") {
      archive = join(root, "archive-link");
      symlinkSync(ledgerArchive!, archive);
    } else {
      archive = join(root, "archive");
      cpSync(ledgerArchive!, archive, { recursive: true });
      const target = join(archive, "packages/db-core/src/db.ts");
      if (kind === "changed") appendFileSync(target, "\n// substituted byte\n");
      if (kind === "executable") appendFileSync(target, "\nthrow new Error('ARCHIVE_IMPORT_EXECUTED');\n");
      if (kind === "extra") writeFileSync(join(archive, "extra"), "extra");
      if (kind === "removed") rmSync(target);
      if (kind === "symlink" || kind === "hardlink") {
        const outside = join(root, "original-db.ts");
        renameSync(target, outside);
        if (kind === "symlink") symlinkSync(outside, target);
        else linkSync(outside, target);
      }
    }
    const child = probe(archive, root);
    expect(child.status).not.toBe(0);
    expect(child.stdout).toBe("");
    expect(child.stderr).not.toContain("ARCHIVE_IMPORT_EXECUTED");
    expect(child.stderr).toContain("LEDGER_V14_SOURCE");
    expect(child.stderr).toContain(prep);
    expect(child.stderr).toContain("README");
    expect(() => lstatSync(join(root, "probe.db"))).toThrow();
  },
);
