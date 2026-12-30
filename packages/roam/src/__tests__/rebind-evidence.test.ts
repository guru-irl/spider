import { contextRelocateFixture, destination, id as stoppedSessionId, mac } from "./fixtures/stopped-relocate";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb, SCHEMA_VERSION, type Db } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import type { BatchHeader } from "@spider/db-core/roam/types";
import { createReplica, type ReplicaFixture } from "@spider/db-core/testutil";
import { openDiagnosticSnapshot } from "../diagnostic-snapshot";
import { openFreezeJournal, openJournal, pruneJournal } from "../journal";
import { savePeerState } from "../peer-state";
import { inspectRebindEvidence, readAuthoritativeHubMoveReceipt, readPendingSync, type AuthoritativeHubMoveReceipt } from "../rebind-evidence";
import { createRelocateJournal, json, recordInstalledSession, steps } from "../relocate/journal";
import { createSessionStopStore } from "../relocate/session-stop-store";
import type { StopObservation } from "../relocate/session-stop-types";
import type { CapturedSession, InstalledSession, RelocateCheckpoint, RelocateHome, RelocateId, LegacyRelocatePlan as RelocatePlan,
  RunningHome, SessionId, LegacySessionPlacement as SessionPlacement, StoppedHome } from "../relocate/types";

const HUB = "11111111-1111-4111-8111-111111111111";
const OLD = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const SESSION = "session-1" as SessionId;
const MOVE = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId;
const BATCH = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const STREAM = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const HASH = "ab".repeat(32);
const fixtures: ReplicaFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close();
});

function fixture(machineId = HUB) {
  const replica = createReplica("global", machineId);
  fixtures.push(replica);
  const globalFile = replica.db.raw.name;
  const journalFile = join(replica.root, "roam", "journal.db");
  const journal = openJournal(journalFile);
  function read<T>(inspect: (snapshots: Parameters<typeof inspectRebindEvidence>[0]["snapshots"]) => T): T {
    const global = openDiagnosticSnapshot(globalFile);
    try {
      const journal = openDiagnosticSnapshot(journalFile);
      try { return inspect({ global, journal }); }
      finally { journal?.close(); }
    } finally { global?.close(); }
  }
  function mutateJournal(write: (db: Db) => void): void {
    const writer = openDb(journalFile, { fileMustExist: true });
    try { write(writer); }
    finally { writer.close(); }
  }
  return { db: replica.db, journal, journalFile, read, mutateJournal };
}

type Fixture = ReturnType<typeof fixture>;

function inspectHub(f: Fixture) {
  return f.read(snapshots => inspectRebindEvidence({ snapshots, oldMachineId: OLD, hubMachineId: HUB, scope: "hub" }));
}

function savePull(f: Fixture, machineId: string, id = BATCH, schema = 15) {
  const header: BatchHeader = { protocol: 1, schema: SCHEMA_VERSION, batchId: id, storeKey: "global", senderMachine: machineId,
    senderStream: STREAM, after: 4, through: 5, count: 1 };
  savePeerState(f.db, machineId, { failures: 0, pulled: false, targetBytes: 1024, pending: {
    "pull:global": { id, key: "global", after: 4, targetBytes: 1024, batch: null, exported: { header: { ...header, schema } } },
  } });
  return header;
}

function beginAccept(f: Fixture, header: BatchHeader) {
  f.journal.begin({ id: `accept-${header.batchId}`, machineId: HUB, kind: "sync-accept", expectedEpoch: null,
    args: { header: { ...header }, sha256: HASH } });
}

