import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { applyBatch, applyBulkBatch } from "../roam/apply";
import { batchRecord, validateBatch, writePrivateBatch } from "../roam/codec";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { createReplicaEffects } from "../roam/effects";
import { createExportPolicy } from "../roam/event-policy";
import { exportBatch, exportBulkRows } from "../roam/export";
import { writeLocal } from "../roam/local-state";
import { seedSession } from "../roam/seed";
import { unresolvedDependencies } from "../roam/upgrade-readback";
import { GENERATED_V15_SESSION_ROW_TRIGGERS } from "../roam/generate";
import { A, B, C, SESSION, replica } from "./roam-apply-fixture";

const policy = createExportPolicy((_path, machineId) => ({ machineId, reference: "safe" }));
const opts = { hubMachine: A, effects: createReplicaEffects(() => {}), now: Date.now() + 10000, sessionHome: () => null, maxRows: 1 };
const records = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

it.each(["batch", "bulk"] as const)("withholds unadmitted and pre-start rows on the %s path without gaps", async mode => {
  const source = replica("worktree", A), sink = replica("worktree", B);
  for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) { source.db.exec(trigger.sql); sink.db.exec(trigger.sql); }
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)").run(SESSION, 1, A);
  seedSession(source.db, SESSION, 1, source.storeKey, 4096);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)").run("sibling", 1, A);
  seedSession(source.db, "sibling", 1, source.storeKey, 4096);
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,?,?,?,?)")
    .run("sibling-run", "sibling", "worker", "done", A);
  source.db.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(source.storeKey, "sibling");
  source.db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
    revision,owner_revision,created_at,updated_at) VALUES ('sibling-work',?,'sibling',1,'Ship','ship','Done','next',1,1,'t','t')`).run(source.storeKey);
  source.db.exec("INSERT INTO ledger_steps VALUES ('sibling-step','sibling-work',1,'verify','pending',NULL,NULL)");
  const start = source.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  source.db.prepare("UPDATE sessions SET name='admitted' WHERE id=?").run(SESSION);
  source.db.prepare("UPDATE runs SET status='running' WHERE id='sibling-run'").run();
  source.db.exec("INSERT INTO ledger_assignments VALUES ('sibling-assignment','sibling-work','sibling-step','sibling-run','stage',1,'worker','t',NULL)");
  source.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,?,?,?)")
    .run("event-later", SESSION, 1, "note", "arrived");
  const report = JSON.stringify({ headline: "Progress", done: [], now: [], next: [] });
  source.db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES ('sibling',1,?,1)").run(report);
  source.db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES (?,1,?,1)").run(SESSION, report);
  const request = { after: 0, batchId: `filtered-${mode}`, sessions: { [SESSION]: { rows: start, ledger: start } } };
  const batch = mode === "batch" ? await exportBatch(source.db, { ...request, targetBytes: 65536 }, policy)
    : (await exportBulkRows(source.db, { ...request, cutoffBytes: 1, maxBytes: 65536 }, policy))!;
  const wire = records(batch.file);
  expect(wire.filter(row => row.withheld)).toEqual(Array.from({ length: start }, (_, i) => ({ seq: i + 1, withheld: true }))
    .concat([{ seq: start + 2, withheld: true }, { seq: start + 3, withheld: true }, { seq: start + 5, withheld: true }]));
  expect(JSON.stringify(wire)).not.toContain("sibling");
  expect(wire.find(row => row.entity === "status_reports")).toMatchObject({ writerSession: SESSION, body: { report_json: report } });
  writeLocal(sink.db, "unplanned-join", sink.storeKey, { id: "join", join: { sourceMachine: A, stream: batch.header.senderStream, storeKey: sink.storeKey } });
  const artifact = { ...batch, sha256: sha(batch.file) };
  if (mode === "batch") {
    const valid = await validateBatch(artifact, { storeKey: sink.storeKey, senderMachine: A, senderStream: batch.header.senderStream, now: opts.now });
    applyBatch(sink.db, valid, opts);
    applyBatch(sink.db, valid, opts);
  } else {
    const raw = { file: batch.file, byteLength: batch.byteLength, sha256: sha(batch.file) };
    await applyBulkBatch(sink.db, artifact, raw, opts);
    await applyBulkBatch(sink.db, artifact, raw, opts);
  }
  expect(sink.db.prepare("SELECT name FROM sessions WHERE id=?").pluck().get(SESSION)).toBe("admitted");
  expect(sink.db.prepare("SELECT summary FROM run_events WHERE uuid='event-later'").pluck().get()).toBe("arrived");
  expect(sink.db.prepare("SELECT count(*) FROM runs WHERE session_id='sibling'").pluck().get()).toBe(0);
  expect(sink.db.prepare("SELECT count(*) FROM ledger_assignments").pluck().get()).toBe(0);
  expect(sink.db.prepare("SELECT session_id,report_json FROM status_reports").all()).toEqual([{ session_id: SESSION, report_json: report }]);
  expect(sink.db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(A, batch.header.senderStream)).toBe(batch.header.through);
  expect(sink.db.prepare("SELECT through_seq FROM roam_receipts").pluck().get()).toBe(batch.header.through);
  expect(unresolvedDependencies(sink.db, sink.storeKey)).toEqual({ all: false, roots: new Set() });
});

it("keeps old unfiltered exports byte for byte and validates marker shape", async () => {
  const source = replica("worktree", A);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)").run(SESSION, 1, A);
  seedSession(source.db, SESSION, 1, source.storeKey, 4096);
  const request = { after: 0, targetBytes: 65536, batchId: "same" };
  const before = await exportBatch(source.db, request, policy);
  const legacy = await exportBatch(source.db, { ...request, sessions: null }, policy);
  expect(readFileSync(legacy.file)).toEqual(readFileSync(before.file));
  const bulkRequest = { after: 0, batchId: "same-bulk", cutoffBytes: 1, maxBytes: 65536 };
  const bulkBefore = (await exportBulkRows(source.db, bulkRequest, policy))!;
  const bulkLegacy = (await exportBulkRows(source.db, { ...bulkRequest, sessions: null }, policy))!;
  expect(readFileSync(bulkLegacy.file)).toEqual(readFileSync(bulkBefore.file));
  for (const invalid of [{ seq: 1, withheld: false }, { seq: 1, withheld: true, rowKey: "secret" }, { seq: 0, withheld: true }])
    expect(() => batchRecord(invalid, source.storeKey)).toThrow();
  expect(batchRecord({ seq: 1, withheld: true }, source.storeKey)).toEqual({ seq: 1, withheld: true });
});

it("uses separate exclusive positions for session rows and Ledger rows", async () => {
  const source = replica("worktree", A), sink = replica("worktree", B);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)").run(SESSION, 1, A);
  seedSession(source.db, SESSION, 1, source.storeKey, 4096);
  source.db.prepare("INSERT INTO ledger_owners VALUES (?,?,1,1)").run(source.storeKey, SESSION);
  source.db.prepare("UPDATE ledger_owners SET revision=2,next_number=2 WHERE session_id=?").run(SESSION);
  const batch = await exportBatch(source.db, { after: 0, batchId: "different-starts", targetBytes: 65536,
    sessions: { [SESSION]: { rows: 0, ledger: 2 } } }, policy);
  expect(records(batch.file).map(row => row.withheld ? "withheld" : row.entity)).toEqual(["sessions", "withheld", "ledger_owners"]);
  writeLocal(sink.db, "unplanned-join", sink.storeKey, { id: "join", join: {
    sourceMachine: A, stream: batch.header.senderStream, storeKey: sink.storeKey } });
  const valid = await validateBatch(batch, { storeKey: sink.storeKey, senderMachine: A, senderStream: batch.header.senderStream, now: opts.now });
  applyBatch(sink.db, valid, opts);
  expect(sink.db.prepare("SELECT revision,next_number FROM ledger_owners WHERE session_id=?").get(SESSION)).toEqual({ revision: 2, next_number: 2 });
});

it("rejects a marker on an original holder without a receipt", async () => {
  const sink = replica("worktree", B);
  const header = { protocol: 1 as const, schema: 15 as const, batchId: "marker", senderMachine: A,
    senderStream: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", storeKey: sink.storeKey, after: 0, through: 1, count: 1 };
  const bytes = Buffer.from(`${JSON.stringify(header)}\n${JSON.stringify({ seq: 1, withheld: true })}\n`);
  const dir = join(sink.root, "incoming"); mkdirSync(dir, { mode: 0o700 });
  const artifact = { header, file: writePrivateBatch(dir, bytes), byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") };
  const valid = await validateBatch(artifact, { storeKey: sink.storeKey, senderMachine: A, senderStream: header.senderStream, now: opts.now });
  expect(() => applyBatch(sink.db, valid, opts)).toThrow(/withheld/i);
  expect(sink.db.prepare("SELECT count(*) FROM roam_receipts").pluck().get()).toBe(0);
  expect(sink.db.prepare("SELECT count(*) FROM roam_cursors WHERE peer_machine=?").pluck().get(A)).toBe(0);
  writeLocal(sink.db, "unplanned-join", sink.storeKey, { id: "join", join: {
    sourceMachine: A, stream: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", storeKey: sink.storeKey } });
  expect(() => applyBatch(sink.db, valid, opts)).toThrow(/withheld/i);
  writeLocal(sink.db, "unplanned-join", sink.storeKey, { id: "join", join: {
    sourceMachine: A, stream: header.senderStream, storeKey: sink.storeKey } });
  expect(applyBatch(sink.db, valid, opts).through).toBe(1);
});

it("rejects a later marker on an original holder before a bulk prefix is written", async () => {
  const source = replica("worktree", A), sink = replica("worktree", B);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)").run(SESSION, 1, A);
  seedSession(source.db, SESSION, 1, source.storeKey, 4096);
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('sibling',1,?)").run(A);
  seedSession(source.db, "sibling", 1, source.storeKey, 4096);
  const batch = (await exportBulkRows(source.db, { after: 0, batchId: "refuse-bulk", cutoffBytes: 1, maxBytes: 65536,
    sessions: { [SESSION]: { rows: 0, ledger: 0 } } }, policy))!;
  expect(records(batch.file).map(row => row.withheld ?? false)).toEqual([false, true]);
  const raw = { file: batch.file, byteLength: batch.byteLength, sha256: sha(batch.file) };
  await expect(applyBulkBatch(sink.db, { ...batch, sha256: raw.sha256 }, raw, opts)).rejects.toThrow(/withheld/i);
  expect(sink.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);
  expect(sink.db.prepare("SELECT count(*) FROM roam_receipts").pluck().get()).toBe(0);
});

it("keeps all three box event bodies through a portable hub rewrite and a second box", async () => {
  const box = replica("worktree", B), hub = replica("worktree", A), other = replica("worktree", C);
  box.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)").run(SESSION, 1, B);
  seedSession(box.db, SESSION, 1, box.storeKey, 4096);
  const types = ["child_transcript", "child_supervisor", "chain_steps"];
  for (const type of types) box.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,tool,summary,payload) VALUES (?,?,?,?,?,?,?)")
    .run(type, SESSION, 1, type, `tool-${type}`, `summary-${type}`, JSON.stringify({ version: 1, directory: "/box/private", remaining: [type] }));
  const outgoing = await exportBatch(box.db, { after: 0, targetBytes: 65536, batchId: "from-box" }, policy);
  const incoming = await validateBatch(outgoing, { storeKey: box.storeKey, senderMachine: B, senderStream: outgoing.header.senderStream, now: opts.now, peerToHub: true });
  applyBatch(hub.db, incoming, opts);
  expect(JSON.stringify(hub.db.prepare("SELECT payload FROM run_events ORDER BY uuid").all())).not.toContain("/box/private");
  const prefix = hub.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const stream = hub.db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const clock = hub.db.prepare("SELECT max(hlc_ms) FROM roam_changes").pluck().get() as number;
  const copy = hub.db.prepare(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json,wire_json)
    SELECT ?,entity,row_key,op,?,?,?, ?,writer_session,writer_epoch,schema_version,body_json,body_json FROM roam_changes WHERE entity=? AND row_key=?`);
  copy.run("rewrite-session", clock + 1, 0, A, stream, "sessions", SESSION);
  for (const [i, type] of types.entries()) copy.run(`rewrite-${type}`, clock + 1, i + 1, A, stream, "run_events", type);
  const rewritten = await exportBatch(hub.db, { after: prefix, targetBytes: 65536, batchId: "rewrite" }, policy);
  for (const target of [other, box]) {
    target.db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,?)").run(A, stream, prefix);
    const valid = await validateBatch(rewritten, { storeKey: target.storeKey, senderMachine: A, senderStream: stream, now: opts.now });
    applyBatch(target.db, valid, opts);
  }
  for (const type of types) {
    expect(box.db.prepare("SELECT tool,summary,payload FROM run_events WHERE uuid=?").get(type)).toEqual({
      tool: `tool-${type}`, summary: `summary-${type}`, payload: JSON.stringify({ version: 1, directory: "/box/private", remaining: [type] }) });
    expect(other.db.prepare("SELECT payload FROM run_events WHERE uuid=?").pluck().get(type)).not.toContain("/box/private");
  }
});

