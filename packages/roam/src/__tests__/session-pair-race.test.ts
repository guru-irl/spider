import { lstatSync } from "node:fs";
import { expect, it } from "vitest";
import { writeSessionStart } from "@spider/db-core/roam/session-start";
import type { StoreKey } from "@spider/db-core/roam/types";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createV0SyncTransport } from "../relocate/remote";
import { admitSession, admittedSessions, joinUnplannedStore, startReusable } from "../unplanned-join";
import { OTHER, PARENT, convertedFixture, sessionData } from "./relocate-converted-fixture";

it.each(["old", "new"] as const)("writes another start when a %s pair push finishes before admission", async kind => {
  const f = await convertedFixture({ liveHub: true });
  const global = f.hub.options.globalDb, source = f.hub.options.ledger!.open(WORK_KEY);
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  if (!readStoreLink(global, WORK_KEY)) {
    const stat = lstatSync(source.raw.name, { bigint: true });
    linkVerifiedStore(global, { key: WORK_KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
  }
  const peer = f.hub.options.config.peers.find(p => p.machineId === OTHER)!;
  await joinUnplannedStore({ config: f.hub.options.config, globalDb: global, peer, key: WORK_KEY,
    transport: createV0SyncTransport(f.hub.options.transport), operationId: `join-race-${kind}` });
  if (kind === "old") writeLocal(global, "unplanned-pair", JSON.stringify([OTHER, WORK_KEY]), { stream });
  await f.hub.sync.prepareJoinedSession(peer, WORK_KEY, stream);
  expect(admittedSessions(global, OTHER, WORK_KEY, stream)).toEqual({});
  const input = { globalDb: global, key: WORK_KEY as StoreKey, root: PARENT, epoch: 1, machine: OTHER };
  const first = await writeSessionStart(source, { ...input, reusable: startReusable({ globalDb: global, machine: OTHER, key: WORK_KEY, stream }) });
  const pushed = await f.hub.sync.sync(OTHER);
  expect(pushed.filter(result => result.code !== 0), JSON.stringify(pushed)).toEqual([]);
  expect(admitSession(global, OTHER, WORK_KEY, stream, PARENT, first)).toBe("consumed");
  expect(admittedSessions(global, OTHER, WORK_KEY, stream)).toEqual({});
  const next = await writeSessionStart(source, { ...input, reusable: () => false });
  expect(next.rows).toBeGreaterThan(first.rows);
  expect(admitSession(global, OTHER, WORK_KEY, stream, PARENT, next)).toBe("admitted");
  const synced = await f.hub.sync.sync(OTHER);
  expect(synced.filter(result => result.code !== 0), JSON.stringify(synced)).toEqual([]);
  const target = f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY);
  expect(sessionData(target.raw.name, PARENT)).toEqual(sessionData(source.raw.name, PARENT));
}, 90_000);
