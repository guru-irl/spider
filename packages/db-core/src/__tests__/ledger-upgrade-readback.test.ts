import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Db } from "../db";
import { acknowledgeStore, describeSeed, verifySeedHistory } from "../roam/upgrade-readback";
import { applyBatch, applyBulkBatch } from "../roam/apply";
import { LEDGER_ENTITIES } from "../roam/ledger-descriptors";
import type { Change, LedgerChange } from "../roam/types";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import type { Completion, HomeCut, Sha, StoreAck } from "../roam/upgrade-contracts";
import { A, B, SA, artifact, batch, clock, effects, replica, session } from "./roam-apply-fixture";

// State persistence belongs to another lane. The SQL-backed port keeps
// transactions and replay real while readback itself remains unmocked.
vi.mock("../roam/upgrade-state", async importOriginal => {
  const actual = await importOriginal<typeof import("../roam/upgrade-state")>();
  const get = (db: Db, key: unknown[]) => {
    const value = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(JSON.stringify(key)) as string | undefined;
    return value === undefined ? undefined : JSON.parse(value);
  };
  return { ...actual,
    readBinding: (db: Db) => get(db, ["binding"]),
    readUpgrade: (db: Db) => get(db, ["store"]) ?? { kind: "fresh" },
    readRoot: (db: Db, key: string, root: string) => get(db, ["root", key, root]),
    readAck: (db: Db, key: string, machine: string) => get(db, ["ack", key, machine]),
    saveAck: (db: Db, ack: StoreAck) => {
      if (!db.raw.inTransaction) throw new Error("Ack must be saved in a transaction");
      db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET proof=excluded.proof")
        .run(JSON.stringify(["ack", ack.receiver.store.storeKey, ack.receiver.store.machineId]), canonical(ack));
    },
  };
});

const input = "a".repeat(64) as Sha;
const emptyDigest = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

function fixture() {
  const root = replica("worktree", A);
  root.db.exec("UPDATE roam_meta SET capture_enabled=1; INSERT INTO roam_sessions VALUES ('root',1,'active',NULL,NULL)");
  const identity = readScopedStoreIdentity(root.db);
  const home = { machine: A, key: root.storeKey, instance: identity.instance, stream: identity.store.stream, through: 0, digest: input };
  const base = { project: root.storeKey, root: "root", input, home, epoch: 1, history: { count: 1, sha256: input } };
  return { ...root, base };
}

