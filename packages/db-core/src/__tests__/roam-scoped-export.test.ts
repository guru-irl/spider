import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { openDbReadOnly, type Db } from "../db";
import { createExportPolicy } from "../roam/event-policy";
import { exportBatch, exportScopedExchange } from "../roam/export";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedCursor, readScopedStoreIdentity } from "../roam/scoped-prefix";
import type { ScopedHome, ScopedIntent, ScopedStream } from "../roam/scoped-types";
import { enableMemoryCapture, seedSession } from "../roam/seed";
import type { ExportPolicy, RecordChange } from "../roam/types";
import { A, B, SA, SB, SESSION, replica } from "./roam-apply-fixture";
import type { ReplicaFixture } from "./roam-fixture";

vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));

const cap = 262144;
const moveId = `v0-${SA}`;
const other = "another-session";
const policy: ExportPolicy = { encode: (_entity, body) => body };
const moving = { sessionId: SESSION, machineId: B, epoch: 4, moveId, updatedAt: 40, state: "moving", destination: A } satisfies ScopedHome;

function senderOf(source: ReplicaFixture): ScopedStream {
  return source.db.prepare("SELECT store_key AS storeKey, machine_id AS machineId, stream_id AS stream FROM roam_meta").get() as ScopedStream;
}
function forCut(source: ReplicaFixture, after: number, phase: ScopedIntent["phase"] = "pull-source"): ScopedIntent {
  const sender = senderOf(source);
  const inbound = phase === "pull-source";
  const role = inbound ? "worktree" : phase === "commit-home" ? "home" : "outward-repo";
  const expectedHome: ScopedHome = phase === "commit-home"
    ? { ...moving, state: "running", machineId: B, destination: null, epoch: 5, updatedAt: 50 }
    : inbound ? moving : { ...moving, machineId: A, destination: B };
  return { phase, role, moveId, expectedHome, sessionId: SESSION, hubMachine: A,
    sourceMachine: inbound ? B : A, destinationMachine: inbound ? A : B,
    planDigest: "1".repeat(64), operationId: "2".repeat(64),
    cursor: { sender, after, receiver: { kind: "present", store: { ...sender, machineId: inbound ? A : B, stream: SB }, instance: "3".repeat(64) } } };
}
function change(db: Db, key: string, operation = "put"): { seq: number; changeId: string } {
  return db.prepare("SELECT seq, change_id AS changeId FROM roam_changes WHERE row_key = ? AND op = ? ORDER BY seq DESC LIMIT 1")
    .get(key, operation) as { seq: number; changeId: string };
}
function seedWorktree(source: ReplicaFixture, session: string, run: string, parentRun: string | null = null): void {
  source.db.prepare("INSERT INTO sessions(id, started_at, origin_machine) VALUES (?, 1, ?)").run(session, source.machineId);
  source.db.prepare("INSERT INTO runs(id, session_id, parent_run_id, agent, status, origin_machine) VALUES (?, ?, ?, 'test', 'running', ?)")
    .run(run, session, parentRun, source.machineId);
  seedSession(source.db, session, 3, source.storeKey, 4096);
}
function addEvent(db: Db, key: string, session: string, run: string, type = "log", payload: string | null = null): void {
  db.prepare("INSERT INTO run_events(uuid, session_id, run_id, ts, type, payload) VALUES (?, ?, ?, 1, ?, ?)").run(key, session, run, type, payload);
}
function exportCut(source: ReplicaFixture, intent: ScopedIntent, convert = policy) {
  return validateScopedFrame(exportScopedExchange(source.db, intent, convert, cap), intent, cap);
}

