import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  installLedgerPublicationSchema, installLedgerReviewSchema, installLedgerSchema, installLedgerSnapshotSchema,
  openDb, WORKTREE_SCHEMA, type Db,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import {
  assertSnapshotCurrent, attachResult, bindAssignment, commitChange, leaseSnapshot, previous, previousRow,
  publishReport, readAssignment, readSnapshotPage, readWork, requestReport, submitDraft, unresolved, type Owner, type SnapshotPorts,
} from "@spider/ledger";
import { runReporter, type ReporterModel } from "../ledger/reporter";

// These fixtures already have an owner and store. Never discover a checkout.
vi.mock("../../../db-core/src/native-paths", () => {
  const refuse = () => { throw new Error("Unexpected Git discovery"); };
  return { discoverGit: refuse, nativeProjectRoot: refuse, gitCommonDir: refuse,
    observeGitDirectories: refuse, resetProjectResolutionCacheForTests: refuse };
});

const owner: Owner = { project: "worktree:example:main", sessionId: "parent", home: "native" };
const skills = { "status-report": "Draft guidance", "show-me-your-work": "Evidence guidance",
  unslop: "Editing guidance", bro: "Plain guidance" };
const overview = { kind: "overview", text: "Testing", unresolvedReviewCount: 2 };
const finish = JSON.stringify({ submit: overview, notes: "" });

function fixture(size = 1) {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "reporter-"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec(`INSERT INTO sessions(id, started_at, origin_machine) VALUES ('parent', 1, 'local'), ('other', 1, 'local')`);
  installLedgerSchema(db);
  installLedgerSnapshotSchema(db);
  const add = (who: Owner, goal: string) => commitChange(db, who, { op: "add", operationId: `private-${goal}`,
    goal, doneWhen: "Verified", next: "Test" }).id;
  add({ ...owner, sessionId: "other" }, "Unrelated");
  const ids = Array.from({ length: size }, (_, index) => add(owner, `Goal ${index}`));
  const request = requestReport(db, owner, { eventId: "start", ready: true });
  const controller = new AbortController();
  const live = { run: "assigned" };
  const ports: SnapshotPorts = {
    isCurrentRun: (who, group, run) => who.sessionId === owner.sessionId && group === request && run === live.run,
    unresolved: () => 2,
    previous: () => null,
    previousRow: () => null,
  };
  const input = { db, owner, request, runId: live.run, ports, skills, signal: controller.signal, maxTurns: 24 };
  const run = (model: ReporterModel) => runReporter({ ...input, model });
  const parts = () => db.prepare("SELECT part_json FROM ledger_draft_parts").all()
    .map(row => JSON.parse((row as { part_json: string }).part_json));
  const pending = () => db.prepare("SELECT group_id, lease_id FROM ledger_pending WHERE session_id='parent'").get();
  function released() {
    expect(pending()).toEqual({ group_id: request, lease_id: null });
    expect(parts()).toEqual([]);
  }
  return { db, input, controller, live, ids, parts, pending, run, released };
}