function addWork(root: ReturnType<typeof fixture>) {
  const db = root.db;
  db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'root',1,2)").run(root.storeKey);
  db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
    revision,owner_revision,created_at,updated_at) VALUES ('w1',?,'root',1,'Ship','Ship','Done','next','Test',1,1,
    '2026-12-01T12:00:00.000Z','2026-12-01T12:00:00.000Z')`).run(root.storeKey);
  return seedChanges(db);
}

function seedChanges(db: Db) {
  return db.prepare(`SELECT seq,change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,coalesce(wire_json,body_json) AS body FROM roam_changes ORDER BY seq`).all() as Array<{
      seq: number; change_id: string; entity: string; row_key: string; op: string; hlc_ms: number; hlc_count: number;
      origin_machine: string; origin_stream: string; writer_session: string; writer_epoch: number; schema_version: number; body: string;
    }>;
}

function addTwoItems(root: ReturnType<typeof fixture>) {
  const db = root.db;
  db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'root',2,3)").run(root.storeKey);
  for (const [id, number, goal] of [["w1", 1, "Ship"], ["w2", 2, "Test"]] as const) {
    const time = "2026-12-01T12:00:00.000Z";
    db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
      revision,owner_revision,created_at,updated_at) VALUES (?,?,'root',?,?,?,'Done','next','Check',1,?,?,?)`)
      .run(id, root.storeKey, number, goal, goal, number, time, time);
    const operation = `op${number}`;
    const command = JSON.stringify({ command: { op: "add", operationId: operation, goal, doneWhen: "Done", next: "Check" } });
    db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,step_id,revision,owner_revision,actor,source_event_id,
      late,time,phase,decision,reason,evidence,result,step_facts,change_json)
      VALUES (?,?,'root',?,NULL,1,?,'root',?,0,?,'add',?,'','[]','next','',?)`)
      .run(`e${number}`, root.storeKey, id, number, `parent:${operation}`, time, goal, command);
    db.prepare(`INSERT INTO ledger_operations(project,session_id,operation_id,digest,receipt_json,review_json)
      VALUES (?,'root',?,?,?,NULL)`).run(root.storeKey, operation, input,
      JSON.stringify({ id, displayNumber: number, revision: 1, ownerRevision: number }));
  }
  return seedChanges(db);
}

function receiver() {
  const root = replica("worktree", B);
  root.db.prepare("DELETE FROM main.roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["store"]));
  return root;
}

function pin(root: ReturnType<typeof receiver>, result: Completion, binding = true) {
  const identity = readScopedStoreIdentity(root.db);
  const put = root.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)");
  put.run(JSON.stringify(["store"]), canonical({ version: 1, kind: "upgrade", scope: "worktree", instance: identity.instance,
    machine: B, key: root.storeKey, stream: identity.store.stream, release: input, manifest: input,
    backup: input, inventory: input, roots: input, cut: result.home, dispositions: [] }));
  if (binding) put.run(JSON.stringify(["binding"]), canonical({ generation: input, hub: A, hubCut: result.home }));
  const { project, root: id, input: source, home, epoch, history } = result;
  put.run(JSON.stringify(["root", project, id]), canonical({ kind: "waiting", origin: { project, root: id, input: source, home, epoch, history }, expected: result }));
  return identity;
}

function completion(home: ReturnType<typeof fixture>, changes: ReturnType<typeof addWork>) {
  const count = (home.db.prepare("SELECT count(*) AS count FROM ledger_work WHERE project=? AND session_id='root'")
    .get(home.storeKey) as { count: number }).count;
  const rows = Array.from({ length: count }, (_, i) => ({ instance: home.base.home.instance, id: i + 1, session: "root",
    uuid: `todo${i}`, digest: input, seq: i + 1, text: `item${i}`, created: 1, updated: null }));
  return describeSeed(home.db, { ...home.base, kind: "home", rows },
    { after: 0, through: changes.at(-1)?.seq ?? 0, ids: changes.map(row => row.change_id) });
}

async function install(destination: ReturnType<typeof receiver>, home: ReturnType<typeof fixture>, changes: ReturnType<typeof addWork>) {
  const records = changes.map(row => ({ changeId: row.change_id, entity: row.entity, rowKey: row.row_key, op: row.op,
    clock: { ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream },
    writerSession: row.writer_session, writerEpoch: row.writer_epoch, schema: row.schema_version, body: JSON.parse(row.body) })) as Change[];
  const now = Date.now() + 1000;
  const inputBatch = await batch(destination, records, { sender: A, stream: home.base.home.stream, now });
  applyBatch(destination.db, inputBatch, { hubMachine: A, now, effects: effects().effects,
    sessionHome: () => ({ sessionId: "root", machineId: A, epoch: 1, moveId: null, updatedAt: 1 }) });
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

it("describes an empty seed at the original cut without creating an owner", () => {
  const root = fixture();
  const cut = { ...root.base, kind: "home", rows: [] } as const;
  const result = describeSeed(root.db, cut, { after: 0, through: 0, ids: [] });
  expect(result).toMatchObject({ ...root.base, count: 0, after: 0, through: 0, ids: [], envelopes: [], rows: emptyDigest });
  expect(result.result).toMatch(/^[a-f0-9]{64}$/);
  expect(root.db.prepare("SELECT * FROM ledger_owners").all()).toEqual([]);
});

it("describes exact ordered seed envelopes and their portable rows", () => {
  const root = fixture();
  const changes = addWork(root);
  expect(changes.map(row => row.entity)).toEqual(["ledger_owners", "ledger_work"]);
  const selected = { instance: root.base.home.instance, id: 1, session: "root", uuid: "todo", digest: input,
    seq: 1, text: "Ship", created: 1, updated: null };
  const cut: Extract<HomeCut, { kind: "home" }> = { ...root.base, kind: "home", rows: [selected] };
  const ids = changes.map(row => row.change_id);
  const result = describeSeed(root.db, cut, { after: 0, through: changes.at(-1)!.seq, ids });
  const digests = changes.map(row => createHash("sha256").update(canonical({
    changeId: row.change_id, entity: row.entity, rowKey: row.row_key, op: row.op,
    clock: { ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream },
    writerSession: row.writer_session, writerEpoch: row.writer_epoch, schema: row.schema_version, body: JSON.parse(row.body),
  })).digest("hex"));
  expect(result).toMatchObject({ ...root.base, count: 1, ids, envelopes: digests });
  expect(result.rows).toMatch(/^[a-f0-9]{64}$/);
  expect(result.rows).not.toBe(emptyDigest);
  expect(result.result).toMatch(/^[a-f0-9]{64}$/);
});


it("counts one converted item for two exact source aliases", () => {
  const root = fixture();
  const changes = addWork(root);
  const row = { instance: root.base.home.instance, id: 1, session: "root", uuid: "todo", digest: input,
    seq: 1, text: "Ship", created: 1, updated: null };
  const cut = { ...root.base, kind: "home" as const, rows: [row, { ...row, instance: "b".repeat(64), id: 7 }] };
  const range = { after: 0, through: changes.at(-1)!.seq, ids: changes.map(change => change.change_id) };
  expect(describeSeed(root.db, cut, range).count).toBe(1);
  expect(() => describeSeed(root.db, { ...cut, rows: [row, { ...row, uuid: "other" }] }, range)).toThrow(/rows/i);
});

it("binds a box receipt to its installed hub cut, not the original home cut", () => {
  const result = completion(fixture(), []);
  const destination = receiver();
  const identity = pin(destination, result);
  const hubMachine = "33333333-3333-4333-8333-333333333333";
  const hubCut = { ...result.home, machine: hubMachine, digest: "c".repeat(64) };
  const bind = destination.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?");
  bind.run(canonical({ generation: input, hub: hubCut.machine }), JSON.stringify(["binding"]));
  expect(() => acknowledgeStore(destination.db, [result], identity)).toThrow(/hub cut/i);
  bind.run(canonical({ generation: input, hub: hubCut.machine, hubCut }), JSON.stringify(["binding"]));
  expect(acknowledgeStore(destination.db, [result], identity).cuts).toEqual([hubCut]);
});

it("saves and replays a verified zero without a roaming batch", () => {
  const home = fixture();
  const result = completion(home, []);
  const destination = receiver();
  const identity = pin(destination, result);
  const ack = acknowledgeStore(destination.db, [result], identity);
  expect(ack).toEqual({ receiver: identity, manifest: input, generation: input, cuts: [result.home],
    entries: [{ root: "root", result: result.result, kind: "verified", rows: emptyDigest }] });
  expect(acknowledgeStore(destination.db, [result], identity)).toEqual(ack);
  const saved = destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck()
    .get(JSON.stringify(["ack", destination.storeKey, B])) as string;
  expect(JSON.parse(saved)).toEqual(ack);
  expect(destination.db.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
});

it("verifies the exact installed seed without comparing receiver sequences", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  destination.db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('roam_changes',100)").run();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  const ack = acknowledgeStore(destination.db, [result], identity);
  expect(ack.entries).toEqual([{ root: "root", result: result.result, kind: "verified", rows: result.rows }]);
  expect(destination.db.prepare("SELECT min(seq) AS first FROM roam_changes").get()).toEqual({ first: 101 });
  expect(acknowledgeStore(destination.db, [result], identity)).toEqual(ack);
});

it("reads back only Ledger winners for the acknowledged root", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  const { db } = destination;
  const original = acknowledgeStore(db, [result], identity);

  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<128)
    INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
      writer_session,writer_epoch,schema_version,body_json)
    SELECT 'run-'||i,'run_events','run-'||i,'put',0,0,origin_machine,origin_stream,'root',1,15,'{}'
    FROM n CROSS JOIN roam_changes WHERE entity='ledger_work';
    INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
      writer_session,writer_epoch,schema_version,body_json)
    SELECT 'foreign','ledger_work','foreign','put',0,0,origin_machine,origin_stream,'other-root',1,15,'{}'
    FROM roam_changes WHERE row_key='w1';
    INSERT INTO roam_versions
    SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,0
    FROM roam_changes WHERE entity='run_events' OR writer_session='other-root';`);

  const prepare = db.prepare.bind(db);
  const winnerRows: unknown[][] = [];
  const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
    const statement = prepare(sql);
    if (/SELECT v\.entity,v\.row_key,v\.deleted FROM roam_versions/.test(sql)) {
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        const rows = all(...params);
        winnerRows.push(rows);
        return rows;
      });
    }
    return statement;
  });
  try {
    expect(acknowledgeStore(db, [result], identity)).toEqual(original);
    expect(winnerRows.map(rows => rows.length)).toEqual([changes.length]);
  } finally {
    spy.mockRestore();
  }
});

