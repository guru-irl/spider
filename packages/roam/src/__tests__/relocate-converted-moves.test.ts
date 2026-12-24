// The converted fixture is shared; each case converts independent physical stores.
import { OLD, LOCAL, SIBLING, NATIVE_KEY, REPO, body, convertedFixture, held, sessionData, runCase } from "./relocate-converted-fixture";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb, openDbReadOnly } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { seedSession } from "@spider/db-core/roam/seed";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { readPlan, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";

it("lets the hub reject a receiving row mismatch before committing the home", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  let damaged = false;
  const replies: unknown[] = [];
  f.onInstall(() => {
    if (damaged) return;
    target.exec("UPDATE roam_meta SET importing=1");
    try { target.prepare("UPDATE ledger_work SET goal='different goal' WHERE session_id=?").run(OLD); }
    finally { target.exec("UPDATE roam_meta SET importing=0"); }
    damaged = true;
  });
  f.onReply((kind, reply) => { if (kind === "install") replies.push(reply); });
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(damaged).toBe(true);
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ ok: true, value: { installed: { proof: { rows: { ledger_work: { count: 1 } } } } } });
  expect(result).toMatchObject({ ok: false, step: "install-destination", refusal: { message: expect.stringContaining("ledger_work") } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.launches.filter(item => item.id === OLD && item.machine === BOX)).toEqual([]);
}, 90_000);

it("returns box work after a lost capture and an undone move", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const out = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, epoch: 3 } } });
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  commitChange(box, { project: WORK_KEY, sessionId: OLD }, { op: "add", operationId: "before-lost-capture",
    goal: "Work before lost capture", doneWhen: "Recorded", next: "Check" });
  let dropped = false;
  f.onCall(kind => { if (!dropped && kind === "capture") { dropped = true; throw new Error("Lost capture call"); } });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const failed = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(dropped).toBe(true);
  expect(failed, JSON.stringify(failed)).toMatchObject({ ok: false, step: "pull-source", home: { machineId: BOX, epoch: 5, state: "running" } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const retry = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  const hub = f.hub.options.ledger!.open(WORK_KEY);
  expect(hub.prepare("SELECT 1 FROM ledger_work WHERE session_id=? AND goal=?").get(OLD, "Work before lost capture")).toBeDefined();
}, 90_000);

it("blocks a return for its own store failure but not another project's failure", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const other = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  if (!other.ok || !("placement" in other.value)) throw new Error(`Other move failed: ${JSON.stringify(other)}`);
  const otherKey = other.value.placement.stores[0];
  f.addOldWork();
  const out = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
  let failingKey = WORK_KEY as string, failures = 0, disconnected = false;
  f.onCall((kind, operation) => {
    if (kind === "data" && operation?.args.storeKey === failingKey) {
      failures++;
      const error = new Error("Fixture store sync failure");
      throw disconnected ? Object.assign(error, { code: "ECONNREFUSED" }) : error;
    }
  });
  const syncResults = await f.hub.sync.sync(BOX);
  expect(syncResults.filter(result => result.code !== 0)).toEqual(expect.arrayContaining([expect.objectContaining({ storeKey: WORK_KEY })]));
  const stops = f.stops.length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const blocked = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(failures).toBeGreaterThan(0);
  expect(blocked, JSON.stringify(blocked)).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(f.stops).toHaveLength(stops);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  const otherStore = f.runtimes.get(BOX)!.options.ledger!.open(otherKey);
  commitChange(otherStore, { project: otherKey, sessionId: fresh.id }, { op: "add", operationId: "unrelated-new-work",
    goal: "Other project work", doneWhen: "Recorded", next: "Check" });
  failingKey = otherKey; failures = 0; disconnected = true;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const offline = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(failures).toBeGreaterThan(0);
  expect(offline, JSON.stringify(offline)).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(f.stops).toHaveLength(stops);
  disconnected = false; failures = 0;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(failures).toBeGreaterThan(0);
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([BOX]);
}, 120_000);

