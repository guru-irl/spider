import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { commitChange } from "@spider/ledger";
import { seedSession } from "@spider/db-core/roam/seed";
import { readAck, readPlan, readRelease } from "@spider/db-core/roam/upgrade-state";
import { canonicalScopedJson, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OTHER, PARENT, convertedFixture, sessionData } from "./relocate-converted-fixture";

it("moves a released session between original holders without a third-holder move proof", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  expect(readPlan(f.hub.options.globalDb).holders.filter(pin => pin.key === WORK_KEY).map(pin => pin.machine).sort())
    .toEqual([HUB, BOX, OTHER].sort());
  const release = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT);
  expect(release).toBeDefined();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  const original = sessionData(source.raw.name, PARENT);
  f.dataCalls.length = 0;
  const out = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  const journal = !out.ok && out.moveId ? f.hub.options.journal.read(out.moveId).map(row => ({ action: row.action, timing: row.result.timing })) : [];
  expect(out, JSON.stringify({ out, calls: f.dataCalls, launches: f.launches, owners: f.owners.get(PARENT), journal })).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([BOX]);
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  expect(sessionData(box.raw.name, PARENT)).toEqual(original);
  expect(f.dataCalls.filter(call => call.machine === OTHER && call.kind === "ledger-proof")).toEqual([]);
  commitChange(box, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "finished-on-box",
    goal: "Work on destination", doneWhen: "Recorded", next: "Return" });
  let wroteTail = false;
  f.onStop(id => {
    if (id !== PARENT || wroteTail) return;
    commitChange(box, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "tail-on-box",
      goal: "Work at Stop", doneWhen: "Recorded", next: "Return" });
    wroteTail = true;
  });
  f.dataCalls.length = 0;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  expect(back, JSON.stringify({ back, calls: f.dataCalls })).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(wroteTail).toBe(true);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(source.raw.name, PARENT)).toEqual(sessionData(box.raw.name, PARENT));
  expect(f.dataCalls.filter(call => call.machine === OTHER && call.kind === "ledger-proof")).toEqual([]);
  const advanced = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT)!;
  expect({ ...advanced, tip: release!.tip }).toEqual(release);
  expect(advanced.tip.count).toBeGreaterThan(release!.tip.count);
}, 90_000);

it.each(["global gap", "seed conflict", "missing release"] as const)("refuses %s on a released source before Stop", async fault => {
  const f = await convertedFixture();
  const global = f.hub.options.globalDb, source = f.hub.options.ledger!.open(WORK_KEY);
  const release = readRelease(global, WORK_KEY, PARENT)!;
  if (fault === "missing release") global.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?")
    .run(canonicalScopedJson(["release", WORK_KEY, PARENT]));
  if (fault === "global gap") {
    const stream = global.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const gap = { version: 1, sender: HUB, stream, seq: 1, id: "fixture-gap", digest: "a".repeat(64), root: PARENT, reason: "fixture gap" };
    global.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
      .run(canonicalScopedJson(["gap", HUB, stream, 1]), canonicalScopedJson(gap));
  }
  if (fault === "seed conflict") {
    const identity = readScopedStoreIdentity(source), ack = readAck(global, WORK_KEY, HUB)!;
    const entry = ack.entries.find(item => item.root === PARENT && item.kind === "verified");
    if (!entry || entry.kind !== "verified") throw new Error("Missing fixture receipt");
    const conflict = { version: 1, key: WORK_KEY, receiver: HUB, instance: identity.instance, stream: identity.store.stream,
      generation: release.generation, root: PARENT, result: release.result, rows: entry.rows,
      presented: release.result, observed: "b".repeat(64), reason: "fixture conflict" };
    source.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
      .run(canonicalScopedJson(["conflict", WORK_KEY, HUB, PARENT]), canonicalScopedJson(conflict));
  }
  const before = await f.hub.homes.read(PARENT);
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result).toMatchObject({ ok: false, step: "check" });
  expect(await f.hub.homes.read(PARENT)).toEqual(before);
  expect(f.stops).toEqual([]);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);

it("moves a released session with an unversioned root and an older captured run", async () => {
  const f = await convertedFixture({ parentRunBeforeCut: true });
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, PARENT)).toBeDefined();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  expect(source.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key=?").get(PARENT)).toBeUndefined();
  expect(source.prepare("SELECT 1 FROM roam_versions WHERE entity='runs' AND row_key='precut-run'").get()).toBeDefined();
  const moved = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([OTHER]);
  const target = f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY);
  expect(target.prepare("SELECT id FROM sessions WHERE id=?").get(PARENT)).toEqual({ id: PARENT });
  expect(target.prepare("SELECT id FROM runs WHERE id='precut-run'").get()).toEqual({ id: "precut-run" });
}, 90_000);

