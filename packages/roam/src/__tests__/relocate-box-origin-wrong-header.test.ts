import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { body } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, sessionData } from "./relocate-box-origin-linked-fixture";

it("does not trust a matching filename when the transcript header names another ID", async () => {
  const { f, id, file, project, work, before } = await boxBorn();
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    timestamp: "2026-01-01T00:00:00.000Z", cwd: project }) + "\n" + body);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { message: expect.stringContaining("box1.invalid") } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
