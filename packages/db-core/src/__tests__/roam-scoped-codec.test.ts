import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { validateBatch } from "../roam/codec";
import { encodeScopedFrame, validateScopedFrame } from "../roam/scoped-codec";
import type { ScopedFrame, ScopedHeader, ScopedIntent } from "../roam/scoped-types";
import type { BatchHeader, RecordChange } from "../roam/types";
import { scratchDbPath } from "@spider/db-core/testutil";

const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";
const stream = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const receiverStream = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const moveId = "v0-cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const sessionId = "session-1";
const storeKey = "worktree:fixture:workspace";
const cap = 262144;
const sha = (digit: string) => digit.repeat(64);
const intent: ScopedIntent = {
  phase: "pull-source", role: "worktree", planDigest: sha("1"), operationId: sha("2"),
  sessionId, moveId, hubMachine: hub, sourceMachine: box, destinationMachine: hub,
  expectedHome: { sessionId, moveId, machineId: box, destination: hub, state: "moving", epoch: 2, updatedAt: 100 },
  cursor: {
    sender: { storeKey, machineId: box, stream },
    receiver: { kind: "present", store: { storeKey, machineId: hub, stream: receiverStream }, instance: sha("3") },
    after: 7,
  },
};
const header: ScopedHeader = {
  version: 1, schema: 15, intent, cut: 12, count: 2,
  prefix: { home: null, parents: [{ entity: "sessions", rowKey: sessionId, originMachine: hub, changeId: "parent", sha256: sha("4"), evidence: "prefix" }] },
};
const note: RecordChange = {
  seq: 8, changeId: "note-put", entity: "run_events", rowKey: "note-1", op: "put",
  clock: { ms: 100, count: 1, machine: box, stream }, writerSession: sessionId, writerEpoch: 1, schema: 15,
  body: { uuid: "note-1", session_id: sessionId, run_id: null, ts: 1, type: "note", summary: "keep", tool: null, payload: null },
};
const deletion: RecordChange = { ...note, seq: 11, changeId: "note-delete", rowKey: "note-2", op: "delete", body: null };
const rows = [note, deletion];

