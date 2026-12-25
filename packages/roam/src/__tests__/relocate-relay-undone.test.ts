import { join } from "node:path";
import { expect, it } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture } from "./relocate-converted-fixture";
for (const [name, dest] of [["hub", HUB], ["first box", BOX]] as const)
it(`does not leave a running agent off silently after an undone second leg, then ${name}`, async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  expect(await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX })).toMatchObject({ ok: true });
  let fired = false;
  f.onReply((kind, reply) => { if (!fired && kind === "install" && (reply as { ok: boolean }).ok) { fired = true; throw new Error("lost"); } });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  await f.restartHub();
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const progress = f.hub.services.moveProgress();
  const b = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: dest });
  expect.soft(progress.length, "listed after restart").toBeGreaterThan(0);
  // The fixture launches no hub Pi, so the attempted start stays unconfirmed.
  if (dest === HUB) {
    expect(b).toMatchObject({ ok: false, refusal: { code: "start-pending" } });
    return expect(await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB })).toMatchObject({ ok: false, refusal: { code: "start-pending" } });
  }
  if (!b.ok) throw new Error(JSON.stringify(b));
  expect(b.value).toMatchObject({ home: { machineId: BOX, state: "stopped" }, resumeNotice: expect.stringContaining("spider roam start") });
}, 90_000);
