import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("moves a box-born session through the hub to another box", async () => {
  const { f, id, work, before } = await boxBorn({ filenameId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  const incoming = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(incoming, JSON.stringify(incoming)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const onward = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(onward, JSON.stringify(onward)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([OTHER]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
