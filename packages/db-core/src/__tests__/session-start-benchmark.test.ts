import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createReplica, type ReplicaFixture } from "../testutil";
import { seedSession } from "../roam/seed";
import { writeSessionStart, type SessionStart } from "../roam/session-start";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const total = Number(process.env.SESSION_START_BENCH_EVENTS ?? 350_000), chunk = 10_000;
let source: ReplicaFixture, global: ReplicaFixture, beforeBytes = 0, beforeSeq = 0;
let result: SessionStart | undefined, elapsedMs = 0, resumes = 0;
const durations: number[] = [];

beforeAll(() => {
  source = createReplica("worktree", A);
  global = createReplica("global", A);
  const { db, storeKey } = source;
  db.raw.pragma("journal_mode=WAL");
  db.raw.pragma("synchronous=NORMAL");
  db.prepare("INSERT INTO sessions(id,started_at) VALUES ('bench',1)").run();
  expect(seedSession(db, "bench", 1, storeKey, 65536).complete).toBe(true);
  db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('run','bench','worker','done',?)").run(A);
});

afterAll(() => { source?.close(); global?.close(); });

it.each(Array.from({ length: total / chunk }, (_, i) => i))("prepares event page %i", page => {
  const insert = source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,'run','bench',?,'log',?)");
  const payload = JSON.stringify({ message: "A synthetic portable worker event for a session start benchmark.", count: 42 });
  source.db.raw.transaction(() => {
    for (let i = page * chunk; i < (page + 1) * chunk; i++) insert.run(`event-${i}`, i, payload);
  }).immediate();
});

it("records the initial size and instruments transaction calls", () => {
  const { db } = source;
  db.raw.pragma("wal_checkpoint(TRUNCATE)");
  beforeBytes = statSync(db.raw.name).size;
  beforeSeq = db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const raw = db.raw as unknown as { transaction: (fn: (...args: never[]) => unknown) => any };
  const native = raw.transaction.bind(raw);
  raw.transaction = fn => {
    const tx = native(fn);
    const timed = (call: (...args: never[]) => unknown) => (...args: never[]) => {
      const at = performance.now();
      try { return call(...args); } finally { durations.push(performance.now() - at); }
    };
    const wrap = timed(tx) as typeof tx;
    wrap.immediate = timed(tx.immediate);
    wrap.deferred = timed(tx.deferred);
    wrap.exclusive = timed(tx.exclusive);
    return wrap;
  };
});

it.each(Array.from({ length: 24 }, (_, i) => i))("writes bounded start segment %i", async () => {
  if (result) return;
  const started = performance.now();
  try {
    result = await writeSessionStart(source.db, { key: source.storeKey, root: "bench", epoch: 1,
      machine: B, globalDb: global.db, reusable: () => true,
      pause: async () => { if (performance.now() - started > 8_000) throw new Error("segment complete"); } });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "segment complete") throw error;
    resumes++;
  } finally { elapsedMs += performance.now() - started; }
});

it("prints elapsed time, transaction time, disk growth, and completion", () => {
  const { db } = source;
  const count = db.prepare("SELECT count(*) FROM roam_changes WHERE seq>? AND entity='run_events' AND writer_session='bench'").pluck().get(beforeSeq);
  expect(count).toBe(total);
  expect(result?.rows).toBe(beforeSeq);
  const walBytes = statSync(db.raw.name + "-wal").size;
  db.raw.pragma("wal_checkpoint(TRUNCATE)");
  const afterBytes = statSync(db.raw.name).size;
  durations.sort((a, b) => a - b);
  console.log("SESSION_START_BENCHMARK", JSON.stringify({ events: count, seconds: elapsedMs / 1000,
    secondsPer100k: elapsedMs / (total / 100000) / 1000, longestTransactionMs: durations.at(-1),
    medianTransactionMs: durations[Math.floor(durations.length / 2)], p95TransactionMs: durations[Math.floor(durations.length * .95)],
    transactions: durations.length, resumes, beforeBytes, afterBytes, addedBytes: afterBytes - beforeBytes, walBytes,
    synchronous: db.raw.pragma("synchronous", { simple: true }) }));
});
