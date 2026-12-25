import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";
it("says a running agent is stopped when its unfinished first leg ends on the hub", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  expect(await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX })).toMatchObject({ ok: true });
  const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes); let fired = false;
  vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (e, n, ...r) => {
    const x = await cas(e, n, ...r);
    if (!fired && n.state === "moving") { fired = true; throw new Error("killed"); } return x; });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  await f.restartHub();
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const b = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(b, JSON.stringify(b)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "stopped" },
    resumeNotice: expect.stringContaining(`spider roam start ${OLD}`) } });
}, 90_000);
