import { chmodSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import type { CheckedFile, Sha } from "@spider/db-core/roam/upgrade-contracts";
import { HUB, nativeInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { preflightConfirmedLocal, prepareConfirmedBackups } from "../ledger-upgrade";

const changed = vi.hoisted(() => ({ active: false, inodeChanged: false, path: "", inode: "" }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const replace = <T extends import("node:fs").Stats | import("node:fs").BigIntStats>(stat: T, target: boolean): T =>
    !changed.active || !target ? stat : new Proxy(stat, { get(value, key, receiver) {
      if (key === "dev" || key === "ino" && changed.inodeChanged) {
        const field = Reflect.get(value, key, receiver) as number | bigint;
        return typeof field === "bigint" ? field ^ 1n : field ^ 1;
      }
      return Reflect.get(value, key, receiver);
    } });
  return { ...fs,
    statSync: ((path, options) => replace(fs.statSync(path, options as { bigint: true }), path === changed.path)) as typeof fs.statSync,
    lstatSync: ((path, options) => replace(fs.lstatSync(path, options as { bigint: true }), path === changed.path)) as typeof fs.lstatSync,
    fstatSync: ((fd, options) => { const stat = fs.fstatSync(fd, options as { bigint: true });
      return replace(stat, String(stat.ino) === changed.inode); }) as typeof fs.fstatSync,
  };
});

it("rechecks and backs up the same confirmed file without adopting a replacement", () => {
  const fixture = nativeInput(true), source = fixture.sources[0], file = fixture.workFiles[0];
  const root = source.globalRoot, project = dirname(dirname(file));
  chmodSync(join(root, "roam"), 0o700);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, role: "hub",
    machineId: HUB, hubMachineId: HUB, peers: [], coreUnit: "fixture" }), { mode: 0o600 });
  const observed = inspectLegacyFile(file, "worktree", { nativeProject: project });
  if (observed.kind !== "present") throw new Error("Missing fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine: HUB, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  changed.path = file; changed.inode = String(statSync(file, { bigint: true }).ino); changed.active = true;
  onTestFinished(() => { changed.active = false; changed.inodeChanged = false; changed.path = ""; changed.inode = ""; });
  expect(() => preflightConfirmedLocal([checked], HUB)).not.toThrow();
  expect(prepareConfirmedBackups([checked], HUB)).toHaveLength(1);
  changed.inodeChanged = true;
  expect(() => preflightConfirmedLocal([checked], HUB)).toThrow();
});
