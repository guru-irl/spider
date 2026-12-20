import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { onTestFinished, test, expect, vi } from "vitest";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { ManifestPart, SourceList } from "../ledger-upgrade-inventory";
import { makePart as makePartProduct, type LocalRequest, type PartProviders } from "../preflight-part";
import * as backup from "../preflight-backup";
import * as guard from "../preflight-guard";

const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const run = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const release = "a".repeat(64), metadata = "b".repeat(64);
const partDigest = (content: unknown) => createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex");
const makePart = (request: LocalRequest, id: string, providers?: Parameters<typeof makePartProduct>[2]) => {
  const globalRoot = resolve(request.scratch, "../../..");
  return makePartProduct(request, id, providers, { globalRoot, agentDir: join(globalRoot, "agent"), registeredStores: [] });
};

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "part-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent"), scratch = join(root, "roam", "preflight", run);
  mkdirSync(scratch, { recursive: true, mode: 0o700 }); mkdirSync(agentDir, { mode: 0o700 });
  const source: SourceList = { version: 1, machine, globalRoot: root, projects: [], repos: [], transcriptRoots: [], additional: [] };
  const content: ManifestPart = { version: 1, cohort: "alpha", machine, sources: source, files: [], catalog: null, journal: null,
    machineDirectory: { path: join(root, "roam"), kind: "missing" }, configuration: [], headers: [], childBindings: [], errors: [] };
  const request: LocalRequest = { run, releaseSha256: release, cohort: "alpha", machines: [machine], sources: [source], metadataSha256: metadata, scratch };
  writeFileSync(join(scratch, "request.json"), JSON.stringify(request), { mode: 0o600 });
  const providers: PartProviders = {
    sealInventory: () => ({ metadataSha256: metadata, databases: [join(agentDir, "spider.db")] }),
    createBackupGuard: () => ({ run: async () => { throw new Error("must not execute fake guard"); } }),
    backupStores: async (databases, root) => {
      if (root !== scratch || databases.join() !== join(agentDir, "spider.db")) throw new Error("wrong backup request");
      return new Map([[join(agentDir, "spider.db"), "/copy/spider.db"]]);
    },
    collectRehearsal: (list: SourceList, cohort: string, root: string, copies: ReadonlyMap<string, string>) => {
      if (canonicalScopedJson(list) !== canonicalScopedJson(source) || cohort !== "alpha" || root !== scratch || copies.get(join(agentDir, "spider.db")) !== "/copy/spider.db") throw new Error("wrong collection request");
      return { kind: "rehearsal", machine, cohort, content };
    },
  };
  return { request, providers, scratch, source, content, agentDir };
}

test("publishes a bound advisory part using the content digest", async () => {
  const { request, providers, scratch, content } = fixture();
  const part = await makePart(request, machine, providers);
  expect(part).toEqual({ kind: "rehearsal", machine, cohort: "alpha", content, run, releaseSha256: release, digest: partDigest(content) });
  const path = join(scratch, "part.json");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(part);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(lstatSync(path).nlink).toBe(1);
});

test("holds without an inventory provider and publishes nothing", async () => {
  const { request, scratch } = fixture();
  await expect(makePart(request, machine)).rejects.toThrow("unavailable");
  expect(readdirSync(scratch)).toEqual(["request.json"]);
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
  const file = join(request.sources[0].globalRoot, "agent", "store.db"); writeFileSync(file, Buffer.alloc(100), { mode: 0o600 });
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
  ["duplicate source", (r: LocalRequest) => { r.sources = [r.sources[0], r.sources[0]]; }],
  ["missing source", (r: LocalRequest) => { r.sources = []; }],
  ["duplicate machine", (r: LocalRequest) => { r.machines = [machine, machine]; }],
  ["foreign source", (r: LocalRequest) => { r.sources = [{ ...r.sources[0], machine: other }]; }],
  ["machine not enrolled", (r: LocalRequest) => { r.machines = [other]; r.sources = [{ ...r.sources[0], machine: other }]; }],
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
  second.providers.sealInventory = () => ({ metadataSha256: ++seals === 1 ? metadata : "c".repeat(64), databases: [join(second.agentDir, "spider.db")] });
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
  const { request, providers, scratch, content } = fixture();
  const bad: ManifestPart = { ...content, errors: kind === "part errors" ? [{ code: "problem" }] : [],
    files: kind === "file errors" ? [{ path: "/source/db", scope: "global", project: null, origins: [], expectedKeys: [], kind: "present", errors: [{ code: "problem" }] }] : [],
    machine: kind === "foreign content" ? other : machine };
  providers.collectRehearsal = () => ({ kind: "rehearsal", machine, cohort: "alpha", content: bad });
  await expect(makePart(request, machine, providers)).rejects.toThrow("part-held");
  expect(readdirSync(scratch)).not.toContain("part.json");
});