it("reports invalid winners in version row order", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  destination.db.exec(`INSERT INTO roam_versions
    SELECT entity,'extra-work',change_id,hlc_ms,hlc_count,origin_machine,origin_stream,0
    FROM roam_versions WHERE entity='ledger_work';
    INSERT INTO roam_versions
    SELECT entity,'extra-owner',change_id,hlc_ms,hlc_count,origin_machine,origin_stream,2
    FROM roam_versions WHERE entity='ledger_owners';`);
  expect(acknowledgeStore(destination.db, [result], identity).entries).toEqual([
    { root: "root", result: result.result, kind: "held", reason: "Unproved Ledger winning envelope" },
  ]);
});

it.each(LEDGER_ENTITIES)("holds a %s winner that points at another kind of change", async entity => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  destination.db.exec(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
      writer_session,writer_epoch,schema_version,body_json)
    SELECT 'other','run_events','extra','put',0,0,origin_machine,origin_stream,'root',1,15,'{}'
    FROM roam_changes WHERE entity='ledger_work'`);
  destination.db.prepare(`INSERT INTO roam_versions
    SELECT ?,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,0 FROM roam_changes WHERE change_id='other'`).run(entity);
  expect(acknowledgeStore(destination.db, [result], identity).entries).toEqual([
    { root: "root", result: result.result, kind: "held", reason: "Unproved Ledger winning envelope" },
  ]);
});

it("holds an installed row that differs from its original winning envelope", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  destination.db.exec("UPDATE roam_meta SET importing=1; UPDATE ledger_work SET goal='Changed',normalized_goal='Changed' WHERE id='w1'; UPDATE roam_meta SET importing=0");
  const ack = acknowledgeStore(destination.db, [result], identity);
  expect(ack.entries[0]).toMatchObject({ root: "root", result: result.result, kind: "held" });
});

it("does not acknowledge when the generation binding is missing", () => {
  const home = fixture();
  const result = completion(home, []);
  const destination = receiver();
  const identity = pin(destination, result, false);
  expect(() => acknowledgeStore(destination.db, [result], identity)).toThrow();
  expect(destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get(JSON.stringify(["ack", destination.storeKey, B]))).toBeUndefined();
});

it("returns no acknowledgement when the durable save fails", () => {
  const home = fixture();
  const result = completion(home, []);
  const destination = receiver();
  const identity = pin(destination, result);
  destination.db.exec(`CREATE TEMP TRIGGER fail_ack BEFORE INSERT ON main.roam_ledger_upgrade
    WHEN NEW.k LIKE '["ack",%' BEGIN SELECT RAISE(ABORT, 'save failed'); END`);
  expect(() => acknowledgeStore(destination.db, [result], identity)).toThrow(/save failed/);
  expect(destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get(JSON.stringify(["ack", destination.storeKey, B]))).toBeUndefined();
});


it("refuses an owner-only seed when the conversion result is zero", () => {
  const home = fixture();
  home.db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'root',1,1)").run(home.storeKey);
  const changes = seedChanges(home.db);
  expect(() => describeSeed(home.db, { ...home.base, kind: "home", rows: [] },
    { after: 0, through: changes[0].seq, ids: [changes[0].change_id] })).toThrow();
});

function alterRow(db: Db, table: string, sql: string) {
  const triggers = db.prepare(`SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?
    AND upper(sql) LIKE '%BEFORE UPDATE%'`).all(table) as Array<{ name: string; sql: string }>;
  db.exec("UPDATE roam_meta SET importing=1");
  for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
  db.exec(sql);
  for (const trigger of triggers) db.exec(trigger.sql);
  db.exec("UPDATE roam_meta SET importing=0");
}

it.each([
  ["swapped display numbers", (db: Db) => alterRow(db, "ledger_work", `UPDATE ledger_work SET display_number=3 WHERE id='w1';
    UPDATE ledger_work SET display_number=1 WHERE id='w2'; UPDATE ledger_work SET display_number=2 WHERE id='w1'`)],
  ["changed event", (db: Db) => alterRow(db, "ledger_events", "UPDATE ledger_events SET decision='Other' WHERE id='e1'")],
  ["changed receipt", (db: Db) => alterRow(db, "ledger_operations", `UPDATE ledger_operations
    SET receipt_json='{"id":"w2","displayNumber":2,"revision":1,"ownerRevision":1}' WHERE operation_id='op1'`)],
  ["changed version", (db: Db) => db.exec("UPDATE roam_versions SET hlc_count=hlc_count+1 WHERE entity='ledger_work' AND row_key='w1'")],
  ["missing event", (db: Db) => db.exec("UPDATE roam_meta SET importing=1; DELETE FROM ledger_events WHERE id='e1'; UPDATE roam_meta SET importing=0")],
  ["extra dependent", (db: Db) => db.exec(`UPDATE roam_meta SET importing=1;
    INSERT INTO ledger_steps(id,work_id,position,required_result,disposition) VALUES ('extra','w1',0,'Check','pending');
    UPDATE roam_meta SET importing=0`)],
] as const)("holds %s rather than a verified receipt", async (_label, damage) => {
  const home = fixture();
  const changes = addTwoItems(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  damage(destination.db);
  const ack = acknowledgeStore(destination.db, [result], identity);
  expect(ack.entries).toEqual([expect.objectContaining({ root: "root", result: result.result, kind: "held" })]);
});

it("holds extra work where an explicit zero was expected", () => {
  const home = fixture();
  const result = completion(home, []);
  const destination = receiver();
  const identity = pin(destination, result);
  destination.db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'root',1,2)").run(destination.storeKey);
  destination.db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
    revision,owner_revision,created_at,updated_at) VALUES ('extra',?,'root',1,'Ship','Ship','Done','next','Check',1,1,
    '2026-12-01T12:00:00.000Z','2026-12-01T12:00:00.000Z')`).run(destination.storeKey);
  expect(acknowledgeStore(destination.db, [result], identity).entries).toEqual([
    expect.objectContaining({ root: "root", result: result.result, kind: "held" }),
  ]);
});


