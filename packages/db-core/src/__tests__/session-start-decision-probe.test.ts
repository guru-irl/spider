import { expect, it } from "vitest";
import { openDecisionStore } from "../../../host/src/decisions/store";
import { sessionRowsActive } from "../roam/layout";
import { GENERATED_V15_SESSION_ROW_TRIGGERS } from "../roam/generate";
import { seedSession } from "../roam/seed";
import { writeSessionStart } from "../roam/session-start";
import { A, B, C, SESSION, replica, transfer } from "./roam-apply-fixture";

it("does not make an open question appear on the receiver through a session start", async () => {
  const source = replica("worktree", A), receiver = replica("worktree", B), global = replica("global", A);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(SESSION);
  expect(seedSession(source.db, SESSION, 1, source.storeKey, 1024 * 1024).complete).toBe(true);
  expect(sessionRowsActive(source.db)).toBe(false);
  const original = openDecisionStore(source.db, SESSION, () => 10);
  original.post({
    title: "Choose a path", why: "The next step depends on which path the user wants to take.",
    question: "Which path?", options: [
      { label: "First", effect: "Take the first available path." },
      { label: "Second", effect: "Take the second available path." },
    ], multiSelect: false, waiting: true,
  });
  expect(original.list().map(row => row.state)).toEqual(["open"]);
  expect(source.db.prepare("SELECT count(*) FROM roam_changes WHERE entity='decisions'").pluck().get()).toBe(0);
  await transfer(source, receiver);
  const received = openDecisionStore(receiver.db, SESSION);
  expect(received.list()).toEqual([]);
  const before = source.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const start = await writeSessionStart(source.db, {
    root: SESSION, key: source.storeKey, epoch: 1, machine: B, globalDb: global.db, reusable: () => true,
  });
  expect(start.rows).toBe(before);
  expect(source.db.prepare("SELECT entity FROM roam_changes WHERE seq>? ORDER BY seq").pluck().all(before)).toEqual(["sessions"]);
  expect(sessionRowsActive(source.db)).toBe(false);
  await transfer(source, receiver);
  expect(received.list().filter(row => row.state === "open")).toEqual([]);
});

it("repeats captured session rows for a machine that has already passed them", async () => {
  const source = replica("worktree", A), receiver = replica("worktree", B), global = replica("global", A);
  source.db.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(SESSION);
  expect(seedSession(source.db, SESSION, 1, source.storeKey, 65536).complete).toBe(true);
  for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) source.db.exec(trigger.sql);
  const original = openDecisionStore(source.db, SESSION, () => 10);
  original.post({ title: "Choose", why: "The next step depends on the decision that the user makes.", question: "Which?",
    options: [{ label: "First", effect: "Take the first available path." }, { label: "Second", effect: "Take the second available path." }],
    multiSelect: false, waiting: true });
  source.db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES (?,1,?,1)")
    .run(SESSION, JSON.stringify({ headline: "Progress", done: [], now: [], next: [] }));
  source.db.prepare("INSERT INTO status_pull_requests(session_id,key,url,generation) VALUES (?,?,?,?)")
    .run(SESSION, "github:example/repo/42", "https://github.com/example/repo/pull/42", C);
  await transfer(source, receiver);
  expect(openDecisionStore(receiver.db, SESSION).list().map(row => row.state)).toEqual(["open"]);
  const before = source.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get();
  await writeSessionStart(source.db, { root: SESSION, key: source.storeKey, epoch: 1, machine: B, globalDb: global.db, reusable: () => true });
  expect(source.db.prepare(`SELECT entity FROM roam_changes WHERE seq>? AND entity IN ('decisions','status_reports','status_pull_requests')
    ORDER BY entity`).pluck().all(before)).toEqual(["decisions", "status_pull_requests", "status_reports"]);
});
