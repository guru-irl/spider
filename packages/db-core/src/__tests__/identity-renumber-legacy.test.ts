import { chmodSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "../db";
import { migrate } from "../migrate";
import { inspectNativeStart } from "../roam/upgrade-evidence";
import { inspectLegacyFile } from "../roam/upgrade-input";
import { assertInventoryTransaction, installCheckedProof, readUpgrade, saveBinding } from "../roam/upgrade-state";
import type { Sha } from "../roam/upgrade-contracts";
import { HUB, nativeInput } from "./fixtures/upgrade-plan";

const renamed = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statSync: ((path, options) => {
    const stat = fs.statSync(path, options as { bigint: true });
    if (typeof path !== "string" || !renamed.has(path)) return stat;
    return new Proxy(stat, { get(target, property, receiver) {
      if (property === "dev") {
        const dev = Reflect.get(target, property, receiver) as number | bigint;
        return typeof dev === "bigint" ? dev ^ 1n : dev ^ 1;
      }
      return Reflect.get(target, property, receiver);
    } });
  }) as typeof fs.statSync };
});

it("rechecks the same confirmed legacy input after a device renumber", () => {
  const fixture = nativeInput(true), path = fixture.workFiles[0], project = fixture.sources[0].projects[0].project;
  const inspected = inspectLegacyFile(path, "worktree", { nativeProject: project });
  if (inspected.kind !== "present") throw new Error("Missing fixture inventory");
  const db = openDb(path, { fileMustExist: true });
  try {
    const check = () => db.raw.transaction(() => assertInventoryTransaction(db, inspected.inventory, HUB)).immediate();
    expect(check).not.toThrow();
    renamed.add(path);
    expect(check).not.toThrow();
    db.prepare("UPDATE todos SET text='changed' WHERE id=1").run();
    expect(check).toThrow();
  } finally { renamed.clear(); db.close(); }
});

it("converts the confirmed legacy input after a device renumber", () => {
  const fixture = nativeInput(true), source = fixture.sources[0], path = fixture.workFiles[0];
  vi.stubEnv("PI_CODING_AGENT_DIR", fixture.root);
  chmodSync(join(source.globalRoot, "roam"), 0o700);
  const db = openDb(path, { fileMustExist: true });
  try {
    const checked = inspectNativeStart(db, "worktree", source.globalRoot);
    renamed.add(path);
    expect(() => migrate(db, "worktree", { machineId: HUB, globalRoot: source.globalRoot }, {
      upgrade: checked,
      installUpgrade(target) {
        installCheckedProof(target, checked, "a".repeat(64) as Sha);
        saveBinding(target, { generation: checked.generation, hub: HUB });
      },
    })).not.toThrow();
    expect(readUpgrade(db).instance).toBe(checked.inventory.file.instance);
    expect(db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["local work"]);
  } finally { renamed.clear(); vi.unstubAllEnvs(); db.close(); }
});