it("retains the saved ack and records a durable conflict when a verified row changes", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  const original = acknowledgeStore(destination.db, [result], identity);
  expect(original.entries[0].kind).toBe("verified");
  const ackKey = JSON.stringify(["ack", destination.storeKey, B]);
  const conflictKey = JSON.stringify(["conflict", destination.storeKey, B, "root"]);
  const read = destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck();
  const ackBytes = read.get(ackKey);
  alterRow(destination.db, "ledger_work", "UPDATE ledger_work SET goal='Other',normalized_goal='Other' WHERE id='w1'");
  const held = acknowledgeStore(destination.db, [result], identity);
  expect(held.entries).toEqual([expect.objectContaining({ root: "root", kind: "held" })]);
  expect(read.get(ackKey)).toBe(ackBytes);
  const conflict = JSON.parse(read.get(conflictKey) as string);
  expect(conflict).toMatchObject({ root: "root", result: result.result, rows: result.rows });
  expect(conflict.reason).toEqual(expect.any(String));
  expect(conflict.observed).toMatch(/^[a-f0-9]{64}$/);

  // Restoring the row cannot silently clear the durable conflict.
  alterRow(destination.db, "ledger_work", "UPDATE ledger_work SET goal='Ship',normalized_goal='Ship' WHERE id='w1'");
  expect(acknowledgeStore(destination.db, [result], identity).entries[0].kind).toBe("held");
  expect(() => verifySeedHistory(destination.db, result)).toThrow(/conflict/i);
});

