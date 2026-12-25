import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { body } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("does not assign or stop a box when the hub already has the same ID live", async () => {
  const { f, id } = await boxBorn();
  const cwd = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  const file = join(f.f.root, "sessions", "project", "different-name.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd }) + "\n" + body);
  f.owners.set(id, [...f.owners.get(id)!, { machine: HUB, pid: 83008, cwd, file, epoch: 1 }]);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine).sort()).toEqual([BOX, HUB].sort());
}, 90_000);
