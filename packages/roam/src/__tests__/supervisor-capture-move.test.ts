import { expect, it, vi } from "vitest";
import * as seed from "@spider/db-core/roam/seed";
import { createHomeSupervisor } from "../relocate/supervisor";
import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";

it("captures an unversioned row before freezing a running move source", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { state: "running" } } });
  let checked = false, fault: unknown;
  f.hooks(async (input, run) => {
    if (input.kind !== "stop") return run();
    try {
      f.withPiStores(true, db => {
        db.prepare("INSERT INTO run_events(uuid,session_id,ts,type) VALUES ('late-event',?,1,'progress')").run(id);
        db.prepare("DELETE FROM roam_versions WHERE entity='run_events' AND row_key='late-event'").run();
        expect(db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key='late-event'").get()).toBeUndefined();
      }, true);
      const reply = await run();
      f.withPiStores(true, db => {
        expect(db.prepare("SELECT state FROM roam_sessions WHERE session_id=?").pluck().get(id)).toBe("frozen");
        expect(db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key='late-event'").get()).toBeDefined();
      });
      checked = true;
      return reply;
    } catch (error) { fault = error; throw error; }
  });
  const returned = await f.relocate(mac);
  expect(checked, `${String(fault)} ${JSON.stringify(returned)}`).toBe(true);
  expect(returned).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "running" } } });
});

it("does not repeat a full seed on the live destination after relocation", async () => {
  const f = await contextRelocateFixture({ nativeEffects: true });
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { state: "running" } } });
  await f.onBox(async () => {
    const calls = vi.spyOn(seed, "seedSession");
    const reports: unknown[] = [];
    const loop = createHomeSupervisor({ ...f.target.adapters.supervisor,
      owner: async () => ({ kind: "live", pid: 83008, terminal: "fixture-terminal" }),
      report: (_id, refusal) => reports.push(refusal),
    }, () => {});
    try {
      await loop.tick();
      expect(reports).toEqual([]);
      expect(calls.mock.calls.length).toBeGreaterThan(0);
      const first = calls.mock.calls.length;
      await loop.tick();
      expect(reports).toEqual([]);
      expect(calls).toHaveBeenCalledTimes(first);
    } finally { await loop.stop(); }
  });
  expect(f.membership(true)).toEqual({ epoch: 3, state: "active" });
});

it("seeds a late row on Start after a standalone Stop", async () => {
  const f = await contextRelocateFixture();
  expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { state: "running", epoch: 3 } } });
  f.withPiStores(true, db => {
    db.prepare("INSERT INTO run_events(uuid,session_id,ts,type) VALUES ('before-stop',?,1,'progress')").run(id);
    db.prepare("DELETE FROM roam_versions WHERE entity='run_events' AND row_key='before-stop'").run();
  }, true);
  expect(await f.runtime.stopSession({ operationId: "capture-stop", sessionId: id, machineId: destination, homeEpoch: 3, mode: "graceful" }))
    .toMatchObject({ outcome: "complete", homeEpoch: 4, homeState: "stopped" });
  f.withPiStores(true, db => {
    expect(db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key='before-stop'").get()).toBeUndefined();
  });
  const started = await f.runtime.services.start({ operationId: "capture-start", sessionId: id, machineId: destination, homeEpoch: 4 });
  expect(started, JSON.stringify(started)).toMatchObject({ outcome: "complete", homeState: "running", homeEpoch: 5 });
  f.withPiStores(true, db => {
    expect(db.prepare("SELECT 1 FROM roam_versions WHERE entity='run_events' AND row_key='before-stop'").get()).toBeDefined();
  });
});
