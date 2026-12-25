import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, copyFileSync, lstatSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import nodeUrl, { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, type Db } from "../db";
import { migrate } from "../migrate";
import { checkedCut } from "../roam/upgrade-evidence";
import { readPlan, readRoot } from "../roam/upgrade-state";
import { claimMachineIdentity } from "../roam/machine";
import { releaseDigest, upgradeLocal } from "../../../roam/src/ledger-upgrade";
import { readScopedStoreIdentity, scopedFileIdentity } from "../roam/scoped-prefix";
import { linkVerifiedStore } from "../roam/store-links";
import { writeRoamMachineRole } from "../roam/machine-role";
import { seedSession } from "../roam/seed";
import { exportBatch } from "../roam/export";
import { validateBatch } from "../roam/codec";
import { applyBatch } from "../roam/apply";
import { createExportPolicy } from "../roam/event-policy";
import { createReplicaEffects } from "../roam/effects";
import type { Pin, RootProof, Selected, Sha, StoreAck } from "../roam/upgrade-contracts";
import { inspectLegacyFile } from "../roam/upgrade-input";
import { verifyV14Archive } from "./fixtures/v14-archive";

import { advanceLineage, assertLedgerArrival, createLedgerGate, moveRows } from "../../../roam/src/relocate/ledger-gate";
import type { MovingHome, RelocateId, RunningHome, SessionId, StoppedHome } from "../../../roam/src/relocate/types";
import { acknowledgeStore, readSeedConflict } from "../roam/upgrade-readback";
import { homeHistory } from "../roam/upgrade-history";
import type { JsonObject, StoreKey } from "../roam/types";
import { assertReleased, checkHub, checkReply, proveStore, receiveProof, type ProofRound } from "../../../roam/src/ledger-upgrade-sync";
import { DEFAULT_LIMITS, disabledIntercom, type AgentPorts } from "../../../roam/src/contracts";
import { openJournal } from "../../../roam/src/journal";

function get<T>(db: Db, ...key: string[]): T | undefined {
  const text = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(JSON.stringify(key)) as string | undefined;
  return text === undefined ? undefined : JSON.parse(text).value;
}

const archive = process.env.LEDGER_V14_SOURCE;
verifyV14Archive(archive, "LEDGER_V14_SOURCE", 118, "6ed992e61792ff2b1f534ef02f0d069122d3db34e6d19ef95a9c9ff900f4d89c");
const fixture = fileURLToPath(new URL("./fixtures/ledger-v14-process.mjs", import.meta.url));
const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const modes = ["sealed", "first", "last", "empty", "global"] as const;
type Mode = typeof modes[number];
type Entry = { mode: Mode; scope: "global" | "worktree"; machineId: string; file: string; stream: string; version: number; reverseBefore: number };

