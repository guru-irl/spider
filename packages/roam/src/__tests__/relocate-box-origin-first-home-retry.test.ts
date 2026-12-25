import { expect, it, vi } from "vitest";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("retries after the first home is written but before the box is stopped", async () => {
  const { f, id, work, before } = await boxBorn();
  const initialize = f.hub.homes.initialize.bind(f.hub.homes);
  vi.spyOn(f.hub.homes, "initialize").mockImplementationOnce(async (...args) => {
    await initialize(...args);
    throw new Error("First home reply lost");
  });
  const interrupted = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(interrupted).toMatchObject({ ok: false, step: "check" });
  expect(await f.hub.homes.read(id)).toMatchObject({ machineId: BOX, epoch: 1, state: "running", moveId: null });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  const retry = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops.filter(stop => stop.id === id)).toEqual([{ id, machine: BOX }]);
  expect(f.launches.filter(launch => launch.id === id)).toEqual([{ id, machine: HUB }]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
