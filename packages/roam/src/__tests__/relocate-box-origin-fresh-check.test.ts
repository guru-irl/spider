import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { OTHER } from "./relocate-converted-fixture";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inspectRelocation } from "../relocate/check";

it.each([HUB, OTHER])("predicts a fresh landing to %s without creating folders or writing the hub catalog", async target => {
  const { f, id } = await boxBorn();
  const folder = join(f.f.root, target, "workspaces", "project-roam-2543beea");
  const before = f.hub.options.globalDb.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all();
  f.onReply((kind, value) => {
    const reply = value as { ok: boolean; value?: Record<string, any> };
    if (kind !== "check-origin" || f.calls.at(-1) !== BOX || !reply.ok || !reply.value?.candidate) return;
    const candidate = reply.value.candidate;
    const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
    candidate.placement.stores = ["worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690", "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
    candidate.birth = { project: candidate.placement.logicalPath, worktree: grant, repo: grant };
    reply.value.source.stores = candidate.placement.stores;
  });
  const result = await inspectRelocation(f.hub.options, id, null, target);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { folder } });
  expect(existsSync(folder)).toBe(false);
  expect(f.hub.options.globalDb.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all()).toEqual(before);
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
