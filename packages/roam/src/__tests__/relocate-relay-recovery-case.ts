import { join } from "node:path";
import { expect, vi } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";

export type RecoveryPoint = "first mark reply" | "stop reply" | "first capture reply" | "first pull reply" | "hub commit reply" |
  "second check" | "second mark reply" | "second push reply" | "second install reply" | "final commit reply" | "start reply";

export async function recoveryCase(point: RecoveryPoint): Promise<void> {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  const initial = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(initial, JSON.stringify(initial)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  let fired = false, destinations = 0, stopped = false, hubLanded = false, dataKind: string | undefined;
  if (point === "first pull reply") f.onStop(id => { if (id === OLD) stopped = true; });
  if (point === "stop reply") f.onStop(id => {
    if (id === OLD && !fired) { fired = true; throw new Error("Lost Stop reply"); }
  });
  if (point === "first mark reply" || point === "hub commit reply" || point === "second mark reply" || point === "final commit reply" || point === "second push reply") {
    const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
    vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (expected, next, ...rest) => {
      const result = await cas(expected, next, ...rest);
      if (next.machineId === HUB && next.state === "stopped") hubLanded = true;
      const atPoint = point === "first mark reply" ? next.machineId === BOX && next.state === "moving" :
        point === "hub commit reply" ? next.machineId === HUB && next.state === "stopped" :
        point === "second mark reply" ? next.machineId === HUB && next.state === "moving" :
        point === "final commit reply" && next.machineId === OTHER && next.state === "running";
      if (!fired && atPoint) { fired = true; throw new Error("Lost home CAS reply"); }
      return result;
    });
  }
  if (point === "first capture reply" || point === "start reply") f.onReply((kind, reply) => {
    const expected = point === "first capture reply" ? "capture" : "start";
    if (!fired && kind === expected && (reply as { ok?: boolean }).ok) { fired = true; throw new Error("Lost peer reply"); }
  });
  if (point === "first pull reply" || point === "second push reply") {
    f.onCall((kind, operation) => { if (kind === "data") dataKind = operation?.kind; });
    f.onReply((kind, reply) => {
      const done = (reply as { value?: { outcome?: { code?: number } } }).value?.outcome?.code === 0;
      if (!fired && kind === "data" && done && (point === "first pull reply" ? stopped && dataKind === "export" : hubLanded && dataKind === "import")) {
        fired = true; throw new Error("Lost store transfer reply");
      }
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
  if (point === "start reply" && first.ok) {
    expect(first.value.home).toMatchObject({ machineId: OTHER, state: "running" });
  } else expect(first.ok, JSON.stringify(first)).toBe(false);
  expect((f.owners.get(OLD) ?? []).length).toBeLessThanOrEqual(1);
  if (!first.ok && first.home?.state === "stopped") expect(first.refusal.nextStep).toContain(`spider roam start ${OLD}`);
  if (!first.ok && first.home?.state === "running" && first.moveId) {
    const machine = first.home.machineId === HUB ? "mac" : first.home.machineId === BOX ? "box1.invalid" : "box2.invalid";
    expect(first.refusal.nextStep).toContain(`spider roam relocate ${OLD} ${machine}`);
  }
  if (!first.ok && first.home?.state === "moving") {
    expect(first.refusal.nextStep).toContain(`spider roam relocate ${OLD}`);
    if (first.home.machineId === HUB) expect(first.refusal.nextStep).toContain(`spider roam start ${OLD}`);
  }
  await f.restartHub();
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const retry = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(retry, JSON.stringify({ first, retry })).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([OTHER]);
  expect(f.launches.filter(item => item.id === OLD && item.machine === OTHER)).toHaveLength(1);
  expect(f.launches.filter(item => item.id === OLD && item.machine === HUB)).toEqual([]);
}
