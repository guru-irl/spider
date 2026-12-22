import { readPinnedHealth, checkPinnedChanges, readPinnedReadiness, readPinnedStatuses, readPinnedStreams, checkPinnedCohort, checkPinnedHandler, runPinnedSync } from "../deploy-sync-process";
import {provisionSyncHelper} from '../deploy-sync-provision';
import Database from "better-sqlite3";
import { getLoadablePath } from "sqlite-vec";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
// @ts-expect-error The release script is an untyped JavaScript module.
import { buildV14Helper } from "../../../../scripts/release/build-v14-sync.mjs";
import { hashNativeClosure, nativeClosureRelPaths } from "../deploy-v14-native-closure";
import { verifyV14Archive } from "../../../db-core/src/__tests__/fixtures/v14-archive";

// This archive supplies test stores only; it is not the deployed runtime revision.
verifyV14Archive(process.env.ROAM_V14_SOURCE, "ROAM_V14_SOURCE", 86, "625fc49d7c362db15208b14ebe7579c4001efa10ec748bdae53306cb55d014a6");

const HUB = "00000000-0000-4000-8000-000000000001";
const PEER = "00000000-0000-4000-8000-000000000002";
const PEER2 = "00000000-0000-4000-8000-000000000003";
const fixtureNode = Object.freeze({ sha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
  version: process.versions.node, abi: process.versions.modules, platform: process.platform, arch: process.arch });
function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
}
function commitFixture(root: string) {
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  return git(root, "rev-parse", "HEAD");
}
function sourceFixture(schema = 14, fail = false, mode: "normal" | "empty" | "malformed" | "roundtrip" = "normal", configured: string[] = [PEER], native = false, lazy = false) {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "v14-package-"));
  // These cases check completed records, not crash durability. Skip flushes
  // only for descriptors opened beneath this case's private fixture root.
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
  const source = join(dir, "source"), peer = join(dir, "peer"), root = join(dir, "root"), out = join(dir, "sync.mjs");
  mkdirSync(join(source, "packages/roam/src/relocate"), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, "packages/db-core/src"), { recursive: true, mode: 0o700 });
  mkdirSync(peer, { mode: 0o700 }); mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(source, "package.json"), '{"type":"module"}');
  writeFileSync(join(source, "packages/db-core/src/index.ts"), `export const SCHEMA_VERSION = ${schema};\n${lazy ? "export { openFake } from './db';" : ""}`);
  if (lazy) writeFileSync(join(source, "packages/db-core/src/db.ts"), `import {createRequire} from 'node:module'; const r=createRequire(import.meta.url); export function openFake(){return r('sqlite-vec');}\n`);
  writeFileSync(join(source, "packages/db-core/package.json"), '{"name":"@spider/db-core","type":"module","exports":"./src/index.ts"}');
  writeFileSync(join(source, "packages/roam/src/local-diagnostics.ts"), `
    import {readFileSync} from 'node:fs';
    import {join} from 'node:path';
    export function runLocalStatus({root}) { return JSON.parse(readFileSync(join(root,'health.json'),'utf8')); }
  `);
  writeFileSync(join(source, "packages/roam/src/local-identity.ts"), `
    import {readFileSync} from 'node:fs'; import {join} from 'node:path';
    export function readLocalRoamIdentity(root) {
      const config=JSON.parse(readFileSync(join(root,'roam/config.json'),'utf8'));
      const identity=JSON.parse(readFileSync(join(root,'roam/machine.json'),'utf8'));
      if (identity.machineId!==config.machineId || config.role!=='hub') throw Error('identity');
      return config;
    }\n`);
  writeFileSync(join(source, "packages/roam/src/provision-input.ts"), `
    export function parseEnrollmentReservation(value) {
      if (value.version!==1 || !value.core || !value.paths) throw Error('reservation'); return value;
    }\n`);
  writeFileSync(join(source, "packages/roam/src/relocate/runtime.ts"), `
    import { execFileSync } from 'node:child_process';
    import { DatabaseSync } from 'node:sqlite';
    import { readFileSync, writeFileSync, renameSync } from 'node:fs';
    import { join } from 'node:path';
    import { SCHEMA_VERSION${lazy ? ", openFake" : ""} } from '@spider/db-core';
    ${native ? "import {createRequire} from 'node:module'; const nativeRequire=createRequire(import.meta.url);" : ""}
    export function createV0Runtime(root) {
      ${native ? "const nativeMarker=nativeRequire('better-sqlite3');" : ""}
      function event(name) { const p=join(root,'events.json'); const v=JSON.parse(readFileSync(p,'utf8')); v[name]++; const t=p+'.new'; writeFileSync(t,JSON.stringify(v),{mode:0o600,flag:'wx'}); renameSync(t,p); }
      event('opened');
      return { options:{ config:{ peers:${JSON.stringify(configured.map(machineId => ({ machineId })))} }, globalDb:{pragma:()=>${lazy ? "openFake()" : native ? "nativeMarker" : "SCHEMA_VERSION"}} },
        sync:{ async sync(machine) {
          let row='committed-v14-row';
          if ('${mode}' === 'roundtrip') { const db=new DatabaseSync(join(root,'hub.db'),{readOnly:true});
            try { row=db.prepare("SELECT uuid,category,content,created_at FROM global_memory WHERE uuid='old-row-1'").get(); }
            finally { db.close(); } }
          const input=JSON.stringify({version:1,kind:'data',machine,row});
          const bytes=execFileSync(process.execPath,[join(root,'peer-handler.mjs'),root],{input});
          const reply=JSON.parse(bytes.toString()); if ('${mode}' === 'empty') return []; if ('${mode}' === 'malformed') return [{code:0,reason:'pushed',value:null}];
          return [{code:reply.code,reason:'pushed',value:{batchId:'batch-1',stream:'stream-1',through:1,sha256:'a'.repeat(64),applyMs:0}}]; },
          async drain(){event('drained');} }, async close(){event('closed');} };
    }\n`);
  writeFileSync(join(peer, "handler.mjs"), `
    import { readFileSync, writeFileSync, renameSync } from 'node:fs'; import { join } from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    const root=process.argv[2], p=join(root,'peer.json');
    let input=''; for await (const chunk of process.stdin) input+=chunk;
    const frame=JSON.parse(input), state=JSON.parse(readFileSync(p,'utf8'));
    if (frame.version!==1 || frame.kind!=='data') process.exit(2);
    if (frame.row && typeof frame.row==='object') { const db=new DatabaseSync(join(root,'peer.db'));
      try { db.prepare('INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,?,?,?)')
        .run(frame.row.uuid,frame.row.category,frame.row.content,frame.row.created_at); } finally { db.close(); } }
    state.requests++; state.row=frame.row;
    const tmp=p+'.new'; writeFileSync(tmp,JSON.stringify(state),{mode:0o600,flag:'wx'}); renameSync(tmp,p);
    if (state.fail) process.exit(4);
    process.stdout.write(JSON.stringify({code:0}));\n`);
  const revision = commitFixture(source);
  mkdirSync(join(source, "node_modules/@spider"), { recursive: true, mode: 0o700 });
  symlinkSync("../../packages/db-core", join(source, "node_modules/@spider/db-core"));
  const tree = join(dir, "installed"); mkdirSync(tree, { mode: 0o700 });
  for (const path of nativeClosureRelPaths(process.platform, process.arch)) {
    const file = join(tree, path); mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const contents = path === "node_modules/better-sqlite3/lib/index.js" ? "module.exports = require('bindings');\n" :
      path === "node_modules/bindings/bindings.js" || path === "node_modules/sqlite-vec/index.cjs" ? "module.exports = 14;\n" :
      path.endsWith("/package.json") ? "{}" : "";
    writeFileSync(file, contents, { mode: 0o600 });
  }
  copyFileSync(join(peer, "handler.mjs"), join(root, "peer-handler.mjs"));
  const handler = createHash("sha256").update(readFileSync(join(peer, "handler.mjs"))).digest("hex");
  const cores: Record<string, string> = { [HUB]: "hub-core", [PEER]: "peer-core", [PEER2]: "peer2-core" };
  const installedBuilds = [HUB, ...configured].map(machine => ({ machine, core: cores[machine],
    tree: createHash("sha256").update(`synthetic-tree:${machine}`).digest("hex"), handler, node: fixtureNode }));
  writeFileSync(join(dir, "v14-fleet-pins.json"), JSON.stringify({ version: 1, revision, protocol: 1, installedBuilds }), { mode: 0o600 });
  writeFileSync(join(root, "events.json"), JSON.stringify({ opened: 0, drained: 0, closed: 0, hub: 0, moves: 0, metadata: 0 }), { mode: 0o600 });
  writeFileSync(join(root, "peer.json"), JSON.stringify({ requests: 0, row: null, launches: 0, moves: 0, hosting: 0, recovery: 0, fail }), { mode: 0o600 });
  return { source, root, out, revision, tree };
}

