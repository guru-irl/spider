import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it.each(["before", "after"])("does not write the first home if the hub ID is claimed %s discovery", async when => {
  const realBootId = idLock.localBootId;
  const { f, id } = await boxBorn();
  const root = join(f.hub.options.root, "herdr"), startIdentity = processStartIdentity(process.pid)!;
  const claim = () => idLock.claimIdLock(root, id, { pid: process.pid, startIdentity }, async () => ({ kind: "live", startIdentity }),
    // The stale-lock check reads the real boot ID; the first-home claim reads the fixture's.
    { bootId: when === "before" ? realBootId : idLock.localBootId, exclusive: true });
  let held = when === "before" ? await claim() : undefined;
  const inspect = vi.mocked(idLock.inspectIdLock).getMockImplementation()!;
  vi.mocked(idLock.inspectIdLock).mockImplementation(async (where, session) => {
    if (where !== root || session !== id) return inspect(where, session);
    held ??= await claim();
    return null;
  });
  try {
    const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
    expect(result).toMatchObject({ ok: false, step: "check", home: null });
    expect(await f.hub.homes.read(id)).toBeNull();
    expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
    expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  } finally { await held?.release(); }
}, 90_000);
