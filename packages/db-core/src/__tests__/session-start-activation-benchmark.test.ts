import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createReplica, type ReplicaFixture } from "../testutil";
import { writeSessionStart, type SessionStart } from "../roam/session-start";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const total = 350_000, chunk = 10_000;
let source: ReplicaFixture, global: ReplicaFixture, beforeSeq = 0;
let result: SessionStart | undefined, elapsedMs = 0, resumes = 0;
const durations: number[] = [];

beforeAll(() => {
  source = createReplica("worktree", A); global = createReplica("global", A);
  source.db.raw.pragma("journal_mode=WAL"); source.db.raw.pragma("synchronous=NORMAL");
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('bench',1,?)").run(A);
  source.db.exec("UPDATE roam_meta SET capture_enabled=1");
  source.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('bench',1,'active')").run();
  source.db.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('run','bench','worker','done',?)").run(A);
});
afterAll(() => { source?.close(); global?.close(); });

it.each(Array.from({ length: total / chunk }, (_, i) => i))("prepares event page %i", page => {
  const insert = source.db.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES (?,'run','bench',?,'log',?)");
  const payload = JSON.stringify({ message: "A synthetic portable worker event for a session start benchmark.", count: 42 });
  source.db.raw.transaction(() => {
    for (let i = page * chunk; i < (page + 1) * chunk; i++) insert.run(`event-${i}`, i, payload);
  }).immediate();
});

it("records the old stream and instruments transaction calls", () => {
  const db = source.db;
  expect(db.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key='bench'").get()).toBeUndefined();
  expect(db.prepare("SELECT count(*) FROM run_events WHERE session_id='bench'").pluck().get()).toBe(total);
  db.raw.pragma("wal_checkpoint(TRUNCATE)");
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
    wrap.immediate = timed(tx.immediate); wrap.deferred = timed(tx.deferred); wrap.exclusive = timed(tx.exclusive);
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

it("prints elapsed time and measured transaction durations", () => {
  const count = source.db.prepare("SELECT count(*) FROM roam_changes WHERE seq>? AND entity='run_events' AND writer_session='bench'").pluck().get(beforeSeq);
  expect(count).toBe(total);
  expect(result?.rows).toBeGreaterThan(beforeSeq);
  durations.sort((a, b) => a - b);
  console.log("ACTIVATION_START_BENCHMARK", JSON.stringify({ events: count, seconds: elapsedMs / 1000,
    secondsPer100k: elapsedMs / (total / 100000) / 1000, longestTransactionMs: durations.at(-1),
    medianTransactionMs: durations[Math.floor(durations.length / 2)], p95TransactionMs: durations[Math.floor(durations.length * .95)],
    transactions: durations.length, resumes }));
});
