import { expect, it } from "vitest";
import { enableMemoryCapture } from "../roam/seed";
import type { Change } from "../roam/types";
import { A, B, SA, SESSION, apply, batch, clock, memory, replica, session } from "./roam-apply-fixture";

// A fresh clock comes after an edit the hub has not yet pulled. Ordinary
// last-writer-wins merge therefore cannot safely republish a stale body.
it("a fresh-clock stale memory resend wins over an unseen peer edit", async () => {
  const peer = replica("repo", B);
  enableMemoryCapture(peer.db, peer.storeKey);
  const now = Date.now();
  const old = memory("m", "old memory", clock(now - 2000));
  const original = await batch(peer, [old], { now });
  apply(peer, original, undefined, () => null, now);
  peer.db.prepare("UPDATE memory SET content = 'peer edit' WHERE uuid = 'm'").run();
  expect(peer.db.prepare("SELECT content FROM memory WHERE uuid='m'").pluck().get()).toBe("peer edit");
  const snapshot = { ...old, changeId: "fresh-snapshot", clock: clock(now + 2000, 0, A, SA) };
  const incoming = await batch(peer, [snapshot], { after: 1, id: "snapshot", now: now + 2000 });
  apply(peer, incoming, undefined, () => null, now + 2000);
  apply(peer, incoming, undefined, () => null, now + 2000);
  expect(peer.db.prepare("SELECT count(*) FROM memory WHERE uuid='m'").pluck().get()).toBe(1);
  expect(peer.db.prepare("SELECT uuid, content FROM memory").all()).toEqual([{ uuid: "m", content: "old memory" }]);
});

it("a fresh-clock stale run resend wins over an unseen peer edit", async () => {
  const peer = replica("worktree", B);
  peer.db.exec("UPDATE roam_meta SET capture_enabled=1");
  const now = Date.now();
  const old: Change = {
    changeId: "old-run", entity: "runs", rowKey: "run-1", op: "put", clock: clock(now - 2000, 1),
    writerSession: SESSION, writerEpoch: 1, schema: 15,
    body: { id: "run-1", session_id: SESSION, parent_run_id: null, agent: "worker", role: null, name: null,
      status: "running", phase: null, model: null, task: null, thinking: null, started_at: 1, ended_at: null,
      step_count: 0, token_count: 0, result: null, child_mode: "print", origin_machine: A },
  };
  const original = await batch(peer, [session(clock(now - 2000)), old], { now });
  apply(peer, original, undefined, () => null, now);
  // Model the membership after this session has moved to the peer.
  peer.db.prepare("UPDATE roam_sessions SET state = 'active', epoch = 2 WHERE session_id = ?").run(SESSION);
  peer.db.prepare("UPDATE runs SET status = 'done', result = 'peer edit' WHERE id = 'run-1'").run();
  expect(peer.db.prepare("SELECT result FROM runs WHERE id='run-1'").pluck().get()).toBe("peer edit");
  const snapshot = { ...old, changeId: "fresh-run-snapshot", clock: clock(now + 2000, 0, A, SA) };
  const incoming = await batch(peer, [snapshot], { after: 2, id: "snapshot", now: now + 2000 });
  apply(peer, incoming, undefined, () => null, now + 2000);
  apply(peer, incoming, undefined, () => null, now + 2000);
  expect(peer.db.prepare("SELECT count(*) FROM runs WHERE id='run-1'").pluck().get()).toBe(1);
  expect(peer.db.prepare("SELECT id, status, result FROM runs").all()).toEqual([
    { id: "run-1", status: "running", result: null },
  ]);
});