it("does not return a held replay when conflict evidence cannot be saved", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  acknowledgeStore(destination.db, [result], identity);
  const ackKey = JSON.stringify(["ack", destination.storeKey, B]);
  const read = destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck();
  const ackBytes = read.get(ackKey);
  alterRow(destination.db, "ledger_work", "UPDATE ledger_work SET goal='Other',normalized_goal='Other' WHERE id='w1'");
  destination.db.exec(`CREATE TEMP TRIGGER fail_conflict BEFORE INSERT ON main.roam_ledger_upgrade
    WHEN NEW.k LIKE '["conflict",%' BEGIN SELECT RAISE(ABORT, 'conflict failed'); END`);
  expect(() => acknowledgeStore(destination.db, [result], identity)).toThrow(/conflict failed/);
  expect(read.get(ackKey)).toBe(ackBytes);
  expect(read.get(JSON.stringify(["conflict", destination.storeKey, B, "root"]))).toBeUndefined();
});


it.each(["intact", "seed", "winner"])("checks the original snapshot and current edit on first delivery: %s", async damage => {
  const home = fixture();
  const { result: _, ...body } = completion(home, addWork(home));
  if (damage === "seed") body.rows = "b".repeat(64) as Sha;
  const result = { ...body, result: createHash("sha256").update(canonical(body)).digest("hex") as Sha };
  home.db.exec(`UPDATE ledger_owners SET revision=2 WHERE session_id='root';
    UPDATE ledger_work SET next='Edited',revision=2,owner_revision=2 WHERE id='w1'`);
  const destination = receiver();
  await install(destination, home, seedChanges(home.db));
  const identity = pin(destination, result);
  if (damage === "winner") alterRow(destination.db, "ledger_work", "UPDATE ledger_work SET next='Wrong' WHERE id='w1'");
  const ack = acknowledgeStore(destination.db, [result], identity);
  expect(ack.entries[0].kind).toBe(damage === "intact" ? "verified" : "held");
});

