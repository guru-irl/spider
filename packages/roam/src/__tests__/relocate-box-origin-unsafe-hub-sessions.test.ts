import { chmodSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("does not prepare a landing inside a writable hub session directory", async () => {
  const { f, id } = await boxBorn();
  chmodSync(join(f.f.root, "sessions"), 0o777);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { code: "session-busy", message: expect.stringMatching(/cannot be checked/i) } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
