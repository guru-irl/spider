import { expect, it } from "vitest";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";
import type { SessionId } from "../relocate/types";

it("names the checked boxes when none claims the session", async () => {
  const { f } = await boxBorn();
  const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd" as SessionId;
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { code: "session-not-found", message: expect.stringContaining("box1.invalid") } });
  if (result.ok) throw new Error("An unclaimed session unexpectedly moved");
  expect(result.refusal.message).toContain("box2.invalid");
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
