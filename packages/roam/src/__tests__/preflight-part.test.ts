import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test, expect, vi } from "vitest";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import type { ManifestPart, SourceList } from "../ledger-upgrade-inventory";
import { makePart, type LocalRequest, type PartProviders } from "../preflight-part";
import * as backup from "../preflight-backup";
import * as guard from "../preflight-guard";

const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const run = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const release = "a".repeat(64), metadata = "b".repeat(64);
const source: SourceList = { version: 1, machine, globalRoot: "/source", projects: [], repos: [], transcriptRoots: [], additional: [] };
const content: ManifestPart = { version: 1, cohort: "alpha", machine, sources: source, files: [], catalog: null, journal: null,
  machineDirectory: { path: "/source/roam", kind: "missing" }, configuration: [], headers: [], childBindings: [], errors: [] };

function fixture() {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "part-test-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const request: LocalRequest = { run, releaseSha256: release, cohort: "alpha", machines: [machine], sources: [source], metadataSha256: metadata, scratch };
  const providers: PartProviders = {
    sealInventory: () => ({ metadataSha256: metadata, databases: ["/source/spider.db"] }),
    createBackupGuard: () => ({ run: async () => { throw new Error("must not execute fake guard"); } }),
    backupStores: async (databases, root) => {
      if (root !== scratch || databases.join() !== "/source/spider.db") throw new Error("wrong backup request");
      return new Map([["/source/spider.db", "/copy/spider.db"]]);
    },
    collectRehearsal: (list: SourceList, cohort: string, root: string, copies: ReadonlyMap<string, string>) => {
      if (list !== source || cohort !== "alpha" || root !== scratch || copies.get("/source/spider.db") !== "/copy/spider.db") throw new Error("wrong collection request");
      return { kind: "rehearsal", machine, cohort, content };
    },
  };
  return { request, providers, scratch };
}

test("publishes a bound advisory part using the content digest", async () => {
  const { request, providers, scratch } = fixture();
  const part = await makePart(request, machine, providers);
  expect(part).toEqual({ kind: "rehearsal", machine, cohort: "alpha", content, run, releaseSha256: release, digest: evidenceDigest(content) });
  const path = join(scratch, "part.json");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(part);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(lstatSync(path).nlink).toBe(1);
});

test("holds without an inventory provider and publishes nothing", async () => {
  const { request, scratch } = fixture();
  await expect(makePart(request, machine)).rejects.toThrow("unavailable");
  expect(readdirSync(scratch)).toEqual([]);
});

test("uses guarded backup providers with an injected inventory", async () => {
  const { request, providers } = fixture();
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(guard, "createBackupGuard").mockImplementation(providers.createBackupGuard);
  vi.spyOn(backup, "backupStores").mockImplementation(providers.backupStores);
  const inventory = { sealInventory: providers.sealInventory, collectRehearsal: providers.collectRehearsal };
  expect((await makePart(request, machine, inventory)).kind).toBe("rehearsal");
});

test("preserves the real unsupported guard refusal through part production", async () => {
  const { request, providers, scratch } = fixture();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "part-source-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "store.db"); writeFileSync(file, Buffer.alloc(100), { mode: 0o600 });
  await expect(makePart(request, machine, {
    sealInventory: () => ({ metadataSha256: metadata, databases: [file] }),
    collectRehearsal: providers.collectRehearsal,
    createBackupGuard: () => guard.createBackupGuard("win32"),
  })).rejects.toThrow("guard-unavailable");
  expect(readdirSync(scratch)).not.toContain("part.json");
});

test("refuses a request changed while the backup is in flight", async () => {
  const { request, providers, scratch } = fixture();
  const backup = providers.backupStores;
  providers.backupStores = async (...args) => { const copies = await backup(...args); request.releaseSha256 = "f".repeat(64); return copies; };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
  expect(readdirSync(scratch)).not.toContain("part.json");
});

test.each([
  ["duplicate source", (r: LocalRequest) => { r.sources = [source, source]; }],
  ["missing source", (r: LocalRequest) => { r.sources = []; }],
  ["duplicate machine", (r: LocalRequest) => { r.machines = [machine, machine]; }],
  ["foreign source", (r: LocalRequest) => { r.sources = [{ ...source, machine: other }]; }],
  ["machine not enrolled", (r: LocalRequest) => { r.machines = [other]; r.sources = [{ ...source, machine: other }]; }],
])("rejects %s without publishing", async (_name, mutate) => {
  const { request, providers, scratch } = fixture(); mutate(request);
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
  expect(readdirSync(scratch)).not.toContain("part.json");
});

test("refuses drift in the sealed metadata before and after backup", async () => {
  const first = fixture();
  first.providers.sealInventory = () => ({ metadataSha256: "c".repeat(64), databases: [] });
  await expect(makePart(first.request, machine, first.providers)).rejects.toThrow("metadata-mismatch");
  expect(readdirSync(first.scratch)).not.toContain("part.json");
  const second = fixture(); let seals = 0;
  second.providers.sealInventory = () => ({ metadataSha256: ++seals === 1 ? metadata : "c".repeat(64), databases: ["/source/spider.db"] });
  await expect(makePart(second.request, machine, second.providers)).rejects.toThrow("metadata-mismatch");
  expect(readdirSync(second.scratch)).not.toContain("part.json");
});

test.each(["guard-unavailable", "backup-failed", "mapping-missing", "inventory-incomplete", "copy-changed"])("holds on %s", async reason => {
  const { request, providers, scratch } = fixture();
  if (reason === "guard-unavailable") providers.createBackupGuard = () => { throw Error("private policy detail"); };
  else if (reason === "backup-failed") providers.backupStores = async () => { throw Error("private backup detail"); };
  else providers.collectRehearsal = () => { throw Error(reason); };
  await expect(makePart(request, machine, providers)).rejects.toThrow(reason);
  expect(readdirSync(scratch)).not.toContain("part.json");
});

test.each(["part errors", "file errors", "foreign content"])("holds on %s", async kind => {
  const { request, providers, scratch } = fixture();
  const bad: ManifestPart = { ...content, errors: kind === "part errors" ? [{ code: "problem" }] : [],
    files: kind === "file errors" ? [{ path: "/source/db", scope: "global", project: null, origins: [], expectedKeys: [], kind: "present", errors: [{ code: "problem" }] }] : [],
    machine: kind === "foreign content" ? other : machine };
  providers.collectRehearsal = () => ({ kind: "rehearsal", machine, cohort: "alpha", content: bad });
  await expect(makePart(request, machine, providers)).rejects.toThrow("part-held");
  expect(readdirSync(scratch)).not.toContain("part.json");
});

test("refuses an oversized part before publication", async () => {
  const { request, providers, scratch } = fixture();
  providers.collectRehearsal = () => ({ kind: "rehearsal", machine, cohort: "alpha", content: { ...content,
    headers: [{ path: "/source/huge", id: "x".repeat(4 * 1024 * 1024), cwd: "/source", version: 1, timestamp: "2020-01-01T00:00:00Z", sha256: "c".repeat(64) }] } });
  await expect(makePart(request, machine, providers)).rejects.toThrow("part-held");
  expect(readdirSync(scratch)).not.toContain("part.json");
});

test("never overwrites a previously published part", async () => {
  const { request, providers, scratch } = fixture();
  await makePart(request, machine, providers);
  const before = readFileSync(join(scratch, "part.json"));
  await expect(makePart(request, machine, providers)).rejects.toThrow("unavailable");
  expect(readFileSync(join(scratch, "part.json"))).toEqual(before);
  expect(readdirSync(scratch)).toEqual(["part.json"]);
});
