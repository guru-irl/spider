import { expect, it, vi } from "vitest";
import { HUB } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import * as sessionSocket from "../session-socket";
import { OLD } from "./relocate-converted-fixture";
import { strandedRelay } from "./relocate-relay-landed-case";

it("starts the formerly running agent if the user chooses the hub", async () => {
  const f = await strandedRelay();
  const original = sessionSocket.requestSessionControl;
  // The fake pi has no real admission socket; return its exact simulated owner.
  vi.spyOn(sessionSocket, "requestSessionControl").mockImplementation(async (path, operation, options) => {
    if (operation.kind !== "session-inspect") return original(path, operation, options);
    expect(f.owners.get(OLD)).toHaveLength(1);
    const home = await f.hub.homes.read(OLD);
    return { code: 0, reason: "session-inspect", operationId: operation.id, home, epoch: home!.epoch,
      repairCommand: null, value: { version: 1, sessionId: OLD, owner: operation.args.owner } };
  });
  const done = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(done, JSON.stringify({ done, owners: f.owners.get(OLD), launches: f.launches })).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.hub.services.moveProgress().some(row => row.reasonCode === "relay-landed")).toBe(false);
}, 90_000);
