import fs, { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { testTmpDir } from "@spider/intercom/test-support";
import { openDb } from "../db";
import { migrate } from "../migrate";
import { fenceReplicaForMapping } from "../roam/apply";
import { replicaPath } from "../roam/catalog";
import { readLocal, writeLocal } from "../roam/local-state";
import * as ledgerSeed from "../roam/ledger-seed";
import { writeRoamMachineRole } from "../roam/machine-role";
import { linkLegacyCutoverStore } from "../roam/repo-map";
import { readStoreLink } from "../roam/store-links";

const machine = "11111111-1111-4111-8111-111111111111";
const otherMachine = "22222222-2222-4222-8222-222222222222";
const key = "repo:previous" as const;
const hintKind = "mapping-fence-target";
interface Hint { file: string; device: string; inode: string; clearOnCancel: boolean }

function fixture(role: "hub" | "box" = "hub") {
  const root = mkdtempSync(join(realpathSync(testTmpDir()), "device-proof-"));
  let close = () => {};
  onTestFinished(() => { close(); rmSync(root, { force: true, recursive: true }); });
  const roam = join(root, "roam"), cwd = join(root, "checkout"), file = join(cwd, ".spider", "repo.db");
  mkdirSync(roam, { mode: 0o700 });
  mkdirSync(dirname(file), { recursive: true });
  const hubMachineId = role === "hub" ? machine : otherMachine;
  writeFileSync(join(roam, "config.json"), JSON.stringify({ role, machineId: machine, hubMachineId }), { mode: 0o600 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: machine }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  close = () => db.close();
  migrate(db, "global", { machineId: machine, globalRoot: root });
  writeRoamMachineRole(db, { version: 1, role, machineId: machine, hubMachineId });
  db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("previous", cwd);
  writeLocal(db, "mapping-redirect", key, file);
  const checkout = openDb(file);
  try {
    migrate(checkout, "repo", { machineId: machine, globalRoot: root });
    checkout.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
  } finally { checkout.close(); }
  const replicaFile = replicaPath(db, key);
  mkdirSync(dirname(replicaFile), { recursive: true, mode: 0o700 });
  const replica = openDb(replicaFile);
  try {
    migrate(replica, "repo", { machineId: machine, globalRoot: root });
    replica.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
    const stat = lstatSync(file, { bigint: true });
    const device = String(stat.dev) === "0" ? "1" : "0";
    fenceReplicaForMapping(replica, key, { file, device, inode: String(stat.ino), clearOnCancel: false });
  } finally { replica.close(); }
  const editReplica = (fn: (replica: ReturnType<typeof openDb>) => void) => {
    const replica = openDb(replicaFile, { fileMustExist: true });
    try { fn(replica); } finally { replica.close(); }
  };
  const hint = () => {
    let value: Hint | undefined;
    editReplica(replica => { value = readLocal<Hint>(replica, hintKind, key); });
    return value!;
  };
  return { db, file, replicaFile, editReplica, hint };
}

it("converts a checkout with a renumbered device without writing the replica", () => {
  const f = fixture(), old = f.hint(), current = lstatSync(f.file, { bigint: true });
  expect(old.device).not.toBe(String(current.dev));
  f.editReplica(replica => replica.exec(`CREATE TRIGGER reject_hint_delete BEFORE DELETE ON roam_cursors
    WHEN OLD.peer_stream LIKE 'spider-local:mapping-fence-target:%'
    BEGIN SELECT RAISE(ABORT, 'unexpected replica write'); END`));
  const link = linkLegacyCutoverStore(f.db, key, "hub");
  expect(link).toMatchObject({ file: f.file, dev: String(current.dev), ino: String(current.ino) });
  expect(f.hint()).toEqual(old);
  expect(readStoreLink(f.db, key)).toMatchObject({ file: f.file });
});

it("converts a box checkout with a stale-device replica", () => {
  const f = fixture("box"), old = f.hint();
  const link = linkLegacyCutoverStore(f.db, key, "box");
  expect(link).toMatchObject({ file: f.replicaFile, storage: "private" });
  const archived = openDb(join(dirname(f.replicaFile), `.cutover-retired-${basename(f.replicaFile)}`), { fileMustExist: true });
  try { expect(readLocal(archived, hintKind, key)).toEqual(old); } finally { archived.close(); }
  expect(readStoreLink(f.db, key)).toMatchObject({ file: f.replicaFile, storage: "private" });
});

it("leaves an exact-device hint unchanged and does not write the replica", () => {
  const f = fixture(), old = f.hint(), current = { ...old, device: String(lstatSync(f.file, { bigint: true }).dev) };
  f.editReplica(replica => {
    writeLocal(replica, hintKind, key, current);
    replica.exec(`CREATE TRIGGER refuse_hint BEFORE INSERT ON roam_cursors
      WHEN NEW.peer_stream LIKE 'spider-local:mapping-fence-target:%'
      BEGIN SELECT RAISE(ABORT, 'unexpected replica write'); END`);
  });
  expect(linkLegacyCutoverStore(f.db, key, "hub")).toMatchObject({ file: f.file });
  expect(f.hint()).toEqual(current);
});

it.each(["inode", "path", "machine", "key", "fence"] as const)("refuses a stale device with a different %s", variant => {
  const f = fixture(), old = f.hint();
  f.editReplica(replica => {
    if (variant === "inode") writeLocal(replica, hintKind, key, { ...old, inode: old.inode + "1" });
    if (variant === "path") writeLocal(replica, hintKind, key, { ...old, file: `${old.file}.other` });
    if (variant === "machine") replica.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(otherMachine);
    if (variant === "key") replica.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run("repo:other");
    if (variant === "fence") replica.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").run();
  });
  const before = f.hint();
  expect(() => linkLegacyCutoverStore(f.db, key, "hub")).toThrow(/ambiguous authority/i);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
});

it.each([
  ["before", "inode", 4], ["after", "inode", 5], ["before", "owner", 4], ["after", "device", 5], ["after", "type", 5],
] as const)("refuses an unsafe checkout %s proof (%s)", (_when, field, targetVisit) => {
  const f = fixture(), before = f.hint();
  const original = fs.lstatSync;
  let visits = 0, injected = false;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
    const result = original(path, options as { bigint: true });
    if (String(path) === f.file && ++visits === targetVisit) {
      injected = true;
      const changed = field === "inode" ? { ino: result.ino + 1n } : field === "owner" ? { uid: result.uid + 1n } :
        field === "type" ? { isFile: () => false, isSymbolicLink: () => true } : { dev: result.dev + 1n };
      return Object.assign(Object.create(Object.getPrototypeOf(result)), result, changed);
    }
    return result;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(() => linkLegacyCutoverStore(f.db, key, "hub")).toThrow(/ambiguous authority.*identity unproved/i);
  expect(injected).toBe(true);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
});

it("refuses a checkout whose real path differs", () => {
  const f = fixture(), before = f.hint(), original = fs.realpathSync;
  let injected = false;
  const spy = vi.spyOn(fs, "realpathSync").mockImplementation(((path: fs.PathLike, options?: any) => {
    const result = original(path, options as any);
    if (String(path) === f.file) { injected = true; return `${result}.other`; }
    return result;
  }) as typeof fs.realpathSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(() => linkLegacyCutoverStore(f.db, key, "hub")).toThrow(/ambiguous authority.*identity unproved/i);
  expect(injected).toBe(true);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
});

it("leaves the replica unchanged if checkout conversion rolls back", () => {
  const f = fixture(), before = f.hint(), checkout = openDb(f.file);
  try {
    checkout.prepare("UPDATE roam_meta SET store_key=NULL WHERE id=1").run();
  } finally { checkout.close(); }
  const spy = vi.spyOn(ledgerSeed, "assignStoreKey").mockImplementation(() => { throw new Error("assignment refused"); });
  onTestFinished(() => spy.mockRestore());
  expect(() => linkLegacyCutoverStore(f.db, key, "hub")).toThrow(/assignment refused/);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
  spy.mockRestore();
  expect(linkLegacyCutoverStore(f.db, key, "hub")).toMatchObject({ file: f.file });
  expect(f.hint()).toEqual(before);
});

it("leaves the replica unchanged for an unfinished pending merge", () => {
  const f = fixture(), before = f.hint();
  f.editReplica(replica => replica.exec(`INSERT INTO roam_changes
    (change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,schema_version,body_json)
    SELECT 'change','memory','row','delete',1,0,machine_id,stream_id,15,NULL FROM roam_meta WHERE id=1`));
  const pending = { kind: "repo", identity: "previous", target_path: dirname(dirname(f.file)), store_key: key, command_json: null };
  expect(() => linkLegacyCutoverStore(f.db, key, "hub", pending)).toThrow(/old checkout merge is unfinished/i);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
});

it("refuses a pending merge that lacks a replica version", () => {
  const f = fixture(), before = f.hint();
  f.editReplica(replica => replica.exec(`INSERT INTO roam_versions
    (entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    SELECT 'memory','row','change',1,0,machine_id,stream_id,0 FROM roam_meta WHERE id=1`));
  const pending = { kind: "repo", identity: "previous", target_path: dirname(dirname(f.file)), store_key: key, command_json: null };
  expect(() => linkLegacyCutoverStore(f.db, key, "hub", pending)).toThrow(/old checkout merge lacks a replica version/i);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
});

it("leaves the replica unchanged for a completed pending merge", () => {
  const f = fixture(), before = f.hint();
  const pending = { kind: "repo", identity: "previous", target_path: dirname(dirname(f.file)), store_key: key, command_json: null };
  expect(linkLegacyCutoverStore(f.db, key, "hub", pending)).toMatchObject({ file: f.file });
  expect(f.hint()).toEqual(before);
});
