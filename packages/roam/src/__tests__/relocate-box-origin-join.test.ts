import { OTHER, convertedFixture } from "./relocate-converted-fixture";
import { lstatSync } from "node:fs";
import { expect, it } from "vitest";
import { linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import type { StoreKey } from "@spider/db-core/roam/types";
import { HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createV0SyncTransport } from "../relocate/remote";
import { isJoinedPair, joinUnplannedStore } from "../unplanned-join";

it("does not treat an unadmitted birth as an ordinary join", async () => {
  const f = await convertedFixture({ liveHub: true });
  const global = f.hub.options.globalDb, source = f.hub.options.ledger!.open(WORK_KEY);
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  if (!readStoreLink(global, WORK_KEY)) {
    const stat = lstatSync(source.raw.name, { bigint: true });
    linkVerifiedStore(global, { key: WORK_KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
  }
  const peer = f.hub.options.config.peers.find(p => p.machineId === OTHER)!;
  const input = { config: f.hub.options.config, globalDb: global, peer, key: WORK_KEY as StoreKey,
    transport: createV0SyncTransport(f.hub.options.transport), operationId: "join-unadmitted-birth",
    birth: { root: "new-session", stream: "11111111-1111-4111-8111-111111111111", instance: "a".repeat(64), nonce: "22222222-2222-4222-8222-222222222222" } };
  await expect(joinUnplannedStore(input)).rejects.toThrow();
  expect(isJoinedPair(global, OTHER, WORK_KEY, stream)).toBe(false);
}, 90_000);
