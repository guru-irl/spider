import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";
import { assertLedgerArrival } from "../relocate/ledger-gate";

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

it("recovers a box-born session when its later destination is lost", async () => {
  const { f, id } = await boxBorn({ liveHub: true });
  const incoming = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(incoming, JSON.stringify(incoming)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  const out = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  f.offline.add(OTHER);
  f.owners.delete(id);
  const forced = await f.hub.services.setHome({ sessionId: id, destinationMachine: HUB, force: true,
    confirmation: `reassign ${id} to ${HUB}; source will not run` });
  expect(forced, JSON.stringify(forced)).toMatchObject({ ok: true, value: { machineId: HUB, state: "running" } });
  if (!forced.ok) throw new Error("Force failed");
  const resumed = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(resumed, JSON.stringify(resumed)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(() => assertLedgerArrival(f.hub.options.globalDb, f.hub.options.ledger!.open(WORK_KEY), HUB, forced.value)).not.toThrow();
  const again = await f.hub.services.relocate({ sessionId: id, destinationMachine: BOX });
  expect(again, JSON.stringify(again)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);
