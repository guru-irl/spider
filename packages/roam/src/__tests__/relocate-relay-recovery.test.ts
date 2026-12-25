import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";

it.each(["stop reply", "hub commit reply", "second check", "second install reply"] as const)(
  "finishes the same relay after a lost %s", async point => {
    const f = await convertedFixture({ liveHub: true, threeHolders: true });
    const initial = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
    expect(initial, JSON.stringify(initial)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
    let fired = false, destinations = 0;
    if (point === "stop reply") f.onStop(id => {
      if (id === OLD && !fired) { fired = true; throw new Error("Lost Stop reply"); }
    });
    if (point === "hub commit reply") {
      const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
      vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
        const result = await cas(expected, next, ...rest);
        if (!fired && next.machineId === HUB && next.state === "stopped") { fired = true; throw new Error("Lost hub CAS reply"); }
        return result;
      });
    }
    if (point === "second check") f.onCall(kind => {
      if (kind === "destination" && ++destinations === 2) { fired = true; throw new Error("Lost second preparation"); }
    });
    if (point === "second install reply") f.onReply((kind, reply) => {
      if (!fired && kind === "install" && (reply as { ok?: boolean }).ok) { fired = true; throw new Error("Lost install reply"); }
    });
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const first = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
    expect(fired, JSON.stringify(first)).toBe(true);
    expect(first.ok, JSON.stringify(first)).toBe(false);
    expect((f.owners.get(OLD) ?? []).length).toBeLessThanOrEqual(1);
    await f.restartHub();
    process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
    const retry = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
    expect(retry, JSON.stringify({ first, retry })).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
    expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([OTHER]);
    expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toEqual([]);
  }, 90_000);