function rawFrame(bytes: Buffer): ScopedFrame {
  return { bytes, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
function fixture(h: ScopedHeader = header, records: readonly RecordChange[] = rows): ScopedFrame {
  return rawFrame(Buffer.from([h, ...records].map(row => JSON.stringify(row)).join("\n") + "\n"));
}
function globalCase(): { header: ScopedHeader; records: RecordChange[] } {
  const scoped: ScopedIntent = {
    ...intent, phase: "mark-moving", role: "home",
    cursor: { sender: { storeKey: "global", machineId: hub, stream }, receiver: {
      kind: "present", store: { storeKey: "global", machineId: box, stream: receiverStream }, instance: sha("3"),
    }, after: 7 },
  };
  const h: RecordChange = { ...note, entity: "session_homes", changeId: "home-1", rowKey: sessionId, writerSession: null, writerEpoch: null,
    clock: { ...note.clock, machine: hub }, body: { session_id: sessionId, machine_id: box, epoch: 2,
      destination: hub, move_id: moveId, updated_at: 100, state: "moving" } };
  return { header: { ...header, intent: scoped, prefix: { home: { count: 1, sha256: sha("5") }, parents: [] } },
    records: [h, { ...h, seq: 11, changeId: "home-2", body: { ...h.body, epoch: 3 } }] };
}

it("accepts a scoped gap without accepting a normal batch gap", async () => {
  const dir = mkdtempSync(join(dirname(scratchDbPath("scoped-codec")), "batch-"));
  try {
    const normal: BatchHeader = { protocol: 1, schema: 15, batchId: "normal", senderMachine: box, senderStream: stream,
      storeKey, after: 7, through: 9, count: 2 };
    const file = join(dir, "gap.ndjson");
    const ordinary = rawFrame(Buffer.from([normal, ...rows].map(row => JSON.stringify(row)).join("\n") + "\n"));
    writeFileSync(file, ordinary.bytes, { mode: 0o600 });
    await expect(validateBatch({ ...ordinary, file, header: normal }, { storeKey, senderMachine: box, senderStream: stream, now: 100 })).rejects.toThrow(/sequence/);
    const frame = encodeScopedFrame(header, rows, cap);
    const parsed = validateScopedFrame(frame, intent, cap);
    expect(parsed.records.map(r => r.seq)).toEqual([8, 11]);
    frame.bytes.fill(0);
    expect(parsed.records).toEqual(rows);
    expect(Object.isFrozen(parsed.records[0].body)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("rejects the whole frame on a wrong plan or row scope", () => {
  const wrongIntents: Array<[string, Partial<ScopedIntent>]> = [
    ["phase", { phase: "push-destination" }], ["role", { role: "home" }],
    ["plan digest", { planDigest: sha("6") }], ["operation ID", { operationId: sha("6") }],
    ["session", { sessionId: "other-session" }], ["move", { moveId: `v0-${stream}` }],
    ["hub", { hubMachine: other }], ["source", { sourceMachine: other }], ["destination", { destinationMachine: other }],
    ["expected home", { expectedHome: { ...intent.expectedHome, updatedAt: 101 } }],
    ["after", { cursor: { ...intent.cursor, after: 6 } }],
    ["sender", { cursor: { ...intent.cursor, sender: { ...intent.cursor.sender, stream: receiverStream } } }],
    ["receiver", { cursor: { ...intent.cursor, receiver: { ...intent.cursor.receiver, instance: sha("6") } as ScopedIntent["cursor"]["receiver"] } }],
  ];
  for (const [label, patch] of wrongIntents) {
    expect(() => validateScopedFrame(fixture({ ...header, intent: { ...intent, ...patch } }), intent, cap), label).toThrow();
  }
  const cases: Array<[string, RecordChange]> = [
    ["another session's delete", { ...deletion, writerSession: "other-session" }],
    ["another session's put", { ...note, seq: 11, changeId: "foreign", writerSession: "other-session", body: { ...note.body, session_id: "other-session" } }],
  ];
  for (const [label, row] of cases) expect(() => validateScopedFrame(fixture(header, [note, row]), intent, cap), label).toThrow();
  const global = globalCase();
  const [first, second] = global.records;
  for (const [label, row] of [
    ["another session's home", { ...second, op: "put" as const, rowKey: "other-session", body: { ...second.body, session_id: "other-session" } }],
    ["peer-authored home", { ...second, clock: { ...second.clock, machine: box } }],
    ["memory on return", { ...deletion, entity: "global_memory", writerSession: null, writerEpoch: null }],
  ] as const) {
    expect(() => validateScopedFrame(fixture(global.header, [first, row]), global.header.intent, cap), label).toThrow();
  }
  const duplicate = header.prefix.parents[0];
  for (const parents of [[duplicate, duplicate], [{ ...duplicate, evidence: "delta" as const }]]) {
    expect(() => validateScopedFrame(fixture({ ...header, prefix: { home: null, parents } }), intent, cap)).toThrow();
  }
});

it("rejects a worktree put whose body belongs to a different session", () => {
  const foreignBody = { ...note, body: { ...note.body, session_id: "other-session" } };
  expect(foreignBody.writerSession).toBe(sessionId);
  expect(() => validateScopedFrame(fixture(header, [foreignBody, deletion]), intent, cap)).toThrow();
});

it("rejects invalid bytes before returning a validated frame", () => {
  const correct = fixture();
  const badUtf8 = Buffer.from(correct.bytes);
  badUtf8[badUtf8.indexOf("keep")] = 0xff;
  const invalid: Array<[string, ScopedFrame]> = [
    ["length", { ...correct, byteLength: correct.byteLength - 1 }],
    ["digest", { ...correct, sha256: sha("0") }], ["UTF-8", rawFrame(badUtf8)],
    ["duplicate JSON key", rawFrame(Buffer.from(correct.bytes.toString().replace('"seq":8', '"seq":8,"\\u0073eq":8')))],
    ["incomplete line", rawFrame(correct.bytes.subarray(0, -1))],
    ["duplicate change ID", fixture(header, [note, { ...deletion, changeId: note.changeId }])],
    ["unsafe integer", fixture({ ...header, cut: Number.MAX_SAFE_INTEGER + 1 })],
    ["non-increasing sequence", fixture(header, [note, { ...deletion, seq: 8 }])],
    ["seq <= after", fixture(header, [{ ...note, seq: 7 }, deletion])],
    ["seq > cut", fixture(header, [note, { ...deletion, seq: 13 }])],
    ["count", fixture({ ...header, count: 1 })],
  ];
  for (const [label, frame] of invalid) expect(() => validateScopedFrame(frame, intent, cap), label).toThrow();
  expect(validateScopedFrame(fixture({ ...header, count: 0 }, []), intent, cap).records).toEqual([]);
});

it("accepts the exact byte cap and rejects one byte more", () => {
  const empty = { ...note, body: { ...note.body, summary: "" } };
  const padded = { ...empty, body: { ...empty.body, summary: "a".repeat(cap - fixture(header, [empty, deletion]).byteLength) } };
  const frame = encodeScopedFrame(header, [padded, deletion], cap);
  expect(frame.byteLength).toBe(262144);
  expect(validateScopedFrame(frame, intent, cap).records).toEqual([padded, deletion]);
  const excess = { ...padded, body: { ...padded.body, summary: padded.body.summary + "a" } };
  const oversized = fixture(header, [excess, deletion]);
  expect(oversized.byteLength).toBe(262145);
  expect(() => validateScopedFrame(oversized, intent, cap * 2)).toThrow();
  expect(() => encodeScopedFrame(header, [excess, deletion], cap * 2)).toThrow();
  for (const limit of [cap - 1, 0, -1, 1.5, Infinity]) expect(() => validateScopedFrame(frame, intent, limit)).toThrow();
});
