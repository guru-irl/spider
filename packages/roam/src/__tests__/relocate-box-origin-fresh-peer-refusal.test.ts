import { boxBorn, BOX } from "./relocate-box-origin-linked-fixture";
import { OTHER } from "./relocate-converted-fixture";
import { expect, it } from "vitest";
import { readLocal } from "@spider/db-core/roam/local-state";
import { inspectRelocation } from "../relocate/check";

it.each(["check", "move"] as const)("refuses an older final destination during %s without changing the Mac", async mode => {
  const { f, id } = await boxBorn();
  const before = f.hub.options.globalDb.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all();
  f.onReply((kind, value) => {
    const reply = value as { ok: boolean; value?: Record<string, any> };
    if (!reply.ok || !reply.value) return;
    if ((kind === "hello" || kind === "check-hello") && f.calls.at(-1) === OTHER) delete reply.value.boxFoldersV1;
    if ((kind === "origin-find" || kind === "check-origin") && f.calls.at(-1) === BOX && reply.value.candidate) {
      const candidate = reply.value.candidate;
      const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
      candidate.placement.stores = ["worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690", "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
      candidate.birth = { project: candidate.placement.logicalPath, worktree: grant, repo: grant };
      if (reply.value.source) reply.value.source.stores = candidate.placement.stores;
    }
  });
  const result = mode === "check" ? await inspectRelocation(f.hub.options, id, null, OTHER)
    : await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(result).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required" } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(readLocal(f.hub.options.globalDb, "relocate-box-origin", id)).toBeUndefined();
  expect(f.hub.options.globalDb.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all()).toEqual(before);
}, 90_000);

it.each(["check", "move"] as const)("refuses an unnegotiated source birth during %s without changing the Mac", async mode => {
  const { f, id } = await boxBorn();
  const before = f.hub.options.globalDb.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all();
  f.onReply((kind, value) => {
    const reply = value as { ok: boolean; value?: Record<string, any> };
    if (!reply.ok || !reply.value || f.calls.at(-1) !== BOX) return;
    if (kind === "hello" || kind === "check-hello") delete reply.value.boxFoldersV1;
    if ((kind === "origin-find" || kind === "check-origin") && reply.value.candidate) {
      const candidate = reply.value.candidate;
      const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
      candidate.placement.stores = ["worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690", "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
      candidate.birth = { project: candidate.placement.logicalPath, worktree: grant, repo: grant };
      if (reply.value.source) reply.value.source.stores = candidate.placement.stores;
    }
  });
  const result = mode === "check" ? await inspectRelocation(f.hub.options, id, null, OTHER)
    : await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(result).toMatchObject({ ok: false, refusal: { code: "source-upgrade-required" } });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.hub.options.globalDb.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_machine,peer_stream").all()).toEqual(before);
}, 90_000);
