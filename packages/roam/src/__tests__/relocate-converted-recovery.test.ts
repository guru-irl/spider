// The converted fixture is shared; each case converts independent physical stores.
import { PARENT, OLD, convertedFixture, held, sessionData } from "./relocate-converted-fixture";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { seedSession } from "@spider/db-core/roam/seed";
import { readRelease } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import * as transfer from "../relocate/transfer";
import * as processes from "../relocate/local-process";

it.each(["stop-source", "pull-source", "push-destination", "install-destination", "commit-home"] as const)(
  "recovers the source after %s refuses", async fault => {
    const f = await convertedFixture();
    f.addOldWork();
    const source = f.hub.options.ledger!.open(WORK_KEY);
    let seeded;
    do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
    expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
    let fired = false;
    const hidden = `${f.oldTranscript}.hidden`;
    f.onStop(id => {
      if (id !== OLD || fired) return;
      if (fault === "stop-source") { fired = true; throw new Error("fixture stop reply lost"); }
    });
    const capture = transfer.captureContextSession;
    vi.spyOn(transfer, "captureContextSession").mockImplementation(async (...args) => {
      if (!fired && fault === "pull-source") { fired = true; renameSync(f.oldTranscript, hidden); }
      return capture(...args);
    });
    f.onCall(kind => {
      if (!fired && (fault === "push-destination" && kind === "stage-transcript" || fault === "install-destination" && kind === "install")) {
        fired = true; throw new Error("fixture peer refused");
      }
    });
    const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
    vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
      if (!fired && fault === "commit-home" && next.state === "running" && next.machineId === BOX) {
        fired = true; throw new Error("fixture CAS unavailable");
      }
      return cas(expected, next, ...rest);
    });
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
    expect(fired).toBe(true);
    if (fault === "pull-source") {
      expect(result).toMatchObject({ ok: false, step: fault, home: { machineId: HUB, state: "moving" },
        refusal: { nextStep: expect.stringContaining("finish restoring the source") } });
      expect(f.owners.get(OLD) ?? []).toEqual([]);
      renameSync(hidden, f.oldTranscript);
      process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
      const undo = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
      expect(undo, JSON.stringify(undo)).toMatchObject({ ok: true, value: { disposition: "undone" } });
    } else expect(result, JSON.stringify({ result, journal: !result.ok && result.moveId ? f.hub.options.journal.read(result.moveId) : [] })).toMatchObject({ ok: false, step: fault, home: { machineId: HUB, state: "running" } });
    expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
    expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toHaveLength(1);
  }, 90_000);

it("restores a source independently of unrelated host processes", async () => {
  let outsideAppeared = false, fired = false;
  vi.spyOn(processes, "locklessPiInCheckout").mockImplementation(async () => outsideAppeared
    ? ["PID 12345 (pi; working folder unavailable)"] : []);
  const f = await convertedFixture();
  const owner = f.owners.get(OLD)![0];
  expect(await processes.locklessPiInCheckout(owner.cwd, { lockRoot: join(f.f.root, "locks"), sessionId: OLD }))
    .toEqual([`PID ${owner.pid} (pi; this session)`]);
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  f.onStop(id => {
    if (id === OLD && !fired) { fired = true; outsideAppeared = true; throw new Error("fixture stop reply lost"); }
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(fired).toBe(true);
  expect(result).toMatchObject({ ok: false, step: "stop-source", home: { machineId: HUB, state: "running" } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toHaveLength(1);
}, 90_000);

it("recovers a lost reply after home commit without launching two copies", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
  let fired = false;
  vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
    const result = await cas(expected, next, ...rest);
    if (!fired && next.state === "running" && next.machineId === BOX) { fired = true; throw new Error("fixture reply lost"); }
    return result;
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const first = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(fired).toBe(true);
  expect(first).toMatchObject({ ok: false, step: "commit-home", home: { machineId: BOX, state: "running" } });
  expect(f.owners.get(OLD) ?? []).toEqual([]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const retry = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.launches.filter(item => item.id === OLD)).toHaveLength(1);
}, 90_000);

it("G: syncs a seeded never-moved owner over an existing planned pair", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const sourceFile = f.f.sources[0].projects[0].path;
  const source = openDb(sourceFile, { fileMustExist: true });
  try {
    let seeded;
    do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
    expect(seeded.complete).toBe(true);
  } finally { source.close(); }
  const target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const expected = sessionData(sourceFile, OLD);
  expect(expected.session).toHaveLength(1);
  expect(expected.ledger.ledger_work).toHaveLength(1);
  expect(expected.ledger.ledger_events).toHaveLength(2);
  expect(expected.ledger.ledger_steps).toHaveLength(1);
  expect(expected.ledger.ledger_references).toHaveLength(1);
  expect(sessionData(target.raw.name, OLD).session).toEqual([]);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
  const release = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT);
  const heldSource = held(sourceFile), heldTarget = held(target.raw.name);
  const round = await f.hub.sync.sync(BOX);
  expect(round.map(item => item.code)).not.toEqual([]);
  expect(round.filter(item => item.code !== 0)).toEqual([]);
  expect(round.map(item => item.reason)).toEqual(expect.arrayContaining(["pulled", "pushed"]));
  expect(sessionData(target.raw.name, OLD)).toEqual(expected);
  const again = await f.hub.sync.sync(BOX);
  expect(again.filter(item => item.code !== 0)).toEqual([]);
  expect(sessionData(sourceFile, OLD)).toEqual(expected);
  expect(sessionData(target.raw.name, OLD)).toEqual(expected);
  expect(held(sourceFile)).toEqual(heldSource);
  expect(held(target.raw.name)).toEqual(heldTarget);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, PARENT)).toEqual(release);
  expect(f.calls).toContain(BOX);
}, 60_000);
