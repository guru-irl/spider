import { expect, it, vi } from "vitest";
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

it("moves a session that registered after the running synchronization had listed the box's rows", async () => {
  const { f, id, before } = await boxBorn();
  // A move joins a round that is already running. This one ends well without the new session.
  vi.spyOn(f.hub.options.sync, "sync").mockResolvedValue([]);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
}, 90_000);
