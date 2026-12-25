import { join } from "node:path";
import { expect } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";

type Fault = "offline destination" | "old source" | "old destination";
export async function preflightCase(fault: Fault): Promise<void> {
  // The target has no original-holder role here: this exercises relay
  // preflight independently of the older three-holder verification gate.
  const f = await convertedFixture({ liveHub: true });
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  const home = await f.hub.homes.read(OLD), stops = [...f.stops], launches = [...f.launches];
  if (fault === "offline destination") f.offline.add(OTHER);
  else f.onReply((kind, reply) => {
    const machine = f.calls.at(-1);
    if (kind === "hello" && machine === (fault === "old source" ? BOX : OTHER) && (reply as { ok?: boolean }).ok) {
      delete (reply as { value: { relayMove?: number } }).value.relayMove;
    }
  });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, refusal: { code: fault === "old source" ? "source-upgrade-required" :
    fault === "old destination" ? "destination-upgrade-required" : "destination-unreachable" } });
  expect(await f.hub.homes.read(OLD)).toEqual(home);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual(stops);
  expect(f.launches).toEqual(launches);
}
