import { copyFileSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as core from "../index";
import { createReplica, type ReplicaFixture } from "../testutil";
import { exportBatch } from "./export";
import { readLocal, writeLocal } from "./local-state";
import { claimMachineIdentity } from "./machine";
import { LedgerUpgradeHold } from "./upgrade-state";

const HUB = "10000000-0000-4000-8000-000000000001";
const BOX = "10000000-0000-4000-8000-000000000002";
const hub: core.RoamMachineRoleRecord = { version: 1, role: "hub", machineId: HUB, hubMachineId: HUB };
const box: core.RoamMachineRoleRecord = { version: 1, role: "box", machineId: BOX, hubMachineId: HUB };
let fixture: ReplicaFixture;

beforeEach(() => {
  fixture = createReplica("global", HUB);
  claimMachineIdentity(fixture.root, HUB);
});
afterEach(() => { vi.unstubAllEnvs(); fixture.close(); });

const read = () => core.readRoamMachineRole(fixture.db, fixture.root);
const write = (record: core.RoamMachineRoleRecord | undefined) => core.writeRoamMachineRole(fixture.db, record);

it("reports hub for a self-identifying record bound to the database", () => {
  write(hub);
  expect(read()).toBe("hub");
});

it("reports box when an enrolled box has a byte-for-byte copy of the hub database", () => {
  write(hub);
  expect(read()).toBe("hub");
  fixture.db.pragma("wal_checkpoint(TRUNCATE)");
  const root = join(fixture.root, "enrolled");
  claimMachineIdentity(root, BOX);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify(box));
  const file = join(root, "spider.db");
  copyFileSync(fixture.db.raw.name, file);
  const db = core.openDbReadOnly(file)!;
  try { expect(core.readRoamMachineRole(db, root)).toBe("box"); }
  finally { db.close(); }
});

it("reports box when a hub backup is restored on a machine that never enrolled", () => {
  write(hub);
  const root = join(fixture.root, "unenrolled");
  mkdirSync(root);
  const file = join(root, "spider.db");
  fixture.db.prepare("VACUUM INTO ?").run(file);
  const writable = core.openDb(file);
  try { expect(() => core.migrate(writable, "global")).toThrow(LedgerUpgradeHold); }
  finally { writable.close(); }
  const db = core.openDbReadOnly(file)!;
  try { expect(core.readRoamMachineRole(db, root)).toBe("box"); }
  finally { db.close(); }
});

it("reports box when the machine identity file cannot be read as an identity", () => {
  write(hub);
  const file = join(fixture.root, "roam", "machine.json");
  writeFileSync(file, "not JSON");
  expect(read()).toBe("box");
  unlinkSync(file);
  expect(read()).toBe("box");
});

it("reports box for a distinct hub ID bound to the box database", () => {
  fixture.db.prepare("UPDATE roam_meta SET machine_id = ? WHERE id = 1").run(BOX);
  write(box);
  expect(read()).toBe("box");
  expect(readLocal(fixture.db, "machine-role", "local")).toEqual(box);
});

it.each([
  ["unknown version", { ...hub, version: 2 }],
  ["unknown field", { ...hub, extra: true }],
  ["unknown role", { ...hub, role: "neither" }],
  ["absent role", { ...hub, role: undefined }],
  ["absent machine ID", { ...hub, machineId: undefined }],
  ["absent hub ID", { ...hub, hubMachineId: undefined }],
  ["non-string hub ID", { ...hub, hubMachineId: 1 }],
  ["malformed UUIDs", { ...hub, machineId: "invalid", hubMachineId: "invalid" }],
  ["hub with distinct IDs", { ...hub, hubMachineId: BOX }],
  ["box with equal IDs", { ...hub, role: "box" }],
  ["null record", null],
  ["array record", [1, "hub", HUB, HUB]],
])("fails closed for %s", (kind, record) => {
  if (kind === "malformed UUIDs") fixture.db.prepare("UPDATE roam_meta SET machine_id = ? WHERE id = 1").run("invalid");
  writeLocal(fixture.db, "machine-role", "local", record);
  expect(read()).toBe("box");
});

it("never reports hub when the record belongs to a different machine", () => {
  write(hub);
  fixture.db.prepare("UPDATE roam_meta SET machine_id = ? WHERE id = 1").run(BOX);
  expect(read()).toBe("box");
});

