import { expect, it } from "vitest";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("moves a linked box-born session using the header ID", async () => {
  const { f, id, work, before } = await boxBorn({ filenameId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  expect(before.ledger.ledger_work).toHaveLength(1);
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.hub.options.ledger!.open(WORK_KEY).prepare("SELECT 1 FROM sessions WHERE id=?").get(id)).toBeUndefined();
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