it("describes an unavailable project copy without blaming another machine", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
  vi.spyOn(f.hub.sync, "sync").mockResolvedValueOnce([{ code: 1, reason: "Ledger holder unavailable",
    storeKey: WORK_KEY, operationId: BOX, home: null, epoch: null, repairCommand: null, value: null }]);
  const stops = f.stops.length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: {
    code: "home-unavailable", message: "A copy of this project is missing or unavailable on one of its machines.",
    nextStep: "Run spider roam doctor on the hub, then retry the move." } });
  expect(f.stops).toHaveLength(stops);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);

it("keeps the agent running when global or unscoped synchronization fails", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
  const failure = { code: 1 as const, reason: "Fixture failure", operationId: "fixture", home: null, epoch: null, repairCommand: null, value: null };
  const sync = vi.spyOn(f.hub.sync, "sync");
  const stops = f.stops.length;
  for (const kind of ["global", "unscoped", "rejected"] as const) {
    if (kind === "rejected") sync.mockRejectedValueOnce(new Error("Sync unavailable"));
    else sync.mockResolvedValueOnce([{ ...failure, ...(kind === "global" && { storeKey: "global" as const }) }]);
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
    expect(result, JSON.stringify({ kind, result })).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
    expect(f.stops).toHaveLength(stops);
    expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  }
  sync.mockRestore();
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
}, 90_000);

it("syncs unsent box work after Stop advances the home epoch", async () => {
  const f = await convertedFixture({ liveHub: true });
  f.addOldWork();
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, epoch: 3 } } });
  if (!moved.ok) throw new Error("Move failed");
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  commitChange(box, { project: WORK_KEY, sessionId: OLD }, { op: "add", operationId: "before-stop-unsent",
    goal: "Work before Stop", doneWhen: "Recorded", next: "Check" });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const stopped = await f.hub.services.stop({ operationId: "stop-with-unsent-work", sessionId: OLD, machineId: BOX,
    homeEpoch: moved.value.home.epoch, mode: "graceful" });
  expect(stopped, JSON.stringify(stopped)).toMatchObject({ outcome: "pending", homeState: "stopped" });
  expect(await f.hub.homes.read(OLD)).toMatchObject({ state: "stopped", machineId: BOX, epoch: 4 });
  const result = await f.hub.sync.sync(BOX);
  expect(result.filter(row => row.code !== 0), JSON.stringify(result)).toEqual([]);
  expect(f.hub.options.ledger!.open(WORK_KEY).prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal=?")
    .get(OLD, "Work before Stop")).toBeDefined();
}, 90_000);

it("moves a new folder despite an unrelated missing planned store", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const project = f.f.sources[0].projects[0].project;
  renameSync(project, `${project}-removed`);
  const result = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX } } });
  expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);

it("moves a new folder despite a missing hub-only planned store", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const db = f.hub.options.globalDb, plan = readPlan(db);
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k='[\"plan\"]'").run(canonicalScopedJson({ version: 1,
    value: { ...plan, holders: plan.holders.filter(pin => pin.key !== WORK_KEY || pin.machine === HUB) } }));
  const project = f.f.sources[0].projects[0].project;
  renameSync(project, `${project}-removed`);
  const result = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX } } });
}, 120_000);

it("first-moves an unbound agent despite an unrelated missing linked store", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const first = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
  f.addOldWork();
  f.hub.options.globalDb.prepare("DELETE FROM session_bindings WHERE session_id=?").run(OLD);
  renameSync(fresh.project, `${fresh.project}-removed`);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX } } });
}, 120_000);

it("stops another agent despite an unrelated missing linked store", async () => {
  const f = await convertedFixture({ liveHub: true }), fresh = f.freshFolder();
  const first = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
  f.addOldWork();
  const out = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
  if (!out.ok) throw new Error("Move failed");
  renameSync(fresh.project, `${fresh.project}-removed`);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const stopped = await f.hub.services.stop({ operationId: "stop-with-missing-other", sessionId: OLD, machineId: BOX,
    homeEpoch: out.value.home.epoch, mode: "graceful" });
  expect(stopped, JSON.stringify(stopped)).toMatchObject({ outcome: "pending", homeState: "stopped" });
}, 120_000);

