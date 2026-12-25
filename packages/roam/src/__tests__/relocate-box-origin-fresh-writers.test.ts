import { freshBoxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readLocal } from "@spider/db-core/roam/local-state";

it("refuses an active child writer before creating or stopping anything", async () => {
  const { f, id, work, keys } = await freshBoxBorn();
  work.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('busy-child',?,'fixture','waiting')").run(id);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(readLocal(f.hub.options.globalDb, "box-landing", keys.worktree)).toBeUndefined();
  expect(existsSync(join(f.f.root, HUB, "workspaces", "box-new"))).toBe(false);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(await f.hub.homes.read(id)).toBeNull();
}, 90_000);
