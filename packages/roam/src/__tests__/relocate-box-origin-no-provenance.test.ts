import { expect, it } from "vitest";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { boxBorn, BOX, HUB, sessionData } from "./relocate-box-origin-linked-fixture";

it("does not adopt a live ID without the box's origin record", async () => {
  const { f, id, box, work, before } = await boxBorn();
  box.options.globalDb.raw.transaction(() => writeLocal(box.options.globalDb, "participant-origin", id, undefined)).immediate();
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { code: "source-binding-unproved", message: expect.stringContaining("box1.invalid") } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
