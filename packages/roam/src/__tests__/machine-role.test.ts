import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, openDb, openDbReadOnly, readRoamMachineRole, writeRoamMachineRole } from "@spider/db-core";
import { readLocal } from "@spider/db-core/roam/local-state";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import { retireParticipantSessions } from "../participant-supervisor";
import { startV0Hub, startV0Supervisor } from "../relocate/runtime";
import { openLocalCore, openLocalRuntime } from "../runtime";
import { openJournal } from "../journal";

const HUB = "10000000-0000-4000-8000-000000000001", BOX = "10000000-0000-4000-8000-000000000002";
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture(role: "hub" | "box", databaseMachineId?: string) {
  const scratch = resolve(".spider/scratch");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "mr-")));
  roots.push(root);
  vi.stubEnv("HC_SOCKET", join(root, "hc.sock"));
  vi.stubEnv("HC_SESSION", "machine-role");
  vi.stubEnv("SPIDER_ROAM_HC", join(root, "unused-hc"));
  const machineId = role === "hub" ? HUB : BOX, database = join(root, "spider.db");
  claimMachineIdentity(root, machineId);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role, machineId, hubMachineId: HUB, coreUnit: "fixture.service" }), { mode: 0o600 });
  const db = openDb(database);
  try {
    migrate(db, "global", { globalRoot: root, machineId: databaseMachineId ?? machineId });
    db.prepare("UPDATE roam_meta SET store_key = 'global' WHERE id = 1").run();
  } finally { db.close(); }
  return { root, database };
}

it("the hub service publishes a missing role on start", async () => {
  const f = fixture("hub");
  const service = await startV0Hub(f.root);
  try {
    const db = openDbReadOnly(f.database)!;
    try { expect(readRoamMachineRole(db, f.root)).toBe("hub"); }
    finally { db.close(); }
  } finally { await service.stop(); }
});

it("the box supervisor publishes a missing role on start", async () => {
  const f = fixture("box");
  const service = await startV0Supervisor(f.root);
  try {
    const db = openDbReadOnly(f.database)!;
    try { expect(readLocal(db, "machine-role", "local")).toEqual({ version: 1, role: "box", machineId: BOX, hubMachineId: HUB }); }
    finally { db.close(); }
  } finally { await service.stop(); }
});

it("opens an unchanged store while another connection holds its write lock", () => {
  const f = fixture("hub");
  openLocalCore(f.root).close();
  const writer = openDb(f.database);
  try {
    writer.raw.transaction(() => {
      const started = openLocalCore(f.root);
      try { expect(readRoamMachineRole(started.db, f.root)).toBe("hub"); }
      finally { started.close(); }
    }).immediate();
  } finally { writer.close(); }
}, 45_000);

it("box startup keeps an old completed request for replay", () => {
  const f = fixture("box"), file = join(f.root, "roam", "journal.db");
  writeFileSync(join(f.root, "roam", "config.json"), JSON.stringify({ enabled: true, peers: [], role: "box", machineId: BOX, hubMachineId: HUB, coreUnit: "fixture.service" }), { mode: 0o600 });
  const journal = openJournal(file), operation = { id: "old-request", machineId: BOX, expectedEpoch: null, kind: "provision", args: {} };
  journal.begin(operation); journal.record(operation.id, "done", { result: "complete" });
  const db = openDb(file);
  try { db.prepare("UPDATE roam_operations SET completed_at=1 WHERE operation_id=?").run(operation.id); }
  finally { db.close(); }
  const runtime = openLocalRuntime(f.root);
  try { expect(runtime.journal.begin(operation)).toEqual({ kind: "done", result: { result: "complete" } }); }
  finally { runtime.close(); }
});

it("the hub does not publish when its database identity disagrees", async () => {
  const f = fixture("hub", BOX);
  // Stop a service if an identity regression allows it to start.
  await expect(startV0Hub(f.root).then(async service => { await service.stop(); }))
    .rejects.toThrow("Global store identity does not match configuration");
  const db = openDbReadOnly(f.database)!;
  try {
    expect(readLocal(db, "machine-role", "local")).toBeUndefined();
    expect(readRoamMachineRole(db, f.root)).toBe("box");
  } finally { db.close(); }
});

it("box retirement clears the published role and restart does not restore it", async () => {
  const f = fixture("box");
  const runtime = openLocalRuntime(f.root);
  try {
    writeRoamMachineRole(runtime.db, { version: 1, role: "box", machineId: BOX, hubMachineId: HUB });
    await retireParticipantSessions(runtime.agent, async () => ({ kind: "absent" }));
    expect(readLocal(runtime.db, "machine-role", "local")).toBeUndefined();
  } finally { runtime.close(); }
  const restarted = openLocalRuntime(f.root);
  try {
    expect(readLocal(restarted.db, "machine-role", "local")).toBeUndefined();
    expect(readRoamMachineRole(restarted.db, f.root)).toBe("box");
  } finally { restarted.close(); }
});