it("pages only on demand, stages bounded sections and returns a current host handle without publishing", async () => {
  const f = fixture(6);
  const turns: Parameters<ReporterModel>[] = [];
  const sections = f.ids.map(id => ({ kind: "section", id, sourceRevision: 1, text: "Testing", referenceIds: [] }));
  const result = await f.run(async (...args) => {
    turns.push(args);
    if (f.db.raw.inTransaction) throw new Error("Held a transaction across completion");
    const { rows, more, notes } = JSON.parse(args[1]);
    const done = Number(notes);
    const work = rows.filter((row: { info?: { kind: string } }) => row.info?.kind === "work");
    if (done < work.length) return JSON.stringify({ submit: sections.find(s => s.id === work[done].id), notes: String(done + 1) });
    return more ? JSON.stringify({ next: "0" }) : finish;
  });
  expect(result.status).toBe("staged");
  if (result.status !== "staged") return;
  const { snapshot } = result;
  f.db.transaction(() => assertSnapshotCurrent(f.db, owner, snapshot))();
  expect(f.pending()).toEqual({ group_id: f.input.request, lease_id: snapshot.leaseId });
  expect(f.parts()).toHaveLength(7);
  expect(f.parts()).toEqual(expect.arrayContaining([...sections, overview]));
  expect(JSON.parse(turns[0][1]).rows).toHaveLength(5);
  expect(JSON.parse(turns[0][1]).notes).toBe("");
  expect(JSON.parse(turns.at(-1)![1]).more).toBe(false);
  for (const args of turns) {
    expect(args).toHaveLength(3);
    const [system, prompt, signal] = args;
    expect(signal).toBe(f.controller.signal);
    for (const text of Object.values(skills)) expect(system).toContain(text);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(8192);
    expect(JSON.parse(prompt).rows.length).toBeLessThanOrEqual(5);
    for (const hidden of ["Unrelated", "private-", snapshot.leaseId, snapshot.runId, snapshot.request]) {
      expect(system + prompt).not.toContain(hidden);
    }
  }
  f.controller.abort();
  expect(() => f.db.transaction(() => assertSnapshotCurrent(f.db, owner, snapshot))()).toThrow();
});

it("offers and stages an explicit all-links section without listing IDs", async () => {
  const f = fixture();
  const part = { kind: "section", id: f.ids[0], sourceRevision: 1, text: "Testing", referenceIds: "all" };
  const result = await f.run(async (system, prompt) => {
    if (!system.includes('"referenceIds":"all"')) return JSON.stringify({ incomplete: true });
    return JSON.parse(prompt).notes ? finish : JSON.stringify({ submit: part, notes: "done" });
  });
  expect(result.status).toBe("staged");
  expect(f.parts()).toEqual(expect.arrayContaining([part, overview]));
});

it.each(["shell", "read", "archive", "ask", "transcript", "status", "session", "cursor"])(
  "rejects %s even alongside a valid submission", async tool => {
    const f = fixture();
    let calls = 0;
    expect(await f.run(async () => {
      calls++;
      return JSON.stringify({ submit: overview, notes: "", [tool]: "other" });
    })).toEqual({ status: "incomplete" });
    expect(calls).toBe(1);
    f.released();
  },
);

it.each(["invalid source", "wrong count", "oversized", "bad JSON", "model error", "stop", "budget"])(
  "discards staged work but keeps the request on %s", async reason => {
    const f = fixture();
    f.input.maxTurns = 2;
    const part = { kind: "section", id: f.ids[0], sourceRevision: 1, text: "Testing", referenceIds: [] };
    const staged: unknown[] = [];
    const result = await f.run(async () => {
      staged.push(f.parts());
      if (staged.length === 1 || reason === "budget") return JSON.stringify({ submit: part, notes: "" });
      if (reason === "model error") throw new Error("private provider diagnostic");
      if (reason === "bad JSON") return "not JSON";
      if (reason === "stop") return JSON.stringify({ incomplete: true });
      if (reason === "oversized") return " ".repeat(8192) + finish;
      const submit = reason === "wrong count" ? { ...overview, unresolvedReviewCount: 0 } : { ...part, sourceRevision: 2 };
      return JSON.stringify({ submit, notes: "" });
    });
    expect(staged).toEqual([[], [part]]);
    expect(result).toEqual({ status: "incomplete" });
    f.released();
  },
);

