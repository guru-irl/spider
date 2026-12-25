import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import { inspectCheckDestination } from "../relocate/check-local";
import type { MoveTargetRequest } from "../relocate/folder-registry";
import type { RelocateId } from "../relocate/types";
import { applicationTree, snapshotDatabase } from "./relocate-check-snapshot";

it.each(["unapproved policy", "low space", "conflicting store", "unjoined store"])("reports %s without claiming a folder", async reason => {
  const f = await contextRelocateFixture();
  const target: MoveTargetRequest = { moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId,
    sessionId: id, sourceMachine: mac, expectedEpoch: 1, logicalPath: ["src", "arrival"],
    stores: ["worktree:fixture:workspace", "repo:fixture"] };
  if (reason === "unapproved policy") unlinkSync(join(f.box.root, "roam", "move-policy.sha256"));
  if (reason === "low space") f.approve({ freeBytesFloor: Number.MAX_SAFE_INTEGER });
  if (reason === "conflicting store" || reason === "unjoined store") f.box.db.prepare(`INSERT INTO roam_store_links
    (store_key,file,storage,machine_id,stream_id,dev,ino) VALUES (?,?,'private',?,?,?,?)`)
    .run(target.stores[0], join(f.box.root, "missing-store.db"), destination, mac, "1", "1");
  const rows = () => f.box.db.prepare("SELECT * FROM roam_store_links ORDER BY store_key").all();
  const before = rows(), directory = readdirSync(join(f.box.root, "roam")).sort();
  const database = snapshotDatabase(f.box.db), files = applicationTree(f.box.root);
  const result = await f.onBox(() => inspectCheckDestination({ target, pins: [],
    unjoined: reason === "unjoined store" ? [target.stores[0]] : [] }, f.target.options));
  expect(result).toMatchObject({ ok: false, refusal: { code: reason === "unapproved policy" ? "destination-policy-missing"
    : reason === "low space" ? "destination-space-low" : "store-link-conflict" } });
  if (reason === "unjoined store") expect(result).toMatchObject({ refusal: { message: expect.stringContaining("no matching store join") } });
  expect(rows()).toEqual(before);
  expect(readdirSync(join(f.box.root, "roam")).sort()).toEqual(directory);
  expect(snapshotDatabase(f.box.db)).toEqual(database);
  expect(applicationTree(f.box.root)).toEqual(files);
  expect(existsSync(f.arrival)).toBe(false);
  expect(f.stops).toEqual([]);
  expect(f.launches).toEqual([]);
});
