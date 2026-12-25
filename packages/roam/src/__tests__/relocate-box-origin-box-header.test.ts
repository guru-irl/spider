import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { body, OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("does not ignore another box's unrecorded transcript with the same header ID", async () => {
  const { f, id } = await boxBorn();
  const cwd = join(f.f.root, OTHER, "workspaces"), dir = join(f.f.root, OTHER, "agent", "sessions", "orphan");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "different-name.jsonl"), JSON.stringify({ type: "session", version: 3, id,
    timestamp: "2026-01-01T00:00:00.000Z", cwd }) + "\n" + body);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { message: expect.stringContaining("box2.invalid") } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