it("can revisit the same snapshot after reading a fragmented previous report", async () => {
  const f = fixture();
  const prior = "𝄞".repeat(1500);
  f.input.ports.previous = () => ({ version: 1, coveredRevision: 1 });
  f.input.ports.previousRow = (_, _who, _version, index, offset) => index === 0
    ? { text: prior.slice(offset * 2), moreText: false } : null;
  const fragments: string[] = [];
  const sizes: number[] = [];
  const result = await f.run(async (_, prompt) => {
    sizes.push(Buffer.byteLength(prompt));
    const { rows, more, notes } = JSON.parse(prompt);
    if (!notes) {
      for (const row of rows) if (row.id === "previous:0") fragments.push(row.text);
      return JSON.stringify(more ? { next: "" } : { restart: "checked previous" });
    }
    if (notes === "checked previous") {
      const work = rows.find((row: { info?: { kind: string } }) => row.info?.kind === "work");
      return JSON.stringify({ submit: { kind: "section", id: work.id, sourceRevision: work.info.sourceRevision,
        text: "Checked", referenceIds: [] }, notes: "done" });
    }
    return more ? JSON.stringify({ next: "done" }) : finish;
  });
  expect(fragments.length).toBeGreaterThan(1);
  expect(fragments.join("")).toBe(prior);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(8192);
  expect(result.status).toBe("staged");
  expect(f.parts()).toContainEqual(expect.objectContaining({ id: f.ids[0], text: "Checked" }));
});

it("never sends a page that exceeds the byte limit with carried notes", async () => {
  const f = fixture(6);
  const sizes: number[] = [];
  expect(await f.run(async (_, prompt) => {
    sizes.push(Buffer.byteLength(prompt));
    return JSON.stringify({ next: "𝄞".repeat(2040) });
  })).toEqual({ status: "incomplete" });
  expect(sizes).toHaveLength(1);
  expect(sizes[0]).toBeLessThanOrEqual(8192);
  f.released();
});

it("cannot finish with unread work", async () => {
  const f = fixture(6);
  expect(await f.run(async () => finish)).toEqual({ status: "incomplete" });
  f.released();
});

it("does not displace a lease for an unauthorized, cancelled or unconfigured run", async () => {
  const f = fixture();
  const current = leaseSnapshot(f.db, owner, f.input.request, f.input.runId, f.input.ports);
  let calls = 0;
  const model = async () => { calls++; return finish; };
  for (const change of [{ runId: "other" }, { skills: { ...skills, bro: " " } }, { signal: AbortSignal.abort() }]) {
    expect(await runReporter({ ...f.input, model, ...change })).toEqual({ status: "incomplete" });
  }
  expect(calls).toBe(0);
  expect(f.pending()).toMatchObject({ lease_id: current.leaseId });
});

it("cancels an outstanding completion and ignores its late result after a new lease", async () => {
  const f = fixture();
  let resolve!: (text: string) => void;
  const late = new Promise<string>(done => { resolve = done; });
  const run = f.run(() => {
    f.controller.abort();
    return late;
  });
  expect(await run).toEqual({ status: "incomplete" });
  f.released();
  const replacement = leaseSnapshot(f.db, owner, f.input.request, f.input.runId, f.input.ports);
  resolve(finish);
  await late;
  expect(f.parts()).toEqual([]);
  expect(f.pending()).toMatchObject({ lease_id: replacement.leaseId });
});

it("rejects a home that moves while the model drafts, without writing on the old home", async () => {
  const f = fixture();
  const result = await f.run(async () => {
    f.db.exec(`UPDATE roam_meta SET capture_enabled=1;
      INSERT INTO roam_sessions(session_id, epoch, state) VALUES ('parent', 2, 'active')`);
    return finish;
  });
  expect(result).toEqual({ status: "incomplete" });
  expect(f.pending()).toEqual({ group_id: f.input.request, lease_id: expect.any(String) });
  expect(f.parts()).toEqual([]);
});

it("stops at a revoked page without continuing or clearing a replacement", async () => {
  const f = fixture(6);
  let replacement: string | undefined;
  const result = await f.run(async () => {
    f.live.run = "replacement";
    replacement = leaseSnapshot(f.db, owner, f.input.request, f.live.run, f.input.ports).leaseId;
    return JSON.stringify({ next: "carry" });
  });
  expect(result).toEqual({ status: "incomplete" });
  expect(replacement).toBeTruthy();
  expect(f.pending()).toMatchObject({ lease_id: replacement });
});