function saveHome(f: Fixture, home: RelocateHome): void {
  f.db.prepare(`INSERT OR REPLACE INTO session_homes (session_id, machine_id, epoch, move_id, updated_at, state, destination)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(home.sessionId, home.machineId, home.epoch, home.moveId, home.updatedAt, home.state, home.destination);
}

function plan(source = OLD, destination = HUB): RelocatePlan {
  function placement(machineId: string): SessionPlacement {
    const root = `/fixture/${machineId}`;
    return { sessionId: SESSION, machineId, repoKey: "demo", workspaceId: "work", repository: `${root}/repo`,
      cwd: `${root}/checkout`, file: `${root}/session.jsonl`, stores: ["global", "worktree:demo:work"], historyMachine: source };
  }
  return { moveId: MOVE, source: { sessionId: SESSION, machineId: source, epoch: 5, updatedAt: 100, moveId: null,
    state: "running", destination: null }, sourcePlacement: placement(source), destinationPlacement: placement(destination),
    destinationPrerequisites: [], startedAt: 200 };
}

function capture(p: RelocatePlan): CapturedSession {
  const { file, cwd, repoKey, workspaceId } = p.sourcePlacement;
  const objectId = "a".repeat(40);
  return {
    session: { file, cwd, sessionId: SESSION, leaf: file, size: 1, sha256: HASH, historySha256: HASH, artifactId: "transcript" },
    workspace: { root: cwd, repoKey, workspaceId, moveId: p.moveId, stage: "final", head: objectId, indexTree: objectId,
      workingTree: objectId, branch: "refs/heads/demo", objectFormat: "sha1", relativeCwd: "", sparsePatterns: null,
      worktreeConfig: null, droppedConfigKeys: [], normalization: { autocrlf: null, eol: null },
      sparse: { enabled: false, cone: null }, refs: ["refs/heads/demo"], prerequisites: [],
      bundle: { kind: "ready", artifactId: "bundle", byteLength: 1 } },
    transcriptArtifact: { id: "transcript", kind: "session", byteLength: 1, sha256: HASH, chunks: [{ index: 0, rawLength: 1, sha256: HASH }] },
    bundleArtifact: { id: "bundle", kind: "workspace", byteLength: 1, sha256: HASH, chunks: [{ index: 0, rawLength: 1, sha256: HASH }] },
  };
}

function finishedCheckpoint(p: RelocatePlan): RelocateCheckpoint & { result: NonNullable<RelocateCheckpoint["result"]>; installed: InstalledSession } {
  const captured = capture(p);
  const placement = p.destinationPlacement;
  const home: RunningHome = { sessionId: SESSION, machineId: placement.machineId, epoch: 7, state: "running",
    destination: null, moveId: p.moveId, updatedAt: 200 };
  const terminal = "demo-terminal";
  return { plan: p, completed: steps, captured, installed: { placement, session: { ...captured.session, file: placement.file, cwd: placement.cwd } },
    terminal, result: { home, placement, terminal, moveId: p.moveId, disposition: "relocated" } };
}

async function saveCompleted(f: Fixture, p: RelocatePlan) {
  const journal = createRelocateJournal(f.journal, HUB);
  await journal.save({ plan: p, completed: ["check"], captured: null, installed: null, terminal: null, result: null });
  const finished = finishedCheckpoint(p);
  saveHome(f, finished.result.home);
  await journal.save(finished);
  return finished;
}

function hubReceipt(f: Fixture) {
  return f.read(snapshots => readAuthoritativeHubMoveReceipt(snapshots, HUB, MOVE));
}

function inspectBox(box: Fixture, hubMoves: readonly AuthoritativeHubMoveReceipt[], ownerState: "absent" | "present" | "unknown" = "absent") {
  return box.read(snapshots => inspectRebindEvidence({ snapshots, oldMachineId: OLD, hubMachineId: HUB,
    scope: "box", hubMoves, ownerState }));
}

const NEXT_MOVE = "v0-dddddddd-dddd-4ddd-8ddd-dddddddddddd" as RelocateId;

async function participant(role: "source" | "destination") {
  const hub = fixture();
  const box = fixture(OLD);
  const p = role === "source" ? plan(OLD, OTHER) : plan(OTHER, OLD);
  const finished = await saveCompleted(hub, p);
  // In the destination case a later move took the home away from this box.
  const current = role === "source" ? finished.result.home :
    { ...finished.result.home, epoch: 9, machineId: HUB, moveId: NEXT_MOVE, updatedAt: 300 };
  saveHome(hub, current);
  saveHome(box, current);
  box.journal.begin({ id: MOVE, machineId: HUB, expectedEpoch: p.source.epoch, kind: "relocate-v0", args: json({ plan: p }) });
  if (role === "source") box.journal.record(MOVE, "relocate-capture", json({ captured: capture(p) }));
  else {
    box.journal.record(MOVE, "relocate-incoming", json({ plan: p, expectedKey: "worktree:demo:work" }));
    recordInstalledSession(box.journal, MOVE, finished.installed);
    writeLocal(box.db, "relocate-managed", SESSION, p.destinationPlacement);
  }
  const receipt = hubReceipt(hub);
  if (!receipt) throw new Error("fixture lacks an authoritative move receipt");
  return { hub, box, receipt, current };
}

function logicalSnapshot(f: Fixture) {
  return f.read(({ global, journal }) => {
    if (!global || !journal) throw new Error("fixture snapshots are missing");
    return {
      homes: global.prepare("SELECT * FROM session_homes ORDER BY session_id").all(),
      cursors: global.prepare("SELECT * FROM roam_cursors ORDER BY peer_machine, peer_stream").all(),
      operations: journal.prepare("SELECT * FROM roam_operations ORDER BY operation_id").all(),
      actions: journal.prepare("SELECT * FROM roam_operation_actions ORDER BY seq").all(),
    };
  });
}
const hasHomes = { kind: "blocked", reason: "rebind-peer-has-homes" };
const inFlight = { kind: "blocked", reason: "rebind-move-in-flight" };
const incomplete = { kind: "blocked", reason: "rebind-operation-incomplete" };
const unknown = { kind: "unknown", reason: "rebind-pending" };
const clear = { kind: "clear" };

describe("hub retirement evidence", () => {
  it.each(["running", "stopped", null] as const)("blocks a %s home on the old UUID", state => {
    const f = fixture();
    f.db.prepare(`INSERT INTO session_homes (session_id, machine_id, epoch, move_id, updated_at, state, destination)
      VALUES ('session-1', ?, 1, NULL, 100, ?, NULL)`).run(OLD, state);
    expect(inspectHub(f)).toEqual(hasHomes);
  });

  it("clears when the only home names a different UUID", () => {
    const f = fixture();
    f.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, updated_at) VALUES ('session-1', ?, 1, 100)").run(OTHER);
    expect(inspectHub(f)).toEqual(clear);
  });

  it.each([
    ["from the old UUID", OLD, OTHER],
    ["to the old UUID", OTHER, OLD],
    ["between other machines", OTHER, HUB],
  ] as const)("blocks a moving home %s", (_label, machineId, destination) => {
    const f = fixture();
    saveHome(f, { sessionId: SESSION, machineId, epoch: 6, moveId: MOVE, updatedAt: 200, state: "moving", destination });
    expect(inspectHub(f)).toEqual(inFlight);
  });

  it("blocks an authoritative v0 move between other machines before the home CAS", async () => {
    const f = fixture();
    const pending = plan(OTHER, HUB);
    saveHome(f, pending.source);
    await createRelocateJournal(f.journal, HUB).save({ plan: pending, completed: ["check"], captured: null, installed: null, terminal: null, result: null });
    expect(inspectHub(f)).toEqual(inFlight);
  });

  it("blocks an unfinished legacy move row", () => {
    const f = fixture();
    f.journal.begin({ id: "legacy-move", kind: "move", machineId: HUB, expectedEpoch: null,
      args: { sessionId: SESSION, destinationMachine: OTHER } });
    expect(inspectHub(f)).toEqual(inFlight);
  });

  it("pins a schema 14 pending batch while cleaning other settled receipts", async () => {
    const f = fixture();
    savePull(f, OLD, BATCH, 14);
    const pinned = `accept-${BATCH}`, other = `accept-${STREAM}`;
    for (const id of [pinned, other]) {
      f.journal.begin({ id, machineId: HUB, kind: "sync-accept", expectedEpoch: null, args: {} });
      f.journal.record(id, "done", {});
    }
    f.mutateJournal(db => db.prepare("UPDATE roam_operations SET completed_at=1,released=1 WHERE operation_id IN (?,?)").run(pinned, other));
    const { batchIds } = readPendingSync(f.db, HUB);
    expect(batchIds.has(BATCH)).toBe(true);
    expect(await pruneJournal(f.journalFile, 1000, "hub", batchIds, () => false)).toBe(1);
    expect(f.journal.lookupOperation(pinned)?.state).toBe("done");
    expect(f.journal.lookupOperation(other)).toBeNull();
    expect(inspectHub(f)).toEqual(incomplete);
  });

  it.each([0, 1.5, "14", SCHEMA_VERSION + 1])("rejects pending schema %s", schema => {
    const f = fixture();
    savePull(f, OLD, BATCH, schema as number);
    expect(() => readPendingSync(f.db, HUB)).toThrow();
  });

  it("blocks a pending sync batch on the old UUID without a journal operation", () => {
    const f = fixture();
    savePull(f, OLD);
    expect(inspectHub(f)).toEqual(incomplete);
  });

  it.each([[OLD, incomplete], [OTHER, clear]] as const)("attributes a hub-owned sync accept to its pending peer %s", (peer, result) => {
    const f = fixture();
    beginAccept(f, savePull(f, peer));
    expect(inspectHub(f)).toEqual(result);
  });

  it("does not attribute a sync accept to a different batch for the same store", () => {
    const f = fixture();
    const header = savePull(f, OTHER);
    beginAccept(f, { ...header, batchId: STREAM });
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("refuses attribution when two peers claim the same pending batch", () => {
    const f = fixture();
    beginAccept(f, savePull(f, OTHER));
    savePull(f, OLD);
    expect(inspectHub(f)).toEqual(unknown);
  });

  it.each([[OLD, incomplete], [OTHER, clear]] as const)("attributes an outbound artifact transfer to its journaled endpoint %s", (peer, result) => {
    const f = fixture();
    f.journal.begin({ id: "send-demo", kind: "artifact-transfer", machineId: peer, expectedEpoch: null,
      args: { artifactId: "demo", sha256: HASH } });
    expect(inspectHub(f)).toEqual(result);
  });

  it("clears when the only pending operation is provision on a different box", () => {
    const f = fixture();
    f.journal.begin({ id: "provision-demo", kind: "provision", machineId: OTHER, expectedEpoch: null, args: {} });
    expect(inspectHub(f)).toEqual(clear);
  });

  it("does not infer an artifact sender from a different receiver", () => {
    const f = fixture();
    f.journal.begin({ id: "assemble-demo", kind: "assemble", machineId: OTHER, expectedEpoch: null,
      args: { sourceMachine: OLD, transferId: "send-demo", artifactId: "demo", sha256: HASH } });
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("leaves a pending mirror without its matching journal row unattributed", () => {
    const f = fixture();
    writeLocal(f.db, "sync-mirror", HASH, BATCH);
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("leaves an unattributable hub-owned artifact pending even when an action mentions another UUID", () => {
    const f = fixture();
    f.journal.begin({ id: "incoming-demo", kind: "artifact-transfer", machineId: HUB, expectedEpoch: null, args: {} });
    f.journal.record("incoming-demo", "note", { detail: OTHER });
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("returns pending for a malformed stored terminal result", () => {
    const f = fixture();
    f.journal.begin({ id: "bad-result", kind: "artifact-transfer", machineId: OLD, expectedEpoch: null, args: {} });
    f.mutateJournal(writer => writer.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id='bad-result'").run("{truncated"));
    expect(inspectHub(f)).toEqual(unknown);
  });

  it.each([["missing", incomplete], ["stale epoch", incomplete], ["exact", clear]] as const)(
    "uses %s exit proof for the old UUID displaced by force-home", (proof, result) => {
      const f = fixture();
      const expected = plan().source;
      const committed: StoppedHome = { ...expected, machineId: HUB, epoch: 6, state: "stopped", updatedAt: 200 };
      saveHome(f, committed);
      const local: StopObservation = { sessionId: SESSION, machineId: HUB, home: committed, bootId: "fixture-boot",
        observedAt: 210, evidence: { kind: "confirmed", owner: null } };
      const displaced: StopObservation = { ...local, machineId: OLD,
        home: proof === "stale epoch" ? { ...committed, epoch: 5 } : committed };
      createSessionStopStore(f.db).write({ action: "force", operationId: "force-demo", expected, committed,
        contactReason: null, mode: "graceful", displaced: [OLD], observations: proof === "missing" ? [local] : [local, displaced] });
      expect(inspectHub(f)).toEqual(result);
    },
  );

  it.each([[OLD, null, incomplete], [OLD, 300, clear], [OTHER, null, clear]] as const)(
    "checks a Start on %s with observation %s independently of a later home", (machineId, observedAt, result) => {
      const f = fixture();
      const expected: StoppedHome = { ...plan(machineId).source, state: "stopped" };
      const committed: RunningHome = { ...expected, state: "running", epoch: 6, updatedAt: 200 };
      saveHome(f, { ...committed, machineId: HUB, epoch: 8, moveId: MOVE, updatedAt: 400 });
      createSessionStopStore(f.db).write({ action: "start", operationId: "start-demo", expected, committed, observedAt, contactReason: null });
      expect(inspectHub(f)).toEqual(result);
    },
  );

  it("does not trust a well-formed result column without a matching done action", () => {
    const f = fixture();
    f.journal.begin({ id: "missing-done", kind: "artifact-transfer", machineId: OLD, expectedEpoch: null, args: {} });
    f.mutateJournal(writer => writer.prepare("UPDATE roam_operations SET result_json='{}' WHERE operation_id='missing-done'").run());
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("keeps a corrupt pending action from proving another peer is unrelated", () => {
    const f = fixture();
    f.journal.begin({ id: "bad-action", kind: "artifact-transfer", machineId: OTHER, expectedEpoch: null, args: {} });
    f.journal.record("bad-action", "layout", {});
    f.mutateJournal(writer => writer.prepare("UPDATE roam_operation_actions SET result_json='[]' WHERE operation_id='bad-action'").run());
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("treats a hub freeze without an attributable move as pending", () => {
    const f = fixture();
    openFreezeJournal(f.journalFile).beginFreeze(SESSION, "legacy-freeze", 5);
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("treats a legacy home CAS without a terminal receipt as pending", () => {
    const f = fixture();
    f.db.prepare(`INSERT INTO roam_home_actions (move_id, session_id, expected_epoch, args_digest)
      VALUES ('legacy-cas', ?, 5, ?)`).run(SESSION, HASH);
    expect(inspectHub(f)).toEqual(unknown);
  });

  it("blocks an uncompleted exact launch on the old box", () => {
    const f = fixture();
    f.journal.begin({ id: "launch-demo", kind: "exact-session-launch", machineId: OLD, expectedEpoch: 5, args: { sessionId: SESSION } });
    expect(inspectHub(f)).toEqual(incomplete);
  });

  it.each([null, OTHER])("returns pending for an unreadable moving home with destination %s", destination => {
    const f = fixture();
    f.db.prepare(`INSERT INTO session_homes (session_id, machine_id, epoch, move_id, updated_at, state, destination)
      VALUES (?, ?, 6, ?, 200, 'moving', ?)`).run(SESSION, OTHER, MOVE, destination);
    expect(inspectHub(f)).toEqual(unknown);
  });
});

describe("authoritative hub move receipts", () => {
  function readStoppedMove<T>(f: Awaited<ReturnType<typeof contextRelocateFixture>>,
    read: (snapshots: Parameters<typeof inspectRebindEvidence>[0]["snapshots"]) => T): T {
    const global = openDiagnosticSnapshot(f.hub.db.raw.name);
    try {
      const journal = openDiagnosticSnapshot(join(f.hub.root, "roam", "journal.db"));
      try { return read({ global, journal }); }
      finally { journal?.close(); }
    } finally { global?.close(); }
  }

  it.each(["relocated", "undone"] as const)("accepts a real %s stopped relocation as settled", async disposition => {
    const f = await contextRelocateFixture({ stopped: true });
    const undo = disposition === "undone";
    if (undo) {
      f.faultAtCommit("before");
      expect(await f.relocate()).toMatchObject({ ok: false, step: "commit-home", home: { state: "moving" } });
    } else {
      expect(await f.relocate()).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped", epoch: 4 } } });
    }
    const reply = await f.relocate(mac);
    if (!reply.ok) throw new Error(JSON.stringify(reply));
    expect(reply.value).toMatchObject({ disposition, home: { state: "stopped", machineId: mac, epoch: undo ? 4 : 6 } });
    readStoppedMove(f, snapshots => {
      expect(readAuthoritativeHubMoveReceipt(snapshots, mac, reply.value.moveId!)).toEqual({
        hubMachineId: mac, operationId: reply.value.moveId, disposition, settledHome: reply.value.home,
        sourceMachineId: undo ? mac : destination, destinationMachineId: undo ? destination : mac, sourceEpoch: undo ? 2 : 4,
        planDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(inspectRebindEvidence({ snapshots, oldMachineId: destination, hubMachineId: mac, scope: "hub" })).toEqual(clear);
    });
  });

  it("blocks a real unfinished stopped relocation without a result or done action", async () => {
    const f = await contextRelocateFixture({ stopped: true });
    // The home can commit before the terminal checkpoint is written.
    const writer = openDb(join(f.hub.root, "roam", "journal.db"), { fileMustExist: true });
    try {
      writer.exec(`CREATE TRIGGER interrupt_stopped_result BEFORE INSERT ON roam_operation_actions
        WHEN NEW.action = 'relocate-checkpoint' AND json_type(NEW.result_json, '$.checkpoint.result') = 'object'
        BEGIN SELECT RAISE(ABORT, 'fixture interrupted terminal checkpoint'); END`);
    } finally { writer.close(); }
    expect(await f.relocate()).toMatchObject({ ok: false, step: "commit-home" });
    const home = await f.runtime.homes.read(stoppedSessionId);
    expect(home).toMatchObject({ state: "stopped", machineId: destination, epoch: 4 });
    readStoppedMove(f, snapshots => {
      expect(snapshots.journal?.prepare("SELECT result_json FROM roam_operations WHERE operation_id=?").get(home!.moveId!))
        .toEqual({ result_json: null });
      expect(snapshots.journal?.prepare("SELECT 1 FROM roam_operation_actions WHERE operation_id=? AND action='done'").get(home!.moveId!))
        .toBeUndefined();
      expect(readAuthoritativeHubMoveReceipt(snapshots, mac, home!.moveId!)).toBeNull();
      expect(inspectRebindEvidence({ snapshots, oldMachineId: destination, hubMachineId: mac, scope: "hub" })).toEqual(inFlight);
    });
  });

  it("exports the validated move binding and current settled home without paths or raw actions", async () => {
    const f = fixture();
    const finished = await saveCompleted(f, plan(OLD, OTHER));
    expect(hubReceipt(f)).toEqual({ hubMachineId: HUB, operationId: MOVE, planDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      sourceMachineId: OLD, destinationMachineId: OTHER, sourceEpoch: 5, disposition: "relocated", settledHome: finished.result.home });
  });

  it("does not turn a settled home and a nonterminal checkpoint into a move receipt", async () => {
    const f = fixture();
    const { result, ...checkpoint } = finishedCheckpoint(plan(OLD, OTHER));
    saveHome(f, result.home);
    await createRelocateJournal(f.journal, HUB).save({ ...checkpoint, completed: steps.slice(0, 7), terminal: null, result: null });
    expect(hubReceipt(f)).toBeNull();
    expect(inspectHub(f)).toEqual(inFlight);
  });

  it("requires the terminal result to match the checkpoint", async () => {
    const f = fixture();
    await saveCompleted(f, plan(OLD, OTHER));
    f.mutateJournal(writer => writer.prepare("UPDATE roam_operations SET result_json='{}' WHERE operation_id=?").run(MOVE));
    expect(hubReceipt(f)).toBeNull();
  });

  it("does not publish a terminal receipt when the authoritative epoch is stale", async () => {
    const f = fixture();
    const finished = await saveCompleted(f, plan(OLD, OTHER));
    saveHome(f, { ...finished.result.home, epoch: 6 });
    expect(hubReceipt(f)).toBeNull();
  });
});

describe("box participant retirement evidence", () => {
  it.each(["source", "destination"] as const)("accepts exact settled %s residue without changing either DB", async role => {
    const { hub, box, receipt } = await participant(role);
    const before = [logicalSnapshot(hub), logicalSnapshot(box)];
    expect(inspectBox(box, [receipt])).toEqual(clear);
    expect([logicalSnapshot(hub), logicalSnapshot(box)]).toEqual(before);
    expect(box.journal.lookupOperation(MOVE)?.state).toBe("pending");
  });

  it.each([
    ["missing receipt", (_r: AuthoritativeHubMoveReceipt) => []],
    ["different operation ID", (r: AuthoritativeHubMoveReceipt) => [{ ...r, operationId: NEXT_MOVE }]],
    ["different plan digest", (r: AuthoritativeHubMoveReceipt) => [{ ...r, planDigest: HASH }]],
    ["different source epoch", (r: AuthoritativeHubMoveReceipt) => [{ ...r, sourceEpoch: 4 }]],
    ["foreign hub", (r: AuthoritativeHubMoveReceipt) => [{ ...r, hubMachineId: OTHER }]],
  ] as const)("will not exempt a participant with %s", async (_label, receipts) => {
    const { box, receipt } = await participant("source");
    expect(inspectBox(box, receipts(receipt))).toEqual(unknown);
  });

  it("does not accept a matching local home with the wrong move ID at the terminal epoch", async () => {
    const { box, receipt, current } = await participant("source");
    const conflicting = { ...current, moveId: NEXT_MOVE };
    saveHome(box, conflicting);
    expect(inspectBox(box, [{ ...receipt, settledHome: conflicting }])).toEqual(unknown);
  });

  it("does not accept an invalid hub identity even without participant rows", () => {
    const box = fixture(OLD);
    expect(box.read(snapshots => inspectRebindEvidence({ snapshots, oldMachineId: OLD, hubMachineId: "unverified", scope: "box",
      hubMoves: [], ownerState: "absent" }))).toEqual(unknown);
  });

  it("will not exempt a participant with a stale local settled epoch", async () => {
    const { box, receipt, current } = await participant("source");
    saveHome(box, { ...current, epoch: 6 });
    expect(inspectBox(box, [receipt])).toEqual(unknown);
  });

  it("blocks a matching destination participant that still holds its incoming pointer", async () => {
    const { box, receipt } = await participant("destination");
    writeLocal(box.db, "relocate-incoming", "worktree:demo:work", { moveId: MOVE });
    expect(inspectBox(box, [receipt])).toEqual(incomplete);
  });

  it.each([["present", incomplete], ["unknown", unknown]] as const)("will not exempt a participant with %s owner proof", async (owner, result) => {
    const { box, receipt } = await participant("source");
    expect(inspectBox(box, [receipt], owner)).toEqual(result);
  });

  it.each([["freezing", incomplete], ["aborted", clear]] as const)("distinguishes a %s local freeze", (state, result) => {
    const box = fixture(OLD);
    const freeze = openFreezeJournal(box.journalFile);
    freeze.beginFreeze(SESSION, "legacy-freeze", 5);
    if (state === "aborted") {
      freeze.advanceFreeze(SESSION, "legacy-freeze", 5, "aborting");
      freeze.advanceFreeze(SESSION, "legacy-freeze", 5, "aborted");
    }
    expect(inspectBox(box, [])).toEqual(result);
  });

  it("blocks a matching participant with unpublished local workspace mapping", async () => {
    const { box, receipt } = await participant("destination");
    const identity = JSON.stringify(["demo", "work"]);
    writeLocal(box.db, "mapping-intent", JSON.stringify(["workspace", identity]), {
      kind: "workspace", identity, store_key: "worktree:demo:work", target_path: "/fixture/checkout", command_json: null, attempt_id: BATCH,
    });
    expect(inspectBox(box, [receipt])).toEqual(incomplete);
  });

  it("does not clear when a local managed placement lacks its home proof", () => {
    const box = fixture(OLD);
    writeLocal(box.db, "relocate-managed", SESSION, plan().sourcePlacement);
    expect(inspectBox(box, [])).toEqual(unknown);
  });

  it.each([["queued", incomplete], ["checking", incomplete], ["confirmed", clear]] as const)("reads a %s local Stop proof for a displaced copy", (kind, result) => {
    const box = fixture(OLD);
    const home: StoppedHome = { ...plan().source, machineId: HUB, state: "stopped", epoch: 6, updatedAt: 200 };
    saveHome(box, home);
    writeLocal(box.db, "relocate-stop-mode", SESSION, { home, mode: "hard" });
    if (kind !== "queued") writeLocal(box.db, "relocate-stop-proof", SESSION, { home, bootId: "fixture-boot", observedAt: 210,
      capture: null, evidence: kind === "checking" ? { kind } : { kind, owner: null } });
    expect(inspectBox(box, [])).toEqual(result);
  });
});