it("selects only the moved session above a near-current cursor", () => {
  const source = replica("worktree", B);
  seedWorktree(source, SESSION, "moved-run");
  seedWorktree(source, other, "unrelated-run");
  source.db.raw.transaction(() => {
    for (let i = 0; i < 2000; i++) addEvent(source.db, `old-${i}`, i % 2 ? other : SESSION, i % 2 ? "unrelated-run" : "moved-run");
  }).immediate();
  const after = change(source.db, "old-1998").seq;
  addEvent(source.db, "moved-new", SESSION, "moved-run");
  addEvent(source.db, "unrelated-put", other, "unrelated-run");
  source.db.prepare("DELETE FROM run_events WHERE uuid = 'old-0'").run();
  addEvent(source.db, "unrelated-final", other, "unrelated-run");
  const expected = [change(source.db, "moved-new"), change(source.db, "old-0", "delete")];
  const expectedCut = change(source.db, "unrelated-final").seq;
  const proofs = [["runs", "moved-run"], ["sessions", SESSION]].map(([entity, key]) => ({ entity, key, changeId: change(source.db, key).changeId }));
  const parsed = exportCut(source, forCut(source, after));
  expect(parsed.records.map(({ seq, changeId }) => ({ seq, changeId }))).toEqual(expected);
  expect(parsed.header.cut).toBe(expectedCut);
  expect(parsed.header.prefix.parents.map(p => ({ entity: p.entity, key: p.rowKey, changeId: p.changeId, evidence: p.evidence }))
    .sort((a, b) => a.entity.localeCompare(b.entity))).toEqual(proofs.map(p => ({ ...p, evidence: "prefix" })));
});

