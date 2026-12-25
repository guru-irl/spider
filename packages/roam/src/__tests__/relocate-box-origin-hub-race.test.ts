import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("does not write the first home if the hub ID is claimed after discovery", async () => {
  const { f, id } = await boxBorn();
  const root = join(f.hub.options.root, "herdr"), startIdentity = processStartIdentity(process.pid)!;
  const held = await idLock.claimIdLock(root, id, { pid: process.pid, startIdentity }, async () => ({ kind: "live", startIdentity }),
    { bootId: idLock.localBootId, exclusive: true });
  const inspect = vi.mocked(idLock.inspectIdLock).getMockImplementation()!;
  vi.mocked(idLock.inspectIdLock).mockImplementation((where, session) => where === root && session === id ? Promise.resolve(null) : inspect(where, session));
  try {
    const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
    expect(result).toMatchObject({ ok: false, step: "check", home: null });
    expect(await f.hub.homes.read(id)).toBeNull();
    expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
    expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  } finally { await held.release(); }
}, 90_000);
