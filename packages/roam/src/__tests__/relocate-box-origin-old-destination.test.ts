import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";

it("does not send an old box the new history-origin field", async () => {
  const { f, id } = await boxBorn();
  const incoming = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(incoming, JSON.stringify(incoming)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  let destinationCalls = 0;
  f.onCall(kind => { if (kind === "destination" && f.calls.at(-1) === OTHER) destinationCalls++; });
  f.onReply((kind, value) => {
    if (kind === "hello" && f.calls.at(-1) === OTHER) delete (value as { value: { boxOrigin?: number } }).value.boxOrigin;
  });
  const stops = f.stops.length, launches = f.launches.length;
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(result).toMatchObject({ ok: false, step: "check", refusal: { code: "destination-upgrade-required",
    message: "box2.invalid has to be updated first." } });
  expect(destinationCalls).toBe(0);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toHaveLength(stops); expect(f.launches).toHaveLength(launches);
}, 90_000);
