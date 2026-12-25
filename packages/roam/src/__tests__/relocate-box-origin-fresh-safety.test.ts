import { freshBoxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { OTHER } from "./relocate-converted-fixture";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readLocal } from "@spider/db-core/roam/local-state";
import * as local from "../relocate/local";

it("keeps an unknown source process running and does not reserve a landing", async () => {
  const { f, id, keys } = await freshBoxBorn();
  const probe = vi.mocked(local.probeLocalProcess).getMockImplementation()!;
  vi.mocked(local.probeLocalProcess).mockImplementation(async pid => pid === 83007 ? { kind: "unknown" } : probe(pid));
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(readLocal(f.hub.options.globalDb, "box-landing", keys.worktree)).toBeUndefined();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("does not reserve anything when another possible source is offline", async () => {
  const { f, id, keys } = await freshBoxBorn(); f.offline.add(OTHER);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(readLocal(f.hub.options.globalDb, "box-landing", keys.worktree)).toBeUndefined();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);

it("leaves both occupied candidate folders untouched and refuses before stopping", async () => {
  const { f, id, keys } = await freshBoxBorn();
  const primary = join(f.f.root, HUB, "workspaces", "box-new");
  const digest = createHash("sha256").update(JSON.stringify([keys.worktree, keys.repo])).digest("hex").slice(0, 8);
  const alternate = `${primary}-roam-${digest}`;
  mkdirSync(primary); mkdirSync(alternate);
  writeFileSync(join(primary, "mine"), "first"); writeFileSync(join(alternate, "mine"), "second");
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null, refusal: { code: "destination-folder-exists" } });
  expect(readFileSync(join(primary, "mine"), "utf8")).toBe("first");
  expect(readFileSync(join(alternate, "mine"), "utf8")).toBe("second");
  expect(existsSync(join(primary, ".spider"))).toBe(false); expect(existsSync(join(alternate, ".spider"))).toBe(false);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);