it("fails closed if the global database has no identity row", () => {
  write(hub);
  fixture.db.prepare("DELETE FROM roam_meta WHERE id = 1").run();
  expect(read()).toBe("box");
});

it("fails closed if the stored row cannot be decoded", () => {
  fixture.db.prepare("INSERT INTO roam_cursors(peer_machine, peer_stream, last_seq) VALUES ('', ?, 0)")
    .run("spider-local:machine-role:not JSON");
  expect(read()).toBe("box");
});

it("treats a config entry as enrollment evidence without parsing it", () => {
  const roam = join(fixture.root, "roam");
  mkdirSync(roam, { recursive: true });
  writeFileSync(join(roam, "config.json"), "not JSON");
  expect(read()).toBe("box");
});

it("counts a dangling config symlink without following it", () => {
  const roam = join(fixture.root, "roam");
  mkdirSync(roam, { recursive: true });
  symlinkSync(join(roam, "missing.json"), join(roam, "config.json"));
  expect(read()).toBe("box");
});

it("treats a linked roaming directory as uncertain enrollment without inspecting its target", () => {
  const target = join(fixture.root, "target");
  renameSync(join(fixture.root, "roam"), target);
  symlinkSync(target, join(fixture.root, "roam"));
  expect(read()).toBe("box");
});

it("falls back to config existence for a database with no roaming tables", () => {
  const db = core.openDb(join(fixture.root, "empty.db"));
  try {
    expect(core.readRoamMachineRole(db, fixture.root)).toBe("neither");
    mkdirSync(join(fixture.root, "roam"), { recursive: true });
    writeFileSync(join(fixture.root, "roam", "config.json"), "not JSON");
    expect(core.readRoamMachineRole(db, fixture.root)).toBe("box");
  } finally { db.close(); }
});

it("reports neither without a database or roaming config", () => {
  const root = join(fixture.root, "no-database");
  mkdirSync(root);
  expect(core.readRoamMachineRole(undefined, root)).toBe("neither");
});

it("reports box when config exists but there is no database", () => {
  const root = join(fixture.root, "no-database");
  mkdirSync(join(root, "roam"), { recursive: true });
  writeFileSync(join(root, "roam", "config.json"), "not JSON");
  expect(core.readRoamMachineRole(undefined, root)).toBe("box");
});

it("reports box when the selected root is not the database folder", () => {
  const root = join(fixture.root, "selected");
  mkdirSync(root);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  expect(core.readRoamMachineRole(fixture.db, root)).toBe("box");
});

it("uses SPIDER_GLOBAL_ROOT only to select a folder, not a role", () => {
  vi.stubEnv("SPIDER_GLOBAL_ROOT", fixture.root);
  expect(read()).toBe("neither");
  writeFileSync(join(fixture.root, "roam", "config.json"), JSON.stringify({ role: "hub" }));
  expect(read()).toBe("box");
  write(hub);
  expect(read()).toBe("hub");
});

it("accepts a root alias that resolves to the database folder", () => {
  const root = join(fixture.root, "alias");
  symlinkSync(fixture.root, root);
  write(hub);
  expect(core.readRoamMachineRole(fixture.db, root)).toBe("hub");
});

it("reports box for a retired box without a role record or config", () => {
  fixture.db.prepare("UPDATE roam_meta SET machine_id = ? WHERE id = 1").run(BOX);
  writeLocal(fixture.db, "supervisor-revoked", BOX, true);
  expect(read()).toBe("box");
});

it("clears the record and falls back to local enrollment evidence", () => {
  write(hub);
  expect(read()).toBe("hub");
  write(undefined);
  expect(read()).toBe("neither");
});

it("does not put the machine role in an outgoing batch", async () => {
  write(hub);
  expect(read()).toBe("hub");
  const batch = await exportBatch(fixture.db, { after: 0, targetBytes: 4096, batchId: "fixture" }, { encode: (_entity, body) => body });
  expect(batch.header.count).toBe(0);
});

it("does not rewrite an unchanged role", () => {
  write(hub);
  fixture.db.exec("CREATE TEMP TRIGGER no_rewrite BEFORE DELETE ON roam_cursors BEGIN SELECT RAISE(ABORT, 'unexpected rewrite'); END");
  write({ hubMachineId: HUB, machineId: HUB, role: "hub", version: 1 });
  expect(read()).toBe("hub");
});
