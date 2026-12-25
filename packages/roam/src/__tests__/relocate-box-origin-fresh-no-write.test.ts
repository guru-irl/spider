import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hash } from "@spider/herdr/sessions/registry";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { OTHER } from "./relocate-converted-fixture";

it("does not clean a stale Mac lock when the proposed parent is missing", async () => {
  const { f, id } = await boxBorn();
  const lockDir = join(f.hub.options.root, "herdr", "id-locks"); mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lock = join(lockDir, `${hash(id)}.json`);
  const record = JSON.stringify({ version: 1, sessionId: id, identity: { pid: 987654, startIdentity: "gone" },
    bootId: "00000000-0000-4000-8000-000000000003", adoptionPending: false, token: "a".repeat(64) });
  writeFileSync(lock, record, { mode: 0o600 });
  f.onReply((kind, value) => {
    const reply = value as { ok: boolean; value?: Record<string, any> };
    if (kind !== "origin-find" || f.calls.at(-1) !== BOX || !reply.ok || !reply.value?.candidate) return;
    const candidate = reply.value.candidate;
    const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
    candidate.placement.stores = ["worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690", "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
    candidate.placement.logicalPath = ["missing-parent", "fresh"];
    candidate.birth = { project: ["missing-parent", "fresh"], worktree: grant, repo: grant };
  });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, refusal: { code: "destination-parent-missing" } });
  expect(readFileSync(lock, "utf8")).toBe(record);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(await f.hub.homes.read(id)).toBeNull();
}, 90_000);

it("does not clean a stale lock when a new store key has a prior join", async () => {
  const { f, id } = await boxBorn();
  const key = "worktree:56c43d2d-2f98-4a3e-905a-f04e652ec883:85702f0f-bbf7-4e51-9a9f-a82e8becc690";
  writeLocal(f.hub.options.globalDb, "unplanned-join-operation", JSON.stringify([OTHER, key]), { id: "v0-previous" });
  const lockDir = join(f.hub.options.root, "herdr", "id-locks"); mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lock = join(lockDir, `${hash(id)}.json`);
  const record = JSON.stringify({ version: 1, sessionId: id, identity: { pid: 987654, startIdentity: "gone" },
    bootId: "00000000-0000-4000-8000-000000000003", adoptionPending: false, token: "a".repeat(64) });
  writeFileSync(lock, record, { mode: 0o600 });
  f.onReply((kind, value) => {
    const reply = value as { ok: boolean; value?: Record<string, any> };
    if (kind !== "origin-find" || f.calls.at(-1) !== BOX || !reply.ok || !reply.value?.candidate) return;
    const candidate = reply.value.candidate;
    const grant = { root: id, stream: "fb8cae16-3104-4f39-83d4-15664c1614f2", instance: "a".repeat(64), nonce: "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57" };
    candidate.placement.stores = [key, "repo:56c43d2d-2f98-4a3e-905a-f04e652ec883"];
    candidate.birth = { project: candidate.placement.logicalPath, worktree: grant, repo: grant };
  });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, refusal: { code: "store-link-conflict" } });
  expect(readFileSync(lock, "utf8")).toBe(record);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(await f.hub.homes.read(id)).toBeNull();
}, 90_000);