it.each(["child_transcript", "child_supervisor", "chain_steps"])("keeps local fields of an existing %s event when a stripped winner arrives", async type => {
  const box = replica("worktree", B);
  box.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,?,?)").run(SESSION, 1, B);
  seedSession(box.db, SESSION, 1, box.storeKey, 4096);
  const full = JSON.stringify({ version: 1, directory: "/box/private", remaining: ["step"] });
  box.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,tool,summary,payload) VALUES (?,?,?,?,?,?,?)")
    .run("local-event", SESSION, 1, type, "local-tool", "local-summary", full);
  const hub = replica("worktree", A);
  const body = { uuid: "local-event", run_id: null, session_id: SESSION, ts: 1, type, tool: null, summary: null, payload: JSON.stringify({ version: 1 }) };
  const stream = hub.db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  const version = box.db.prepare("SELECT hlc_ms FROM roam_versions WHERE entity='run_events' AND row_key='local-event'").pluck().get() as number;
  const { artifact, validate } = await import("./roam-apply-fixture");
  const input = artifact(box, [{ changeId: `rewrite-${type}`, entity: "run_events", rowKey: "local-event", op: "put",
    clock: { ms: version + 1, count: 0, machine: A, stream }, writerSession: SESSION, writerEpoch: 1, schema: 15, body }]);
  applyBatch(box.db, await validate(input, opts.now), opts);
  expect(box.db.prepare("SELECT tool,summary,payload FROM run_events WHERE uuid='local-event'").get())
    .toEqual({ tool: "local-tool", summary: "local-summary", payload: full });
});
