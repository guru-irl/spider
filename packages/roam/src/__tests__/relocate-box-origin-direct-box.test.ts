import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX } from "./relocate-box-origin-linked-fixture";

it("refuses a direct box-to-box first move without stopping the box owner", async () => {
  const { f, id } = await boxBorn();
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { message: expect.stringMatching(/hub/i), nextStep: expect.stringMatching(/mac first/i) } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
