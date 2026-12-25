import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { body } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it.each(["root", "nested"] as const)("refuses a duplicate hub header in a %s session directory", async depth => {
  const { f, id } = await boxBorn();
  const cwd = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  const sessions = join(f.f.root, "sessions");
  const dir = depth === "root" ? sessions : join(sessions, "project", "nested");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "unrelated-name.jsonl"), JSON.stringify({ type: "session", version: 3, id,
    timestamp: "2026-01-01T00:00:00.000Z", cwd }) + "\n" + body, { mode: 0o600 });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]);
}, 90_000);
