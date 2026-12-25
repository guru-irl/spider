import { expect, it, vi } from "vitest";
import * as upgradeState from "@spider/db-core/roam/upgrade-state";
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

it("takes no rows from a box for a store that box was never joined to", async () => {
  const { f, id, work, before } = await boxBorn();
  const planned = upgradeState.isPlanned;
  vi.spyOn(upgradeState, "isPlanned").mockImplementation((plan, machine, key) => !(machine === BOX && key === WORK_KEY) && planned(plan, machine, key));
  f.dataCalls.length = 0;
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(f.dataCalls.filter(call => call.key === WORK_KEY && call.kind === "export")).toEqual([]);
  expect(f.stops).toEqual([]); expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);

it("takes no global rows from a box whose stream is not the recorded one", async () => {
  const { f, id } = await boxBorn();
  f.dataCalls.length = 0;
  f.onReply((kind, value) => {
    const inventory = (value as { value?: { outcome?: { value?: { storeKey?: string; stream?: string } } } }).value?.outcome?.value;
    if (kind === "data" && inventory?.storeKey === "global" && inventory.stream) inventory.stream = "99999999-9999-4999-8999-999999999999";
  });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(f.dataCalls.filter(call => call.kind === "export")).toEqual([]);
  expect(f.stops).toEqual([]);
}, 90_000);