it("returns another running agent despite an unrelated missing linked store", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const first = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
  f.addOldWork();
  const out = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
  renameSync(fresh.project, `${fresh.project}-removed`);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB } } });
}, 120_000);

it("refuses before Stop when the returning agent's own store is missing", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const out = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
  const stops = f.stops.length;
  renameSync(fresh.project, `${fresh.project}-removed`);
  const result = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false });
  expect(f.stops).toHaveLength(stops);
  expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(existsSync(fresh.projectFile)).toBe(false);
}, 90_000);

it("does not stop a moved agent when its missing store has a decoy session elsewhere", async () => {
  const f = await convertedFixture({ liveHub: true }), fresh = f.freshFolder();
  const first = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  if (!first.ok || !("placement" in first.value)) throw new Error(`Other move failed: ${JSON.stringify(first)}`);
  f.addOldWork();
  const out = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
  if (!out.ok) throw new Error("Move failed");
  const decoy = f.hub.options.ledger!.open(first.value.placement.stores[0]);
  decoy.exec("UPDATE roam_meta SET capture_enabled=0");
  try { decoy.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(OLD, HUB); }
  finally { decoy.exec("UPDATE roam_meta SET capture_enabled=1"); }
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const duplicate = await f.hub.services.stop({ operationId: "stop-with-two-matches", sessionId: OLD, machineId: BOX,
    homeEpoch: out.value.home.epoch, mode: "graceful" });
  expect(duplicate, JSON.stringify(duplicate)).toMatchObject({ outcome: "refused" });
  expect(await f.hub.homes.read(OLD)).toMatchObject({ state: "running", epoch: out.value.home.epoch });
  f.hub.options.globalDb.prepare("DELETE FROM session_bindings WHERE session_id=?").run(OLD);
  const project = f.f.sources[0].projects[0].project;
  renameSync(project, `${project}-removed`);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const stopped = await f.hub.services.stop({ operationId: "stop-missing-with-decoy", sessionId: OLD, machineId: BOX,
    homeEpoch: out.value.home.epoch, mode: "graceful" });
  expect(stopped, JSON.stringify(stopped)).toMatchObject({ outcome: "refused" });
  expect(await f.hub.homes.read(OLD)).toMatchObject({ machineId: BOX, state: "running", epoch: out.value.home.epoch });
}, 120_000);

it("ignores an unrelated store sync failure on a first move", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const first = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  if (!first.ok || !("placement" in first.value)) throw new Error(`Other move failed: ${JSON.stringify(first)}`);
  f.addOldWork();
  const failure = { code: 1 as const, reason: "Fixture failure", operationId: "fixture", home: null, epoch: null,
    repairCommand: null, value: null, storeKey: first.value.placement.stores[0] };
  vi.spyOn(f.hub.sync, "sync").mockResolvedValueOnce([failure]);
  const out = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
}, 120_000);

it("keeps first-move failures in the agent's stores and global store blocking", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const sync = vi.spyOn(f.hub.sync, "sync");
  const failure = { code: 1 as const, reason: "Fixture failure", operationId: "fixture", home: null, epoch: null,
    repairCommand: null, value: null };
  for (const storeKey of [WORK_KEY, REPO, "global", undefined] as const) {
    sync.mockResolvedValueOnce([{ ...failure, ...(storeKey && { storeKey }) }]);
    const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
    expect(result, JSON.stringify({ storeKey, result })).toMatchObject({ ok: false, step: "check" });
    expect(f.stops).toEqual([]);
    expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  }
  sync.mockRestore();
  const out = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
}, 120_000);

it("refuses a failed global sync after joining a new receiver before Stop", async () => {
  const f = await convertedFixture(), fresh = f.freshFolder();
  const realSync = f.hub.sync.sync.bind(f.hub.sync);
  let calls = 0;
  const sync = vi.spyOn(f.hub.sync, "sync").mockImplementation(async (...args) => {
    const results = await realSync(...args);
    if (++calls === 2) return [...results, { code: 1 as const, reason: "Fixture failure", operationId: "fixture", home: null,
      epoch: null, repairCommand: null, value: null, storeKey: "global" as const }];
    return results;
  });
  const result = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(f.stops).toEqual([]);
  expect(f.owners.get(fresh.id)?.map(owner => owner.machine)).toEqual([HUB]);
  sync.mockRestore();
  const moved = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
}, 120_000);

