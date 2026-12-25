import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("refuses when a session-directory symlink prevents a complete collision check", async () => {
  const { f, id } = await boxBorn();
  const sessions = join(f.f.root, "sessions");
  symlinkSync(join(sessions, "project"), join(sessions, "unverified"));
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]);
}, 90_000);
