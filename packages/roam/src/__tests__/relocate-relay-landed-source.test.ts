import { expect, it } from "vitest";
import { BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD } from "./relocate-converted-fixture";
import { strandedRelay } from "./relocate-relay-landed-case";

it("explains how to start when the user sends the agent back to the source box", async () => {
  const f = await strandedRelay();
  const done = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "stopped" },
    resumeNotice: expect.stringContaining(`spider roam start ${OLD}`) } });
  expect(f.owners.get(OLD) ?? []).toHaveLength(0);
}, 90_000);
