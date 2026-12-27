import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import { canonicalScopedJson, readScopedStoreIdentity, scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { assertStartupUpgradeSafe, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { openLocalCore } from "../runtime";

it("opens a hub store when its device number changes", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "renumber-repro-")));
  let core: ReturnType<typeof openLocalCore> | undefined;
  onTestFinished(() => { core?.close(); rmSync(root, { recursive: true, force: true }); });
  const machine = "11111111-1111-4111-8111-111111111111";
  claimMachineIdentity(root, machine);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role: "hub",
    machineId: machine, hubMachineId: machine, coreUnit: "fixture.service" }), { mode: 0o600 });
  const file = join(root, "spider.db"), db = openDb(file);
  let saved = "";
  try {
    migrate(db, "global", { globalRoot: root, machineId: machine });
    db.exec("UPDATE roam_meta SET store_key='global'");
    const proof = readUpgrade(db), identity = scopedFileIdentity(file);
    if (identity.birthtimeNs === null) throw new Error("Fixture requires birth time");
    const oldDev = String(BigInt(identity.dev) ^ 1n);
    saved = createHash("sha256").update(JSON.stringify([identity.path, oldDev, identity.ino, identity.birthtimeNs])).digest("hex");
    db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
      .run(canonicalScopedJson({ ...proof, instance: saved }), '["store"]');
  } finally { db.close(); }
  expect(() => { core = openLocalCore(root); }).not.toThrow();
  expect(readScopedStoreIdentity(core!.db).instance).toBe(saved);
});

it.each(["copy", "clone", "restored backup", "different path"] as const)("refuses a %s", kind => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "renumber-copy-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const machine = "11111111-1111-4111-8111-111111111111", file = join(root, "spider.db");
  claimMachineIdentity(root, machine);
  const db = openDb(file);
  try { migrate(db, "global", { globalRoot: root, machineId: machine }); }
  finally { db.close(); }
  const old = statSync(file, { bigint: true });
  const other = join(root, kind === "restored backup" ? "backup.db" : "other.db");
  if (kind === "clone" && process.platform === "darwin") execFileSync("/bin/cp", ["-c", file, other]);
  else copyFileSync(file, other);
  expect(statSync(other, { bigint: true }).ino).not.toBe(old.ino);
  if (kind !== "different path") renameSync(other, file);
  const reopened = openDb(kind === "different path" ? other : file, { fileMustExist: true });
  try { expect(() => assertStartupUpgradeSafe(reopened, 15, machine, "global")).toThrow(); }
  finally { reopened.close(); }
});