function closedFiles(root: string, delivery: string): Entry[] {
  const child = spawnSync(process.execPath, [fixture, archive!, root, "exchange", delivery], { encoding: "utf8" });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  const files: unknown = JSON.parse(child.stdout);
  assert(Array.isArray(files));
  assert.equal(child.stdout, `${JSON.stringify(files)}\n`, "unexpected child stdout");
  const base = realpathSync(root);
  for (const entry of files) {
    assert(entry && typeof entry.file === "string" && isAbsolute(entry.file));
    const path = resolve(entry.file);
    const inRoot = (candidate: string) => {
      const rel = relative(base, candidate);
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    assert(inRoot(path) && inRoot(realpathSync(path)), "child file outside case root");
    assert(lstatSync(path).isFile(), "child file must be regular");
  }
  return files as Entry[];
}

it.each(["gap", "presync"] as const)("keeps the %s exchange and its reverse receipts in real v14 stores", delivery => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "ledger-home-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files = closedFiles(root, delivery);
  expect(files).toHaveLength(10);
  for (const mode of modes) {
    const pair = files.filter(entry => entry.mode === mode);
    expect(pair).toHaveLength(2);
    if (delivery === "gap" && mode !== "global") {
      expect(() => upgradedPair(root, files, pair, mode, zeroDigest, "home first")).toThrow(/incomplete delivery/i);
    }
    const home = pair.find(entry => entry.machineId === hub)!;
    const replica = pair.find(entry => entry.machineId === box)!;
    expect(home).toBeDefined();
    expect(replica).toBeDefined();
    const scope = mode === "global" ? "global" : "worktree";
    expect(home).toMatchObject({ scope, version: 14, reverseBefore: 0 });
    expect(replica).toMatchObject({ scope, version: 14, reverseBefore: 0 });
    expect(home.stream).toMatch(/^[0-9a-f-]{36}$/);
    expect(replica.stream).toMatch(/^[0-9a-f-]{36}$/);
    expect(home.stream).not.toBe(replica.stream);
    expect(home.file).not.toBe(replica.file);

    const source = openDb(home.file, { fileMustExist: true });
    let target: typeof source | undefined;
    try {
      target = openDb(replica.file, { fileMustExist: true });
      const expected = scope === "global" ? 1 : delivery === "gap" ? 2 : 3;
      const sourceHead = scope === "global" ? 1 : 3;
      for (const [db, entry] of [[source, home], [target, replica]] as const) {
        expect(db.pragma("user_version")).toBe(14);
        expect(db.prepare("SELECT machine_id AS machineId, stream_id AS stream FROM roam_meta").get())
          .toEqual({ machineId: entry.machineId, stream: entry.stream });
      }
      const head = (db: typeof source) => db.prepare("SELECT coalesce(max(seq), 0) FROM roam_changes").pluck().get();
      const cursor = (db: typeof source, peer: Entry) => db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?").pluck().get(peer.machineId, peer.stream) ?? 0;
      expect(head(source)).toBe(sourceHead);
      expect(head(target)).toBe(expected);
      expect(cursor(target, home)).toBe(expected);
      // A forward-only fixture has no reverse receipts or cursor: both checks must fail.
      expect.soft(cursor(source, replica), `${mode} reverse cursor`).toBe(expected);
      const receipts = (db: typeof source, peer: Entry) => db.prepare("SELECT after_seq, through_seq FROM roam_receipts WHERE peer_machine = ? AND peer_stream = ? ORDER BY after_seq").all(peer.machineId, peer.stream);
      expect(receipts(target, home)).toEqual(scope === "worktree" && delivery === "presync"
        ? [{ after_seq: 0, through_seq: 2 }, { after_seq: 2, through_seq: 3 }]
        : [{ after_seq: 0, through_seq: expected }]);
      expect.soft(receipts(source, replica), `${mode} reverse receipt`).toEqual([{ after_seq: 0, through_seq: expected }]);
      expect(target.prepare("SELECT change_id FROM roam_changes ORDER BY seq").all())
        .toEqual(source.prepare("SELECT change_id FROM roam_changes WHERE seq <= ? ORDER BY seq").all(expected));
      if (scope === "global") {
        const homeRow = { session_id: "parent", machine_id: hub, epoch: 1, move_id: null, updated_at: 1, state: "running", destination: null };
        expect(source.prepare("SELECT * FROM session_homes").all()).toEqual([homeRow]);
        expect(target.prepare("SELECT * FROM session_homes").all()).toEqual([homeRow]);
      } else {
        const rows = (db: typeof source) => db.prepare("SELECT uuid, seq, text, created_at, updated_at, done FROM todos ORDER BY seq").all();
        const initial: { uuid: string; seq: number; text: string; created_at: number; updated_at: number | null; done: number }[] = [
          { uuid: "a".repeat(32), seq: 1, text: "A", created_at: 1, updated_at: null, done: Number(mode === "sealed") },
          { uuid: "b".repeat(32), seq: 2, text: "B", created_at: 2, updated_at: null, done: Number(mode === "empty") },
        ];
        const updated = initial.map(row => ({ ...row }));
        const index = mode === "last" ? 1 : 0;
        updated[index] = { ...updated[index]!, done: 1, updated_at: 3 };
        expect(rows(source)).toEqual(updated);
        expect(rows(target)).toEqual(delivery === "gap" ? initial : updated);
        expect(source.prepare("SELECT epoch, state FROM roam_sessions WHERE session_id = 'parent'").get()).toEqual({ epoch: 1, state: "active" });
        expect(target.prepare("SELECT epoch, state FROM roam_sessions WHERE session_id = 'parent'").get()).toEqual({ epoch: 1, state: "retired" });
      }
    } finally { source.close(); target?.close(); }
  }
});

