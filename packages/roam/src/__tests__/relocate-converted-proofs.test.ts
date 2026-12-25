// The converted fixture is shared; each case converts independent physical stores.
import { PARENT, OLD, LOCAL, NATIVE_KEY, convertedFixture, sessionData } from "./relocate-converted-fixture";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { seedSession } from "@spider/db-core/roam/seed";
import { isUnprovedSeed, readRelease } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";

it("refuses a converted session when its saved upgrade release is lost", async () => {
  const f = await convertedFixture();
  const db = f.hub.options.globalDb;
  expect(readRelease(db, WORK_KEY, PARENT)).toBeDefined();
  db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["release", WORK_KEY, PARENT]));
  const before = await f.hub.homes.read(PARENT);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result).toMatchObject({ ok: false, step: "check" });
  expect(await f.hub.homes.read(PARENT)).toEqual(before);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it.each(["session", "link"] as const)("refuses a frozen root when its old %s and release are missing", async missing => {
  const f = await convertedFixture();
  const native = openDb(f.nativeHub.projectFile, { fileMustExist: true });
  try {
    let seeded;
    do { seeded = seedSession(native, LOCAL, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    native.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(PARENT, HUB);
    do { seeded = seedSession(native, PARENT, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    const streamId = native.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string, stat = lstatSync(native.raw.name, { bigint: true });
    linkVerifiedStore(f.hub.options.globalDb, { key: NATIVE_KEY, file: native.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
  } finally { native.close(); }
  const original = f.hub.options.ledger!.open(WORK_KEY), global = f.hub.options.globalDb;
  if (missing === "session") {
    original.pragma("foreign_keys=OFF"); original.exec("UPDATE roam_meta SET importing=1");
    original.prepare("DELETE FROM sessions WHERE id=?").run(PARENT);
    original.exec("UPDATE roam_meta SET importing=0"); original.pragma("foreign_keys=ON");
  } else {
    global.prepare("DELETE FROM roam_folder_associations WHERE worktree_key=?").run(WORK_KEY);
    global.prepare("DELETE FROM roam_store_links WHERE store_key=?").run(WORK_KEY);
  }
  global.exec("UPDATE roam_meta SET capture_enabled=0");
  global.prepare("DELETE FROM session_homes WHERE session_id=?").run(PARENT);
  global.prepare("DELETE FROM roam_changes WHERE entity='session_homes' AND row_key=?").run(PARENT);
  global.prepare("DELETE FROM roam_versions WHERE entity='session_homes' AND row_key=?").run(PARENT);
  global.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["release", WORK_KEY, PARENT]));
  global.exec("UPDATE roam_meta SET capture_enabled=1");
  expect(await f.hub.adapters.ports.verifyLedger({ sessionId: PARENT, destinationMachine: BOX }, null, "enter")).toMatchObject({ ok: false });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("accepts a verified native session in the frozen roots without a release", async () => {
  const f = await convertedFixture();
  const db = openDb(f.nativeHub.projectFile, { fileMustExist: true });
  try {
    let seeded;
    do { seeded = seedSession(db, LOCAL, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    const streamId = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = lstatSync(db.raw.name, { bigint: true });
    linkVerifiedStore(f.hub.options.globalDb, { key: NATIVE_KEY, file: db.raw.name, storage: "native", machineId: HUB,
      streamId, dev: String(stat.dev), ino: String(stat.ino) });
    expect(readRelease(f.hub.options.globalDb, NATIVE_KEY, LOCAL)).toBeUndefined();
    expect(await f.hub.adapters.ports.verifyLedger({ sessionId: LOCAL, destinationMachine: BOX }, null, "enter")).toEqual({ ok: true, value: undefined });
    expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.stops).toEqual([]);
  } finally { db.close(); }
}, 90_000);

it.each(["source", "destination"] as const)("refuses a %s stream that differs from its link before Stop", async side => {
  const f = await convertedFixture();
  const global = side === "source" ? f.hub.options.globalDb : f.runtimes.get(BOX)!.options.globalDb;
  const before = await f.hub.homes.read(PARENT);
  expect(global.prepare("UPDATE roam_store_links SET stream_id=? WHERE store_key=?").run("44444444-4444-4444-8444-444444444444", WORK_KEY).changes).toBe(1);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result).toMatchObject({ ok: false, step: "check" });
  expect(await f.hub.homes.read(PARENT)).toEqual(before);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]);
}, 90_000);

it("moves a seeded agent that has no upgrade release", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
  expect(isUnprovedSeed(source, WORK_KEY, OLD)).toBe(true);
  expect(isUnprovedSeed(f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY), WORK_KEY, OLD)).toBe(true);
  const expected = sessionData(source.raw.name, OLD);
  process.env.HOME = join(f.f.root, HUB);
  process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  const target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  expect(sessionData(target.raw.name, OLD)).toEqual(expected);
  process.env.HOME = join(f.f.root, HUB);
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(source.raw.name, OLD)).toEqual(expected);
  const running = await f.hub.homes.read(OLD);
  if (!running || running.state !== "running") throw new Error("Returned home is not running");
  const stopped = await f.hub.homes.compareAndSwap(running, { ...running, epoch: running.epoch + 1, state: "stopped" });
  expect(stopped).toMatchObject({ kind: "applied", home: { machineId: HUB, state: "stopped" } });
}, 90_000);

it("completes an unfinished seed before allowing an unreleased move", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  source.prepare("UPDATE roam_seed_progress SET complete=0 WHERE session_id=? AND entity='run_events'").run(OLD);
  expect(await f.hub.adapters.ports.verifyLedger({ sessionId: OLD, destinationMachine: BOX }, null, "enter")).toMatchObject({ ok: false });
  expect(f.stops).toEqual([]);
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);

it.each(["source link", "source root proof", "destination link", "destination root proof", "prior home", "prior move", "destination"] as const)("refuses %s before stopping an unreleased agent", async fault => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  if (fault === "source root proof") source.prepare("UPDATE roam_ledger_upgrade SET proof=json_set(proof,'$.roots',?) WHERE k='[\"store\"]'").run("0".repeat(64));
  if (fault === "prior home") {
    f.hub.options.globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')").run(OLD, HUB);
    f.hub.options.globalDb.prepare("UPDATE roam_changes SET schema_version=14 WHERE entity='session_homes' AND row_key=?").run(OLD);
  }
  if (fault === "prior move") f.hub.options.globalDb.prepare("INSERT INTO roam_home_actions(move_id,session_id,expected_epoch,args_digest) VALUES ('old',?,1,'digest')").run(OLD);
  if (fault === "destination root proof") f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY).prepare(
    "UPDATE roam_ledger_upgrade SET proof=json_set(proof,'$.roots',?) WHERE k='[\"store\"]'").run("0".repeat(64));
  if (fault === "source link" || fault === "destination link") {
    const db = fault === "source link" ? f.hub.options.globalDb : f.runtimes.get(BOX)!.options.globalDb;
    db.prepare("DELETE FROM roam_folder_associations WHERE worktree_key=?").run(WORK_KEY);
    db.prepare("DELETE FROM roam_store_links WHERE store_key=?").run(WORK_KEY);
  }
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const before = await f.hub.homes.read(OLD);
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: fault === "destination" ? "44444444-4444-4444-8444-444444444444" : BOX });
  expect(result).toMatchObject({ ok: false, step: "check" });
  if (fault === "prior move" && !result.ok) expect(result.refusal.nextStep).not.toContain("upgrade");
  expect(await f.hub.homes.read(OLD)).toEqual(before);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("does not compare a sibling's writes with the moving agent", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  f.onStop(id => {
    if (id === OLD) commitChange(source, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "sibling-during-move",
      goal: "Sibling writes while moving", doneWhen: "Recorded", next: "Check" });
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(source.prepare("SELECT 1 FROM ledger_work WHERE session_id=? AND goal=?").get(PARENT, "Sibling writes while moving")).toBeDefined();
}, 90_000);
