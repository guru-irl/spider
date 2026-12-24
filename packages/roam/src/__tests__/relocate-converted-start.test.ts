import { OLD, convertedFixture } from "./relocate-converted-fixture";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { commitChange } from "@spider/ledger";
import { readRelease } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import * as stopStore from "../relocate/session-stop-store";

it("restarts once and returns with its work when another linked folder is missing", async () => {
  const f = await convertedFixture({ liveHub: true }), other = f.freshFolder();
  const first = await f.hub.services.relocate({ sessionId: other.id, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
  f.addOldWork();
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
  if (!moved.ok) throw new Error("Move failed");
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  commitChange(box, { project: WORK_KEY, sessionId: OLD }, { op: "add", operationId: "before-stop",
    goal: "Work before restart", doneWhen: "Recorded", next: "Check" });
  renameSync(other.project, `${other.project}-removed`);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const stopped = await f.hub.services.stop({ operationId: "stop-before-restart", sessionId: OLD, machineId: BOX,
    homeEpoch: moved.value.home.epoch, mode: "graceful" });
  expect(stopped, JSON.stringify(stopped)).toMatchObject({ outcome: "pending", homeState: "stopped" });
  expect(box.prepare("SELECT 1 FROM ledger_work WHERE session_id=? AND goal=?").get(OLD, "Work before restart")).toBeDefined();

  // The fixture cannot confirm a real process exit; keep the actual Stop and
  // Start paths but provide the exit confirmation they would receive from Pi.
  f.owners.delete(OLD);
  const projectStatus = stopStore.projectSessionStatus;
  vi.spyOn(stopStore, "projectSessionStatus").mockImplementation((...args) => {
    const result = projectStatus(...args);
    return args[0]?.state === "stopped" ? { ...result, status: "stopped" } : result;
  });
  const proof = vi.spyOn(stopStore, "hasStopProof").mockReturnValue(true);
  const home = await f.hub.homes.read(OLD);
  if (!home || home.state !== "stopped") throw new Error("Stop did not save a stopped home");
  const request = { operationId: "restart-with-missing-other", sessionId: OLD, machineId: BOX, homeEpoch: home.epoch };
  const before = f.launches.filter(item => item.id === OLD && item.machine === BOX).length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  await f.hub.services.start(request);
  await vi.waitFor(() => expect(f.launches.filter(item => item.id === OLD && item.machine === BOX)).toHaveLength(before + 1), { timeout: 12_000 });
  await f.hub.services.start(request);
  expect(f.launches.filter(item => item.id === OLD && item.machine === BOX)).toHaveLength(before + 1);
  expect(box.prepare("SELECT 1 FROM ledger_work WHERE session_id=? AND goal=?").get(OLD, "Work before restart")).toBeDefined();
  proof.mockRestore();
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.hub.options.ledger!.open(WORK_KEY).prepare("SELECT 1 FROM ledger_work WHERE session_id=? AND goal=?")
    .get(OLD, "Work before restart")).toBeDefined();
}, 120_000);

it.each([
  { cycles: 1, chain: "Stop, Start" },
  { cycles: 2, chain: "Stop, Start, Stop, Start" },
])("delivers work after a project pull outage: $chain", async ({ cycles }) => {
  const f = await convertedFixture({ liveHub: true });
  f.addOldWork();
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { epoch: 3 } } });
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeFalsy();
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const hub = f.hub.options.ledger!.open(WORK_KEY);
  const work = commitChange(box, { project: WORK_KEY, sessionId: OLD }, { op: "add", operationId: "before-pull-outage",
    goal: "Work saved while away", doneWhen: "Recorded", next: "Check" });
  expect(box.prepare(`SELECT writer_epoch FROM roam_changes WHERE entity='ledger_work' AND json_extract(body_json,'$.id')=?`)
    .pluck().get(work.id)).toBe(3);
  const atHub = () => hub.prepare("SELECT goal FROM ledger_work WHERE id=?").pluck().get(work.id);
  const launchCount = () => f.launches.filter(item => item.id === OLD && item.machine === BOX).length;
  const before = launchCount();
  let pullFailed = false, unreachable = true;
  f.onCall((kind, operation) => {
    if (unreachable && kind === "data" && operation?.kind === "export" && operation.args.storeKey === WORK_KEY) {
      pullFailed = true;
      throw new Error("Project pull unavailable");
    }
  });

  const projectStatus = stopStore.projectSessionStatus;
  // Supply only the exit proof the fixture cannot get from a real Pi owner.
  for (let cycle = 0; cycle < cycles; cycle++) {
    const epoch = 3 + cycle * 2;
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const stopped = await f.hub.services.stop({ operationId: `stop-without-pull-${cycle}`, sessionId: OLD, machineId: BOX,
      homeEpoch: epoch, mode: "graceful" });
    expect(stopped, JSON.stringify(stopped)).toMatchObject({ homeState: "stopped", homeEpoch: epoch + 1 });
    expect(pullFailed).toBe(true);
    expect(atHub()).toBeUndefined();
    f.owners.delete(OLD);
    const status = vi.spyOn(stopStore, "projectSessionStatus").mockImplementation((...args) => {
      const result = projectStatus(...args);
      return args[0]?.state === "stopped" ? { ...result, status: "stopped" } : result;
    });
    const proof = vi.spyOn(stopStore, "hasStopProof").mockReturnValue(true);
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const started = await f.hub.services.start({ operationId: `start-without-pull-${cycle}`, sessionId: OLD, machineId: BOX,
      homeEpoch: epoch + 1 });
    expect(started, JSON.stringify(started)).toMatchObject({ homeState: "running", homeEpoch: epoch + 2 });
    await vi.waitFor(() => expect(launchCount()).toBe(before + cycle + 1), { timeout: 12_000 });
    proof.mockRestore();
    status.mockRestore();
  }
  expect(atHub()).toBeUndefined();
  unreachable = false;
  const results = await f.hub.sync.sync(BOX);
  expect(results.filter(result => result.code)).toEqual([]);
  expect(atHub()).toBe("Work saved while away");
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(atHub()).toBe("Work saved while away");
}, 120_000);

