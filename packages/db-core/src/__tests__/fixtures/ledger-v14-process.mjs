import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyV14Archive } from "./v14-archive.ts";

const [archive, caseRoot, mode, delivery] = process.argv.slice(2);
verifyV14Archive(archive, "LEDGER_V14_SOURCE", 118, "6ed992e61792ff2b1f534ef02f0d069122d3db34e6d19ef95a9c9ff900f4d89c");
const returning = ["returned", "late", "lateSession"].includes(mode);
const moving = returning || mode === "moved" || mode === "mixed";
if (!moving && mode !== "probe" && mode !== "exchange" && mode !== "history" && mode !== "memory" && mode !== "globalOnly") throw new Error(`Unknown fixture mode: ${mode}`);
if (!caseRoot || !isAbsolute(caseRoot)) throw new Error("An absolute case root is required");
if (mode === "probe") {
  const file = join(caseRoot, "probe.db");
  try {
    lstatSync(file);
    throw new Error(`Probe file already exists: ${file}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".")) return next(`${specifier}.ts`, context);
    throw error;
  }
} });

Object.assign(process.env, { VITEST: "true", SPIDER_TEST_FIXTURE_CHECKOUT: process.cwd(), SPIDER_GLOBAL_ROOT: caseRoot });
const archived = path => pathToFileURL(resolve(archive, "packages/db-core/src", path)).href;
const { openDb } = await import(archived("db.ts"));
const { migrate } = await import(archived("migrate.ts"));
const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";

if (mode === "probe") {
  const file = join(caseRoot, "probe.db");
  const db = openDb(file);
  let entry;
  try {
    migrate(db, "worktree", { machineId: hub, globalRoot: caseRoot });
    const version = db.pragma("user_version");
    if (version !== 14) throw new Error(`Expected schema 14, got ${version}`);
    const { stream_id: stream } = db.prepare("SELECT stream_id FROM roam_meta").get();
    entry = { file, scope: "worktree", machineId: hub, stream, version };
  } finally { db.close(); }
  console.log(JSON.stringify([entry]));
} else {
  if (delivery !== "gap" && delivery !== "presync") throw new Error(`Unknown delivery: ${delivery}`);
  const { exportBatch } = await import(archived("roam/export.ts"));
  const { validateBatch } = await import(archived("roam/codec.ts"));
  const { applyBatch } = await import(archived("roam/apply.ts"));
  const { createReplicaEffects } = await import(archived("roam/effects.ts"));
  const files = [];
  for (const kind of moving ? ["first", "global"] : mode === "history" ? ["global", "chain"] : ["sealed", "first", "last", "empty", "global"]) {
    const scope = kind === "global" || kind === "chain" ? "global" : "worktree";
    const storeKey = scope === "global" ? "global" : "worktree:fixture-repo:fixture-workspace";
    const make = machineId => {
      const root = join(caseRoot, `${delivery}-${kind}-${machineId}`);
      mkdirSync(root);
      const file = join(root, "store.db");
      const db = openDb(file);
      try {
        migrate(db, scope, { machineId, globalRoot: root });
        assert.equal(db.pragma("user_version"), 14);
        db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(storeKey);
        if (scope === "worktree") {
          db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(hub);
          db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,?)").run(machineId === hub ? "active" : "retired");
        }
        const stream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get();
        files.push({ mode: kind, scope, machineId, file, stream, version: 14 });
        return db;
      } catch (error) { db.close(); throw error; }
    };
    let source, target, extra;
    try {
      source = make(hub);
      target = make(box);
      if (scope === "global") {
        source.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES ('parent',?,1,NULL,1,'running',NULL)").run(hub);
        if (kind === "chain" || moving) {
          source.prepare(`UPDATE session_homes SET epoch=2, updated_at=2, state='moving',
            move_id='v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', destination=?`).run(box);
          source.prepare(`UPDATE session_homes SET epoch=3, updated_at=?, state='running', machine_id=?, destination=NULL`).run(moving ? 2 : 3, box);
          if (returning) {
            source.prepare(`UPDATE session_homes SET epoch=4, updated_at=4, state='moving',
              move_id='v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', destination=?`).run(hub);
            source.prepare(`UPDATE session_homes SET epoch=5, state='running', machine_id=?, destination=NULL`).run(hub);
          }
        }
      } else {
        source.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'parent',1,'A',1,?),(?,'parent',2,'B',2,?)")
          .run("a".repeat(32), Number(kind === "sealed"), "b".repeat(32), Number(kind === "empty"));
      }
      const sourceStream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
      const options = { hubMachine: hub, now: Date.now(), effects: createReplicaEffects(() => {}),
        sessionHome: sessionId => sessionId === "parent" ? { sessionId, epoch: 1, machineId: hub, moveId: null, updatedAt: 1 } : null };
      const forward = async (after, phase, through) => {
        const batch = await exportBatch(source, { after, targetBytes: 65536, batchId: `${phase}-${kind}` }, { encode: (_, body) => body });
        const valid = await validateBatch(batch, { storeKey, senderMachine: hub, senderStream: sourceStream, now: Date.now() });
        assert.equal(applyBatch(target, valid, options).through, through);
        assert.equal(applyBatch(target, valid, options).applyMs, null);
      };
      const globalHead = returning ? 5 : kind === "chain" || moving ? 3 : 1;
      await forward(0, "initial", scope === "global" ? globalHead : 2);
      const select = scope === "global" ? "SELECT * FROM session_homes" : "SELECT uuid,seq,text,done,created_at,updated_at FROM todos ORDER BY seq";
      assert.deepEqual(target.prepare(select).all(), source.prepare(select).all());
      const freeze = (db, entry) => {
        db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id='parent' AND state='active'").run();
        entry.through = db.prepare("SELECT max(seq) FROM roam_changes").pluck().get();
      };
      if (scope === "worktree") {
        source.prepare("UPDATE todos SET done=1,updated_at=3 WHERE seq=?").run(kind === "last" ? 2 : 1);
        if (delivery === "presync") {
          await forward(2, "third", 3);
          assert.deepEqual(target.prepare(select).all(), source.prepare(select).all());
        }
        if (moving) {
          freeze(source, files.at(-2));
          target.prepare("UPDATE roam_sessions SET epoch=3,state='active' WHERE session_id='parent'").run();
        }
      }
      const targetStream = target.prepare("SELECT stream_id FROM roam_meta").pluck().get();
      const head = db => db.prepare("SELECT coalesce(max(seq), 0) FROM roam_changes").pluck().get();
      const cursor = (db, machine, stream) => db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?").pluck().get(machine, stream) ?? 0;
      const expected = scope === "global" ? globalHead : delivery === "gap" ? 2 : 3;
      const sourceHead = scope === "global" ? globalHead : 3;
      assert.equal(head(source), sourceHead);
      assert.equal(head(target), expected);
      assert.equal(cursor(target, hub, sourceStream), expected);
      const reverseBefore = cursor(source, box, targetStream);
      assert.equal(reverseBefore, 0);
      const reverse = await exportBatch(target, { after: 0, targetBytes: 65536, batchId: `return-${kind}`, relayRefs: true }, { encode: (_, body) => body });
      const lines = readFileSync(reverse.file, "utf8").trimEnd().split("\n");
      const records = lines.slice(1).map(line => JSON.parse(line));
      const originals = source.prepare("SELECT seq, change_id FROM roam_changes WHERE seq <= ? ORDER BY seq").all(expected);
      assert.deepEqual(records, originals.map(row => ({ seq: row.seq, relayedChangeId: row.change_id })));
      const valid = await validateBatch(reverse, { storeKey, senderMachine: box, senderStream: targetStream, now: Date.now(), peerToHub: true });
      const receipt = applyBatch(source, valid, options);
      assert.equal(receipt.through, expected);
      assert.deepEqual(source.prepare("SELECT after_seq, through_seq, sha256 FROM roam_receipts WHERE peer_machine = ? AND peer_stream = ? AND batch_id = ?")
        .get(box, targetStream, reverse.header.batchId), { after_seq: 0, through_seq: expected, sha256: reverse.sha256 });
      assert.equal(receipt.sha256, reverse.sha256);
      assert.equal(applyBatch(source, valid, options).applyMs, null);
      assert.equal(cursor(source, box, targetStream), expected);
      assert.equal(head(source), sourceHead);
      for (const entry of files.slice(-2)) entry.reverseBefore = reverseBefore;
      const relayBack = async (after, batchId) => {
        const ack = await exportBatch(target, { after, targetBytes: 65536, batchId, relayRefs: true }, { encode: (_, body) => body });
        const received = await validateBatch(ack, { storeKey, senderMachine: box, senderStream: targetStream, now: Date.now(), peerToHub: true });
        assert.equal(applyBatch(source, received, options).through, after + 1);
      };
      if (moving && scope === "worktree") {
        // The initial direct inserts did not populate the external content index.
        source.exec("INSERT INTO todos_fts(todos_fts) VALUES ('rebuild')");
        options.sessionHome = sessionId => ({ sessionId, epoch: 3, machineId: box,
          moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", updatedAt: 2 });
        target.prepare("UPDATE todos SET text='From second home',updated_at=5 WHERE seq=2").run();
        target.exec("INSERT INTO todos_fts(todos_fts) VALUES ('rebuild')");
        await relayBack(3, "edit");
        await forward(3, "echo", 4);
        if (returning) {
          freeze(target, files.at(-1));
          // Same final membership and full receipts. Only the old writer's own
          // sequence relative to its first departure exposes the stale closure.
          source.prepare("UPDATE roam_sessions SET epoch=?,state='active' WHERE session_id='parent'").run(mode === "returned" ? 5 : 1);
          if (mode === "lateSession") source.prepare("UPDATE sessions SET name='stale' WHERE id='parent'").run();
          else source.prepare("UPDATE todos SET done=?,updated_at=6 WHERE seq=2").run(Number(mode === "late"));
          source.prepare("UPDATE roam_sessions SET epoch=5 WHERE session_id='parent'").run();
          options.sessionHome = sessionId => ({ sessionId, epoch: 5, machineId: hub,
            moveId: "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", updatedAt: 4 });
          await forward(4, "after-return", 5);
          await relayBack(4, "after-return-echo");
          assert.deepEqual(target.prepare(select).all(), source.prepare(select).all());
        }
      }
      if (mode === "mixed") {
        const after = head(source);
        if (scope === "worktree") {
          for (const db of [source, target]) {
            db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(hub);
            db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('other',1,?)").run(db === source ? "active" : "retired");
          }
          source.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'other',1,'Separate task',6,0)").run("f".repeat(32));
        } else {
          source.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES ('other',?,1,NULL,1,'running',NULL)").run(hub);
        }
        await forward(after, "other", after + 1);
        await relayBack(after, "other-return");
      }
      if ((mode === "memory" || mode === "globalOnly") && kind === "global") {
        const senderMachine = mode === "memory" ? box : "33333333-3333-4333-8333-333333333333";
        if (senderMachine !== box) extra = make(senderMachine);
        const writer = extra ?? target, after = head(writer);
        const senderStream = writer.prepare("SELECT stream_id FROM roam_meta").pluck().get();
        writer.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','Shared note',4)").run("c".repeat(32));
        const upload = await exportBatch(writer, { after, targetBytes: 65536, batchId: "memory", relayRefs: true }, { encode: (_, body) => body });
        const changes = await validateBatch(upload, { storeKey, senderMachine, senderStream, now: Date.now(), peerToHub: true });
        assert.equal(applyBatch(source, changes, options).through, after + 1);
        await forward(expected, "memory", expected + 1);
        assert.equal(source.prepare("SELECT content FROM global_memory").pluck().get(), "Shared note");
      }
    } finally { source?.close(); target?.close(); extra?.close(); }
  }
  console.log(JSON.stringify(files));
}
