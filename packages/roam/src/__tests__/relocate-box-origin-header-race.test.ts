import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { body } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("does not assign a home if a matching hub header appears after discovery", async () => {
  const { f, id } = await boxBorn();
  const cwd = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  let inserted = false;
  f.onReply(kind => {
    if (kind !== "source" || inserted) return;
    inserted = true;
    writeFileSync(join(f.f.root, "sessions", "project", "late-arrival.jsonl"), JSON.stringify({ type: "session", version: 3,
      id, timestamp: "2026-01-01T00:00:00.000Z", cwd }) + "\n" + body, { mode: 0o600 });
  });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(inserted).toBe(true);
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
