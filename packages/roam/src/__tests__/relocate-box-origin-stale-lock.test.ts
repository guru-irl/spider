import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";
for (const when of ["before", "after"] as const)
it("hub killed under the first-home ID lock, " + when + " the write", async () => {
  const real = idLock.inspectIdLock;
  const { f, id, bootId } = await boxBorn({ liveHub: true });
  const hubLocks = join(f.hub.options.root, "herdr");
  const mocked = vi.mocked(idLock.inspectIdLock).getMockImplementation()!;
  // The fixture hides hub locks; read the real file whenever no simulated Pi owns the hub.
  vi.mocked(idLock.inspectIdLock).mockImplementation(async (root, session) =>
    await mocked(root, session) ?? (root === hubLocks ? real(root, session) : null));
  const init = f.hub.homes.initialize.bind(f.hub.homes);
  vi.spyOn(f.hub.homes, "initialize").mockImplementationOnce(async (...a) => {
    if (when === "after") await init(...a); throw new Error("killed"); });
  const env = () => { process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root; };
  env();
  const a = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB }) as any;
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  // SIGKILL skips `finally { held.release() }`: leave exactly the record the hub had claimed.
  await idLock.claimIdLock(hubLocks, id, { pid: dead, startIdentity: "dead-hub" }, async () => ({ kind: "absent" }) as any, { bootId: async () => bootId, exclusive: true });
  await f.restartHub(); env();
  const out: any[] = [];
  for (let i = 0; i < 2; i++) out.push(await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB }));
  console.log(when, "FIRST", JSON.stringify([a.home, a.refusal]), "RETRY", JSON.stringify(out.map(b => b.refusal ?? b.value.home)), JSON.stringify(f.owners.get(id)?.map(o => o.machine)),
    existsSync(join(hubLocks, "id-locks")) && readdirSync(join(hubLocks, "id-locks")).length);
  expect(out.some(b => b.ok)).toBe(true);
}, 90_000);
