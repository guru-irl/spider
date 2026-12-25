import { OTHER, convertedFixture } from "./relocate-converted-fixture";
import { lstatSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { exportBatch } from "@spider/db-core/roam/export";
import { writeLocal, readLocal } from "@spider/db-core/roam/local-state";
import { seedSession } from "@spider/db-core/roam/seed";
import { linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createV0SyncTransport } from "../relocate/remote";
import { loadPeerState } from "../peer-state";
import { joinUnplannedStore, recordJoinedPair, sessionFilterIdentity } from "../unplanned-join";

it("discards a saved batch made for the old receiver before syncing a replacement", async () => {
  const f = await convertedFixture(), global = f.hub.options.globalDb, source = f.hub.options.ledger!.open(WORK_KEY);
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  if (!readStoreLink(global, WORK_KEY)) {
    const stat = lstatSync(source.raw.name, { bigint: true });
    linkVerifiedStore(global, { key: WORK_KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
  }
  const peer = f.hub.options.config.peers.find(p => p.machineId === OTHER)!;
  const joined = await joinUnplannedStore({ config: f.hub.options.config, globalDb: global, peer, key: WORK_KEY,
    transport: createV0SyncTransport(f.hub.options.transport), operationId: "join-replacement-fixture" });
  source.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('private-sibling',1,?)").run(HUB);
  let seeded;
  do { seeded = seedSession(source, "private-sibling", 1, WORK_KEY, 65536, global); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  const batch = await exportBatch(source, { after: joined.through, batchId: "stale-snapshot", targetBytes: 65536 }, { encode: (_entity, body) => body });
  expect(readFileSync(batch.file, "utf8")).toContain("private-sibling");
  const oldIdentity = sessionFilterIdentity(global, OTHER, WORK_KEY, stream)!;
  const state = loadPeerState(global, OTHER, f.hub.options.config.limits.targetBatchBytes);
  state.pending[`push:${WORK_KEY}`] = { id: batch.header.batchId, key: WORK_KEY, after: joined.through,
    targetBytes: 65536, batch, exported: null, filterIdentity: oldIdentity };
  writeLocal(global, "sync-peer", OTHER, state);
  const prior = readLocal<{ receiver: { stream: string; instance: string } }>(global, "unplanned-pair", JSON.stringify([OTHER, WORK_KEY]))!;
  recordJoinedPair(global, OTHER, WORK_KEY, stream, joined.through, { ...prior.receiver, instance: "f".repeat(64) });
  expect(sessionFilterIdentity(global, OTHER, WORK_KEY, stream)).not.toBe(oldIdentity);
  expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  const dest = f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY);
  expect(dest.prepare("SELECT count(*) FROM sessions WHERE id='private-sibling'").pluck().get()).toBe(0);
  expect(dest.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, stream))
    .toBe(source.prepare("SELECT max(seq) FROM roam_changes").pluck().get());
}, 90_000);