it("retains the original seed proof after an authorized later edit", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  const originalAck = acknowledgeStore(destination.db, [result], identity);
  expect(originalAck.entries[0].kind).toBe("verified");
  const first = changes[0];
  const later: LedgerChange = { changeId: "later", entity: "ledger_owners", rowKey: first.row_key, op: "put",
    clock: { ms: Math.max(...changes.map(change => change.hlc_ms)) + 1, count: 0, machine: A, stream: home.base.home.stream },
    writerSession: "root", writerEpoch: 1, schema: 15,
    body: { ...JSON.parse(first.body), revision: 2, next_number: 3 } };
  const now = Date.now() + 1000;
  const edit = await batch(destination, [later], { sender: A, stream: home.base.home.stream, after: result.through, id: "later-batch", now });
  applyBatch(destination.db, edit, { hubMachine: A, now, effects: effects().effects,
    sessionHome: () => ({ sessionId: "root", machineId: A, epoch: 1, moveId: null, updatedAt: 1 }) });
  expect(destination.db.prepare("SELECT revision FROM ledger_owners").get()).toEqual({ revision: 2 });
  expect(() => verifySeedHistory(destination.db, result)).not.toThrow();
  expect(acknowledgeStore(destination.db, [result], identity)).toEqual(originalAck);
  destination.db.prepare("DELETE FROM roam_changes WHERE change_id=?").run(first.change_id);
  expect(() => verifySeedHistory(destination.db, result)).toThrow(/seed/i);
});

it("keeps the original zero history after later authorized work is added", async () => {
  const home = fixture();
  const result = completion(home, []);
  const destination = receiver();
  const identity = pin(destination, result);
  const originalAck = acknowledgeStore(destination.db, [result], identity);
  expect(originalAck.entries[0].kind).toBe("verified");
  const changes = addWork(home);
  await install(destination, home, changes);
  expect(destination.db.prepare("SELECT id FROM ledger_work").all()).toEqual([{ id: "w1" }]);
  expect(() => verifySeedHistory(destination.db, result)).not.toThrow();
  expect(acknowledgeStore(destination.db, [result], identity)).toEqual(originalAck);
});

