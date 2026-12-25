import { expect, it } from "vitest";
import { join } from "node:path";
import { openDb } from "@spider/db-core";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { convertedFixture, PARENT } from "./relocate-converted-fixture";

it("refuses a wrong frozen cut saved by the old move path", async () => {
  const f = await convertedFixture();
  const check = f.hub.adapters.ports.check.bind(f.hub.adapters.ports);
  const legacyCheck: typeof check = async (...args) => {
    const result = await check(...args);
    if (!result.ok || result.value.version !== 1) return result;
    const { compareRows: _compareRows, ...plan } = result.value;
    return { ok: true, value: plan };
  };
  const { relocate } = await import("../relocate/relocate");
  const moved = await relocate({ sessionId: PARENT, destinationMachine: BOX }, { ...f.hub.adapters.ports, check: legacyCheck });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!moved.ok) throw new Error("Legacy move did not complete");
  const moveId = moved.value.moveId!;
  const cuts = f.hub.options.journal.read(moveId).filter(row => row.action === "relocate-ledger-cut");
  expect(cuts).toHaveLength(1);
  expect(cuts[0].result.digest).not.toEqual("0".repeat(64));
  const journal = openDb(join(f.hub.options.root, "roam", "journal.db"), { fileMustExist: true });
  try {
    const changed = journal.prepare(`UPDATE roam_operation_actions SET result_json=json_set(result_json, '$.digest', ?)
      WHERE operation_id=? AND action='relocate-ledger-cut'`).run("0".repeat(64), moveId);
    expect(changed.changes).toBe(1);
  } finally { journal.close(); }
  const stops = f.stops.length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(f.stops).toHaveLength(stops);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);
