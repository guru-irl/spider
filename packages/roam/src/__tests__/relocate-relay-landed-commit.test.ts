import { expect, it } from "vitest";
import { HUB } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER } from "./relocate-converted-fixture";
import { strandedRelay } from "./relocate-relay-landed-case";

it("reports a landed relay even when the hub commit reply was lost", async () => {
  const f = await strandedRelay("hub-commit");
  expect(f.hub.services.moveProgress()).toContainEqual(expect.objectContaining({
    sessionId: OLD, state: "interrupted", reasonCode: "relay-landed", relayTarget: OTHER,
    availability: expect.objectContaining({ state: "stopped" }),
  }));
  // Without a real pi admission socket the first Start remains pending, not successful.
  const start = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(start, JSON.stringify(start)).toMatchObject({ ok: false, refusal: { code: "start-pending" }, home: { machineId: HUB, state: "running" } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);
