import { expect, it } from "vitest";
import { boxBorn, BOX, HUB, sessionData } from "./relocate-box-origin-linked-fixture";

it("refuses an unlinked box folder with a reason before stopping the owner", async () => {
  const { f, id, box, project, work, before } = await boxBorn();
  box.options.globalDb.prepare("DELETE FROM roam_folder_associations WHERE path=?").run(project);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { message: expect.stringMatching(/linked.*store/i) } });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
