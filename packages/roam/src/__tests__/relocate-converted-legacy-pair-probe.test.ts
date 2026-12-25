import { expect, it } from "vitest";
import { bindAssignment } from "../../../ledger/src/assignments";
import { commitChange, readWork } from "@spider/ledger";
import { writeSessionStart } from "@spider/db-core/roam/session-start";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { readRelease } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OTHER, PARENT, OLD, LOCAL, SIBLING, convertedFixture } from "./relocate-converted-fixture";
import { sealedThrough } from "../ledger-upgrade-sync";
import { admittedSessions, admitSession, joinUnplannedStore } from "../unplanned-join";
import { createV0SyncTransport } from "../relocate/remote";

it("delivers an appended start to an existing unfiltered pair", async () => {
  const f = await convertedFixture({ parentRunBeforeCut: true });
  const source = f.hub.options.ledger!.open(WORK_KEY), options = f.hub.options;
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(readRelease(options.globalDb, WORK_KEY, PARENT)).toBeDefined();
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const peer = options.config.peers.find(item => item.machineId === OTHER)!;
  await joinUnplannedStore({ config: options.config, globalDb: options.globalDb, peer, key: WORK_KEY,
    transport: createV0SyncTransport(options.transport), operationId: "v0-old-pair-probe" });
  const pairKey = JSON.stringify([OTHER, WORK_KEY]);
  // An existing pre-filter pair is preserved as exactly this durable record.
  writeLocal(options.globalDb, "unplanned-pair", pairKey, { stream });
  expect(readLocal(options.globalDb, "unplanned-pair", pairKey)).toEqual({ stream });
  const cut = sealedThrough(source);
  const owner = { project: WORK_KEY, sessionId: PARENT };
  const work = commitChange(source, owner, { op: "add", operationId: "old-pair-work", goal: "Finish work",
    doneWhen: "Verified", next: "Check", steps: ["Check the run"] });
  const step = readWork(source, owner, work.id).steps[0];
  bindAssignment(source, owner, { target: { id: work.id, stepId: step.id, expectedRevision: work.revision }, runId: "precut-run", stageId: "single" });
  const assignment = source.prepare("SELECT min(seq) FROM roam_changes WHERE entity='ledger_assignments' AND writer_session=?")
    .pluck().get(PARENT) as number;
  expect(assignment).toBeGreaterThan(cut);
  source.prepare("UPDATE runs SET status='done' WHERE id='precut-run'").run();
  const siblingOwner = { project: WORK_KEY, sessionId: OLD };
  const siblingWork = commitChange(source, siblingOwner, { op: "add", operationId: "sibling-old-pair-work", goal: "Sibling work",
    doneWhen: "Verified", next: "Check", steps: ["Check the run"] });
  const siblingStep = readWork(source, siblingOwner, siblingWork.id).steps[0];
  bindAssignment(source, siblingOwner, { target: { id: siblingWork.id, stepId: siblingStep.id, expectedRevision: siblingWork.revision },
    runId: "sibling-precut-run", stageId: "single" });
  const siblingAssignment = source.prepare("SELECT min(seq) FROM roam_changes WHERE entity='ledger_assignments' AND writer_session=?")
    .pluck().get(OLD) as number;
  expect(siblingAssignment).toBeGreaterThan(cut);
  await f.hub.sync.prepareJoinedSession(peer, WORK_KEY, stream);
  expect(admittedSessions(options.globalDb, OTHER, WORK_KEY, stream)).toEqual({});
  const start = await writeSessionStart(source, { globalDb: options.globalDb, key: WORK_KEY, root: PARENT,
    epoch: 1, machine: OTHER, reusable: () => false });
  expect(start.rows).toBeGreaterThanOrEqual(assignment);
  expect(admitSession(options.globalDb, OTHER, WORK_KEY, stream, PARENT, start)).toBe("admitted");
  expect(admittedSessions(options.globalDb, OTHER, WORK_KEY, stream)).toEqual({ [PARENT]: start });
  const result = await f.hub.sync.sync(OTHER);
  expect(result.filter(row => row.code !== 0), JSON.stringify({ cut, assignment, start, result })).toEqual([]);
  const target = f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY);
  expect(target.prepare("SELECT run_id FROM ledger_assignments WHERE run_id='precut-run'").get()).toEqual({ run_id: "precut-run" });
  expect(target.prepare("SELECT 1 FROM runs WHERE id='sibling-precut-run'").get()).toBeUndefined();
  expect(target.prepare("SELECT 1 FROM ledger_assignments WHERE run_id='sibling-precut-run'").get()).toBeUndefined();
  expect(f.owners.get(PARENT)?.map(row => row.machine)).toEqual([HUB]);
}, 90_000);

it("moves a sibling through an old pair after another agent was forced away", async () => {
  const f = await convertedFixture({ liveHub: true });
  f.addSibling();
  const first = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: OTHER });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  if (!first.ok || !("placement" in first.value)) throw new Error("First move failed");
  const key = first.value.placement.stores[0];
  const stream = f.hub.options.ledger!.open(key).prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  f.offline.add(OTHER);
  f.owners.delete(LOCAL);
  const forced = await f.hub.services.setHome({ sessionId: LOCAL, destinationMachine: HUB, force: true,
    confirmation: `reassign ${LOCAL} to ${HUB}; source will not run` });
  expect(forced, JSON.stringify(forced)).toMatchObject({ ok: true, value: { machineId: HUB, state: "running" } });
  const resumed = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: HUB });
  expect(resumed, JSON.stringify(resumed)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  f.offline.delete(OTHER);
  const pairKey = JSON.stringify([OTHER, key]);
  writeLocal(f.hub.options.globalDb, "unplanned-pair", pairKey, { stream });
  expect(readLocal(f.hub.options.globalDb, "unplanned-pair", pairKey)).toEqual({ stream });
  const sibling = await f.hub.services.relocate({ sessionId: SIBLING, destinationMachine: OTHER });
  expect(sibling, JSON.stringify(sibling)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.owners.get(SIBLING)?.map(owner => owner.machine)).toEqual([OTHER]);
}, 90_000);