it("refuses a foreign unversioned run while preparing a released session", async () => {
  const f = await convertedFixture({ parentRunBeforeCut: true });
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, PARENT)).toBeDefined();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  source.exec("UPDATE roam_meta SET capture_enabled=0");
  try {
    source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('foreign-unproved',?,'worker','done',?)")
      .run(PARENT, BOX);
  } finally { source.exec("UPDATE roam_meta SET capture_enabled=1"); }
  const moved = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: false, step: "check" });
  expect(f.stops).toEqual([]);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(source.prepare("SELECT 1 FROM roam_versions WHERE entity='runs' AND row_key='foreign-unproved'").get()).toBeUndefined();
}, 90_000);

it("refuses a foreign row when resuming an incomplete first seed", async () => {
  const f = await convertedFixture({ parentRunBeforeCut: true });
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, PARENT, 1, WORK_KEY, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  source.prepare("UPDATE roam_seed_progress SET complete=0 WHERE session_id=? AND entity='ledger_work'").run(PARENT);
  source.exec("UPDATE roam_meta SET capture_enabled=0");
  try { source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('foreign-late',?,'worker','done',?)").run(PARENT, BOX); }
  finally { source.exec("UPDATE roam_meta SET capture_enabled=1"); }
  const moved = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: false, step: "check" });
  expect(f.stops).toEqual([]);
  expect(source.prepare("SELECT 1 FROM roam_versions WHERE entity='runs' AND row_key='foreign-late'").get()).toBeUndefined();
}, 90_000);

it("refuses a missing root version after a released session was seeded", async () => {
  const f = await convertedFixture({ parentRunBeforeCut: true });
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, PARENT, 1, WORK_KEY, 65536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect(source.prepare("DELETE FROM roam_versions WHERE entity='sessions' AND row_key=?").run(PARENT).changes).toBe(1);
  const moved = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: false, step: "check" });
  expect(f.stops).toEqual([]);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(source.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key=?").get(PARENT)).toBeUndefined();
}, 90_000);

it("refuses a changed released-session row before committing the destination", async () => {
  const f = await convertedFixture();
  const target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  let damaged = false;
  f.onInstall(() => {
    if (damaged) return;
    target.exec("UPDATE roam_meta SET importing=1");
    try { target.prepare("UPDATE ledger_work SET goal='different' WHERE session_id=?").run(PARENT); }
    finally { target.exec("UPDATE roam_meta SET importing=0"); }
    damaged = true;
  });
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(damaged).toBe(true);
  expect(result).toMatchObject({ ok: false, step: "install-destination", refusal: { message: expect.stringContaining("ledger_work") } });
  expect(f.launches.filter(item => item.id === PARENT && item.machine === BOX)).toEqual([]);
}, 90_000);

it("refuses an unresolved destination gap before committing the home", async () => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const stream = readScopedStoreIdentity(source).store.stream;
  let damaged = false;
  f.onInstall(() => {
    if (damaged) return;
    const gap = { version: 1, sender: HUB, stream, seq: 100, id: "missing-predecessor", digest: "a".repeat(64), root: PARENT, reason: "unresolved" };
    target.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
      .run(canonicalScopedJson(["gap", HUB, stream, 100]), canonicalScopedJson(gap));
    damaged = true;
  });
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(damaged).toBe(true);
  expect(result).toMatchObject({ ok: false, step: "install-destination" });
  expect(f.launches.filter(item => item.id === PARENT && item.machine === BOX)).toEqual([]);
}, 90_000);

it("undoes an old moving checkpoint that has no row comparison", async () => {
  const f = await convertedFixture();
  const check = f.hub.adapters.ports.check.bind(f.hub.adapters.ports);
  const legacyCheck: typeof check = async (...args) => {
    const result = await check(...args);
    if (!result.ok || result.value.version !== 1) return result;
    const { compareRows: _compareRows, ...plan } = result.value;
    return { ok: true, value: plan };
  };
  const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
  let lost = false;
  const fail = vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
    if (!lost && expected.state === "moving" && next.machineId === BOX) { lost = true; throw new Error("fixture CAS unavailable"); }
    return cas(expected, next, ...rest);
  });
  const { relocate } = await import("../relocate/relocate");
  const first = await relocate({ sessionId: PARENT, destinationMachine: BOX }, { ...f.hub.adapters.ports, check: legacyCheck });
  expect(lost, JSON.stringify(first)).toBe(true);
  expect(first, JSON.stringify(first)).toMatchObject({ ok: false, step: "commit-home", home: { state: "moving" } });
  fail.mockRestore();
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const undone = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);