it("rejects a tampered pinned nonempty seed range", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  pin(destination, result);
  const forged = { ...result, after: 1 };
  const key = JSON.stringify(["root", destination.storeKey, "root"]);
  const text = destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string;
  const proof = JSON.parse(text);
  proof.expected = forged;
  destination.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical(proof), key);
  expect(() => verifySeedHistory(destination.db, forged)).toThrow(/seed/i);
});


it("holds an installed seed when the pinned authority conflicts with its result", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  const identity = pin(destination, result);
  const key = JSON.stringify(["root", destination.storeKey, "root"]);
  const text = destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string;
  const proof = JSON.parse(text);
  proof.origin.epoch = 2;
  destination.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical(proof), key);
  expect(acknowledgeStore(destination.db, [result], identity).entries).toEqual([
    expect.objectContaining({ root: "root", kind: "held" }),
  ]);
  expect(() => verifySeedHistory(destination.db, result)).toThrow(/seed/i);
});


it("describes a second root after an earlier root seeded the same stream", () => {
  const home = fixture();
  home.db.exec("INSERT INTO roam_sessions VALUES ('other',1,'active',NULL,NULL)");
  home.db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'other',1,1)").run(home.storeKey);
  const changes = addWork(home);
  const first = changes.find(row => row.writer_session === "other")!;
  const own = changes.filter(row => row.writer_session === "root");
  const selected = { instance: home.base.home.instance, id: 1, session: "root", uuid: "todo", digest: input,
    seq: 1, text: "Ship", created: 1, updated: null };
  const cut = { ...home.base, kind: "home", rows: [selected] } as const;
  const result = describeSeed(home.db, cut, { after: first.seq, through: own.at(-1)!.seq, ids: own.map(row => row.change_id) });
  expect(result).toMatchObject({ after: first.seq, count: 1, ids: own.map(row => row.change_id) });
  home.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(JSON.stringify(["root", home.storeKey, "root"]), canonical({ kind: "home", value: result, mapping: [] }));
  expect(() => verifySeedHistory(home.db, result)).not.toThrow();
});


