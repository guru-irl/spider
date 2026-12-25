import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";

it.each(["before", "after"])("finishes a first move after the hub died %s the first home was written", async when => {
  const real = idLock.inspectIdLock;
  const { f, id, bootId } = await boxBorn({ liveHub: true });
  const locks = join(f.hub.options.root, "herdr");
  const simulated = vi.mocked(idLock.inspectIdLock).getMockImplementation()!;
  // The fixture hides hub locks; read the real file whenever no simulated Pi owns the hub.
  vi.mocked(idLock.inspectIdLock).mockImplementation(async (root, session) =>
    await simulated(root, session) ?? (root === locks ? real(root, session) : null));
  const initialize = f.hub.homes.initialize.bind(f.hub.homes);
  vi.spyOn(f.hub.homes, "initialize").mockImplementationOnce(async (...args) => {
    if (when === "after") await initialize(...args);
    throw new Error("killed");
  });
  const useHub = () => { process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root; };
  const move = () => f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  useHub();
  expect((await move()).ok).toBe(false);
  // A killed hub never releases its lock: leave exactly the record it had claimed.
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  await idLock.claimIdLock(locks, id, { pid, startIdentity: "dead-hub" }, async () => ({ kind: "absent" }),
    { bootId: async () => bootId, exclusive: true });
  await f.restartHub(); useHub();
  const retries = [await move(), await move()];
  expect(retries.some(result => result.ok), JSON.stringify(retries)).toBe(true);
}, 90_000);
