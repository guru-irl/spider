import { afterEach, expect, it } from "vitest";
import { lstatSync } from "node:fs";
import { createReplica } from "@spider/db-core/testutil";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { admitSession, admittedSessions, convertLegacyPair, notePairCursor, recordJoinedPair, startReusable } from "../unplanned-join";

const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });
function pair() {
  const global = createReplica("global", hub), local = createReplica("worktree", hub);
  fixtures.push(global, local);
  const key = local.storeKey, stream = local.db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const stat = lstatSync(local.db.raw.name, { bigint: true });
  linkVerifiedStore(global.db, { key, file: local.db.raw.name, storage: "native", machineId: hub,
    streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
  return { global: global.db, local: local.db, key, stream, name: JSON.stringify([box, key]) };
}

it("converts an old pair and drops its old push before writing a start", () => {
  const { global, local, key, stream, name } = pair();
  local.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run("visited", hub);
  local.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run("unvisited", hub);
  local.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run("new", hub);
  global.exec("UPDATE roam_meta SET capture_enabled=1");
  const insertHome = global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')");
  insertHome.run("visited", box); insertHome.run("unvisited", hub); insertHome.run("other-project", box);
  global.prepare("UPDATE session_homes SET state='moving',destination=?,move_id='v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',epoch=2,updated_at=2 WHERE session_id='visited'").run(hub);
  global.prepare("UPDATE session_homes SET machine_id=?,state='running',destination=NULL,epoch=3,updated_at=3 WHERE session_id='visited'").run(hub);
  writeLocal(global, "unplanned-pair", name, { stream });
  recordJoinedPair(global, box, key, stream, 0);
  expect(readLocal(global, "unplanned-pair", name)).toEqual({ stream });
  const pending = { id: "old-push", key, after: 4, targetBytes: 1024, exported: null,
    batch: { header: { senderStream: stream, through: 8 } } };
  writeLocal(global, "sync-peer", box, { failures: 0, pulled: true, targetBytes: 1024, pending: { [`push:${key}`]: pending } });
  expect(convertLegacyPair(global, box, key, stream)).toEqual(pending);
  expect(admittedSessions(global, box, key, stream)).toEqual({ visited: { rows: 0, ledger: 0 } });
  expect(readLocal<{ pending: Record<string, unknown> }>(global, "sync-peer", box)?.pending).toEqual({});
  const start = { rows: 10, ledger: 12 };
  expect(startReusable({ globalDb: global, machine: box, key, stream })(start)).toBe(true);
  expect(admitSession(global, box, key, stream, "new", start)).toBe("admitted");
  expect(admittedSessions(global, box, key, stream)).toEqual({ visited: { rows: 0, ledger: 0 }, new: start });
  expect(admitSession(global, box, key, stream, "new", { rows: 14, ledger: 15 })).toBe("admitted");
  expect(admittedSessions(global, box, key, stream)?.new).toEqual(start);
});

it("keeps an old pair unchanged when its source identity cannot be proved", () => {
  const global = createReplica("global", hub), local = createReplica("worktree", hub);
  fixtures.push(global, local);
  const key = local.storeKey, stream = local.db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const name = JSON.stringify([box, key]);
  writeLocal(global.db, "unplanned-pair", name, { stream });
  expect(() => convertLegacyPair(global.db, box, key, stream)).toThrow();
  expect(readLocal(global.db, "unplanned-pair", name)).toEqual({ stream });
});

it.each(["old", "new"] as const)("retries when a %s pair push finishes after the start", kind => {
  const { global, key, stream, name } = pair();
  if (kind === "old") {
    writeLocal(global, "unplanned-pair", name, { stream });
    convertLegacyPair(global, box, key, stream);
  } else recordJoinedPair(global, box, key, stream, 0);
  const first = { rows: 5, ledger: 7 };
  notePairCursor(global, box, key, stream, 8);
  expect(admitSession(global, box, key, stream, "new", first)).toBe("consumed");
  expect(admittedSessions(global, box, key, stream)).toEqual({});
  const next = { rows: 9, ledger: 10 };
  expect(admitSession(global, box, key, stream, "new", next)).toBe("admitted");
  expect(admittedSessions(global, box, key, stream)).toEqual({ new: next });
});

it.each(["old", "new"] as const)("does not admit while a %s pair push has unknown progress", kind => {
  const { global, key, stream, name } = pair();
  if (kind === "old") {
    writeLocal(global, "unplanned-pair", name, { stream });
    convertLegacyPair(global, box, key, stream);
  } else recordJoinedPair(global, box, key, stream, 0);
  const pending = { id: "running", key, after: 4, targetBytes: 1024, exported: null, batch: null };
  writeLocal(global, "sync-peer", box, { failures: 0, pulled: true, targetBytes: 1024, pending: { [`push:${key}`]: pending } });
  expect(admitSession(global, box, key, stream, "new", { rows: 5, ledger: 7 })).toBe("consumed");
  expect(admittedSessions(global, box, key, stream)).toEqual({});
});