it("refuses an interleaved seed range that omits another stream slot", () => {
  const home = fixture();
  home.db.exec("INSERT INTO roam_sessions VALUES ('other',1,'active',NULL,NULL)");
  home.db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'root',1,2)").run(home.storeKey);
  home.db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'other',1,1)").run(home.storeKey);
  home.db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
    revision,owner_revision,created_at,updated_at) VALUES ('w1',?,'root',1,'Ship','Ship','Done','next','Check',1,1,
    '2026-12-01T12:00:00.000Z','2026-12-01T12:00:00.000Z')`).run(home.storeKey);
  const all = seedChanges(home.db);
  const own = all.filter(row => row.writer_session === "root");
  const selected = { instance: home.base.home.instance, id: 1, session: "root", uuid: "todo", digest: input,
    seq: 1, text: "Ship", created: 1, updated: null };
  expect(() => describeSeed(home.db, { ...home.base, kind: "home", rows: [selected] },
    { after: 0, through: all.at(-1)!.seq, ids: own.map(row => row.change_id) })).toThrow(/range/i);
});


it.each([
  ["root", "held"], ["other", "verified"], [null, "held"],
] as const)("keeps gap for %s isolated during zero readback", (gapRoot, expected) => {
  const home = fixture();
  const result = completion(home, []);
  const destination = receiver();
  const identity = pin(destination, result);
  const put = destination.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)");
  const other = { ...home.base, root: "other" };
  put.run(JSON.stringify(["root", destination.storeKey, "other"]), canonical({ kind: "waiting", origin: other, expected: null }));
  const gap = { version: 1, sender: A, stream: home.base.home.stream, seq: 1, id: "missing",
    digest: input, root: gapRoot, reason: "skipped" };
  put.run(JSON.stringify(["gap", A, home.base.home.stream, 1]), canonical(gap));
  expect(acknowledgeStore(destination.db, [result], identity).entries[0].kind).toBe(expected);
});

it.each([false, true])("holds readback while a bulk window has committed without its final receipt, replay: %s", async replay => {
  const home = fixture();
  const result = completion(home, []);
  const destination = receiver();
  const identity = pin(destination, result);
  const original = replay ? acknowledgeStore(destination.db, [result], identity) : undefined;
  if (replay) expect(original?.entries[0].kind).toBe("verified");
  const first = session(clock(1000, 0, A, SA), "first-session");
  const second = { ...session(clock(1001, 0, A, SA), "second-session"),
    rowKey: "session-2", writerSession: "session-2", body: { ...first.body!, id: "session-2" } };
  const incoming = artifact(destination, [first, second], { sender: A, stream: SA });
  let windows = 0;
  await expect(applyBulkBatch(destination.db, incoming, incoming, { hubMachine: A, now: 1_000_000,
    sessionHome: () => null, effects: effects().effects, maxRows: 1,
    beforeApply() { if (++windows === 2) throw new Error("interrupted"); },
  })).rejects.toThrow(/interrupted/);
  expect(destination.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-1" }]);
  expect(destination.db.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
  expect(acknowledgeStore(destination.db, [result], identity).entries[0].kind).toBe("held");
  if (replay) {
    await applyBulkBatch(destination.db, incoming, incoming, { hubMachine: A, now: 1_000_000,
      sessionHome: () => null, effects: effects().effects, maxRows: 1 });
    expect(acknowledgeStore(destination.db, [result], identity)).toEqual(original);
  }
});


it("does not return an unsaved partial ack when a store replay omits a root", () => {
  const home = fixture();
  const first = completion(home, []);
  const second = describeSeed(home.db, { ...home.base, root: "other", kind: "home", rows: [] },
    { after: 0, through: 0, ids: [] });
  const destination = receiver();
  const identity = pin(destination, first);
  const { project, root, input: source, home: cut, epoch, history } = second;
  destination.db.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)").run(
    JSON.stringify(["root", project, root]), canonical({ kind: "waiting",
      origin: { project, root, input: source, home: cut, epoch, history }, expected: second }));
  const saved = acknowledgeStore(destination.db, [first, second], identity);
  expect(saved.entries.map(entry => entry.kind)).toEqual(["verified", "verified"]);
  const ackKey = JSON.stringify(["ack", destination.storeKey, B]);
  const read = destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck();
  const bytes = read.get(ackKey);
  expect(() => acknowledgeStore(destination.db, [first], identity)).toThrow(/root|complete/i);
  expect(read.get(ackKey)).toBe(bytes);
});


it("rejects a pinned item count that is not backed by the seed envelopes", async () => {
  const home = fixture();
  const changes = addWork(home);
  const result = completion(home, changes);
  const destination = receiver();
  await install(destination, home, changes);
  pin(destination, result);
  const { result: _digest, ...body } = result;
  const altered = { ...body, count: 2 };
  const forged = { ...altered, result: createHash("sha256").update(canonical(altered)).digest("hex") as Sha };
  const key = JSON.stringify(["root", destination.storeKey, "root"]);
  const text = destination.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(key) as string;
  const proof = JSON.parse(text);
  proof.expected = forged;
  destination.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonical(proof), key);
  expect(() => verifySeedHistory(destination.db, forged)).toThrow(/seed/i);
});


it("describes a seed inside the conversion transaction before the version stamp", () => {
  const home = fixture();
  const changes = addWork(home);
  const selected = { instance: home.base.home.instance, id: 1, session: "root", uuid: "todo", digest: input,
    seq: 1, text: "Ship", created: 1, updated: null };
  const cut = { ...home.base, kind: "home", rows: [selected] } as const;
  home.db.raw.transaction(() => {
    home.db.pragma("user_version = 14");
    const result = describeSeed(home.db, cut, { after: 0, through: changes.at(-1)!.seq,
      ids: changes.map(row => row.change_id) });
    expect(result).toMatchObject({ root: "root", count: 1, ids: changes.map(row => row.change_id) });
    home.db.pragma("user_version = 15");
  }).immediate();
});


it("does not describe an unstamped store outside its conversion transaction", () => {
  const home = fixture();
  home.db.pragma("user_version = 14");
  expect(() => describeSeed(home.db, { ...home.base, kind: "home", rows: [] },
    { after: 0, through: 0, ids: [] })).toThrow();
});