it("admits Stop for a moved agent from a folder created after upgrade", async () => {
  const f = await convertedFixture({ liveHub: true }), fresh = f.freshFolder();
  const moved = await f.hub.services.relocate({ sessionId: fresh.id, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!moved.ok) throw new Error("Move failed");
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.stop({ operationId: "stop-new-folder", sessionId: fresh.id, machineId: BOX,
    homeEpoch: moved.value.home.epoch, mode: "graceful" });
  // This fixture cannot prove a real process exit, so Stop may remain pending.
  expect(result, JSON.stringify(result)).toMatchObject({ outcome: "pending", homeState: "stopped", machineId: BOX });
  expect((await f.hub.homes.read(fresh.id))?.state).toBe("stopped");
}, 90_000);

it("restarts a first-moved agent after it writes work and Pi exits", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  commitChange(box, { project: WORK_KEY, sessionId: OLD }, { op: "add", operationId: "after-arrival",
    goal: "Work after arrival", doneWhen: "Recorded", next: "Check" });
  f.owners.set(OLD, []); // Pi exited, but the committed home remains running.
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const restarted = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(restarted, JSON.stringify(restarted)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(box.prepare("SELECT 1 FROM ledger_work WHERE session_id=? AND goal=?").get(OLD, "Work after arrival")).toBeDefined();
}, 90_000);

it("moves the same agent four times with new rows on both machines", async () => {
  const f = await convertedFixture();
  const hubStore = f.hub.options.ledger!.open(WORK_KEY), boxStore = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  for (let trip = 0; trip < 4; trip++) {
    const from = trip % 2 === 0 ? HUB : BOX, to = trip % 2 === 0 ? BOX : HUB;
    const current = from === HUB ? hubStore : boxStore;
    current.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,?, 'worker','done',?)")
      .run(`trip-run-${trip}`, OLD, from);
    current.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,?,?,?,?,?)")
      .run(`trip-event-${trip}`, `trip-run-${trip}`, OLD, trip + 1, trip % 2 ? "child_supervisor" : "log",
        JSON.stringify({ version: 1, directory: "/fixture/private" }));
    commitChange(current, { project: WORK_KEY, sessionId: OLD }, { op: "add", operationId: `trip-work-${trip}`,
      goal: `trip work ${trip}`, doneWhen: "Verified", next: "Check" });
    expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: to });
    expect(result, JSON.stringify({ trip, result })).toMatchObject({ ok: true, value: { home: { machineId: to, state: "running" } } });
    expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([to]);
    expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
    for (const store of [hubStore, boxStore]) {
      expect(store.prepare("SELECT count(*) FROM runs WHERE session_id=?").pluck().get(OLD)).toBe(trip + 1);
      expect(store.prepare("SELECT count(*) FROM run_events WHERE session_id=?").pluck().get(OLD)).toBe(trip + 1);
      expect(store.prepare("SELECT count(*) FROM ledger_work WHERE session_id=?").pluck().get(OLD)).toBe(trip + 1);
      expect(store.prepare("SELECT id FROM runs WHERE id=?").get(`trip-run-${trip}`)).toBeDefined();
      expect(store.prepare("SELECT uuid FROM run_events WHERE uuid=?").get(`trip-event-${trip}`)).toBeDefined();
      expect(store.prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal=?").get(OLD, `trip work ${trip}`)).toBeDefined();
    }
  }
}, 120_000);