test("refuses an oversized part before publication", async () => {
  const { request, providers, scratch, content } = fixture();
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
  expect(readdirSync(scratch).sort()).toEqual(["part.json", "request.json"]);
});

function replaceRequest(request: LocalRequest) {
  const file = join(request.scratch, "request.json"), next = `${file}.next`;
  writeFileSync(next, JSON.stringify(request), { mode: 0o600, flag: "wx" });
  renameSync(next, file);
}

test("refuses malformed local source lists before invoking providers", async () => {
  const { request, providers, scratch } = fixture();
  Object.assign(request.sources[0], { unexpected: true }); replaceRequest(request);
  let sealed = false; providers.sealInventory = () => { sealed = true; throw Error("unexpected"); };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
  expect(sealed).toBe(false); expect(readdirSync(scratch)).not.toContain("part.json");
});

test("refuses a source reached through an agent-directory symlink", async () => {
  const { request, providers, agentDir } = fixture();
  const external = mkdtempSync(join(realpathSync(tmpdir()), "other-store-"));
  onTestFinished(() => rmSync(external, { recursive: true, force: true }));
  symlinkSync(external, join(agentDir, "link"));
  request.sources[0].additional.push({ path: join(agentDir, "link", "other.db"), scope: "global" });
  replaceRequest(request); let sealed = false;
  providers.sealInventory = () => { sealed = true; throw Error("unexpected"); };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
  expect(sealed).toBe(false);
});

test("refuses a database introduced by the inventory outside local roots", async () => {
  const { request, providers } = fixture(); let backedUp = false;
  providers.sealInventory = () => ({ metadataSha256: metadata, databases: ["/outside/other.db"] });
  providers.backupStores = async () => { backedUp = true; return new Map(); };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
  expect(backedUp).toBe(false);
});

test("refuses an in-memory request that differs from the private request file", async () => {
  const { request, providers } = fixture(); let sealed = false;
  request.cohort = "different";
  providers.sealInventory = () => { sealed = true; throw Error("unexpected"); };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
  expect(sealed).toBe(false);
});

test("accepts a specifically registered store and matching project outside the agent directory", async () => {
  const { request, providers, content } = fixture();
  const project = mkdtempSync(join(realpathSync(tmpdir()), "registered-project-"));
  onTestFinished(() => rmSync(project, { recursive: true, force: true }));
  const store = join(project, "store.db");
  request.sources[0].projects.push({ path: store, project }); replaceRequest(request);
  providers.sealInventory = () => ({ metadataSha256: metadata, databases: [store] });
  providers.backupStores = async () => new Map([[store, "/copy/store.db"]]);
  providers.collectRehearsal = list => ({ kind: "rehearsal", machine, cohort: "alpha", content: { ...content, sources: list } });
  const globalRoot = request.sources[0].globalRoot;
  const part = await makePartProduct(request, machine, providers, { globalRoot, agentDir: join(globalRoot, "agent"), registeredStores: [{ path: store, project }] });
  expect(part.content.sources.projects).toEqual([{ path: store, project }]);
});

test("refuses collection without locally supplied roots", async () => {
  const { request, providers } = fixture(); let backedUp = false;
  providers.backupStores = async () => { backedUp = true; return new Map(); };
  await expect(makePartProduct(request, machine, providers)).rejects.toThrow("unavailable");
  expect(backedUp).toBe(false);
});


test("refuses a source path replaced by a symlink during backup", async () => {
  const { request, providers, agentDir } = fixture();
  const external = mkdtempSync(join(realpathSync(tmpdir()), "other-store-"));
  onTestFinished(() => rmSync(external, { recursive: true, force: true }));
  const directory = join(agentDir, "sub"); mkdirSync(directory, { mode: 0o700 });
  request.sources[0].additional.push({ path: join(directory, "store.db"), scope: "global" }); replaceRequest(request);
  providers.backupStores = async () => {
    renameSync(directory, join(agentDir, "original")); symlinkSync(external, directory);
    return new Map([[join(agentDir, "spider.db"), "/copy/spider.db"]]);
  };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
});

test("refuses a private request replaced while backup is in flight", async () => {
  const { request, providers } = fixture(); const original = providers.backupStores;
  providers.backupStores = async (...args) => {
    const result = await original(...args);
    replaceRequest({ ...request, cohort: "different" });
    return result;
  };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
});

test("refuses a request file that is not owner-only", async () => {
  const { request, providers } = fixture(); let backedUp = false;
  chmodSync(join(request.scratch, "request.json"), 0o644);
  providers.backupStores = async () => { backedUp = true; return new Map(); };
  await expect(makePart(request, machine, providers)).rejects.toThrow("source-mismatch");
  expect(backedUp).toBe(false);
});
