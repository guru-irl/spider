import { afterEach, expect, it } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { admitSession, admittedSessions, assertPeerFiltersSessions, notePairCursor, recordJoinedPair, startReusable } from "../unplanned-join";
import { DEFAULT_LIMITS, disabledIntercom, type Peer, type RoamConfig, type Transport } from "../contracts";

const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const stream = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", nextStream = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const key = "worktree:fixture-repo:fixture-workspace" as const;
const peer: Peer = { machineId: box, alias: "box.fixture.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/global" };
const config: RoamConfig = { enabled: true, role: "hub", machineId: hub, hubMachineId: hub, peers: [peer], discoveryRoots: [],
  coreUnit: "fixture", syncMs: 10000, limits: { ...DEFAULT_LIMITS }, intercom: disabledIntercom() };
const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
function global() { const f = createReplica("global", hub); fixtures.push(f); return f.db; }

it("keeps admissions on a repeat join, preserves old pairs, and resets a replaced stream", () => {
  const db = global();
  const receiver = { stream: nextStream, instance: "a".repeat(64) };
  recordJoinedPair(db, box, key, stream, 2, receiver);
  expect(admittedSessions(db, box, key, stream)).toEqual({});
  admitSession(db, box, key, stream, "root", { rows: 4, ledger: 5 });
  recordJoinedPair(db, box, key, stream, 2, receiver);
  expect(admittedSessions(db, box, key, stream)).toEqual({ root: { rows: 4, ledger: 5 } });
  admitSession(db, box, key, stream, "root", { rows: 8, ledger: 8 });
  expect(admittedSessions(db, box, key, stream)).toEqual({ root: { rows: 4, ledger: 5 } });
  recordJoinedPair(db, box, key, stream, 2, { ...receiver, instance: "b".repeat(64) });
  expect(admittedSessions(db, box, key, stream)).toEqual({});
  recordJoinedPair(db, box, key, nextStream, 0);
  expect(admittedSessions(db, box, key, nextStream)).toEqual({});
  const name = JSON.stringify([box, key]);
  writeLocal(db, "unplanned-pair", name, { stream });
  recordJoinedPair(db, box, key, stream, 0);
  expect(admittedSessions(db, box, key, stream)).toBeNull();
  expect(startReusable({ globalDb: db, machine: box, key, stream })({ rows: 4, ledger: 5 })).toBe(false);
});

it("refuses reuse or admission when a cursor or saved push batch consumed the start", () => {
  const db = global(), start = { rows: 5, ledger: 8 };
  recordJoinedPair(db, box, key, stream, 4);
  const reusable = startReusable({ globalDb: db, machine: box, key, stream });
  expect(reusable(start)).toBe(true);
  notePairCursor(db, box, key, stream, 5);
  expect(reusable(start)).toBe(true);
  const pending = { id: "pending", key, after: 5, targetBytes: 1024, exported: null,
    batch: { header: { senderStream: stream, through: 6 } } };
  writeLocal(db, "sync-peer", box, { failures: 0, pulled: true, targetBytes: 1024, pending: { [`push:${key}`]: pending } });
  expect(reusable(start)).toBe(false);
  expect(admitSession(db, box, key, stream, "root", start)).toBe("consumed");
  pending.after = 6;
  pending.batch.header.through = 5;
  writeLocal(db, "sync-peer", box, { failures: 0, pulled: true, targetBytes: 1024, pending: { [`push:${key}`]: pending } });
  expect(reusable(start)).toBe(false);
  pending.batch = null as never;
  writeLocal(db, "sync-peer", box, { failures: 0, pulled: true, targetBytes: 1024, pending: { [`push:${key}`]: pending } });
  expect(reusable(start)).toBe(false);
  writeLocal(db, "sync-peer", box, { failures: 0, pulled: true, targetBytes: 1024, pending: {} });
  notePairCursor(db, box, key, stream, 6);
  expect(reusable(start)).toBe(false);
  expect(admitSession(db, box, key, stream, "root", start)).toBe("consumed");
  expect(admittedSessions(db, box, key, stream)).toEqual({});
});

it("refuses an older peer with a plain update message before a join", async () => {
  let operations = 0;
  const transport = { async resolve(p: Peer) { return p; }, async exec(_p: Peer, argv: readonly string[], options: { stdin?: Buffer }) {
    operations++;
    expect(argv).toEqual(["roam", "agent", "--v0"]);
    expect(JSON.parse(options.stdin!.toString())).toEqual({ version: 1, kind: "hello" });
    return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, machineId: box, spider: true, pi: true } }));
  } } as Transport;
  await expect(assertPeerFiltersSessions(peer, transport, config)).rejects.toMatchObject({ message: "box.fixture.invalid has to be updated first" });
  expect(operations).toBe(1);
});
