import fs, { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { testTmpDir } from "@spider/intercom/test-support";
import { openDb } from "../db";
import { migrate } from "../migrate";
import { fenceReplicaForMapping } from "../roam/apply";
import { replicaPath } from "../roam/catalog";
import { readLocal, writeLocal } from "../roam/local-state";
import { writeRoamMachineRole } from "../roam/machine-role";
import { linkLegacyCutoverStore } from "../roam/repo-map";
import { readStoreLink } from "../roam/store-links";

const machine = "11111111-1111-4111-8111-111111111111";
const otherMachine = "22222222-2222-4222-8222-222222222222";
const key = "repo:previous" as const;
const hintKind = "mapping-fence-target";
interface Hint { file: string; device: string; inode: string; clearOnCancel: boolean }

function fixture() {
  const root = mkdtempSync(join(realpathSync(testTmpDir()), "device-proof-"));
  let close = () => {};
  onTestFinished(() => { close(); rmSync(root, { force: true, recursive: true }); });
  const roam = join(root, "roam"), cwd = join(root, "checkout"), file = join(cwd, ".spider", "repo.db");
  mkdirSync(roam, { mode: 0o700 });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(roam, "config.json"), JSON.stringify({ role: "hub", machineId: machine, hubMachineId: machine }), { mode: 0o600 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: machine }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  close = () => db.close();
  migrate(db, "global", { machineId: machine, globalRoot: root });
  writeRoamMachineRole(db, { version: 1, role: "hub", machineId: machine, hubMachineId: machine });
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

it("converts a checkout with a renumbered device and refreshes its hint", () => {
  const f = fixture(), old = f.hint(), current = lstatSync(f.file, { bigint: true });
  expect(old.device).not.toBe(String(current.dev));
  const link = linkLegacyCutoverStore(f.db, key, "hub");
  expect(link).toMatchObject({ file: f.file, dev: String(current.dev), ino: String(current.ino) });
  expect(f.hint()).toEqual({ ...old, device: String(current.dev) });
  expect(readStoreLink(f.db, key)).toMatchObject({ file: f.file });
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

it("rolls back the hint refresh if its write fails", () => {
  const f = fixture(), before = f.hint();
  f.editReplica(replica => replica.exec(`CREATE TRIGGER refuse_hint BEFORE INSERT ON roam_cursors
    WHEN NEW.peer_stream LIKE 'spider-local:mapping-fence-target:%'
    BEGIN SELECT RAISE(ABORT, 'hint write refused'); END`));
  expect(() => linkLegacyCutoverStore(f.db, key, "hub")).toThrow(/hint write refused/);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
});

it("refuses if the checkout identity changes during proof", () => {
  const f = fixture(), before = f.hint();
  const original = fs.lstatSync;
  let visits = 0;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: any) => {
    const result = original(path, options as any) as fs.BigIntStats;
    if (String(path) === f.file && ++visits === 3) return Object.assign(Object.create(Object.getPrototypeOf(result)), result, { ino: result.ino + 1n });
    return result;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(() => linkLegacyCutoverStore(f.db, key, "hub")).toThrow(/ambiguous authority/i);
  expect(f.hint()).toEqual(before);
  expect(readStoreLink(f.db, key)).toBeUndefined();
});