it("does not recreate a consumed request", async () => {
  const f = fixture();
  expect(await f.run(async () => {
    f.db.exec("DELETE FROM ledger_pending WHERE session_id='parent'");
    return finish;
  })).toEqual({ status: "incomplete" });
  expect(f.pending()).toBeUndefined();
  expect(f.parts()).toEqual([]);
});

const proof = { kind: "check", destination: "https://example.org/check", label: "Tests" };

function publicationFixture() {
  const { db, input, run } = fixture(0);
  installLedgerReviewSchema(db);
  installLedgerPublicationSchema(db);
  input.ports = { previous, previousRow, unresolved,
    isCurrentRun: (who, group, runId) => who.sessionId === owner.sessionId && group === input.request && runId === input.runId };
  input.maxTurns = 64;
  return { db, input, run };
}

// One step, two links, six events. The only model input is the bounded prompt.
function startWork(db: Db, runId: string) {
  const { id } = commitChange(db, owner, { op: "add", operationId: runId, goal: runId, next: "Test",
    doneWhen: "Verified", steps: ["Check"], references: [proof] });
  for (let i = 1; i <= 3; i++) commitChange(db, owner, { op: "record", operationId: `${runId}:${i}`,
    id, expectedRevision: i, checkpoint: `Check ${i}` });
  const stepId = readWork(db, owner, id).steps[0].id;
  db.prepare(`INSERT INTO runs(id,session_id,agent,name,status,origin_machine)
    VALUES (?,'parent','worker','Verifier','queued','local')`).run(runId);
  const assignment = bindAssignment(db, owner, { target: { id, stepId, expectedRevision: 4 }, runId, stageId: "single" });
  db.prepare("UPDATE runs SET status='done' WHERE id=?").run(runId);
  db.prepare(`INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary,payload)
    VALUES (?,?,'parent',1,'status','private transcript','{"status":"done"}')`).run(runId, runId);
  attachResult(db, { owner, assignment }, { uuid: runId });
  return id;
}

function writer() {
  const prompts: string[] = [];
  const model: ReporterModel = async (_, prompt) => {
    prompts.push(prompt);
    const { rows, notes, more, remaining } = JSON.parse(prompt);
    const row = rows.filter((r: { info?: { kind: string } }) => r.info?.kind === "work")[Number(notes)];
    if (row) {
      const submit = { kind: "section", id: row.id, sourceRevision: row.info.sourceRevision,
        text: JSON.parse(row.text).goal, referenceIds: "all" };
      return JSON.stringify({ submit, notes: String(Number(notes) + 1) });
    }
    return remaining === 0 || !more ? JSON.stringify({ submit: { ...overview, unresolvedReviewCount: 0 }, notes: "" })
      : JSON.stringify({ next: "" });
  };
  return { model, prompts };
}

it("publishes 30 six-event workstreams within 64 turns without forcing a full history read", async () => {
  const { db, run } = publicationFixture();
  const ids = db.transaction(() => Array.from({ length: 30 }, (_, i) => startWork(db, `work-${i}`)))();
  const { model, prompts } = writer();
  const result = await run(model);
  expect(result.status).toBe("staged");
  if (result.status !== "staged") return;
  expect(prompts.length).toBeLessThanOrEqual(64);
  expect(JSON.parse(prompts.at(-1)!)).toMatchObject({ more: true, remaining: 0 });
  const workers = new Set<string>();
  for (const prompt of prompts) {
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(8192);
    expect(prompt).not.toContain("private transcript");
    const { rows } = JSON.parse(prompt);
    expect(rows.length).toBeLessThanOrEqual(5);
    for (const row of rows) if (row.info?.kind === "work" && JSON.parse(row.text).recentWorker?.result === "done") {
      workers.add(row.id);
    }
  }
  expect(workers).toEqual(new Set(ids));
  expect(publishReport(db, owner, result)).toMatchObject({ version: 1 });
  for (let i = 1; i <= 30; i++) expect(JSON.parse(previousRow(db, owner, 1, i, 0)!.text).references).toHaveLength(2);
});