it("exports the exact ordered home suffix and its prefix proof", () => {
  const source = replica("global", A);
  enableMemoryCapture(source.db, source.storeKey);
  const set = source.db.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET machine_id=excluded.machine_id, epoch=excluded.epoch,
    move_id=excluded.move_id, updated_at=excluded.updated_at, state=excluded.state, destination=excluded.destination`);
  set.run(SESSION, A, 3, null, 30, "running", null);
  const after = change(source.db, SESSION).seq;
  set.run(SESSION, A, 4, moveId, 40, "moving", B);
  const one = change(source.db, SESSION);
  set.run(other, A, 1, null, 41, "running", null);
  set.run(SESSION, B, 5, moveId, 50, "running", null);
  const two = change(source.db, SESSION);
  const parsed = exportCut(source, forCut(source, after, "commit-home"));
  expect(parsed.records.map(({ seq, changeId }) => ({ seq, changeId }))).toEqual([one, two]);
  expect(parsed.header.prefix.home?.count).toBe(1);
  expect(parsed.header.prefix.parents).toEqual([]);
});

it("uses the same portable envelope as a later full export", async () => {
  const localPath = "/local-only/transcript-path";
  for (const scopedFirst of [true, false]) {
    const source = replica("worktree", B);
    seedWorktree(source, SESSION, "run");
    const after = change(source.db, "run").seq;
    addEvent(source.db, "history", SESSION, "run", "child_transcript", JSON.stringify({ version: 1, directory: localPath }));
    const portable = createExportPolicy((_path, origin) => ({ machineId: origin, reference: "fixture-history" }));
    const intent = forCut(source, after);
    const scoped = () => exportCut(source, intent, portable).records;
    const full = async () => {
      const artifact = await exportBatch(source.db, { after, targetBytes: cap, batchId: "full" }, portable);
      return readFileSync(artifact.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line) as RecordChange);
    };
    const [scopedRows, fullRows] = scopedFirst ? [scoped(), await full()] : [await full(), scoped()].reverse();
    expect(scopedRows.map(r => r.changeId)).toEqual([change(source.db, "history").changeId]);
    expect(scopedRows).toEqual(fullRows);
    expect(JSON.stringify(fullRows)).not.toContain(localPath);
    expect(JSON.parse(String(scopedRows[0].body?.payload)).history).toEqual({ machineId: B, reference: "fixture-history" });
    expect(source.db.prepare("SELECT wire_json FROM roam_changes WHERE row_key = 'history'").pluck().get()).toContain("fixture-history");
  }
});

it("distinguishes reused inodes by birth time and preserves the zero-time pin", () => {
  const dest = replica("worktree", A);
  const file = fs.realpathSync(dest.db.raw.name);
  const original = fs.statSync(file, { bigint: true });
  const legacy = createHash("sha256")
    .update(JSON.stringify([file, String(original.dev), String(original.ino)])).digest("hex");
  const spy = vi.spyOn(fs, "statSync");
  const pin = (birthtimeNs: bigint) => {
    const stat = Object.assign(Object.create(Object.getPrototypeOf(original)), original, { birthtimeNs });
    spy.mockReturnValueOnce(stat);
    return readScopedStoreIdentity(dest.db).instance;
  };
  try {
    const first = pin(100n);
    expect(pin(101n)).not.toBe(first);
    expect(pin(0n)).toBe(legacy);
  } finally { spy.mockRestore(); }
});

it("reads the exact stream cursor without opening a writable store", () => {
  const dest = replica("worktree", A);
  const set = dest.db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?, ?, ?)");
  set.run(B, SA, 7);
  set.run(B, SB, 9);
  const file = dest.db.raw.name;
  const db = openDbReadOnly(file)!;
  try {
    const receiver = readScopedStoreIdentity(db);
    expect(receiver.store).toEqual(senderOf(dest));
    const senderA = { storeKey: dest.storeKey, machineId: B, stream: SA };
    expect(readScopedCursor(db, senderA, receiver)).toEqual({ sender: senderA, receiver, after: 7 });
    expect(readScopedCursor(db, { ...senderA, stream: SB }, receiver).after).toBe(9);
    dest.db.prepare("UPDATE roam_meta SET roamable = 0, problem = 'fixture quarantine'").run();
    expect(() => readScopedCursor(db, senderA, receiver)).toThrow();
  } finally { db.close(); }
  expect(openDbReadOnly(`${file}.missing`)).toBeUndefined();
});

it("refuses an unprovable cut without truncating the exchange", () => {
  const source = replica("worktree", B);
  seedWorktree(source, SESSION, "run");
  const after = change(source.db, "run").seq;
  addEvent(source.db, "tail", SESSION, "run");
  const request = forCut(source, after);
  const before = source.db.prepare("SELECT seq, wire_json FROM roam_changes ORDER BY seq").all();
  for (const cursor of [{ ...request.cursor, sender: { ...request.cursor.sender, stream: SA } }, { ...request.cursor, after: after + 2 }]) {
    expect(() => exportScopedExchange(source.db, { ...request, cursor }, policy, cap)).toThrow();
  }
  expect(source.db.prepare("SELECT seq, wire_json FROM roam_changes ORDER BY seq").all()).toEqual(before);
  source.db.prepare("DELETE FROM roam_changes WHERE seq = ?").run(after);
  expect(() => exportScopedExchange(source.db, request, policy, cap)).toThrow(/gap/);

  // Keep the change sequence intact so the parent proof, not the gap check, refuses.
  const missingParent = replica("worktree", B);
  seedWorktree(missingParent, SESSION, "run");
  addEvent(missingParent.db, "tail", SESSION, "run");
  missingParent.db.prepare("DELETE FROM roam_versions WHERE entity='runs' AND row_key='run'").run();
  const parentBefore = missingParent.db.prepare("SELECT seq, wire_json FROM roam_changes ORDER BY seq").all();
  expect(() => exportScopedExchange(missingParent.db, forCut(missingParent, 0), policy, cap)).toThrow(/parent/);
  expect(missingParent.db.prepare("SELECT seq, wire_json FROM roam_changes ORDER BY seq").all()).toEqual(parentBefore);

  const repo = replica("repo", A);
  enableMemoryCapture(repo.db, repo.storeKey);
  const put = repo.db.prepare("INSERT INTO memory(uuid, category, content, status, source, created_at) VALUES (?, 'insight', ?, 'active', 'user', 1)");
  put.run("small", "small");
  put.run("big", "x".repeat(cap));
  const repoBefore = repo.db.prepare("SELECT seq, wire_json FROM roam_changes ORDER BY seq").all();
  expect(() => exportScopedExchange(repo.db, forCut(repo, 0, "push-destination"), {
    encode: (_entity, body) => ({ ...body, content: `${body.content}!` }),
  }, cap)).toThrow(/byte limit/);
  expect(repo.db.prepare("SELECT seq, wire_json FROM roam_changes ORDER BY seq").all()).toEqual(repoBefore);
});
