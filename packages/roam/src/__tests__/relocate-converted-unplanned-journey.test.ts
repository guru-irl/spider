import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL, OLD, OTHER, convertedFixture, held, sessionData } from "./relocate-converted-fixture";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { commitChange } from "@spider/ledger";
import { assertLedgerArrival, moveRows } from "../relocate/ledger-gate";

it("moves an old Mac agent in an unplanned folder out and back", async () => {
  const f = await convertedFixture();
  const heldBefore = held(f.nativeHub.projectFile), text = readFileSync(f.nativeHub.transcript, "utf8");
  const before = sessionData(f.nativeHub.projectFile, LOCAL);
  const out = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!out.ok || !("placement" in out.value)) throw new Error("Old agent did not move");
  const key = out.value.placement.stores[0], target = f.runtimes.get(BOX)!.options.ledger!.open(key);
  expect(sessionData(target.raw.name, LOCAL)).toEqual(before);
  commitChange(target, { project: key, sessionId: LOCAL }, { op: "add", operationId: "unplanned-destination-work",
    goal: "Work in unplanned folder", doneWhen: "Verified", next: "Check" });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: HUB });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const source = f.hub.options.ledger!.open(key);
  expect(moveRows(source, key, LOCAL)).toEqual(moveRows(target, key, LOCAL));
  expect(source.prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal='Work in unplanned folder'").get(LOCAL)).toBeDefined();
  expect(held(f.nativeHub.projectFile)).toEqual(heldBefore);
  expect(readFileSync(f.nativeHub.transcript, "utf8")).toBe(text);
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);

it.each([OLD, LOCAL])("recovers %s after its box is lost and moves it again", async id => {
  const f = await convertedFixture({ liveHub: true });
  if (id === OLD) f.addOldWork();
  const out = await f.hub.services.relocate({ sessionId: id, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!out.ok || !("placement" in out.value)) throw new Error("First move failed");
  const key = out.value.placement.stores[0];
  f.offline.add(BOX);
  f.owners.delete(id); // The lost box cannot be inspected or stopped.
  const forced = await f.hub.services.setHome({ sessionId: id, destinationMachine: HUB, force: true,
    confirmation: `reassign ${id} to ${HUB}; source will not run` });
  expect(forced, JSON.stringify(forced)).toMatchObject({ ok: true, value: { machineId: HUB, state: "running" } });
  if (!forced.ok) throw new Error("Force failed");
  const resumed = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(resumed, JSON.stringify(resumed)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  const local = f.hub.options.ledger!.open(key);
  expect(() => assertLedgerArrival(f.hub.options.globalDb, local, HUB, forced.value)).not.toThrow();
  const again = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(again, JSON.stringify(again)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([OTHER]);
  if (!again.ok) throw new Error("Later move failed");
  const receiver = f.runtimes.get(OTHER)!;
  const destination = receiver.options.ledger!.open(key);
  expect(() => assertLedgerArrival(receiver.options.globalDb, destination, HUB, again.value.home)).not.toThrow();
}, 90_000);
