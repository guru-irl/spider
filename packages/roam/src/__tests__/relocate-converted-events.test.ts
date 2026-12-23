// The converted fixture is shared; each case converts independent physical stores.
import { PARENT, OLD, convertedFixture } from "./relocate-converted-fixture";
import { expect, it } from "vitest";
import { commitChange } from "@spider/ledger";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { handleRelocateAgent } from "../relocate/remote";

it("moves a session with each rewritten event type", async () => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('child-run',?,'worker','done',?)").run(OLD, HUB);
  const payload = JSON.stringify({ version: 1, directory: "/fixture/private", remaining: ["continue"] });
  const types = ["child_supervisor", "child_transcript", "chain_steps"] as const;
  for (const type of types) source.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,tool,summary,payload) VALUES (?,'child-run',?,1,?,'local tool','local summary',?)")
    .run(`child-${type}`, OLD, type, payload);
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  for (const type of types) {
    const event = target.prepare("SELECT uuid,run_id,session_id,ts,type,tool,summary,payload FROM run_events WHERE uuid=?").get(`child-${type}`) as Record<string, unknown>;
    expect(event).toMatchObject({ uuid: `child-${type}`, run_id: "child-run", session_id: OLD, ts: 1, type, tool: null, summary: null });
    expect(event.payload).not.toBe(payload);
  }
}, 90_000);

it.each([
  ["log", "tool", "changed tool"], ["log", "summary", "changed summary"], ["log", "payload", "changed payload"],
  ["constructor", "payload", "changed payload"], ["child_supervisor", "ts", 2],
] as const)("refuses a changed %s event %s", async (type, column, changed) => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('child-run',?,'worker','done',?)").run(OLD, HUB);
  source.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,tool,summary,payload) VALUES ('child-event','child-run',?,1,?,'tool','summary','{}')")
    .run(OLD, type);
  let damaged = false;
  f.onInstall(() => {
    if (damaged) return;
    target.exec("UPDATE roam_meta SET importing=1");
    try { target.prepare(`UPDATE run_events SET ${column}=? WHERE uuid='child-event'`).run(changed); }
    finally { target.exec("UPDATE roam_meta SET importing=0"); }
    damaged = true;
  });
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(damaged).toBe(true);
  expect(result).toMatchObject({ ok: false, refusal: { message: expect.stringContaining("run_events") } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.launches.filter(item => item.id === OLD && item.machine === BOX)).toEqual([]);
}, 90_000);

it("moves a run event written while the source stops", async () => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  source.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('late-run',?,'worker','running',?)").run(OLD, HUB);
  f.onStop(id => {
    if (id === OLD) source.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary) VALUES ('late-event','late-run',?,1,'log','at stop')").run(OLD);
  });
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(target.prepare("SELECT uuid,run_id,session_id,type,summary FROM run_events WHERE uuid='late-event'").get())
    .toEqual({ uuid: "late-event", run_id: "late-run", session_id: OLD, type: "log", summary: "at stop" });
}, 90_000);

it.each([["unreleased", OLD], ["released", PARENT]] as const)(
  "moves a %s session that writes Ledger work while stopping", async (_kind, id) => {
    const f = await convertedFixture();
    const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
    f.onStop(stopped => {
      if (stopped === id) commitChange(source, { project: WORK_KEY, sessionId: id }, { op: "add", operationId: "work-at-stop",
        goal: "work at stop", doneWhen: "Verified", next: "Check" });
    });
    const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: BOX });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
    expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
    expect(target.prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal='work at stop'").get(id)).toEqual({ goal: "work at stop" });
  }, 90_000);

it("refuses a move-scoped operation addressed to the global store", async () => {
  const f = await convertedFixture();
  const options = f.runtimes.get(BOX)!.options;
  const operation = { id: "global-cursor", machineId: BOX, expectedEpoch: null, kind: "cursor",
    args: { storeKey: "global", sourceMachine: HUB, stream: HUB } };
  const move = { hubMachineId: HUB, moveId: "v0-11111111-1111-4111-8111-111111111111", movingEpoch: 2 };
  const direct = await handleRelocateAgent({ version: 1, kind: "data", operation, move: { ...move, storeKey: "global" } }, options);
  expect(direct).toMatchObject({ ok: false, refusal: { code: "invalid-arguments" } });
  const mismatched = await handleRelocateAgent({ version: 1, kind: "data", operation, move: { ...move, storeKey: WORK_KEY } }, options);
  expect(mismatched).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
}, 90_000);