const zeroDigest = "0".repeat(64) as Sha;
function pin(db: Db): Pin {
  const { instance, store } = readScopedStoreIdentity(db);
  return { instance, key: store.storeKey, machine: store.machineId, stream: store.stream };
}
function temporaryRelease(root: string) {
  const pkg = join(root, "package"), entries = join(pkg, "dist", "roam");
  mkdirSync(entries, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry"); writeFileSync(join(entries, "cli-main.mjs"), "main");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  return releaseDigest(pkg);
}

function upgradedPair(root: string, files: Entry[], pair: Entry[], mode: Mode, release: Sha, order: string) {
  const inputs = [hub, box].flatMap(machine => {
    const globalRoot = join(root, mode, machine);
    mkdirSync(globalRoot, { recursive: true });
    claimMachineIdentity(globalRoot, machine);
    writeFileSync(join(globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, role: machine === hub ? "hub" : "box",
      machineId: machine, hubMachineId: hub, peers: [], coreUnit: "fixture" }), { mode: 0o600 });
    const global = join(globalRoot, "spider.db");
    copyFileSync(files.find(entry => entry.mode === "global" && entry.machineId === machine)!.file, global);
    return (["global", "worktree"] as const).map(scope => {
      const path = scope === "global" ? global : pair.find(entry => entry.machineId === machine)!.file;
      const snapshot = inspectLegacyFile(path, scope);
      if (snapshot.kind !== "present") throw new Error("Missing archived store");
      return { machine, globalRoot, inventory: snapshot.inventory };
    });
  });
  const pins = inputs.map(({ inventory, machine }) => ({ machine, key: inventory.storeKey!, stream: inventory.stream!,
    instance: inventory.file.instance }));
  const owners = pins.filter(pin => pin.key !== "global").map(pin => ({ machine: pin.machine, instance: pin.instance,
    project: pin.key, root: "parent", session: "parent" }));
  const checked = checkedCut(inputs, { hub, writers: [hub, box], observed: [hub, box], pins, owners, generation: zeroDigest,
    release, limit: DEFAULT_LIMITS.replyBytes, placements: owners.map(owner => ({ ...owner, home: hub, epoch: 1, generation: zeroDigest })),
    missing: [], operations: [], backup: [] }, zeroDigest, []);
  const origin = checked.find(file => file.machine === hub && file.inventory.scope === "worktree")!.roots[0];
  if (origin.kind !== "home") throw new Error("Missing home selection");
  for (const machine of order === "home first" ? [hub, box] : [box, hub]) {
    upgradeLocal(checked.filter(file => file.machine === machine), hub);
  }
  const reopen = (machine: string) => {
    const globalRoot = join(root, mode, machine);
    const db = openDb(join(globalRoot, "spider.db"), { fileMustExist: true });
    onTestFinished(() => db.close());
    migrate(db, "global", { machineId: machine, globalRoot });
    return db;
  };
  return { globalDb: reopen(hub), remoteGlobal: reopen(box), origin };
}

