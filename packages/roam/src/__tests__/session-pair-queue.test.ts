import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { expect, it } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { createSync } from "../sync";
import { admittedSessions } from "../unplanned-join";
import { network, HUB, BOX } from "./sync-fixture";

it("waits for the peer's running sync before discarding an old push", async () => {
  const f = network(), source = createReplica("worktree", HUB);
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root });
  const key = source.storeKey, stream = source.db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const stat = lstatSync(source.db.raw.name, { bigint: true });
  linkVerifiedStore(f.global.db, { key, file: source.db.raw.name, storage: "native", machineId: HUB,
    streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
  const name = JSON.stringify([BOX, key]);
  writeLocal(f.global.db, "unplanned-pair", name, { stream });
  const pending = { id: randomUUID(), key, after: 0, targetBytes: 1024, exported: null, batch: null };
  writeLocal(f.global.db, "sync-peer", BOX, { failures: 0, pulled: true, targetBytes: 1024, pending: { [`push:${key}`]: pending } });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.hook(async (_peer, op) => { if (op.kind === "inventory" && op.args.storeKey === "global") { entered(); await blocked; } });
  try {
    const running = sync.sync(BOX);
    await started;
    const prepare = sync.prepareJoinedSession(f.peers[0], key, stream);
    await Promise.resolve();
    expect(readLocal(f.global.db, "unplanned-pair", name)).toEqual({ stream });
    release();
    await running;
    await prepare;
    expect(admittedSessions(f.global.db, BOX, key, stream)).toEqual({});
    expect(readLocal<{ pending: Record<string, unknown> }>(f.global.db, "sync-peer", BOX)?.pending[`push:${key}`]).toBeUndefined();
  } finally { release(); await sync.drain(); source.close(); f.close(); }
}, 90_000);
