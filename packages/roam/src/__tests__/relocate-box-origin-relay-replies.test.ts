import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
for (const point of ["source", "initialize", "mark", "land", "second-check", "second-mark", "final"] as const)
it(`continues a relay without a first home after losing the reply at ${point}`, async () => {
  const { f, id } = await boxBorn({ liveHub: true });
  let fired = false, dest = 0;
  const boom = () => { fired = true; throw new Error("killed at " + point); };
  const init = f.hub.homes.initialize.bind(f.hub.homes);
  vi.spyOn(f.hub.homes, "initialize").mockImplementation(async (...a) => { const h = await init(...a); if (point === "initialize" && !fired) boom(); return h; });
  const cas = f.hub.homes.compareAndSwap.bind(f.hub.homes);
  vi.spyOn(f.hub.homes, "compareAndSwap").mockImplementation(async (e, n, ...r) => {
    const x = await cas(e, n, ...r);
    const hit = point === "mark" ? n.state === "moving" && n.machineId === BOX : point === "land" ? n.state === "stopped" && n.machineId === HUB :
      point === "second-mark" ? n.state === "moving" && n.machineId === HUB : point === "final" && n.machineId === OTHER && n.state === "running";
    if (hit && !fired) boom(); return x; });
  f.onReply(kind => { if (point === "source" && kind === "source" && !fired) boom(); });
  f.onCall(kind => { if (point === "second-check" && kind === "destination" && ++dest === 2 && !fired) boom(); });
  const env = () => { process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root; };
  env();
  await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect((f.owners.get(id) ?? []).length).toBeLessThanOrEqual(1);
  await f.restartHub(); env();
  const b = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(fired).toBe(true);
  expect(b, JSON.stringify(b)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.owners.get(id)?.map(o => o.machine)).toEqual([OTHER]);
}, 90_000);
