import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyV14Archive } from "./v14-archive.ts";

const [archive, caseRoot, mode, delivery, adoption, legacyEpoch] = process.argv.slice(2);
const baseEpoch = adoption ? Number(legacyEpoch ?? 1) : 1;
assert(Number.isSafeInteger(baseEpoch) && baseEpoch >= 1);
if (baseEpoch !== 1 && mode !== "exchange" && mode !== "moved") throw new Error("Unsupported fixture epoch");
verifyV14Archive(archive, "LEDGER_V14_SOURCE", 118, "6ed992e61792ff2b1f534ef02f0d069122d3db34e6d19ef95a9c9ff900f4d89c");
const returning = ["returned", "undo-return", "revisit", "revisit-return", "late", "lateSession"].includes(mode);
const betweenBoxes = mode === "boxMove";
const moving = betweenBoxes || returning || mode === "moved" || mode === "mixed-runs" || mode === "mixed" || mode === "undone";
const globalOnly = ["globalOnly", "globalOnlySynced", "globalOnlyMemory"].includes(mode);
if (!moving && mode !== "probe" && mode !== "exchange" && mode !== "history" && mode !== "memory" && !globalOnly && mode !== "repoOnly" && mode !== "threeHolders") throw new Error(`Unknown fixture mode: ${mode}`);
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
const third = "33333333-3333-4333-8333-333333333333";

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
  const { seedSession } = await import(archived("roam/seed.ts"));
  const files = [];
  let batch = 0;
  async function send(sender, receiver, sessionHome) {
    const { machine_id: senderMachine, stream_id: senderStream, store_key: storeKey } = sender.prepare("SELECT * FROM roam_meta").get();
    const after = receiver.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(senderMachine, senderStream) ?? 0;
    const through = sender.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get();
    if (after === through) return;
    const upload = senderMachine !== hub;
    const data = await exportBatch(sender, { after, targetBytes: 65536, batchId: `sync-${++batch}`, relayRefs: upload }, { encode: (_, body) => body });
    const valid = await validateBatch(data, { storeKey, senderMachine, senderStream, now: Date.now(), peerToHub: upload });
    const options = { hubMachine: hub, now: Date.now(), effects: createReplicaEffects(() => {}), sessionHome };
    assert.equal(applyBatch(receiver, valid, options).through, through);
  }

  const kinds = moving ? ["first", "global"] : mode === "history" ? ["global", "chain"] :
    mode === "repoOnly" || mode === "threeHolders" ? ["first", "global", "repo"] : ["sealed", "first", "last", "empty", "global"];
  for (const kind of kinds) {
    const scope = kind === "global" || kind === "chain" ? "global" : kind === "repo" ? "repo" : "worktree";
    const storeKey = scope === "global" ? "global" : scope === "repo" ? "repo:fixture-repo" : "worktree:fixture-repo:fixture-workspace";
    const make = machineId => {
      const root = join(caseRoot, `${delivery}-${kind}-${machineId}`);
      mkdirSync(root);
      const file = join(root, "store.db");
      const db = openDb(file);
      try {
        migrate(db, scope, { machineId, globalRoot: root });
        assert.equal(db.pragma("user_version"), 14);
        db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(storeKey);
        if (scope === "worktree" && machineId === third && mode === "repoOnly") {
          db.prepare("UPDATE roam_meta SET store_key='worktree:fixture-repo:other'").run();
        } else if (scope === "worktree" && !moving) {
          db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(hub);
          db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',?,?)").run(baseEpoch, machineId === hub ? "active" : "retired");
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
      if (mode === "repoOnly" || mode === "threeHolders") {
        extra = make(third);
        if (scope === "repo") {
          if (mode === "repoOnly") {
            extra.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES (?,'insight','Shared repo note',4)").run("d".repeat(32));
            await send(extra, source, () => null);
            await send(source, target, () => null);
            assert.equal(target.prepare("SELECT content FROM memory").pluck().get(), "Shared repo note");
          }
          continue;
        }
      }
      if (moving) {
        if (betweenBoxes) extra = make(third);
        const first = betweenBoxes ? box : hub, second = betweenBoxes ? third : box;
        const a = betweenBoxes ? target : source, b = betweenBoxes ? extra : target;
        const out = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", back = "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          again = "v0-cccccccc-cccc-4ccc-8ccc-cccccccccccc", final = "v0-dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        const sync = async (machineId, epoch, moveId) => {
          const home = sessionId => ({ sessionId, epoch, machineId, moveId, updatedAt: moveId ? Math.max(1, epoch - 1) : 1 });
          for (const spoke of [target, extra].filter(Boolean)) await send(spoke, source, home);
          for (const spoke of [target, extra].filter(Boolean)) {
            await send(source, spoke, home);
            await send(spoke, source, home);
          }
        };
        if (scope === "global") {
          source.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES ('parent',?,?,NULL,1,?,NULL)").run(first, baseEpoch, adoption ? null : "running");
          if (adoption) source.prepare("UPDATE session_homes SET state='running',destination=NULL,updated_at=1 WHERE session_id='parent'").run();
          const move = (epoch, id, destination) => {
            source.prepare("UPDATE session_homes SET epoch=?, updated_at=?, state='moving',move_id=?, destination=?").run(epoch, epoch, id, destination);
            source.prepare("UPDATE session_homes SET epoch=?, state='running', machine_id=?, destination=NULL").run(epoch + 1, destination);
          };
          if (mode === "undone") {
            source.prepare("UPDATE session_homes SET epoch=2,updated_at=2,state='moving',move_id=?,destination=?").run(out, second);
            source.prepare("UPDATE session_homes SET epoch=3,state='running',machine_id=?,destination=NULL").run(first);
          } else move(baseEpoch + 1, out, second);
          if (mode === "undo-return") {
            source.prepare("UPDATE session_homes SET epoch=4,updated_at=4,state='moving',move_id=?,destination=?").run(back, first);
            source.prepare("UPDATE session_homes SET epoch=5,state='running',machine_id=?,destination=NULL").run(second);
          } else if (returning) move(4, back, first);
          if (mode === "revisit" || mode === "revisit-return") move(6, again, second);
          if (mode === "revisit-return") move(8, final, first);
          if (mode === "mixed" || mode === "mixed-runs") source.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('other',?,1,1,'running')").run(hub);
          await sync(first, baseEpoch, null);
          continue;
        }
        // v14 activation seeds the destination. A participant restart pins the arrival move;
        // the following v0 freeze changes only state. Replicas arise only through applyBatch.
        const seed = (db, epoch, id = "parent") => assert.equal(seedSession(db, id, epoch, storeKey, 65536).complete, true);
        const freeze = (db, machine, epoch) => {
          assert.equal(db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id='parent' AND epoch=? AND state='active'").run(epoch).changes, 1);
          const entry = files.find(file => file.mode === kind && file.machineId === machine);
          entry.through = db.prepare("SELECT max(seq) FROM roam_changes").pluck().get();
          (entry.throughs ??= []).push(entry.through);
        };
        const activate = (db, epoch) => {
          db.prepare(`INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',?,'active')
            ON CONFLICT(session_id) DO UPDATE SET epoch=excluded.epoch,state='active'`).run(epoch);
          seed(db, epoch);
        };
        a.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(first);
        seed(a, baseEpoch);
        a.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'parent',1,'A',1,0),(?,'parent',2,'B',2,0)")
          .run("a".repeat(32), "b".repeat(32));
        if (mode === "mixed-runs") {
          a.prepare("INSERT INTO run_events(uuid,session_id,ts,type) VALUES ('event-parent','parent',1,'progress')").run();
        }
        a.exec("INSERT INTO todos_fts(todos_fts) VALUES ('rebuild')");
        await sync(first, baseEpoch, null);
        a.prepare("UPDATE todos SET done=1,updated_at=3 WHERE seq=1").run();
        freeze(a, first, baseEpoch);
        await sync(first, baseEpoch, null);
        if (mode === "undone") {
          activate(a, 3);
          a.prepare("UPDATE todos SET text='After undo',updated_at=5 WHERE seq=2").run();
          await sync(first, 3, out);
          continue;
        }
        activate(b, baseEpoch + 2);
        b.prepare("UPDATE roam_sessions SET epoch=?,state='active',move_id=?,freeze_seq=NULL WHERE session_id='parent'").run(baseEpoch + 2, out);
        b.prepare("UPDATE todos SET text='From second home',updated_at=5 WHERE seq=2").run();
        b.exec("INSERT INTO todos_fts(todos_fts) VALUES ('rebuild')");
        await sync(second, baseEpoch + 2, out);
        if (returning) {
          freeze(b, second, 3);
          if (mode === "undo-return") {
            activate(b, 5);
            b.prepare("UPDATE todos SET text='After undone return',updated_at=6 WHERE seq=2").run();
            await sync(second, 5, back);
          } else {
            activate(a, 5);
            // Deliberately deliver a stale first-epoch change after the return in the negative controls.
            if (mode !== "returned" && mode !== "revisit" && mode !== "revisit-return") a.prepare("UPDATE roam_sessions SET epoch=1 WHERE session_id='parent'").run();
            if (mode === "lateSession") a.prepare("UPDATE sessions SET name='stale' WHERE id='parent'").run();
            else a.prepare("UPDATE todos SET done=?,updated_at=6 WHERE seq=2").run(Number(mode === "late"));
            a.prepare("UPDATE roam_sessions SET epoch=5 WHERE session_id='parent'").run();
            await sync(first, 5, back);
          }
        }
        if (mode === "revisit" || mode === "revisit-return") {
          freeze(a, first, 5);
          await sync(first, 5, back);
          activate(b, 7); // v14 activation keeps the earlier arrival marker on conflict.
          b.prepare("UPDATE todos SET text='On revisit',updated_at=7 WHERE seq=2").run();
          await sync(second, 7, again);
          if (mode === "revisit-return") {
            freeze(b, second, 7);
            await sync(second, 7, again);
            activate(a, 9);
            a.prepare("UPDATE todos SET text='After revisit',updated_at=8 WHERE seq=2").run();
            await sync(first, 9, final);
          }
        }
        if (mode === "mixed" || mode === "mixed-runs") {
          a.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(hub);
          seed(a, 1, "other");
          a.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'other',1,'Separate task',6,0)").run("f".repeat(32));
          await sync(first, 1, null);
        }
        continue;
      }
      if (scope === "global") {
        source.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES ('parent',?,?,NULL,1,?,NULL)").run(hub, baseEpoch, adoption ? null : "running");
        if (adoption) source.prepare("UPDATE session_homes SET state='running',destination=NULL,updated_at=1 WHERE session_id='parent'").run();
        if (kind === "chain") {
          source.prepare(`UPDATE session_homes SET epoch=2, updated_at=2, state='moving',
            move_id='v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', destination=?`).run(box);
          source.prepare(`UPDATE session_homes SET epoch=3, updated_at=3, state='running', machine_id=?, destination=NULL`).run(box);
        }
      } else {
        source.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'parent',1,'A',1,?),(?,'parent',2,'B',2,?)")
          .run("a".repeat(32), Number(kind === "sealed"), "b".repeat(32), Number(kind === "empty"));
      }
      const sourceStream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
      const options = { hubMachine: hub, now: Date.now(), effects: createReplicaEffects(() => {}),
        sessionHome: sessionId => sessionId === "parent" ? { sessionId, epoch: baseEpoch, machineId: hub, moveId: null, updatedAt: 1 } : null };
      const forward = async (after, phase, through) => {
        const batch = await exportBatch(source, { after, targetBytes: 65536, batchId: `${phase}-${kind}` }, { encode: (_, body) => body });
        const valid = await validateBatch(batch, { storeKey, senderMachine: hub, senderStream: sourceStream, now: Date.now() });
        assert.equal(applyBatch(target, valid, options).through, through);
        assert.equal(applyBatch(target, valid, options).applyMs, null);
      };
      const globalHead = (kind === "chain" ? 3 : 1) + Number(Boolean(adoption));
      await forward(0, "initial", scope === "global" ? globalHead : 2);
      const select = scope === "global" ? "SELECT * FROM session_homes" : "SELECT uuid,seq,text,done,created_at,updated_at FROM todos ORDER BY seq";
      assert.deepEqual(target.prepare(select).all(), source.prepare(select).all());
      if (scope === "worktree") {
        source.prepare("UPDATE todos SET done=1,updated_at=3 WHERE seq=?").run(kind === "last" ? 2 : 1);
        if (delivery === "presync") {
          await forward(2, "third", 3);
          assert.deepEqual(target.prepare(select).all(), source.prepare(select).all());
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
      if (mode === "threeHolders") {
        await send(source, extra, options.sessionHome);
        await send(extra, source, options.sessionHome);
      }
      for (const entry of files.filter(file => file.mode === kind && file.machineId !== third)) entry.reverseBefore = reverseBefore;
      if ((mode === "memory" || globalOnly) && kind === "global") {
        const senderMachine = mode === "memory" ? box : "33333333-3333-4333-8333-333333333333";
        if (senderMachine !== box) extra = make(senderMachine);
        const writer = extra ?? target;
        if (mode === "globalOnlyMemory") {
          await send(source, writer, () => null);
          await send(writer, source, () => null);
        }
        const after = head(writer), senderStream = writer.prepare("SELECT stream_id FROM roam_meta").pluck().get();
        writer.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','Shared note',4)").run("c".repeat(32));
        const upload = await exportBatch(writer, { after, targetBytes: 65536, batchId: "memory", relayRefs: true }, { encode: (_, body) => body });
        const changes = await validateBatch(upload, { storeKey, senderMachine, senderStream, now: Date.now(), peerToHub: true });
        assert.equal(applyBatch(source, changes, options).through, after + 1);
        await forward(expected, "memory", expected + 1);
        if (mode === "globalOnlyMemory") {
          source.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','Hub note',5)").run("d".repeat(32));
          await send(source, target, () => null);
        }
        if (globalOnly) await send(target, source, () => null);
        if (mode === "globalOnlySynced") {
          await send(source, extra, () => null);
          await send(extra, source, () => null);
        }
        assert.equal(source.prepare("SELECT content FROM global_memory WHERE uuid=?").pluck().get("c".repeat(32)), "Shared note");
      }
    } finally { source?.close(); target?.close(); extra?.close(); }
  }
  console.log(JSON.stringify(files));
}
