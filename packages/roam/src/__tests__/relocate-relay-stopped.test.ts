import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";
import * as stopStore from "../relocate/session-stop-store";
import { createStopWork } from "../relocate/local-stop-work";

it("relays a stopped agent without launching it", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  const first = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!first.ok) throw new Error("Expected a running box home");
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const stop = await f.hub.services.stop({ operationId: "stop-before-relay", sessionId: OLD, machineId: BOX,
    homeEpoch: first.value.home.epoch, mode: "graceful" });
  expect(stop, JSON.stringify(stop)).toMatchObject({ homeState: "stopped" });
  // The fixture uses synthetic owners, not a real Pi control socket. Supply
  // the same exit proof as the existing converted Start/Stop fixture.
  f.owners.delete(OLD);
  // The pending synthetic Stop has not run the source's final freeze. Do that
  // before supplying the exit confirmation the fixture cannot receive from Pi.
  process.env.HOME = join(f.f.root, BOX); process.env.PI_CODING_AGENT_DIR = join(f.f.root, BOX, "agent");
  await createStopWork(f.runtimes.get(BOX)!.options).freezeMembership(OLD, stop.homeEpoch!, async () => {});
  const projectStatus = stopStore.projectSessionStatus;
  vi.spyOn(stopStore, "projectSessionStatus").mockImplementation((...args) => {
    const result = projectStatus(...args);
    return args[0]?.state === "stopped" ? { ...result, status: "stopped", observedAt: result.observedAt ?? 1 } : result;
  });
  vi.spyOn(stopStore, "hasStopProof").mockReturnValue(true);
  const before = f.launches.length;
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "stopped" } } });
  expect(f.launches.slice(before).filter(item => item.id === OLD)).toEqual([]);
  expect(f.owners.get(OLD) ?? []).toEqual([]);
}, 90_000);
