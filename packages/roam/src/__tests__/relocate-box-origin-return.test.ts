import { expect, it } from "vitest";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("returns a box-born session from the hub to its linked box", async () => {
  const { f, id, work, before } = await boxBorn({ filenameId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  const incoming = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(incoming, JSON.stringify(incoming)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const back = await f.hub.services.relocate({ sessionId: id, destinationMachine: BOX });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
