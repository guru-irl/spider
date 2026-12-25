import { expect, it } from "vitest";
import { seedSession } from "../roam/seed";
import { writeSessionStart } from "../roam/session-start";
import { A, B, SESSION, replica, transfer } from "./roam-apply-fixture";

it("omits an earlier deletion and delivers a later deletion through ordinary sync", async () => {
  const source = replica("worktree", A), receiver = replica("worktree", B), global = replica("global", A);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(SESSION);
  expect(seedSession(source.db, SESSION, 1, source.storeKey, 65536).complete).toBe(true);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('run',?,'worker','running',?)").run(SESSION, A);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES (?,'run',?,1,'status')").run("deleted-before", SESSION);
  source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type) VALUES (?,'run',?,2,'status')").run("deleted-after", SESSION);
  source.db.exec("DELETE FROM run_events WHERE uuid='deleted-before'");
  const before = source.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const start = await writeSessionStart(source.db, { root: SESSION, key: source.storeKey, epoch: 1,
    machine: B, globalDb: global.db, reusable: () => true });
  expect(start.rows).toBe(before);
  const rows = source.db.prepare("SELECT entity,row_key,op FROM roam_changes WHERE seq>? ORDER BY seq").all(before);
  expect(rows).toEqual([
    { entity: "sessions", row_key: SESSION, op: "put" },
    { entity: "runs", row_key: "run", op: "put" },
    { entity: "run_events", row_key: "deleted-after", op: "put" },
  ]);
  const meta = source.db.prepare("SELECT machine_id,stream_id FROM roam_meta").get() as { machine_id: string; stream_id: string };
  receiver.db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,?)")
    .run(meta.machine_id, meta.stream_id, start.rows);
  await transfer(source, receiver);
  expect(receiver.db.prepare("SELECT uuid FROM run_events ORDER BY uuid").pluck().all()).toEqual(["deleted-after"]);
  source.db.exec("DELETE FROM run_events WHERE uuid='deleted-after'");
  await transfer(source, receiver);
  expect(receiver.db.prepare("SELECT uuid FROM run_events").all()).toEqual([]);
});