it("scopes follow-up reads to current and changed work, keeping the complete lease and prior version", async () => {
  const { db, input, run } = publicationFixture();
  const { old, current } = db.transaction(() => {
    const old = Array.from({ length: 40 }, (_, i) => {
      const id = startWork(db, `ended-${i}`);
      const stepId = readWork(db, owner, id).steps[0].id;
      commitChange(db, owner, { op: "record", id, operationId: `verify-${i}`, expectedRevision: 6, checkpoint: "Verified",
        dispositions: [{ stepId, disposition: "completed", result: "Passed" }] });
      return commitChange(db, owner, { op: "deliver", id, operationId: `deliver-${i}`, expectedRevision: 7,
        outcome: "Shipped", verification: proof }).id;
    });
    const current = Array.from({ length: 30 }, (_, i) => startWork(db, `active-${i}`));
    commitChange(db, owner, { op: "pause", id: current[0], operationId: "paused", expectedRevision: 6,
      reason: "Waiting", resumeWhen: "Ready" });
    return { old, current };
  })();
  const first = leaseSnapshot(db, owner, input.request, input.runId, input.ports);
  submitDraft(first, { kind: "overview", text: "Prior", unresolvedReviewCount: 0 });
  for (const id of [...old, ...current]) submitDraft(first, { kind: "section", id, text: "Prior",
    sourceRevision: readWork(db, owner, id).revision, referenceIds: "all" });
  publishReport(db, owner, { snapshot: first });
  commitChange(db, owner, { op: "pause", id: current[1], operationId: "new-pause", expectedRevision: 6,
    reason: "Waiting", resumeWhen: "Ready" });
  commitChange(db, owner, { op: "abandon", id: current[2], operationId: "end", expectedRevision: 6, reason: "Replaced" });
  // A late worker changes an already delivered item without changing its state.
  db.exec(`INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary,payload)
    VALUES ('late','ended-0','parent',2,'status','private transcript','{"status":"done"}')`);
  const assignment = readAssignment(db, owner, "ended-0")!;
  expect(attachResult(db, { owner, assignment }, { uuid: "late" }).late).toBe(true);
  const required = [...current, old[0]];
  input.request = requestReport(db, owner, { eventId: "follow-up", ready: true });
  const { model, prompts } = writer();
  const result = await run(model);
  expect(result.status).toBe("staged");
  if (result.status !== "staged") return;
  expect(prompts.join("")).not.toContain("previous:");
  expect(JSON.parse(prompts[0]).rows[0].info).toMatchObject({ unchangedEnded: 39 });
  const work: string[] = [];
  const events: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    expect(++pages).toBeLessThan(200);
    const page = readSnapshotPage(result.snapshot, cursor);
    expect(page.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
    expect(page.details.rows.length).toBeLessThanOrEqual(5);
    for (const row of page.details.rows) {
      if (row.id.startsWith("previous:")) continue;
      if (row.info?.workId) expect(required).toContain(row.info.workId);
      if (row.info?.kind === "work") {
        work.push(row.id);
        if (row.id === old[0]) expect(JSON.parse(row.text).recentWorker).toMatchObject({ result: "done", late: 1 });
      }
      if (row.info?.kind === "event") events.push(JSON.parse(row.text).phase);
    }
    cursor = page.details.cursor;
  } while (cursor);
  expect(work).toEqual(required.sort());
  expect(events.sort()).toEqual(["abandon", "pause", "result"]);
  expect(publishReport(db, owner, result)).toMatchObject({ version: 2 });
  expect(previousRow(db, owner, 1, 70, 0)).not.toBeNull();
  expect(previousRow(db, owner, 2, 32, 0)).toBeNull();
  expect(previousRow(db, owner, 2, 31, 0)).not.toBeNull();
});

