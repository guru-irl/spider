import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("names an unreachable box without assigning a home or stopping the claimant", async () => {
  const { f, id, work, before } = await boxBorn();
  f.offline.add(OTHER);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { code: "source-unreachable", message: expect.stringContaining("box2.invalid") } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.hub.options.ledger!.open(WORK_KEY).prepare("SELECT 1 FROM sessions WHERE id=?").get(id)).toBeUndefined();
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