async function buildFixture(source: string, out: string, revision: string) {
  return (await buildV14Helper(source, out, revision)).sha256;
}
function runtimeOptions(out: string) {
  const dir = dirname(out), tree = join(dir, "installed");
  const pins = JSON.parse(readFileSync(join(dir, "v14-fleet-pins.json"), "utf8"));
  return { machine: HUB, nodePath: process.execPath, nodeSha256: fixtureNode.sha256,
    native: { tree, files: hashNativeClosure(tree, nativeClosureRelPaths(process.platform, process.arch)) },
    installedBuilds: pins.installedBuilds };
}
async function loadEntry(out: string) {
  // The generated bundle's loader is the boundary under test.
  const entry = await import(pathToFileURL(out).href);
  return entry.loadV14Helper(runtimeOptions(out));
}

it("old sync cannot start hosting and transfers a committed row", async () => {
  const { source, root, out, revision } = sourceFixture(14, false, "roundtrip");
  const fixture = join(process.cwd(), "packages/db-core/src/__tests__/fixtures/roam-v14-open.mjs");
  for (const name of ["hub.db", "peer.db"]) {
    const child = spawnSync(process.execPath, [fixture, process.env.ROAM_V14_SOURCE!, join(root, name), "global", root],
      { encoding: "utf8", env: { ...process.env, SPIDER_GLOBAL_ROOT: root } });
    if (child.status !== 0) throw new Error(`v14 fixture failed: ${child.stderr}`);
    expect(JSON.parse(child.stdout).version).toBe(14);
  }
  const hub = new Database(join(root, "hub.db"));
  hub.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,?,?,?)")
    .run("old-row-1", "preference", "committed-v14-row", 123);
  hub.close();
  const digest = await buildFixture(source, out, revision);
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  expect(createHash("sha256").update(readFileSync(out)).digest("hex")).toBe(digest);
  expect(existsSync(`${out}.closure`)).toBe(false);
  expect(runtimeOptions(out).installedBuilds.map((site: { machine: string }) => site.machine)).toEqual([HUB, PEER]);
  const entry = await loadEntry(out);
  const rows = await entry.runV14Sync(root, [PEER], join(root, "outcome.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 0 })]);
  expect(JSON.parse(readFileSync(join(root, "outcome.json"), "utf8"))).toEqual(rows);
  const peer = new Database(join(root, "peer.db"), { readonly: true });
  expect(peer.pragma("user_version", { simple: true })).toBe(14);
  expect(peer.prepare("SELECT uuid,category,content FROM global_memory WHERE uuid=?").get("old-row-1"))
    .toEqual({ uuid: "old-row-1", category: "preference", content: "committed-v14-row" });
  peer.close();
  expect(JSON.parse(readFileSync(join(root, "peer.json"), "utf8")))
    .toMatchObject({ requests: 1, launches: 0, moves: 0, hosting: 0, recovery: 0 });
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")))
    .toMatchObject({ opened: 1, drained: 1, closed: 1, hub: 0, moves: 0, metadata: 0 });
});

it("does not resume recovery when the synthetic peer exits with an error", async () => {
  const { source, root, out, revision } = sourceFixture(14, true);
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  const rows = await entry.runV14Sync(root, [PEER], join(root, "outcome.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 3 })]);
  expect(JSON.parse(readFileSync(join(root, "peer.json"), "utf8")))
    .toMatchObject({ requests: 1, recovery: 0, launches: 0, moves: 0, hosting: 0 });
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")))
    .toMatchObject({ opened: 1, drained: 1, closed: 1, hub: 0, moves: 0, metadata: 0 });
});

it("reports a completed empty round without inventing receipts", async () => {
  const { source, root, out, revision } = sourceFixture(14, false, "empty");
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  const rows = await entry.runV14Sync(root, [PEER], join(root, "outcome.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 0 })]);
});

it("classifies a malformed success receipt as unknown", async () => {
  const { source, root, out, revision } = sourceFixture(14, false, "malformed");
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  const rows = await entry.runV14Sync(root, [PEER], join(root, "outcome.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 3 })]);
});

it("syncs each peer in the approved whole roster", async () => {
  const { source, root, out, revision } = sourceFixture(14, false, "normal", [PEER, PEER2]);
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  const rows = await entry.runV14Sync(root, [PEER, PEER2], join(root, "outcome.json"));
  expect(rows.map((row: { machine: string; code: number }) => [row.machine, row.code])).toEqual([[PEER, 0], [PEER2, 0]]);
  expect(JSON.parse(readFileSync(join(root, "peer.json"), "utf8")).requests).toBe(2);
});

it("gates the complete cohort against read-only identity and reservations", async () => {
  const { source, root, out, revision } = sourceFixture();
  const { catalog, journal, approved } = cohortFiles(root);
  const before = [catalog, journal].map(path => createHash("sha256").update(readFileSync(path)).digest("hex"));
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  expect(entry.checkV14Cohort(root, catalog, journal, approved)).toMatchObject({ ok: true });
  expect([catalog, journal].map(path => createHash("sha256").update(readFileSync(path)).digest("hex"))).toEqual(before);
});

it.each([
  ["extra configured peer", "peer-set-mismatch"],
  ["missing approved peer", "peer-set-mismatch"],
  ["revoked configured peer", "peer-revoked"],
  ["mismatched core", "core-mismatch"],
  ["missing reservation", "reservation-unavailable"],
])("holds a cohort with %s", async (kind, reason) => {
  const { source, root, out, revision } = sourceFixture();
  const { catalog, journal, approved } = cohortFiles(root);
  if (kind === "extra configured peer") {
    const path = join(root, "roam/config.json"), config = JSON.parse(readFileSync(path, "utf8"));
    config.peers.push({ ...config.peers[0], machineId: PEER2, alias: "other" });
    writeFileSync(path, JSON.stringify(config));
  }
  if (kind === "missing approved peer") approved.pop();
  if (kind === "mismatched core") approved[1].core = "different-core";
  if (kind === "revoked configured peer" || kind === "missing reservation") {
    const db = new Database(journal); db.pragma("synchronous=OFF");
    if (kind === "revoked configured peer") db.prepare("INSERT INTO roam_machine_revocations VALUES (?)").run(PEER);
    else db.prepare("DELETE FROM roam_peer_reservations").run();
    db.close();
  }
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  expect(entry.checkV14Cohort(root, catalog, journal, approved)).toMatchObject({ ok: false, reason });
});

it("uses native dependencies from the approved installed tree", async () => {
  const { source, root, out, revision } = sourceFixture(14, false, "normal", [PEER], true);
  await buildFixture(source, out, revision);
  expect(existsSync(`${out}.closure`)).toBe(false);
  const entry = await loadEntry(out);
  const rows = await entry.runV14Sync(root, [PEER], join(root, "outcome.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 0 })]);
});

it("resolves the old database runtime's lazy native dependency from the approved tree", async () => {
  const { source, root, out, revision } = sourceFixture(14, false, "normal", [PEER], false, true);
  await buildFixture(source, out, revision);
  expect(existsSync(`${out}.closure`)).toBe(false);
  const entry = await loadEntry(out);
  const rows = await entry.runV14Sync(root, [PEER], join(root, "outcome.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 0 })]);
});

it("refuses a changed dependency before loading the old runtime", async () => {
  const { source, root, out, revision, tree } = sourceFixture(14, false, "normal", [PEER], true);
  await buildFixture(source, out, revision);
  const approved = runtimeOptions(out);
  writeFileSync(join(tree, "node_modules/bindings/bindings.js"), "module.exports = 15;\n");
  // The generated bundle's loader is the boundary under test.
  const entry = await import(pathToFileURL(out).href);
  expect(() => entry.loadV14Helper(approved)).toThrow("native-closure-mismatch");
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")).opened).toBe(0);
});

it("rechecks the dependency closure immediately before sync", async () => {
  const { source, root, out, revision, tree } = sourceFixture(14, false, "normal", [PEER], true);
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  writeFileSync(join(tree, "node_modules/bindings/bindings.js"), "module.exports = 15;\n");
  await expect(entry.runV14Sync(root, [PEER], join(root, "outcome.json"))).rejects.toThrow("native-closure-mismatch");
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")).opened).toBe(0);
});

it("refuses an ambient dependency outside the pinned closure", async () => {
  const { source, root, out, revision, tree } = sourceFixture(14, false, "normal", [PEER], true);
  writeFileSync(join(tree, "node_modules/better-sqlite3/lib/index.js"), "module.exports = require('ambient-fixture');\n");
  const ambient = join(source, "..", "node_modules/ambient-fixture"); mkdirSync(ambient, { recursive: true, mode: 0o700 });
  writeFileSync(join(ambient, "package.json"), '{"name":"ambient-fixture","version":"1.0.0","main":"index.cjs"}');
  writeFileSync(join(ambient, "index.cjs"), "module.exports = 14;\n");
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  await expect(entry.runV14Sync(root, [PEER], join(root, "outcome.json"))).rejects.toThrow("v14-dependency-escape");
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")).opened).toBe(0);
});

it("rejects v15 from a different source closure", async () => {
  const { source, out, revision } = sourceFixture();
  const other = join(source, "..", "foreign-db"); mkdirSync(other, { mode: 0o700 });
  writeFileSync(join(other, "package.json"), '{"name":"@spider/db-core","type":"module","exports":"./index.js"}');
  writeFileSync(join(other, "index.js"), "export const SCHEMA_VERSION = 15;\n");
  const link = join(source, "node_modules/@spider/db-core"); unlinkSync(link); symlinkSync(other, link);
  await expect(buildFixture(source, out, revision)).rejects.toThrow();
});

it("holds an agent whose journal would resume recovery even on an error", async () => {
  const { source, root, out, revision } = sourceFixture();
  const { journal } = cohortFiles(root);
  const db = new Database(journal); db.pragma("synchronous=OFF");
  db.prepare("INSERT INTO roam_operations(operation_id,machine_id,kind,digest) VALUES (?,?,?,?)").run("old-provision", PEER, "provision-cli", "digest");
  db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,?,?)")
    .run("old-provision", "provision-completed", "{}");
  db.close();
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  expect(entry.checkV14Handler(journal)).toMatchObject({ ok: false, reason: "handler-recovery-pending" });
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")).opened).toBe(0);
  expect(JSON.parse(readFileSync(join(root, "peer.json"), "utf8")).requests).toBe(0);
});

it("holds an agent with an unexpected operation journal trigger", async () => {
  const { source, root, out, revision } = sourceFixture();
  const { journal } = cohortFiles(root);
  const db = new Database(journal); db.pragma("synchronous=OFF");
  db.exec(`CREATE TABLE unrelated (value TEXT);
    CREATE TRIGGER unexpected AFTER INSERT ON roam_operation_actions BEGIN INSERT INTO unrelated VALUES ('drift'); END;`);
  db.close();
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  expect(entry.checkV14Handler(journal)).toMatchObject({ ok: false, reason: "handler-journal-unqualified" });
});

it("inspects checkpointed WAL-mode evidence without creating sidecars", async () => {
  const { source, root, out, revision } = sourceFixture();
  const { catalog, journal, approved } = cohortFiles(root);
  const { before, after } = stores();
  for (const file of [catalog, journal, before, after]) {
    const db = new Database(file); db.pragma("journal_mode=WAL"); db.close();
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);
  }
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  expect(entry.checkV14Cohort(root, catalog, journal, approved)).toMatchObject({ ok: true });
  expect(entry.checkV14Handler(journal)).toMatchObject({ ok: true });
  expect(entry.classifyV14Changes(before, after)).toMatchObject({ ok: true });
  for (const file of [catalog, journal, before, after]) {
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);
  }
});

it("ships the cold-copy classifier with the pinned helper", async () => {
  const { source, out, revision } = sourceFixture();
  const { before, after } = stores();
  const db = new Database(after); db.pragma("synchronous=OFF");
  db.prepare("UPDATE private_state SET value='drift' WHERE id=1").run(); db.close();
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  expect(typeof entry.classifyV14Changes).toBe("function");
  expect(entry.classifyV14Changes(before, after)).toMatchObject({ ok: false, reason: "unapproved-table-change" });
});

it("classifies vector index changes using the pinned synthetic extension", async () => {
  const { source, out, revision, tree } = sourceFixture(14, false, "normal", [PEER], false, true);
  for (const path of nativeClosureRelPaths(process.platform, process.arch).filter(path => path.startsWith("node_modules/sqlite-vec")))
    copyFileSync(join(process.cwd(), path), join(tree, path));
  const { before, after } = stores();
  let db = new Database(before); db.pragma("synchronous=OFF"); db.loadExtension(getLoadablePath());
  db.exec("CREATE VIRTUAL TABLE vectors USING vec0(embedding float[384])");
  db.prepare("INSERT INTO vectors(rowid,embedding) VALUES (?,?)").run(1n, Buffer.alloc(384 * 4)); db.close();
  const staged = `${after}.new`; copyFileSync(before, staged); renameSync(staged, after);
  db = new Database(after); db.pragma("synchronous=OFF"); db.loadExtension(getLoadablePath());
  db.prepare("DELETE FROM vectors WHERE rowid=1").run(); db.close();
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  const result = entry.classifyV14Changes(before, after);
  expect(result.ok).toBe(true);
  expect(result.tables.find((table: { name: string }) => table.name === "vectors"))
    .toMatchObject({ allowed: true, changed: true, before: { rows: 1 }, after: { rows: 0 } });
});

it("classifies v14 FTS index changes without masking unrelated tables", async () => {
  const classify = await packagedClassifier();
  const { before, after } = stores();
  let db = new Database(before); db.pragma("synchronous=OFF");
  db.exec(`CREATE VIRTUAL TABLE memory_fts USING fts5(uuid UNINDEXED,category,content,link);
    INSERT INTO memory_fts(rowid,uuid,category,content) VALUES (1,'old-1','preference','before');`);
  db.close();
  const staged = `${after}.new`; copyFileSync(before, staged); renameSync(staged, after);
  db = new Database(after); db.pragma("synchronous=OFF");
  db.exec("DELETE FROM memory_fts WHERE rowid=1; INSERT INTO memory_fts(rowid,uuid,category,content) VALUES (1,'old-1','preference','after');");
  db.close();
  const result = classify(before, after);
  expect(result.ok).toBe(true);
  expect(result.tables.find((table: { name: string }) => table.name === "memory_fts"))
    .toMatchObject({ allowed: true, changed: true });
  expect(result.tables.find((table: { name: string }) => table.name === "memory_fts_data"))
    .toMatchObject({ allowed: true, changed: true });
  expect(result.tables.find((table: { name: string }) => table.name === "private_state"))
    .toMatchObject({ allowed: false, changed: false });
});

it("refuses use when installed builds and handler pins are absent", async () => {
  const { source, out, revision } = sourceFixture();
  await buildFixture(source, out, revision);
  const options = runtimeOptions(out);
  // The generated bundle's loader is the boundary under test.
  const entry = await import(pathToFileURL(out).href);
  expect(() => entry.loadV14Helper({ ...options, installedBuilds: undefined })).toThrow("fleet-pins-required");
});

it("refuses an incomplete peer handler pin", async () => {
  const { source, out, revision } = sourceFixture();
  const file = join(source, "..", "v14-fleet-pins.json"), pins = JSON.parse(readFileSync(file, "utf8"));
  pins.installedBuilds[1].handler = null;
  writeFileSync(file, JSON.stringify(pins));
  await buildFixture(source, out, revision);
  await expect(loadEntry(out)).rejects.toThrow("fleet-pins-required");
});

it("holds when the approved core differs from the fleet pin", async () => {
  const { source, root, out, revision } = sourceFixture();
  const { catalog, journal, approved } = cohortFiles(root);
  const file = join(source, "..", "v14-fleet-pins.json"), pins = JSON.parse(readFileSync(file, "utf8"));
  pins.installedBuilds[1].core = "different-core";
  writeFileSync(file, JSON.stringify(pins));
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  expect(entry.checkV14Cohort(root, catalog, journal, approved)).toMatchObject({ ok: false, reason: "fleet-pin-mismatch" });
});

it("rejects an unpinned peer before opening the old runtime", async () => {
  const { source, root, out, revision } = sourceFixture();
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  await expect(entry.runV14Sync(root, [PEER2], join(root, "outcome.json"))).rejects.toThrow("v14-peer-pin-required");
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")).opened).toBe(0);
});

it("rejects a wrong full revision before producing a package", async () => {
  const { source, out } = sourceFixture();
  await expect(buildFixture(source, out, "0".repeat(40))).rejects.toThrow("revision");
});

it("rejects v15 resolution before opening the runtime", async () => {
  const { source, root, out, revision } = sourceFixture(15);
  await buildFixture(source, out, revision);
  // Loading the freshly built bundle must not open the fixture's runtime.
  const entry = await loadEntry(out);
  await expect(entry.runV14Sync(root, [PEER], join(root, "outcome.json"))).rejects.toThrow("v14-schema-required");
  expect(JSON.parse(readFileSync(join(root, "events.json"), "utf8")).opened).toBe(0);
});

function cohortFiles(root: string) {
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const peer = { machineId: PEER, alias: "peer", node: "/synthetic/node", pi: "/synthetic/pi", cli: "/synthetic/cli",
    core: "/synthetic/core", globalRoot: "/synthetic/root", agentDir: "/synthetic/agent" };
  writeFileSync(join(root, "roam/config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB,
    peers: [peer], coreUnit: "fixture.service" }), { mode: 0o600 });
  writeFileSync(join(root, "roam/machine.json"), JSON.stringify({ machineId: HUB }), { mode: 0o600 });
  const catalog = join(root, "catalog.db"), journal = join(root, "journal.db");
  let db = new Database(catalog); db.pragma("synchronous=OFF");
  db.exec(`PRAGMA user_version=14; CREATE TABLE roam_meta (id INTEGER PRIMARY KEY,machine_id TEXT);`);
  db.prepare("INSERT INTO roam_meta VALUES (1,?)").run(HUB); db.close(); chmodSync(catalog, 0o600);
  db = new Database(journal); db.pragma("synchronous=OFF");
  db.exec(`CREATE TABLE roam_operations (operation_id TEXT PRIMARY KEY,machine_id TEXT,expected_epoch INTEGER,kind TEXT,digest TEXT,result_json TEXT,references_json TEXT,released INTEGER DEFAULT 0,completed_at INTEGER);
    CREATE TABLE roam_operation_actions (seq INTEGER PRIMARY KEY AUTOINCREMENT,operation_id TEXT,action TEXT,result_json TEXT);
    CREATE TABLE roam_relocate_stop_checks (seq INTEGER PRIMARY KEY AUTOINCREMENT,move_id TEXT,recorded_at INTEGER,result_json TEXT);
    CREATE TABLE roam_journal_sweep (id INTEGER PRIMARY KEY,completed_at INTEGER,operation_id TEXT);
    CREATE INDEX roam_operation_actions_id ON roam_operation_actions(operation_id,seq);
    CREATE INDEX roam_relocate_stop_checks_move ON roam_relocate_stop_checks(move_id,seq);
    CREATE INDEX roam_relocate_stop_checks_retention ON roam_relocate_stop_checks(recorded_at);
    CREATE INDEX roam_operations_completed ON roam_operations(completed_at);
    CREATE INDEX roam_operations_retention ON roam_operations(completed_at,operation_id);
    CREATE TABLE roam_peer_reservations (alias_key TEXT,machine_id TEXT,operation_id TEXT,reservation_json TEXT);
    CREATE TABLE roam_machine_revocations (machine_id TEXT);`);
  const reservation = { version: 1, hubMachineId: HUB, machineId: PEER, alias: "peer", operationId: "enroll-1",
    core: { local: "hub-core", remote: "peer-core" }, paths: { node: peer.node, core: peer.core, globalRoot: peer.globalRoot,
      npmPrefix: "/synthetic/npm", agentDir: peer.agentDir } };
  db.prepare("INSERT INTO roam_peer_reservations VALUES (?,?,?,?)").run("peer", PEER, "enroll-1", JSON.stringify(reservation));
  db.close(); chmodSync(journal, 0o600);
  return { catalog, journal, approved: [{ id: HUB, core: "hub-core" }, { id: PEER, core: "peer-core" }] };
}

function stores() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "v14-diff-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const before = join(dir, "before.db"), after = join(dir, "after.db");
  const db = new Database(before); db.pragma("synchronous=OFF");
  db.exec(`PRAGMA user_version=14;
    CREATE TABLE todos (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT);
    CREATE TABLE private_state (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT);
    INSERT INTO todos VALUES (1, 'old');
    INSERT INTO private_state VALUES (1, 'safe');`);
  db.close();
  chmodSync(before, 0o600);
  copyFileSync(before, after);
  return { before, after };
}

async function packagedClassifier() {
  const { source, out, revision } = sourceFixture();
  await buildFixture(source, out, revision);
  const entry = await loadEntry(out);
  return entry.classifyV14Changes;
}

it("classifies a changed sync table by row count and digest", async () => {
  const classify = await packagedClassifier();
  const { before, after } = stores();
  const db = new Database(after);
  db.prepare("UPDATE todos SET text=? WHERE id=1").run("new"); db.close();
  const result = classify(before, after);
  expect(result.ok).toBe(true);
  const todo = result.tables.find((table: { name: string }) => table.name === "todos");
  expect(todo).toMatchObject({ name: "todos", changed: true, allowed: true, before: { rows: 1 }, after: { rows: 1 } });
  expect(todo.before.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(todo.after.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(todo.before.sha256).not.toBe(todo.after.sha256);
  expect(result.tables.find((table: { name: string }) => table.name === "private_state"))
    .toMatchObject({ changed: false, allowed: false, before: { rows: 1 }, after: { rows: 1 } });
});

it("holds an unrelated same-count change", async () => {
  const classify = await packagedClassifier();
  const { before, after } = stores();
  const db = new Database(after);
  db.prepare("UPDATE private_state SET value=? WHERE id=1").run("unsafe"); db.close();
  const result = classify(before, after);
  expect(result.ok).toBe(false);
  expect(result.tables.find((table: { name: string }) => table.name === "private_state"))
    .toMatchObject({ changed: true, allowed: false, before: { rows: 1 }, after: { rows: 1 } });
});

it("classifies sequence changes separately for each owning table", async () => {
  const classify = await packagedClassifier();
  const { before, after } = stores();
  const db = new Database(after);
  db.prepare("INSERT INTO todos(text) VALUES (?)").run("added"); db.close();
  const result = classify(before, after);
  expect(result.ok).toBe(true);
  expect(result.tables.find((table: { name: string }) => table.name === "sqlite_sequence/todos"))
    .toMatchObject({ allowed: true, changed: true });
  expect(result.tables.find((table: { name: string }) => table.name === "sqlite_sequence/private_state"))
    .toMatchObject({ allowed: false, changed: false });
});

it("refuses a validation copy with a dangling WAL link", async () => {
  const classify = await packagedClassifier();
  const { before, after } = stores();
  symlinkSync("missing-sidecar", `${before}-wal`);
  expect(() => classify(before, after)).toThrow("unsafe-validation-copy");
});

it("refuses to compare a copy to itself", async () => {
  const classify = await packagedClassifier();
  const { before } = stores();
  expect(() => classify(before, before)).toThrow("independent-validation-copies-required");
});

it("holds schema drift even when ordinary rows are unchanged", async () => {
  const classify = await packagedClassifier();
  const { before, after } = stores();
  const db = new Database(after);
  db.exec("CREATE TABLE private_extra (value TEXT)"); db.close();
  const result = classify(before, after);
  expect(result).toMatchObject({ ok: false, reason: "schema-change" });
  expect(result.schema.before).toMatch(/^[a-f0-9]{64}$/);
  expect(result.schema.after).toMatch(/^[a-f0-9]{64}$/);
  expect(result.schema.before).not.toBe(result.schema.after);
});

it("holds an unrelated table's sequence drift", async () => {
  const classify = await packagedClassifier();
  const { before, after } = stores();
  const db = new Database(after);
  db.prepare("UPDATE sqlite_sequence SET seq=4 WHERE name='private_state'").run(); db.close();
  const result = classify(before, after);
  expect(result.ok).toBe(false);
  expect(result.tables.find((table: { name: string }) => table.name === "sqlite_sequence/private_state"))
    .toMatchObject({ allowed: false, changed: true });
});

it('provisions the shared helper with the installed policy, not a bundled native tree',async()=>{
  const {source,out,revision,root}=sourceFixture(14,false,'normal',[PEER],true);
  const target=join(root,'release');mkdirSync(target,{mode:0o700});
  const file='v14-sync.mjs',loader=join(target,file),{sha256,size,treeSha256}=await buildV14Helper(source,loader,revision);
  const options=runtimeOptions(out),nodePath=nodeFs.realpathSync(process.execPath);
  const row={platform:process.platform as 'darwin'|'linux',arch:process.arch as 'arm64'|'x64',nodePath,nativeFrom:'policy' as const};
  const pins={[HUB]:{...row,sha256},[PEER]:{...row,sha256}};
  const index=Buffer.from(JSON.stringify({v:2,source:{revision,treeSha256},js:{file,sha256,size},helpers:[row]}));
  const helperManifestSha256=createHash('sha256').update(index).digest('hex');
  writeFileSync(join(target,'v14-helpers.json'),index,{mode:0o600});
  const manifest=Buffer.from(JSON.stringify({entries:[{path:file,sha256,size},{path:'v14-helpers.json',size:index.length,sha256:helperManifestSha256}]}));
  const manifestSha256=createHash('sha256').update(manifest).digest('hex');
  const provision=()=>provisionSyncHelper({stage:target,machine:HUB,cohort:[HUB,PEER],helpers:pins,manifest,manifestSha256,helperManifestSha256,
    packageDir:options.native.tree,nodeSha256:options.nodeSha256,native:options.native,installedBuilds:options.installedBuilds});
  const local=provision();expect(provision()).toEqual(local);
  expect(local.file).toBe(loader);
  expect(nodeFs.readdirSync(target).sort()).toEqual(['v14-helpers.json','v14-sync.mjs']);
  const script=`import {pathToFileURL} from 'node:url';import {readFileSync} from 'node:fs';
    const {file,options}=JSON.parse(readFileSync(0,'utf8'));
    const entry=await import(pathToFileURL(file));
    process.stdout.write(typeof entry.loadV14Helper(options).runV14Sync)`;
  const result=spawnSync(nodePath,['--input-type=module','-e',script],{input:JSON.stringify(local),
    env:{},encoding:'utf8',timeout:10000});
  expect(result.status,result.stderr).toBe(0);expect(result.stdout).toBe('function');
  const store=join(root,'stream.db'),db=new Database(store);
  const cached={machineId:PEER,observedAt:101,connected:true,lastSyncAt:115,failure:null,
    cursors:[{storeKey:'global',stream:PEER,through:0}]};
  const localValue=(observation:unknown)=>`spider-local:sync-peer:${JSON.stringify([PEER,{observation}])}`;
  try {
    db.exec(`PRAGMA user_version=14;
      CREATE TABLE roam_meta(id INTEGER, machine_id TEXT, stream_id TEXT, store_key TEXT);
      CREATE TABLE roam_cursors(peer_machine TEXT,peer_stream TEXT,last_seq INTEGER);
      CREATE TABLE roam_changes(seq INTEGER);
      CREATE TABLE roam_receipts(peer_machine TEXT,peer_stream TEXT,after_seq INTEGER,batch_id TEXT);`);
    db.prepare('INSERT INTO roam_meta VALUES (1,?,?,?)').run(HUB,PEER,'global');
    db.prepare('INSERT INTO roam_cursors VALUES (?,?,?)').run(PEER,HUB,0);
    db.prepare('INSERT INTO roam_cursors VALUES (?,?,?)').run('',localValue(cached),0);
    db.prepare('INSERT INTO roam_cursors VALUES (?,?,?)').run('','spider-local:other:["private",42]',0);
  } finally {db.close();}
  chmodSync(store,0o600);
  const before=readFileSync(store);
  const child=()=>readPinnedStreams(local,[store]);
  const cursors=[{sender:PEER,stream:HUB,through:0}];
  const empty=createHash('sha256').update('[]').digest('hex');
  expect(child()).toEqual([{key:'global',stream:PEER,head:0,cursors,changes:[],receipts:[],digests:{
    changesSha256:empty,receiptsSha256:empty,originsSha256:empty,historySha256:expect.stringMatching(/^[0-9a-f]{64}$/),
    cursorsSha256:createHash('sha256').update(JSON.stringify(cursors)).digest('hex'),
  }}]);
  const window={machine:PEER,startedAt:100,finishedAt:120,code:0,reason:'complete',common:['global']};
  const status=()=>readPinnedStatuses(local,[store],[window]);
  expect(status()).toEqual([{machine:PEER,lastSyncAt:115,connected:true,backlog:0,observedAt:expect.any(Number)}]);
  expect(readFileSync(store)).toEqual(before);
  const change=(sql:string,...values:unknown[])=>{const copy=new Database(store);try{copy.prepare(sql).run(...values);}finally{copy.close();}};
  const other=join(root,'after.db');writeFileSync(other,before,{mode:0o600});
  const changes=()=>checkPinnedChanges(local,[{before:store,after:other}]);
  expect(changes()).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
  const altered=new Database(other);altered.exec('CREATE TABLE unauthorized (id TEXT)');altered.close();
  expect(changes).toThrow('sync-changes-unverified');
  const journal=join(root,'private-journal.db'),operations=new Database(journal);
  operations.exec(`CREATE TABLE roam_operations(operation_id TEXT,kind TEXT,result_json TEXT,completed_at INTEGER);
    CREATE TABLE roam_operation_actions(operation_id TEXT,result_json TEXT);
    CREATE TABLE freeze_journal(state TEXT);`);
  chmodSync(journal,0o600);
  const ready=()=>readPinnedReadiness(local,[store],journal);
  try {
    expect(ready()).toEqual({keys:['global'],pending:{map:0,operation:0,move:0}});
    change('INSERT INTO roam_cursors VALUES (?,?,?)','','spider-local:mapping-intent:["a",{}]',0);
    operations.exec(`INSERT INTO roam_operations VALUES ('x','move',NULL,NULL);INSERT INTO freeze_journal VALUES ('frozen')`);
    expect(ready()).toEqual({keys:['global'],pending:{map:1,operation:1,move:2}});
    operations.exec('DROP TABLE roam_operations');expect(ready).toThrow();
  } finally {operations.close();}
  change('INSERT INTO roam_changes VALUES (?)',1);
  expect(status()[0].backlog).toBe(1);
  const repo=join(root,'repo.db');writeFileSync(repo,before,{mode:0o600});
  const repoDb=new Database(repo);
  try {repoDb.exec(`UPDATE roam_meta SET store_key='repo:main',stream_id='${PEER2}'; DELETE FROM roam_cursors; INSERT INTO roam_changes VALUES (3)`);}
  finally {repoDb.close();}
  expect(readPinnedStatuses(local,[store,repo],[window])[0].backlog).toBe(1);
  for(const row of [{...cached,observedAt:90},{...cached,connected:false},{...cached,lastSyncAt:130},{...cached,cursors:[]},
    {...cached,cursors:[...cached.cursors,...cached.cursors]},{...cached,cursors:[{...cached.cursors[0],through:2}]}]){
    change("UPDATE roam_cursors SET peer_stream=? WHERE peer_machine='' AND peer_stream LIKE 'spider-local:sync-peer:%'",localValue(row));
    expect(status).toThrow('delivery-reader-failed');
  }
  change('INSERT INTO roam_cursors VALUES (?,?,?)','','not-local',0);
  expect(child).toThrow('delivery-reader-failed');
  writeFileSync(`${store}-wal`,'unsettled',{mode:0o600});
  expect(child).toThrow();
  unlinkSync(`${store}-wal`);
  writeFileSync(loader,'changed');expect(provision).toThrow('sync-helper');
  expect(child).toThrow();
});


it('the pinned sync child rechecks the cohort before its single scoped write',async()=>{
  const {source,root,out,revision}=sourceFixture(14,false,'normal',[PEER],true);
  const {catalog,journal}=cohortFiles(root);
  const grant={file:out,sha256:await buildFixture(source,out,revision),options:runtimeOptions(out)};
  const config=join(root,'roam/config.json'),original=readFileSync(config);
  const evidence={root,catalog,journal,configSha256:createHash('sha256').update(original).digest('hex')};
  const output=join(root,'sync-result.json');
  const requests=()=>JSON.parse(readFileSync(join(root,'peer.json'),'utf8')).requests;
  checkPinnedHandler(grant,journal);
  expect(checkPinnedCohort(grant,evidence)).toBe(evidence.configSha256);
  writeFileSync(config,Buffer.concat([original,Buffer.from(' ')]));
  expect(()=>runPinnedSync(grant,evidence,output)).toThrow();
  expect(existsSync(output)).toBe(false);
  expect(requests()).toBe(0);
  writeFileSync(config,original);
  const rows=runPinnedSync(grant,evidence,output);
  expect(rows).toEqual([expect.objectContaining({machine:PEER,code:0})]);
  expect(JSON.parse(readFileSync(output,'utf8'))).toEqual(rows);
  expect(()=>runPinnedSync(grant,evidence,output)).toThrow();
  expect(requests()).toBe(1);
  expect(JSON.parse(readFileSync(join(root,'events.json'),'utf8'))).toMatchObject({opened:1,drained:1,closed:1});
});

it('reopens v14 health without starting the runtime or accepting stale or incomplete peers',async()=>{
  const {source,root,out,revision}=sourceFixture(14,false,'normal',[PEER],true);
  cohortFiles(root);
  const grant={file:out,sha256:await buildFixture(source,out,revision),options:runtimeOptions(out)};
  const now=Date.now(),peer={machineId:PEER,lastSyncAt:now,observationAgeMs:1,connected:true,failure:null,backlog:0};
  const status={enabled:true,cached:true,available:true,complete:true,homeConflicts:[],diagnostics:[],peers:[peer]};
  const read=(sample:unknown)=>{
    writeFileSync(join(root,'health.json'),JSON.stringify(sample),{mode:0o600});
    return readPinnedHealth(grant,root,HUB);
  };
  expect(read(status)).toEqual({machine:HUB,connected:[PEER],backlog:0});
  for(const change of [{connected:false},{backlog:1},{backlog:null},{observationAgeMs:120001},{lastSyncAt:null},{machineId:HUB}])
    expect(()=>read({...status,peers:[{...peer,...change}]})).toThrow();
  for(const change of [{complete:false},{peers:[]},{peers:[peer,peer]},{diagnostics:[{severity:'block'}]}])
    expect(()=>read({...status,...change})).toThrow();
  expect(JSON.parse(readFileSync(join(root,'events.json'),'utf8')).opened).toBe(0);
});
