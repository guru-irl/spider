import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, sessionData } from "./relocate-box-origin-linked-fixture";

it("names an old box and never sends it a box-origin request", async () => {
  const { f, id, work, before } = await boxBorn();
  const sent: string[] = [];
  f.onCall(kind => { if (f.calls.at(-1) === OTHER) sent.push(kind); });
  f.onReply((kind, value) => {
    if (kind === "hello" && f.calls.at(-1) === OTHER) {
      const reply = value as { ok: true; value: { boxOrigin?: number } };
      delete reply.value.boxOrigin;
    }
  });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { code: "source-upgrade-required", message: "box2.invalid has to be updated first." } });
  expect(sent).toContain("hello"); expect(sent).not.toContain("origin-find");
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
