import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { canonicalScopedJson, scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { readBinding, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import type { CheckedFile, Sha } from "@spider/db-core/roam/upgrade-contracts";
import { installConfirmedBinding } from "../ledger-upgrade";

const changed = vi.hoisted(() => ({ file: "", dev: false, inode: false }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statSync: ((path, options) => {
    const stat = fs.statSync(path, options as { bigint: true });
    if (path !== changed.file) return stat;
    return new Proxy(stat, { get(target, property, receiver) {
      if ((property === "dev" && changed.dev) || (property === "ino" && changed.inode)) {
        const value = Reflect.get(target, property, receiver) as number | bigint;
        return typeof value === "bigint" ? value ^ 1n : value ^ 1;
      }
      return Reflect.get(target, property, receiver);
    } });
  }) as typeof fs.statSync };
});

it("finishes a confirmed binding after a renumber but not an inode replacement", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "renumber-binding-")), db = openDb(join(root, "project.db"));
  onTestFinished(() => { changed.file = ""; changed.dev = false; changed.inode = false; db.close(); rmSync(root, { recursive: true, force: true }); });
  const machine = "11111111-1111-4111-8111-111111111111", key = "worktree:fixture:workspace", digest = "a".repeat(64) as Sha;
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  db.prepare("UPDATE roam_meta SET store_key=?").run(key);
  const initial = readUpgrade(db), file = scopedFileIdentity(db.raw.name);
  const proof = { ...initial, kind: "upgrade", key, release: digest, manifest: digest, backup: digest,
    inventory: digest, roots: digest, cut: null, dispositions: [] };
  const reset = () => db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
  reset();
  const checked: CheckedFile = { globalRoot: root, machine, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: { version: 14, scope: "worktree", machine,
      stream: initial.stream, storeKey: key, nativeProject: null, head: 0, digest, schema: [], tables: {}, file: { ...file, sha256: digest } } };
  const apply = () => db.raw.transaction(() => installConfirmedBinding(db, [checked], machine,
    () => ({ machineId: machine, hubMachineId: machine }))).immediate();
  changed.file = db.raw.name; changed.dev = true;
  expect(apply).not.toThrow();
  expect(readBinding(db)).toEqual({ generation: digest, hub: machine });
  reset(); changed.inode = true;
  expect(apply).toThrow();
});
