import { freshBoxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { associateFolder, linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { readBoxBirth } from "@spider/db-core/roam/repo-map";
import type { StoreKey } from "@spider/db-core/roam/types";

it("keeps the shared repo, uses a distinct worktree and never touches an occupied Mac checkout", async () => {
  const { f, id, box, root, work, keys, before } = await freshBoxBorn({ linkedSibling: true });
  expect(keys.repo).toBe("repo:fixture-repo"); expect(keys.worktree).not.toBe(WORK_KEY);
  expect(readBoxBirth(box.options.globalDb, keys.repo)).toBeUndefined();
  const foreign = join(f.f.root, HUB, "workspaces", "linked-sibling"), state = join(foreign, ".spider");
  mkdirSync(state, { recursive: true, mode: 0o700 }); writeFileSync(join(foreign, "keep.txt"), "foreign working file\n");
  const foreignRepo = "repo:3ff563a5-930c-4dcc-a996-8f86d0f0b547" as const;
  const foreignWork = "worktree:3ff563a5-930c-4dcc-a996-8f86d0f0b547:9cd20c89-8987-4e31-beb2-c6982772dc24" as const;
  for (const [file, scope, key] of [[join(state, "repo.db"), "repo", foreignRepo], [join(state, "project.db"), "worktree", foreignWork]] as const) {
    const db = openDb(file); migrate(db, scope, { machineId: HUB, globalRoot: f.hub.options.root }); assignStoreKey(db, key);
    const streamId = db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string; db.close();
    const stat = lstatSync(file, { bigint: true });
    linkVerifiedStore(f.hub.options.globalDb, { key: key as StoreKey, file, storage: "native", machineId: HUB, streamId, dev: String(stat.dev), ino: String(stat.ino) });
  }
  const foreignStat = lstatSync(foreign, { bigint: true });
  associateFolder(f.hub.options.globalDb, { path: foreign, dev: String(foreignStat.dev), ino: String(foreignStat.ino), worktreeKey: foreignWork, repoKey: foreignRepo });
  const foreignFiles = [join(foreign, "keep.txt"), join(state, "project.db"), join(state, "repo.db")];
  const bytes = foreignFiles.map(file => readFileSync(file));
  const digest = createHash("sha256").update(JSON.stringify([keys.worktree, keys.repo])).digest("hex").slice(0, 8);
  const expected = `${foreign}-roam-${digest}`;
  const checked = await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: HUB });
  expect(checked, JSON.stringify(checked)).toMatchObject({ ok: true, value: { folder: expected } });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" }, placement: { cwd: expected } } });
  expect(readStoreLink(f.hub.options.globalDb, keys.repo)?.file).not.toBe(join(expected, ".spider", "repo.db"));
  expect(readStoreLink(f.hub.options.globalDb, keys.worktree)?.file).toBe(join(expected, ".spider", "project.db"));
  expect(foreignFiles.map(file => readFileSync(file))).toEqual(bytes);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(work.raw.name, id)).toEqual(before);
  expect(sessionData(f.hub.options.ledger!.open(keys.worktree).raw.name, id)).toEqual(before);
  expect(root).not.toBe(expected);
}, 90_000);
