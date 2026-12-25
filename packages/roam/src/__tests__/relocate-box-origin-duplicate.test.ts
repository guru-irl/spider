import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, sessionData } from "./relocate-box-origin-linked-fixture";

it("names both boxes when two independently reported origins claim the session", async () => {
  const { f, id, work, before } = await boxBorn();
  let claim: Record<string, unknown> | undefined;
  f.onReply((kind, value) => {
    if (kind !== "origin-find") return;
    const reply = value as { ok: true; value: { candidate: Record<string, unknown> | null } };
    if (f.calls.at(-1) === BOX && reply.value.candidate) claim = structuredClone(reply.value.candidate);
    if (f.calls.at(-1) === OTHER && claim) {
      const second = structuredClone(claim);
      second.placement = { ...(second.placement as Record<string, unknown>), machineId: OTHER, historyMachine: OTHER };
      reply.value.candidate = second;
    }
  });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { code: "ambiguous-session", message: expect.stringContaining("box1.invalid") } });
  if (result.ok) throw new Error("Conflicting box claims unexpectedly moved");
  expect(result.refusal.message).toContain("box2.invalid");
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