it("does not launch when global synchronization fails during Start", async () => {
  const f = await convertedFixture({ liveHub: true });
  f.addOldWork();
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
  if (!moved.ok) throw new Error("Move failed");
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const stopped = await f.hub.services.stop({ operationId: "stop-before-failed-sync", sessionId: OLD, machineId: BOX,
    homeEpoch: moved.value.home.epoch, mode: "graceful" });
  expect(stopped, JSON.stringify(stopped)).toMatchObject({ outcome: "pending", homeState: "stopped" });
  f.owners.delete(OLD);
  const projectStatus = stopStore.projectSessionStatus;
  vi.spyOn(stopStore, "projectSessionStatus").mockImplementation((...args) => {
    const result = projectStatus(...args);
    return args[0]?.state === "stopped" ? { ...result, status: "stopped" } : result;
  });
  vi.spyOn(stopStore, "hasStopProof").mockReturnValue(true);
  const home = await f.hub.homes.read(OLD);
  if (!home || home.state !== "stopped") throw new Error("Stop did not save a stopped home");
  const syncGlobal = f.hub.sync.syncGlobal.bind(f.hub.sync);
  let failures = 0;
  vi.spyOn(f.hub.sync, "syncGlobal").mockImplementation(async peer => {
    const current = await f.hub.homes.read(OLD);
    if (current?.state === "running" && current.epoch > home.epoch) {
      failures++;
      throw new Error("Global store is unavailable");
    }
    return syncGlobal(peer);
  });
  const request = { operationId: "restart-with-failed-global", sessionId: OLD, machineId: BOX, homeEpoch: home.epoch };
  const before = f.launches.filter(item => item.id === OLD && item.machine === BOX).length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.start(request);
  expect(["pending", "refused"]).toContain(result.outcome);
  await vi.waitFor(() => expect(failures).toBeGreaterThan(0), { timeout: 12_000 });
  expect(f.launches.filter(item => item.id === OLD && item.machine === BOX)).toHaveLength(before);
  expect(f.owners.get(OLD) ?? []).toEqual([]);
}, 120_000);
