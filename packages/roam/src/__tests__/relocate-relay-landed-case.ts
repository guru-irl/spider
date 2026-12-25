import { join } from "node:path";
import { expect, vi } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";

export async function strandedRelay(point: "second-leg" | "hub-commit" = "second-leg"): Promise<Awaited<ReturnType<typeof convertedFixture>>> {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  expect(await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX })).toMatchObject({ ok: true });
  if (point === "second-leg") {
    let calls = 0;
    f.onCall(kind => { if (kind === "destination" && ++calls === 2) throw new Error("Second leg interrupted"); });
  } else {
    const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
    let fired = false;
    vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
      const result = await cas(expected, next, ...rest);
      if (!fired && next.machineId === HUB && next.state === "stopped") { fired = true; throw new Error("Lost hub landing reply"); }
      return result;
    });
  }
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const failed = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(failed).toMatchObject({ ok: false, home: { machineId: HUB, state: "stopped" } });
  expect(f.owners.get(OLD) ?? []).toHaveLength(0);
  await f.restartHub();
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  return f;
}
