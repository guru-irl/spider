import { expect, it } from "vitest";
import { join } from "node:path";
import { OTHER, PARENT, OLD, convertedFixture, held, sessionData } from "./relocate-converted-fixture";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { bindAssignment } from "../../../ledger/src/assignments";
import { commitChange, readWork } from "@spider/ledger";
import { readRelease } from "@spider/db-core/roam/upgrade-state";
import { moveRows } from "../relocate/ledger-gate";
import { sealedThrough } from "../ledger-upgrade-sync";

it("moves a released session to a non-holder and back with its edits", async () => {
  const f = await convertedFixture({ parentRunBeforeCut: true });
  const source = f.hub.options.ledger!.open(WORK_KEY);
  const cut = sealedThrough(source);
  const original = source.prepare(`SELECT c.seq,c.schema_version FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id
    WHERE v.entity='runs' AND v.row_key='precut-run'`).get() as { seq: number; schema_version: number };
  expect(original.schema_version).toBe(14); expect(original.seq).toBeLessThanOrEqual(cut);
  const holder = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  expect(holder.prepare("SELECT id,origin_machine FROM sessions WHERE id=?").get(OLD)).toEqual({ id: OLD, origin_machine: HUB });
  expect(holder.prepare("SELECT id,session_id FROM runs WHERE id IN ('precut-run','sibling-precut-run') ORDER BY id").all())
    .toEqual([{ id: "precut-run", session_id: PARENT }, { id: "sibling-precut-run", session_id: OLD }]);
  for (const [id, run] of [[PARENT, "precut-run"], [OLD, "sibling-precut-run"]] as const) {
    const owner = { project: WORK_KEY, sessionId: id };
    const work = commitChange(source, owner, { op: "add", operationId: `work-${id}`, goal: `Work for ${id}`,
      doneWhen: "Verified", next: "Check", steps: ["Check the run"] });
    const step = readWork(source, owner, work.id).steps[0];
    bindAssignment(source, owner, { target: { id: work.id, stepId: step.id, expectedRevision: work.revision }, runId: run, stageId: "single" });
  }
  source.prepare("UPDATE runs SET status='done' WHERE id='precut-run'").run();
  const assignment = source.prepare("SELECT min(seq) FROM roam_changes WHERE entity='ledger_assignments' AND writer_session=?")
    .pluck().get(PARENT) as number;
  const siblingAssignment = source.prepare("SELECT min(seq) FROM roam_changes WHERE entity='ledger_assignments' AND writer_session=?")
    .pluck().get(OLD) as number;
  const winner = source.prepare(`SELECT c.seq FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id
    WHERE v.entity='runs' AND v.row_key='precut-run'`).pluck().get() as number;
  expect(assignment).toBeGreaterThan(cut); expect(assignment).toBeLessThan(winner);
  expect(siblingAssignment).toBeGreaterThan(cut);
  source.prepare("INSERT INTO ledger_held_todos(id,session_id,seq,text,done,created_at,updated_at,uuid) VALUES (9001,?,99,'archived moving work',0,1,NULL,?)")
    .run(PARENT, "9".repeat(32));
  const sibling = sessionData(source.raw.name, OLD), heldBefore = held(source.raw.name);
  expect(heldBefore).toContainEqual(expect.objectContaining({ id: 9001, session_id: PARENT, text: "archived moving work" }));
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const release = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT);
  expect(release).toBeDefined();
  const out = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  if (!out.ok || !("placement" in out.value)) throw new Error("Released session did not move");
  const target = f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY);
  expect(held(source.raw.name)).toEqual(heldBefore);
  expect(held(target.raw.name)).not.toContainEqual(expect.objectContaining({ session_id: PARENT }));
  expect(moveRows(target, WORK_KEY, PARENT)).toEqual(moveRows(source, WORK_KEY, PARENT));
  expect(target.prepare("SELECT status FROM runs WHERE id='precut-run'").pluck().get()).toBe("done");
  expect(target.prepare("SELECT run_id FROM ledger_assignments WHERE run_id='precut-run'").get()).toEqual({ run_id: "precut-run" });
  expect(target.prepare("SELECT 1 FROM runs WHERE id='sibling-precut-run'").get()).toBeUndefined();
  expect(target.prepare("SELECT 1 FROM ledger_assignments WHERE run_id='sibling-precut-run'").get()).toBeUndefined();
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([OTHER]);
  target.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('destination-run',?,'worker','running',?)").run(PARENT, OTHER);
  target.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES ('destination-event','destination-run',?,1,'log','{}')").run(PARENT);
  target.prepare("UPDATE runs SET status='done' WHERE id='destination-run'").run();
  commitChange(target, { project: WORK_KEY, sessionId: PARENT }, { op: "add", operationId: "destination-work",
    goal: "Work on destination", doneWhen: "Verified", next: "Check" });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  expect(moveRows(source, WORK_KEY, PARENT)).toEqual(moveRows(target, WORK_KEY, PARENT));
  expect(source.prepare("SELECT status FROM runs WHERE id='destination-run'").pluck().get()).toBe("done");
  expect(source.prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal='Work on destination'").get(PARENT)).toBeDefined();
  expect(sessionData(source.raw.name, OLD)).toEqual(sibling); expect(held(source.raw.name)).toEqual(heldBefore);
  expect(held(target.raw.name)).not.toContainEqual(expect.objectContaining({ session_id: PARENT }));
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  const advanced = readRelease(f.hub.options.globalDb, WORK_KEY, PARENT)!;
  expect({ ...advanced, tip: release!.tip }).toEqual(release);
}, 90_000);
