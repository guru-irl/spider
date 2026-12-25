import { expect, it } from "vitest";
import { HUB } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD } from "./relocate-converted-fixture";
import { strandedRelay } from "./relocate-relay-landed-case";

it("does not claim success or relaunch when the hub Start is unconfirmed", async () => {
  const f = await strandedRelay();
  const first = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(first).toMatchObject({ ok: false, refusal: { code: "start-pending" }, home: { machineId: HUB, state: "running" } });
  const retry = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(retry).toMatchObject({ ok: false, refusal: { code: "start-pending" } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toHaveLength(1);
}, 90_000);
