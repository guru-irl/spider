import { expect, it } from "vitest";
import { OLD, OTHER } from "./relocate-converted-fixture";
import { strandedRelay } from "./relocate-relay-landed-case";

it("reports the landed relay on restart and continues to the final box", async () => {
  const f = await strandedRelay();
  expect(f.hub.services.moveProgress()).toContainEqual(expect.objectContaining({
    sessionId: OLD, state: "interrupted", reasonCode: "relay-landed", relayTarget: OTHER,
    availability: expect.objectContaining({ state: "stopped" }),
  }));
  const done = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([OTHER]);
  expect(f.hub.services.moveProgress().some(row => row.reasonCode === "relay-landed")).toBe(false);
}, 90_000);