it.each([["before commit", "stage-transcript"], ["after commit", "finalize-arrival"]] as const)(
  "recovers an unplanned move after a lost link %s", async (point, trigger) => {
    const f = await convertedFixture(), fresh = f.freshFolder(), id = fresh.id;
    let online = true, fired = false;
    f.onCall(kind => {
      if (!fired && kind === trigger) { fired = true; online = false; }
      if (!online) throw new Error("fixture link lost");
    });
    const failed = await f.hub.services.relocate({ sessionId: id, destinationMachine: BOX });
    expect(fired).toBe(true);
    expect(failed.ok).toBe(false);
    expect((f.owners.get(id) ?? []).length).toBeLessThanOrEqual(1);
    if (point === "after commit") expect(await f.hub.homes.read(id)).toMatchObject({ machineId: BOX, state: "running" });
    else expect(await f.hub.homes.read(id)).toMatchObject({ machineId: HUB });
    online = true;
    expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const retried = await f.hub.services.relocate({ sessionId: id, destinationMachine: BOX });
    expect(retried, JSON.stringify(retried)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
    expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  }, 90_000);

it("refuses an unavailable first sync while the source keeps running", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  vi.spyOn(f.hub.sync, "sync").mockRejectedValueOnce(new Error("fixture link unavailable"));
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result).toMatchObject({ ok: false, step: "check", refusal: { code: "sync-failed" } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("refuses foreign rows during first-move preparation without stopping", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('foreign',?,'worker','done',?)").run(OLD, BOX);
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result).toMatchObject({ ok: false, step: "check" });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("C: refuses pre-cut history to a box that never held the planned folder", () => runCase("C"), 60_000);
it("E: refuses an unplanned box folder that existed at upgrade", () => runCase("E"), 60_000);

it("A/F: refuses the old unplanned agent and moves its new sibling out and back", async () => {
  const f = await convertedFixture(), transcript = f.addSibling();
  const original = sessionData(f.nativeHub.projectFile, SIBLING), originalHeld = held(f.nativeHub.projectFile);
  const oldData = sessionData(f.nativeHub.projectFile, LOCAL);
  const old = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: BOX });
  expect(old).toMatchObject({ ok: false, step: "check", refusal: { message: expect.stringMatching(/before.*upgrade/i) } });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(f.nativeHub.projectFile, LOCAL)).toEqual(oldData);
  expect(original.session).toHaveLength(1);
  expect(original.ledger.ledger_work).not.toEqual([]);
  const native = openDbReadOnly(f.nativeHub.projectFile)!;
  try { expect(readUpgrade(native).kind).toBe("native"); } finally { native.close(); }
  const out = await f.hub.services.relocate({ sessionId: SIBLING, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!out.ok || !("placement" in out.value)) throw new Error("Sibling was not relocated");
  const target = f.runtimes.get(BOX)!.options.ledger!.open(out.value.placement.stores[0]);
  expect(sessionData(target.raw.name, SIBLING)).toEqual(original);
  expect(target.prepare("SELECT id FROM sessions WHERE id=?").get(LOCAL)).toBeUndefined();
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([BOX]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: SIBLING, destinationMachine: HUB });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(readFileSync(transcript, "utf8")).toContain(body);
  expect(sessionData(f.nativeHub.projectFile, SIBLING)).toEqual(original);
  expect(held(f.nativeHub.projectFile)).toEqual(originalHeld);
}, 90_000);

it("F: a second agent can use a native store after its first agent", async () => {
  const f = await convertedFixture();
  const transcript = f.addSibling();
  const db = openDb(f.nativeHub.projectFile, { fileMustExist: true });
  try {
    let first;
    do { first = seedSession(db, LOCAL, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!first.complete && !first.retryable);
    expect(first.complete).toBe(true);
    expect(db.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBe(NATIVE_KEY);
    const before = sessionData(db.raw.name, SIBLING), heldBefore = held(db.raw.name), text = readFileSync(transcript, "utf8");
    let second;
    do { second = seedSession(db, SIBLING, 1, NATIVE_KEY, 65_536, f.hub.options.globalDb); } while (!second.complete && !second.retryable);
    expect(second.complete).toBe(true);
    expect(sessionData(db.raw.name, SIBLING)).toEqual(before);
    expect(held(db.raw.name)).toEqual(heldBefore);
    expect(readFileSync(transcript, "utf8")).toBe(text);
    expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  } finally { db.close(); }
}, 60_000);