it.each(["home first", "replica first"] as const)("converts, imports and acknowledges pre-synced archived inputs, %s", async order => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "ledger-selected-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files = closedFiles(root, "presync"), releaseDigest = temporaryRelease(root);
  const project = "worktree:fixture-repo:fixture-workspace";
  for (const mode of ["sealed", "first", "last", "empty"] as const) {
    const pair = files.filter(entry => entry.mode === mode);
    const home = pair.find(entry => entry.machineId === hub)!;
    const replica = pair.find(entry => entry.machineId === box)!;
    let source = openDb(home.file, { fileMustExist: true });
    let target: Db | undefined;
    try {
      target = openDb(replica.file, { fileMustExist: true });
      const instance = scopedFileIdentity(home.file).instance;
      const rows = source.prepare(`SELECT id,session_id,seq,uuid,text,created_at,updated_at
        FROM todos WHERE done=0 ORDER BY seq`).all() as Array<{ id: number; session_id: string; seq: number;
          uuid: string; text: string; created_at: number; updated_at: number | null }>;
      const selected: Selected[] = rows.map(row => {
        const fields = { created: row.created_at, id: row.id, instance, seq: row.seq, session: row.session_id,
          text: row.text, updated: row.updated_at, uuid: row.uuid };
        return { ...fields, digest: createHash("sha256").update(JSON.stringify(fields)).digest("hex") as Sha };
      });
      const originalSource = source.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
      const originalTarget = target.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
      expect(originalSource).toHaveLength(3);
      expect(originalTarget).toHaveLength(3);
      source.close(); target.close();
      const privateDir = join(root, mode, box, "roam", "stores");
      mkdirSync(privateDir, { recursive: true, mode: 0o700 });
      const privateFile = join(privateDir, `${createHash("sha256").update(project).digest("hex")}.db`);
      renameSync(replica.file, privateFile);
      replica.file = privateFile;
      const { globalDb, remoteGlobal, origin } = upgradedPair(root, files, pair, mode, releaseDigest, order);
      expect(homeHistory(remoteGlobal, hub, "parent")).toEqual(homeHistory(globalDb, hub, "parent"));
      source = openDb(home.file, { fileMustExist: true });
      target = openDb(replica.file, { fileMustExist: true });
      for (const side of order === "home first" ? ["home", "replica"] : ["replica", "home"]) {
        const db = side === "home" ? source : target;
        const machineId = side === "home" ? hub : box;
        migrate(db, "worktree", { machineId, globalRoot: join(root, mode, machineId) });
        const proof = readRoot(db, project, "parent");
        if (side === "home") {
          if (proof.kind !== "home") throw new Error("Expected a home proof");
          const expectedThrough = mode === "empty" ? 3 : 7;
          const inserted = db.prepare("SELECT change_id FROM roam_changes WHERE seq>3 ORDER BY seq").pluck().all();
          expect(proof.value).toMatchObject({ after: 3, through: expectedThrough, ids: inserted });
          expect(inserted).toHaveLength(mode === "empty" ? 0 : 4);
          expect(proof.value.count).toBe(selected.length);
          expect(proof.value.result).not.toBe(zeroDigest);
          expect(proof.value.rows).not.toBe(zeroDigest);
          expect(proof.value.envelopes).toHaveLength(inserted.length);
          expect(proof.value.envelopes).not.toContain(zeroDigest);
          expect(proof.mapping).toEqual(selected.map(row => ({ instance: row.instance, id: row.id,
            session: row.session, uuid: row.uuid, digest: row.digest,
            workId: `work:${JSON.stringify(["todo", row.session, row.uuid])}`, number: 1 })));
        } else {
          expect(proof.kind).toBe("waiting");
          for (const table of ledgerTables) expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
          expect(db.prepare("SELECT * FROM roam_changes ORDER BY seq").all()).toEqual(originalTarget);
        }
      }
      const expectedGoal = mode === "empty" ? [] : [mode === "last" ? "A" : "B"];
      expect(source.prepare("SELECT goal FROM ledger_work ORDER BY display_number").pluck().all()).toEqual(expectedGoal);
      expect(source.prepare("SELECT revision,next_number FROM ledger_owners").all()).toEqual(
        mode === "empty" ? [] : [{ revision: 1, next_number: 2 }]);
      const uuid = mode === "last" ? "a".repeat(32) : "b".repeat(32);
      const operation = JSON.stringify(["todo", "parent", uuid]);
      expect(source.prepare("SELECT id,display_number,revision,owner_revision FROM ledger_work").all()).toEqual(
        mode === "empty" ? [] : [{ id: `work:${operation}`, display_number: 1, revision: 1, owner_revision: 1 }]);
      expect(source.prepare("SELECT id,phase,source_event_id FROM ledger_events").all()).toEqual(
        mode === "empty" ? [] : [{ id: `event:${operation}`, phase: "add", source_event_id: `parent:${operation}` }]);
      expect(source.prepare("SELECT operation_id,receipt_json FROM ledger_operations").all()).toEqual(mode === "empty" ? [] : [{
        operation_id: operation, receipt_json: JSON.stringify({ id: `work:${operation}`, displayNumber: 1, revision: 1, ownerRevision: 1 }),
      }]);
      const versions = source.prepare(`SELECT c.entity,c.writer_session,c.writer_epoch,c.schema_version,
        v.change_id=c.change_id AS matches,v.deleted FROM roam_changes c
        JOIN roam_versions v ON v.entity=c.entity AND v.row_key=c.row_key WHERE c.seq>3 ORDER BY c.seq`).all();
      expect(versions).toEqual(mode === "empty" ? [] : ["ledger_owners", "ledger_work", "ledger_events", "ledger_operations"]
        .map(entity => ({ entity, writer_session: "parent", writer_epoch: 1, schema_version: 15, matches: 1, deleted: 0 })));
      expect(source.prepare("SELECT * FROM roam_changes WHERE seq<=3 ORDER BY seq").all()).toEqual(originalSource);
      expect(source.pragma("user_version")).toBe(15);
      expect(target.pragma("user_version")).toBe(15);
      const receiver = target;
      const plan = readPlan(globalDb);
      const ports: AgentPorts = { root, journal: openJournal(join(root, "journal.db")),
        config: { enabled: true, role: "box", machineId: box, hubMachineId: hub, peers: [], discoveryRoots: [],
          coreUnit: "core", syncMs: 120000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() },
        openStore(key: StoreKey) { return { db: key === "global" ? remoteGlobal : receiver,
          effects: createReplicaEffects(() => {}), policy: createExportPolicy((_, machineId) => ({ machineId, reference: "history" })) }; },
      };
      let loseReply = true;
      const round: ProofRound = { globalDb, open: () => source,
        async exchange(step) {
          checkHub(globalDb, source, step);
          const reply = receiveProof(ports, { kind: "ledger-proof", id: step.operation, machineId: box, expectedEpoch: null,
            args: { storeKey: project, step } as unknown as JsonObject });
          if (loseReply && step.kind === "verify") {
            loseReply = false;
            throw new Error("Lost verification reply");
          }
          return checkReply(step, reply, checkHub(globalDb, source, step));
        },
        async transfer(_holder, direction) {
          if (direction === "pull" || mode === "empty") return;
          const cursor = receiver.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck()
            .get(hub, home.stream) as number;
          const head = source.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
          if (cursor >= head) return;
          const artifact = await exportBatch(source, { after: 3, batchId: `v15-${mode}`, targetBytes: 65536 },
            createExportPolicy((_, machineId) => ({ machineId, reference: "history" })));
          expect(artifact.header).toMatchObject({ after: 3, through: 7, count: 4 });
          const now = Date.now();
          const batch = await validateBatch(artifact, { storeKey: project, senderMachine: hub, senderStream: home.stream, now });
          const options = { hubMachine: hub, now, effects: createReplicaEffects(() => {}),
            sessionHome: () => ({ sessionId: "parent", machineId: hub, epoch: 1, moveId: null, updatedAt: 1 }) };
          expect(applyBatch(receiver, batch, options).through).toBe(7);
          expect(applyBatch(receiver, batch, options)).toMatchObject({ through: 7, applyMs: null });
        },
      };
      await expect(proveStore(round, plan, project)).rejects.toThrow("Lost verification reply");
      const retained = get<StoreAck>(receiver, "ack", project, box);
      expect(retained?.entries[0].kind).toBe("verified");
      expect(get(globalDb, "release", project, "parent")).toBeUndefined();
      await proveStore(round, plan, project);
      expect(get(globalDb, "ack", project, box)).toEqual(retained);
      const decision = assertReleased(globalDb, project, "parent");
      expect(get(source, "release", project, "parent")).toEqual(decision);
      for (const db of [source, receiver]) {
        const ack = get<StoreAck>(db, "ack", project, pin(db).machine);
        expect(ack).toMatchObject({ cuts: [origin.home], entries: [{ kind: "verified", root: "parent", result: decision.result }] });
        expect(get(globalDb, "ack", project, pin(db).machine)).toEqual(ack);
      }
      for (const [catalog, db, machine] of [[globalDb, source, hub], [remoteGlobal, receiver, box]] as const) {
        writeRoamMachineRole(catalog, { version: 1, role: machine === hub ? "hub" : "box", machineId: machine, hubMachineId: hub });
        const stat = lstatSync(db.raw.name, { bigint: true });
        linkVerifiedStore(catalog, { key: project, file: db.raw.name, storage: machine === hub ? "native" : "private", machineId: machine,
          streamId: readScopedStoreIdentity(db).store.stream, dev: String(stat.dev), ino: String(stat.ino) });
      }
      const afterSeed = mode === "empty" ? 3 : 7;
      const seeded = seedSession(source, "parent", 1, project, 65_536, globalDb);
      expect(seeded.complete).toBe(true);
      if (seeded.through > afterSeed) {
        const artifact = await exportBatch(source, { after: afterSeed, batchId: `seed-${mode}`, targetBytes: 65_536 },
          createExportPolicy((_, machineId) => ({ machineId, reference: "history" })));
        const batch = await validateBatch(artifact, { storeKey: project, senderMachine: hub, senderStream: home.stream, now: Date.now() });
        expect(applyBatch(receiver, batch, { hubMachine: hub, now: Date.now(), effects: createReplicaEffects(() => {}),
          sessionHome: () => ({ sessionId: "parent", machineId: hub, epoch: 1, moveId: null, updatedAt: 1 }) }).through).toBe(seeded.through);
      }
      expect(moveRows(receiver, project, "parent")).toEqual(moveRows(source, project, "parent"));
      const gate = createLedgerGate(globalDb, {
        open: () => source, journal: ports.journal, syncGlobal: async () => {},
        movement: () => { throw new Error("No move yet"); },
        peer: machineId => ({ machineId, alias: "box", node: "node", pi: "pi", cli: "cli", core: "core", globalRoot: root }),
        exchange: (_peer, _key, step) => round.exchange(step),
      });
      const sessionId = "parent" as SessionId;
      const mark = () => gate({ sessionId, destinationMachine: box }, { sessionId, machineId: hub, epoch: 1,
        moveId: null, updatedAt: 1, state: "running", destination: null }, "mark");
      expect(await mark()).toMatchObject({ ok: true });
      remoteGlobal.prepare("UPDATE roam_changes SET schema_version=15 WHERE entity='session_homes'").run();
      expect(await mark()).toMatchObject({ ok: true });
      expect(() => homeHistory(remoteGlobal, hub, sessionId, decision.tip)).toThrow();
      remoteGlobal.prepare("UPDATE roam_changes SET schema_version=14 WHERE entity='session_homes'").run();
      const prior: RunningHome = { sessionId, machineId: hub, epoch: 1, updatedAt: 1, moveId: null, state: "running", destination: null };
      const moving: MovingHome = { ...prior, state: "moving", destination: box, moveId: `v0-${randomUUID()}` as RelocateId,
        epoch: 2, updatedAt: 2 };
      const stopped: StoppedHome = { ...prior, state: "stopped", machineId: box, moveId: moving.moveId, epoch: 3, updatedAt: 3 };
      for (const [before, after] of [[prior, moving], [moving, stopped]] as const) {
        globalDb.raw.transaction(() => {
          globalDb.prepare("UPDATE session_homes SET state=?, destination=?, machine_id=?, move_id=?, epoch=?, updated_at=? WHERE session_id=?")
            .run(after.state, after.destination, after.machineId, after.moveId, after.epoch, after.updatedAt, sessionId);
          advanceLineage(globalDb, before, after);
        }).immediate();
      }
      const advanced = assertReleased(globalDb, project, sessionId);
      const release = () => round.exchange({ kind: "release", version: 1, operation: randomUUID(), manifest: zeroDigest,
        generation: zeroDigest, sender: pin(source), receiver: pin(receiver), decisions: [advanced] });
      await expect(release()).rejects.toThrow();
      const suffix = await exportBatch(globalDb, { after: 1, batchId: `home-${mode}`, targetBytes: 65536 },
        createExportPolicy((_, machineId) => ({ machineId, reference: "history" })));
      const now = Date.now();
      const batch = await validateBatch(suffix, { storeKey: "global", senderMachine: hub, senderStream: pin(globalDb).stream, now });
      expect(applyBatch(remoteGlobal, batch, { hubMachine: hub, now, effects: createReplicaEffects(() => {}),
        sessionHome: () => null }).through).toBe(3);
      expect(homeHistory(remoteGlobal, hub, sessionId)).toEqual(advanced.tip);
      const arrive = () => assertLedgerArrival(remoteGlobal, receiver, hub, stopped);
      expect(arrive).not.toThrow();
      await expect(release()).resolves.toMatchObject({ kind: "release", roots: [sessionId] });
      expect(get(receiver, "release", project, sessionId)).toEqual(advanced);
      expect(arrive).not.toThrow();
      // An ordinary proof replay cannot reset a moved root to its first home.
      await proveStore(round, plan, project);
      expect(assertReleased(globalDb, project, sessionId)).toEqual(advanced);
      expect(get(receiver, "release", project, sessionId)).toEqual(advanced);
      for (const table of ledgerTables) {
        expect(target.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
          .toEqual(source.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      }
      const forward = target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck()
        .get(hub, home.stream);
      expect(forward).toBe(seeded.through);
      expect(target.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(seeded.through);
      const ledgerVersions = (db: Db) => db.prepare(`SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted
        FROM roam_versions WHERE entity LIKE 'ledger_%' ORDER BY entity,row_key`).all();
      expect(ledgerVersions(target)).toEqual(ledgerVersions(source));
      expect(ledgerVersions(target)).toHaveLength(mode === "empty" ? 0 : 4);
      expect(target.prepare("SELECT after_seq,through_seq FROM roam_receipts WHERE batch_id=?").all(`v15-${mode}`))
        .toEqual(mode === "empty" ? [] : [{ after_seq: 3, through_seq: 7 }]);
      expect(source.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck()
        .get(box, replica.stream)).toBe(3);
      const committed = get<StoreAck>(globalDb, "ack", project, box);
      const record = get<RootProof>(receiver, "root", project, sessionId);
      if (record?.kind !== "waiting" || !record.expected) throw new Error("Missing pinned installation");
      const observed = acknowledgeStore(receiver, [{ ...record.expected, result: zeroDigest }], readScopedStoreIdentity(receiver));
      expect(observed.entries[0].kind).toBe("held");
      expect(readSeedConflict(receiver, project, box, sessionId)).toBeDefined();
      expect(arrive).toThrow();
      await expect(release()).rejects.toThrow();
      await proveStore(round, plan, project);
      expect(get(receiver, "ack", project, box)).toEqual(committed);
      expect(get(globalDb, "ack", project, box)).toEqual(committed);
      expect(arrive).toThrow();
    } finally { if (source.raw.open) source.close(); if (target?.raw.open) target.close(); }
  }
});

const ledgerTables = ["ledger_owners", "ledger_work", "ledger_events", "ledger_operations"] as const;

function rowsIfPresent(db: Db, table: string): unknown[] {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    ? db.prepare(`SELECT * FROM ${table}`).all() : [];
}

function evidence(db: Db) {
  return {
    version: db.pragma("user_version"),
    schema: db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all(),
    meta: rowsIfPresent(db, "roam_meta"),
    changes: rowsIfPresent(db, "roam_changes"),
    versions: rowsIfPresent(db, "roam_versions"),
    receipts: rowsIfPresent(db, "roam_receipts"),
    cursors: rowsIfPresent(db, "roam_cursors"),
    homes: rowsIfPresent(db, "session_homes"),
    sessions: rowsIfPresent(db, "roam_sessions"),
    todos: rowsIfPresent(db, "todos"),
    ledger: ledgerTables.map(table => rowsIfPresent(db, table)),
  };
}

it.each(["gap", "presync"] as const)("holds both sides of the %s exchange before conversion", delivery => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "ledger-hold-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files = closedFiles(root, delivery);
  expect(files).toHaveLength(10);
  for (const mode of modes) {
    const pair = files.filter(entry => entry.mode === mode);
    expect(pair).toHaveLength(2);
    const home = pair.find(entry => entry.machineId === hub)!;
    const replica = pair.find(entry => entry.machineId === box)!;
    expect(home).toBeDefined();
    expect(replica).toBeDefined();
    const source = openDb(home.file, { fileMustExist: true });
    let target: Db | undefined;
    try {
      target = openDb(replica.file, { fileMustExist: true });
      const before = [evidence(source), evidence(target)];
      const identities = [home.file, replica.file].map(file => {
        const stat = statSync(file, { bigint: true });
        return { dev: stat.dev, ino: stat.ino };
      });
      if (mode !== "global") {
        const openGoals = (db: Db) => db.prepare("SELECT text FROM todos WHERE done=0 ORDER BY seq").pluck().all();
        const homeGoals = { sealed: ["B"], first: ["B"], last: ["A"], empty: [] }[mode];
        const gapGoals = { sealed: ["B"], first: ["A", "B"], last: ["A", "B"], empty: ["A"] }[mode];
        expect(openGoals(source)).toEqual(homeGoals);
        expect(openGoals(target)).toEqual(delivery === "gap" ? gapGoals : homeGoals);
      }
      for (const [db, entry] of [[source, home], [target, replica]] as const) {
        expect(db.pragma("user_version")).toBe(14);
        expect(db.prepare("SELECT machine_id AS machineId, stream_id AS stream FROM roam_meta").get())
          .toEqual({ machineId: entry.machineId, stream: entry.stream });
        let error: unknown;
        try { migrate(db, entry.scope, { machineId: entry.machineId, globalRoot: root }); }
        catch (caught) { error = caught; }
        expect.soft(error, `${delivery} ${mode} ${entry.machineId} hold`).toMatchObject({
          name: "LedgerUpgradeHold",
          hold: { code: "migration-required", machine: entry.machineId,
            store: entry.scope === "global" ? "global" : "worktree:fixture-repo:fixture-workspace",
            root: null, needs: expect.stringMatching(/\S/) },
        });
      }
      // A refused open alone is not enough: inspect each table before any v15 sync.
      const replicaCreatedRows = ledgerTables.flatMap(table => rowsIfPresent(target!, table));
      expect.soft(replicaCreatedRows, `${delivery} ${mode} replica created rows`).toEqual([]);
      expect.soft(evidence(source), `${delivery} ${mode} home preserved`).toEqual(before[0]);
      expect.soft(evidence(target), `${delivery} ${mode} replica preserved`).toEqual(before[1]);
      expect([home.file, replica.file].map(file => {
        const stat = statSync(file, { bigint: true });
        return { dev: stat.dev, ino: stat.ino };
      })).toEqual(identities);
    } finally { source.close(); target?.close(); }
  }
});