it("rejects an omitted work ID even on the last page or after replaying another part", async () => {
  const f = fixture(2);
  const part = { kind: "section", id: f.ids[0], sourceRevision: 1, text: "Progress", referenceIds: "all" };
  const answers = [part, part, overview];
  expect(await f.run(async () => JSON.stringify({ submit: answers.shift(), notes: "" }))).toEqual({ status: "incomplete" });
  f.released();
});

it("rejects a changed pause as a count and stops publication after a post-draft change", async () => {
  const { db, run } = publicationFixture();
  const id = startWork(db, "paused-work");
  commitChange(db, owner, { op: "pause", id, operationId: "pause", expectedRevision: 6, reason: "Hold", resumeWhen: "Go" });
  const header = { ...overview, unresolvedReviewCount: 0 };
  expect(await run(async (_, prompt) => JSON.stringify(JSON.parse(prompt).notes
    ? { submit: header, notes: "" } : { submit: { kind: "paused", id, sourceRevision: 7 }, notes: "done" })))
    .toEqual({ status: "incomplete" });
  const result = await run(writer().model);
  expect(result.status).toBe("staged");
  if (result.status !== "staged") return;
  commitChange(db, owner, { op: "resume", id, operationId: "resume", expectedRevision: 7, reason: "Go", next: "Test" });
  expect(() => publishReport(db, owner, result)).toThrow();
  expect(previous(db, owner)).toBeNull();
  expect(db.prepare("SELECT lease_id FROM ledger_pending WHERE session_id='parent'").get()).toEqual({ lease_id: null });
});

it("can finish before the previous sections but still validates direct corrections for ended work", async () => {
  const { db, input, run } = publicationFixture();
  const ended = Array.from({ length: 6 }, (_, i) => {
    const { id } = commitChange(db, owner, { op: "add", operationId: `old-${i}`, goal: `Old ${i}`,
      doneWhen: "Verified", next: "Check" });
    return commitChange(db, owner, { op: "abandon", id, operationId: `stop-${i}`, expectedRevision: 1, reason: "Stopped" });
  });
  const first = leaseSnapshot(db, owner, input.request, input.runId, input.ports);
  const header = { kind: "overview", text: "Prior", unresolvedReviewCount: 0 } as const;
  submitDraft(first, header);
  for (const { id } of ended) submitDraft(first, { kind: "section", id, text: "Stopped", sourceRevision: 2, referenceIds: [] });
  const prior = publishReport(db, owner, { snapshot: first });
  const { id } = commitChange(db, owner, { op: "add", operationId: "new", goal: "New", doneWhen: "Verified", next: "Check" });
  input.request = requestReport(db, owner, { eventId: "again", ready: true });
  const part = { kind: "section", id, sourceRevision: 1, text: "Started", referenceIds: "all" } as const;
  const answers = [part, header];
  const result = await run(async () => JSON.stringify({ submit: answers.shift(), notes: "" }));
  expect(result.status).toBe("staged");
  if (result.status !== "staged") return;
  publishReport(db, owner, result);
  input.request = requestReport(db, owner, { eventId: "correction", ready: true });
  const snapshot = leaseSnapshot(db, owner, input.request, input.runId, input.ports);
  submitDraft(snapshot, { ...header, text: "Correction" });
  submitDraft(snapshot, { ...part, id: ended[0].id, sourceRevision: 2, text: "Superseded" });
  const correction = { snapshot, corrects: prior.publicationId };
  expect(() => publishReport(db, owner, correction)).toThrow(/coverage/);
  submitDraft(snapshot, part);
  expect(publishReport(db, owner, correction)).toMatchObject({ version: 3 });
});

it("does not count an unread work fragment as covered", async () => {
  const f = fixture(0);
  const { id } = commitChange(f.db, owner, { op: "add", operationId: "large", goal: "𝄞".repeat(3000),
    next: "Check", doneWhen: "Verified" });
  const answers = [{ kind: "section", id, sourceRevision: 1, text: "Testing", referenceIds: "all" }, overview];
  expect(await f.run(async () => JSON.stringify({ submit: answers.shift(), notes: "" }))).toEqual({ status: "incomplete" });
  f.released();
});
