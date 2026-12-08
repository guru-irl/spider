import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { migrate, openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import { sessionRowsActive } from "@spider/db-core/roam/layout";
import { seedSession } from "@spider/db-core/roam/seed";
import type { ExportPolicy, RecordChange } from "@spider/db-core/roam/types";
import { main } from "../cli";
import { DEFAULT_LIMITS, disabledIntercom, type RoamConfig, type SessionRowReleaseArgs,
  type SessionRowReleaseHome, type SessionRowReleasePin, type SessionRowReleaseResult, type Transport } from "../contracts";
import * as controls from "../production-controls";
import type { SessionRowActivationPorts, SessionRowActivationControl, SessionRowApplyWork, SessionRowDecisionDivergence } from "../production-controls";
import type { SessionRowFleetSource } from "../remote-observations";
import { sessionRowReleaseDigest as digest, sessionRowReleaseHold } from "../session-row-activation";
import * as stores from "../stores";
import { countFixtureRemovals, fixtureReceipt, fixtureReceiptSchema, fixtureStep, optionalIndex, proveFixtureUnprepared,
  runFixtureLayout } from "./fixtures/session-row-campaign-layout";
import pinned from "./fixtures/session-row-release.json";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hubId = uuid(1), boxId = uuid(2);
const releaseId = uuid(10), removalId = uuid(13);
const original = { body: "A", delivery: "D1:3" }, winner = { body: "B", delivery: "D1:7" };
function stop(): never { throw new Error("Unexpected fixture operation"); }
const fact = (value: unknown) => digest("fixture", value);
const instance = (machineId: string): SessionRowReleasePin => ({ machineId, storeKey: "worktree:fixture:main",
  streamId: machineId === hubId ? uuid(11) : uuid(12), instanceDigest: fact(machineId) });
const hubPin = instance(hubId), boxPin = instance(boxId);
const awayHome = pinned.context.home as SessionRowReleaseHome;
const localHome = { ...awayHome, machineId: hubId, sessionId: "session-local", moveId: null };
const archiveKey = `${awayHome.sessionId}/1`;
const localKey = `${localHome.sessionId}/1`;
const owners = new Map([[hubId, localHome], [boxId, awayHome]]);
const policy: ExportPolicy = { encode: (_entity, body) => body };
type PrepareInput = Omit<SessionRowReleaseArgs, "target" | "request"> & { target: SessionRowReleasePin;
  request: Extract<SessionRowReleaseArgs["request"], { action: "prepare-store" }> };
type CorePrepare = (db: Db, args: PrepareInput, guard: () => void, options: { lockBudgetMs: number }) => unknown;
type PrepareLimits = { lockBudgetMs: number; ownerBusyWaitMs: number };

function fleet() {
  const build = { sha: "1".repeat(40), builtAt: "2026-12-01T00:00:00.000Z", version: "1.2.3" };
  const participants = Array.from({ length: 8 }, (_, i) => {
    const role = i === 0 ? "hub" as const : "box" as const;
    const kind = i === 0 ? "hub" as const : "supervisor" as const;
    return { machineId: uuid(i + 1), role, routeDigest: i === 0 ? null : fact(`route:${i}`),
      archiveSha256: fact(`archive:${i}`), cliSha256: fact(`cli:${i}`), build, loadedArtifacts: { [kind]: fact(kind) } };
  });
  const manifest = { version: 1, hubMachineId: hubId, undoEvidenceManifestDigest: fact("undo"), participants };
  const config: RoamConfig = { role: "hub", machineId: hubId, hubMachineId: hubId, enabled: true, discoveryRoots: [],
    syncMs: 1000, coreUnit: "fixture", intercom: disabledIntercom(), limits: { ...DEFAULT_LIMITS },
    peers: participants.slice(1).map(entry => ({ machineId: entry.machineId, alias: "fixture-peer", core: "fixture-core",
      node: "/fixture/node", pi: "/fixture/pi", cli: "/fixture/cli", globalRoot: "/fixture/box" })) };
  const offline = new Set<string>();
  const transport: Transport = { async resolve(peer) { return peer; }, exec: stop, run: stop, read: stop, write: stop, bootstrapProbe: stop };
  const source: SessionRowFleetSource = { manifest, approvedManifestDigest: digest("manifest", manifest), transport,
    readConfig: () => config, now: () => 1, isRevoked: () => false,
    async observe({ machineId }) {
      const entry = participants.find(row => row.machineId === machineId);
      if (!entry || offline.has(machineId)) return null;
      const kind = entry.role === "hub" ? "hub" : "supervisor";
      const process = { kind, pid: 100, startIdentity: "fixture-start" } as const;
      const routeGeneration = entry.routeDigest === null ? null : "fixture-connection", bootIdentity = "fixture-boot";
      const census = { complete: true, digest: fact(`census:${machineId}`), processes: [process], holders: [], registrations: [] };
      const { loadedArtifacts: _, build, ...installed } = entry;
      return { member: { ...installed, routeGeneration, bootIdentity, sessionRowReleaseV1: 1, censusDigest: census.digest,
        processes: [{ ...process, build, artifactSha256: fact(kind) }] }, routeDigest: entry.routeDigest, routeGeneration,
        bootIdentity, census, isCurrent: () => !offline.has(machineId) };
    },
  };
  return { source, config, offline };
}

function privateRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), "row-campaign-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return realpathSync(directory);
}

function fixture() {
  const root = privateRoot(), { source, config, offline } = fleet();
  const statePath = join(root, "roam", "release-p", "state.json");
  const file = (pin: SessionRowReleasePin) => join(root, `${pin.streamId}.db`);
  function sql<T>(pin: SessionRowReleasePin, run: (db: Db) => T, readOnly = false): T {
    const db = readOnly ? openDbReadOnly(file(pin)) : openDb(file(pin), { fileMustExist: true, checkpointOnClose: false });
    if (!db) throw new Error("Missing private fixture store");
    try { return run(db); } finally { db.close(); }
  }
  function createStore(pin: SessionRowReleasePin, home?: SessionRowReleaseHome) {
    const db = openDb(file(pin), { checkpointOnClose: false });
    try {
      migrate(db, "worktree", { machineId: pin.machineId, globalRoot: root });
      db.prepare("UPDATE roam_meta SET store_key=?,stream_id=? WHERE id=1").run(pin.storeKey, pin.streamId);
      db.exec(`CREATE TABLE archive (key TEXT PRIMARY KEY, body TEXT NOT NULL, delivery TEXT NOT NULL);
        CREATE TABLE restored (marker TEXT PRIMARY KEY); ${fixtureReceiptSchema}`);
      if (home) {
        db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(home.sessionId, pin.machineId);
        seedSession(db, home.sessionId, home.homeEpoch, pin.storeKey, 64 * 1024);
      }
    } finally { db.close(); }
  }
  for (const pin of [hubPin, boxPin]) createStore(pin, owners.get(pin.machineId)!);
  const futureLinks = new Map<string, SessionRowReleasePin>();
  const linkedInstance = (pin: SessionRowReleasePin) => {
    const path = file(pin), stat = lstatSync(path, { bigint: true });
    return digest("link", [pin.storeKey, pin.machineId, pin.streamId, "private", path, String(stat.dev), String(stat.ino)]);
  };
  function future() {
    const pin: SessionRowReleasePin = { ...boxPin, storeKey: "worktree:fixture:future", streamId: uuid(91) };
    createStore(pin);
    pin.instanceDigest = linkedInstance(pin);
    futureLinks.set(pin.storeKey, pin);
    return pin;
  }
  const read = (pin: SessionRowReleasePin, table: "decisions" | "archive" | "emitted", key = archiveKey) => sql(pin, db => {
    if (table === "archive") return db.prepare("SELECT body,delivery FROM archive WHERE key=?").get(key) as typeof original | undefined;
    const select = table === "decisions" ? `SELECT json_extract(answer_json,'$.text') AS body, 'D'||number||':'||answer_seq AS delivery
      FROM decisions WHERE roam_key=?` : `SELECT json_extract(json_extract(body_json,'$.answer_json'),'$.text') AS body,
      'D'||json_extract(body_json,'$.number')||':'||json_extract(body_json,'$.answer_seq') AS delivery
      FROM roam_changes WHERE entity='decisions' AND row_key=? ORDER BY seq DESC LIMIT 1`;
    return db.prepare(select).get(key) as typeof original | undefined;
  }, true);
  const options = JSON.stringify([{ label: "One", effect: "First choice" }, { label: "Two", effect: "Second choice" }]);
  const put = (pin: SessionRowReleasePin, table: "decisions" | "archive", row: typeof original, key = archiveKey) => sql(pin, db => {
    if (table === "archive") db.prepare("INSERT OR REPLACE INTO archive VALUES (?,?,?)").run(key, row.body, row.delivery);
    else {
      const [id, number] = key.split("/");
      const seq = Number(row.delivery.split(":")[1]);
      db.prepare(`INSERT INTO decisions(session_id,number,title,why,question,options_json,state,created_at,updated_at,
        answer_json,answer_seq,answered_at,delivered_at) VALUES (?,?,'Fixture','Pick one','Which?',?,'answered',1,1,?,?,2,3)
        ON CONFLICT(session_id,number) DO UPDATE SET answer_json=excluded.answer_json, answer_seq=excluded.answer_seq`)
        .run(id, Number(number), options, JSON.stringify({ kind: "custom", text: row.body }), seq);
    }
  });
  put(hubPin, "decisions", original);
  put(boxPin, "decisions", winner);
  put(hubPin, "decisions", { body: "Local", delivery: "D1:1" }, localKey);
  const cut = (pin: SessionRowReleasePin) => ({ source: pin,
    through: pinned.requests.seed0.operation.args.request.seedCut.through as Extract<SessionRowReleaseArgs["request"], { action: "seed-store" }>["seedCut"]["through"],
    projectionDigest: fact(`cut:${pin.streamId}`) });
  const basis = { scope: { kind: "session" as const, home: awayHome, departureDigest: fact("away-departure") }, sourceCut: cut(hubPin) };
  const plannedScope = { target: boxPin, basis, destinationProjectionDigest: fact("before restore"), workDigest: fact("E approved scope") };
  const planBody = { manifestDigest: source.approvedManifestDigest, scopes: [plannedScope] };
  const planDigest = digest("plan", planBody);
  const divergence = (displaced: typeof original, owned: typeof winner): SessionRowDecisionDivergence => ({
    hub: hubPin, owner: boxPin, home: awayHome, rowKey: archiveKey, sourceCut: basis.sourceCut,
    displacedFingerprint: fact(displaced), winnerFingerprint: fact(owned), deliveryDigest: fact(displaced.delivery),
  });
  const plannedDivergence = divergence(original, winner);
  const receiptSetDigest = digest("receipt-set", [fact("E backup"), fact("E restore")].sort());
  const verifiedScope = { target: boxPin, basis, receiptSetDigest, verificationDigest: fact("keys, FTS, around, order, delivery, PR rows") };
  const archiveReceipt = fact("hub archive receipt bound to approved plan and winner");
  const work: SessionRowApplyWork[] = [
    { action: "prepare-store", target: hubPin, workId: uuid(20) }, { action: "prepare-store", target: boxPin, workId: uuid(21) },
    { action: "seed-store", target: boxPin, workId: uuid(22), home: awayHome, seedCut: cut(boxPin), ownerProofDigest: fact("away-owner") },
    { action: "seed-store", target: hubPin, workId: uuid(23), home: localHome, seedCut: cut(hubPin), ownerProofDigest: fact("local-owner") },
  ];
  const activationDigest = digest("activation", { manifestDigest: planBody.manifestDigest, planDigest, layoutPins: [hubPin, boxPin],
    completedScopes: [verifiedScope], archiveReceiptDigests: [archiveReceipt] });
  const readbacks: string[] = [], commits: string[] = [];
  let staleE = false, missingE = false, lostSeedAck = false, afterLastLayout: (() => void) | null = null, beforeFinal: (() => void) | null = null;
  let loseAckFor: { action: "prepare-store" | "deactivate-store"; machineId: string } | null = null;
  let unavailablePrepare = false, busyRemoval = false;
  let afterRemoval: (() => void) | null = null;
  let historyEpoch = 1, drains = 0;
  const prepareLimits: PrepareLimits = { lockBudgetMs: 5_000, ownerBusyWaitMs: 3_000 };
  const prepareBudgets: number[] = [];
  const deactivation = {
    approval: { releaseId: removalId, activationDigest },
    async readUnprepared(input: SessionRowReleaseArgs, effect: { assertCurrent(): void }) {
      effect.assertCurrent();
      return readProof(input.target as SessionRowReleasePin, proveFixtureUnprepared);
    },
  };
  function readProof<T>(pin: SessionRowReleasePin, read: (db: Db) => T) {
    return sql(pin, db => {
      const identity = db.prepare("SELECT machine_id,store_key,stream_id FROM roam_meta WHERE id=1").get();
      expect(identity).toEqual({ machine_id: pin.machineId, store_key: pin.storeKey, stream_id: pin.streamId });
      const schema = db.pragma("schema_version"), result = read(db);
      return { result, assertCurrent: () => sql(pin, current => {
        expect(current.pragma("schema_version")).toBe(schema);
        expect(current.prepare("SELECT machine_id,store_key,stream_id FROM roam_meta WHERE id=1").get()).toEqual(identity);
      }, true) };
    }, true);
  }
  const preparation = {
    async readLinked(target: SessionRowReleasePin) {
      if (!isDeepStrictEqual(futureLinks.get(target.storeKey), target) || linkedInstance(target) !== target.instanceDigest) return null;
      const assertCurrent = () => {
        expect(linkedInstance(target)).toBe(target.instanceDigest);
        expect(futureLinks.get(target.storeKey)).toEqual(target);
      };
      sql(target, db => expect(db.prepare("SELECT machine_id,store_key,stream_id FROM roam_meta WHERE id=1").get())
        .toEqual({ machine_id: target.machineId, store_key: target.storeKey, stream_id: target.streamId }), true);
      return { assertCurrent };
    },
    readUnprepared: deactivation.readUnprepared,
  };
  const ports: SessionRowActivationPorts & { deactivation?: typeof deactivation; preparation?: typeof preparation } = {
    source, approval: { releaseId, planDigest },
    lock: { identity: { pid: process.pid, startIdentity: "fixture-controller" },
      async probe(pid) { return pid === process.pid ? { kind: "live", startIdentity: "fixture-controller" } : { kind: "unknown" }; } },
    sync: { async drain() { drains++; }, async assertSettled() {} },
    deactivation, preparation,
    async readPlan(retained) {
      expect(retained === null || retained === planDigest).toBe(true);
      return { ...planBody, divergences: [plannedDivergence] };
    },
    async restoreStep(binding, effect) {
      expect(binding).toMatchObject({ releaseId, planDigest });
      effect.assertCurrent();
      if (!sql(boxPin, db => db.prepare("SELECT marker FROM restored").get())) {
        sql(boxPin, db => db.prepare("INSERT INTO restored VALUES ('verified')").run());
        put(hubPin, "archive", original);
      }
      return "complete";
    },
    async readHistory(binding) {
      expect(binding).toMatchObject({ releaseId, planDigest });
      if (missingE || !sql(boxPin, db => db.prepare("SELECT marker FROM restored").get())) return null;
      const displaced = read(hubPin, "decisions"), owned = read(boxPin, "decisions");
      const different = displaced && owned && fact(displaced) !== fact(owned) ? [divergence(displaced, owned)] : [];
      const archive = read(hubPin, "archive"), side = archive ? hubPin : boxPin;
      const retained = archive ?? read(boxPin, "archive");
      const epoch = historyEpoch;
      return { work, completedScopes: [staleE ? { ...verifiedScope, verificationDigest: fact("changed E read-back") } : verifiedScope],
        divergences: different, archives: retained && owned ? [{ store: side, decision: plannedDivergence, planDigest, receiptDigest: archiveReceipt,
          originalFingerprint: fact(retained), originalDeliveryDigest: fact(retained.delivery), currentWinnerFingerprint: fact(owned) }] : [],
        assertCurrent() { if (epoch !== historyEpoch) throw new Error("Fixture history proof changed"); } };
    },
    async readStep(input, effect) {
      effect.assertCurrent();
      const { request } = input;
      const pin = input.target as SessionRowReleasePin;
      if (!("step" in request)) stop();
      if (unavailablePrepare && pin.machineId === boxId && request.action === "prepare-store") throw new Error("Prepare outcome unknown");
      const proof = readProof(pin, db => fixtureStep(db, input));
      if (!proof.result) return null;
      readbacks.push(`${pin.machineId}:${request.action}:${request.step.index}`);
      return { receipt: proof.result, assertCurrent: proof.assertCurrent };
    },
    async execute(input, effect) {
      effect.assertCurrent();
      const { request, releaseId: receivedId, target } = input;
      if (request.action !== "prepare-store" && request.action !== "seed-store" && request.action !== "deactivate-store") stop();
      const { step } = request;
      const pin = target as SessionRowReleasePin;
      const saved: unknown = JSON.parse(readFileSync(statePath, "utf8"));
      if (request.action === "deactivate-store") {
        expect(saved).toMatchObject({ phase: "deactivating", releaseId, activationDigest });
        expect(receivedId).toBe(removalId);
        expect(request.activationDigest).toBe(activationDigest);
        if (busyRemoval && pin.machineId === boxId) return sessionRowReleaseHold(input, "busy");
      } else expect(saved).toMatchObject({ phase: request.phase === "admit" ? "verified" : "applying", releaseId: receivedId });
      const receipt = sql(pin, db => {
        if (request.action === "prepare-store" && request.phase === "admit") {
          const { prepareSessionRowStore } = stores as typeof stores & { prepareSessionRowStore?: (
            db: Db, args: PrepareInput, guard: () => void, limits: PrepareLimits, prepare: CorePrepare) => SessionRowReleaseResult };
          if (!prepareSessionRowStore) stop();
          return prepareSessionRowStore(db, { ...input, request, target: pin }, effect.assertCurrent, prepareLimits,
            (db, args, guard, options) => {
              prepareBudgets.push(options.lockBudgetMs);
              return runFixtureLayout(db, args, pin, guard, options);
            });
        }
        if (request.action !== "seed-store") return runFixtureLayout(db, input, pin, effect.assertCurrent);
        return db.raw.transaction(() => {
          // Keep the controlled seed reply atomic with the real ledger rows.
          if (step.index === 0) expect(seedSession(db, request.home.sessionId, request.home.homeEpoch, pin.storeKey, 64 * 1024).complete).toBe(true);
          const receipt = fixtureReceipt(db, input, { status: pin.machineId === boxId && step.index === 0 ? "progress" : "complete",
            proof: { home: request.home, sourceCut: request.seedCut, seedDigest: fact(step) },
            boundary: { family: "decisions", through: 1, committedRows: step.index === 0 ? 1 : 0 } });
          effect.assertCurrent();
          return receipt;
        }).immediate();
      });
      if (receipt.status === "held") return receipt;
      commits.push(`${pin.machineId}:${request.action}:${step.index}`);
      if (loseAckFor?.action === request.action && loseAckFor.machineId === pin.machineId) {
        loseAckFor = null;
        throw new Error("Synthetic interruption after the store layout commit");
      }
      if (request.action === "deactivate-store" && pin.machineId === boxId) afterRemoval?.();
      if (request.action === "prepare-store" && pin.machineId === boxId && afterLastLayout) {
        const next = afterLastLayout; afterLastLayout = null; next();
      }
      if (request.action === "seed-store" && lostSeedAck) { lostSeedAck = false; throw new Error("Synthetic crash after the store commit"); }
      if (request.action === "seed-store" && pin.machineId === hubId) beforeFinal?.();
      return receipt;
    },
  };
  async function restart() {
    // On the pinned red the public command is missing, rather than a fake command returning a hold.
    return await (controls as typeof controls & { createSessionRowActivation?: (home: string, ports: SessionRowActivationPorts) => Promise<SessionRowActivationControl> })
      .createSessionRowActivation?.(root, ports);
  }
  const cursor = (from: SessionRowReleasePin, to: SessionRowReleasePin): number => sql(to, db =>
    (db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck()
      .get(from.machineId, from.streamId) as number | undefined) ?? 0, true);
  let batches = 0;
  const relay = (control: SessionRowActivationControl, from: SessionRowReleasePin, to: SessionRowReleasePin, targetBytes = 64 * 1024) =>
    control.transfer(boxId, async (peer, assertCurrent) => {
      assertCurrent();
      expect(peer.machineId).toBe(boxId);
      const artifact = await sql(from, db => exportBatch(db, { after: cursor(from, to), targetBytes, batchId: `fixture-${++batches}` }, policy));
      const now = 5_000_000_000_000;
      const checked = await validateBatch(artifact, { storeKey: to.storeKey, senderMachine: from.machineId,
        senderStream: from.streamId, now, peerToHub: to.machineId === hubId });
      assertCurrent();
      if (artifact.header.count) sql(to, db => applyBatch(db, checked, { hubMachine: hubId, now,
        effects: createReplicaEffects(() => {}), sessionHome: id => id === awayHome.sessionId
          ? { sessionId: id, machineId: boxId, epoch: awayHome.homeEpoch, moveId: awayHome.moveId, updatedAt: 1 } : null }));
      const records = readFileSync(artifact.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line) as RecordChange);
      return { records, header: artifact.header };
    });
  return { root, ports, config, offline, statePath, planDigest, activationDigest, commits, readbacks, restart, drains: () => drains,
    read, put, sql, cursor, relay, future, futureLinks, prepareLimits, prepareBudgets,
    staleE() { staleE = true; }, missingE() { missingE = true; }, crash() { lostSeedAck = true; },
    afterLayout(fn: () => void) { afterLastLayout = fn; }, beforeFinal(fn: () => void) { beforeFinal = fn; }, changeHistory() { historyEpoch++; },
    loseAck(action: NonNullable<typeof loseAckFor>["action"], machineId: string) { loseAckFor = { action, machineId }; },
    unavailablePrepare(on: boolean) { unavailablePrepare = on; }, busyRemoval(on: boolean) { busyRemoval = on; },
    afterRemoval(fn: () => void) { afterRemoval = fn; }, removals: () => [hubPin, boxPin].map(pin => sql(pin, countFixtureRemovals, true)),
  };
}
type Fixture = ReturnType<typeof fixture>;

async function run(control: SessionRowActivationControl | undefined, ...args: string[]) {
  let output = "";
  const exit = await main(["roam", "activate-session-rows", ...args, "--json"],
    { out: text => { output += text; }, err: () => {} }, { v0: control && { sessionRowActivation: control.command } });
  return { exit, reply: output ? JSON.parse(output) as unknown : null };
}

async function restore(f: Fixture, control: SessionRowActivationControl | undefined) {
  expect(await run(control, "--restore", f.planDigest)).toEqual({ exit: 0, reply: { code: 0, status: "restored", activationDigest: f.activationDigest } });
  expect(f.commits).toEqual([]);
}

it("plans without writes and refuses a digest that the local controller did not approve", async () => {
  const f = fixture(), control = await f.restart();
  const files = readdirSync(f.root);
  expect(await run(control, "--plan")).toEqual({ exit: 0, reply: { code: 0, status: "planned", planDigest: f.planDigest } });
  expect(readdirSync(f.root)).toEqual(files);
  expect(await run(control, "--restore", fact("unapproved"))).toMatchObject({ exit: 1, reply: { reason: "plan-unapproved" } });
  expect(f.drains()).toBe(0);
  expect(f.read(hubPin, "archive")).toBeUndefined();
  expect(f.commits).toEqual([]);
});

it("refuses without a resident hub binding, or from a box", async () => {
  expect(await run(undefined, "--apply", fact("token"))).toMatchObject({ exit: 1, reply: { reason: "session-row-activation-unbound" } });
  expect(await run(undefined, "--deactivate")).toMatchObject({ exit: 1, reply: { reason: "session-row-activation-unbound" } });
  expect(await run(undefined, "--deactivate", fact("not approval"))).toMatchObject({ exit: 2, reply: { reason: "invalid-arguments" } });
  const f = fixture(), control = await f.restart();
  f.config.role = "box";
  expect(await run(control, "--restore", f.planDigest)).toMatchObject({ exit: 1, reply: { reason: "mac-hub-required" } });
  expect(f.drains()).toBe(0);
});

it.each<[string, (f: Fixture) => void, string]>([
  ["stale E read-back", f => f.staleE(), "history-unverified"],
  ["missing E completion", f => f.missingE(), "history-unverified"],
  ["no hub archive", f => f.sql(hubPin, db => db.exec("DELETE FROM archive")), "archive-mismatch"],
  ["a destination-only archive", f => { f.sql(hubPin, db => db.exec("DELETE FROM archive")); f.put(boxPin, "archive", original); }, "archive-mismatch"],
  ["a changed archived answer", f => f.put(hubPin, "archive", { ...original, body: "changed" }), "archive-mismatch"],
  ["a changed delivery identity", f => f.put(hubPin, "archive", { ...original, delivery: "D1:99" }), "archive-mismatch"],
  ["a new unarchived divergence", f => f.put(boxPin, "decisions", { ...winner, body: "new owner answer" }), "archive-mismatch"],
  ["a newly offline enrolled member", f => f.offline.add(uuid(8)), "unsupported-consumer"],
])("holds on %s before the first layout", async (_name, change, reason) => {
  const f = fixture(), control = await f.restart();
  await restore(f, control);
  change(f);
  expect(await run(control, "--apply", f.activationDigest)).toMatchObject({ reply: { status: "held", reason } });
  expect(f.commits).toEqual([]);
  expect(control!.beginAffected()).toEqual({ ok: false, reason: "release-hold" });
});

it("drains admitted sync before effects and refuses new moves and conflicting provision", async () => {
  const f = fixture(), control = await f.restart();
  type NodePromise = PromiseConstructor & { withResolvers<T>(): { promise: Promise<T>; resolve(value: T | PromiseLike<T>): void } };
  const waiting = (Promise as NodePromise).withResolvers<void>(), finish = (Promise as NodePromise).withResolvers<void>();
  f.ports.sync.drain = async () => { waiting.resolve(); await finish.promise; };
  const restoring = run(control, "--restore", f.planDigest);
  // On the pinned red the command returns before it reaches the drain.
  const checkpoint = await Promise.race([waiting.promise.then(() => "draining"), restoring.then(() => "returned")]);
  try {
    expect(checkpoint).toBe("draining");
    expect(control!.beginAffected()).toEqual({ ok: false, reason: "release-hold" });
    let provisioned = false;
    await expect(control!.withConflictingProvision(async () => { provisioned = true; })).rejects.toThrow("release-hold");
    expect(provisioned).toBe(false);
    expect(f.read(hubPin, "archive")).toBeUndefined();
  } finally { finish.resolve(); await restoring; }
  expect((await restoring).reply).toMatchObject({ status: "restored" });
});

it("holds instead of applying while an admitted home change is still unsettled", async () => {
  const f = fixture(), control = await f.restart();
  const attempt = control?.beginAffected();
  try {
    expect(await run(control, "--restore", f.planDigest)).toMatchObject({ reply: { reason: "release-work-unsettled" } });
    expect(f.read(hubPin, "archive")).toBeUndefined();
  } finally { if (attempt?.ok) attempt.finish(); }
  await restore(f, control);
});

it("rereads the private history archive at seed after the initial layout proof", async () => {
  const f = fixture(), control = await f.restart();
  await restore(f, control);
  f.afterLayout(() => f.put(boxPin, "decisions", { ...winner, body: "changed before seed" }));
  expect(await run(control, "--apply", f.activationDigest)).toMatchObject({ reply: { status: "held", reason: "archive-mismatch" } });
  expect(f.commits).toEqual([`${hubId}:prepare-store:0`, `${boxId}:prepare-store:0`]);
  expect(await f.restart().then(next => next!.beginAffected())).toEqual({ ok: false, reason: "release-hold" });
});

it("reopens committed receipts after an interruption and publishes the winner once without changing the archive", async () => {
  const f = fixture(), first = await f.restart();
  await restore(f, first);
  f.crash();
  expect(await run(first, "--apply", f.activationDigest)).toMatchObject({ exit: 3, reply: { status: "held", reason: "session-row-activation-reconcile" } });
  expect(f.read(hubPin, "decisions")).toEqual(original);
  expect(f.read(boxPin, "emitted")).toEqual(winner);
  expect(lstatSync(f.statePath).mode & 0o777).toBe(0o600);
  expect(lstatSync(join(f.root, "roam", "release-p")).mode & 0o777).toBe(0o700);
  const next = await f.restart();
  expect(next!.beginAffected()).toEqual({ ok: false, reason: "release-hold" });
  await expect(next!.transfer(boxId, stop)).rejects.toThrow("release-hold");
  expect(await run(next, "--apply", f.activationDigest)).toEqual({ exit: 0, reply: { code: 0, status: "applied", activationDigest: f.activationDigest } });
  expect(f.commits).toEqual([`${hubId}:prepare-store:0`, `${boxId}:prepare-store:0`,
    `${boxId}:seed-store:0`, `${boxId}:seed-store:1`, `${hubId}:seed-store:0`]);
  expect(f.readbacks).toContain(`${boxId}:seed-store:0`);
  expect(f.readbacks.slice(-4)).toEqual([`${hubId}:prepare-store:0`, `${boxId}:prepare-store:0`, `${boxId}:seed-store:1`, `${hubId}:seed-store:0`]);
  expect((await f.relay(next!, boxPin, hubPin)).records.map(record => record.entity)).toEqual(["sessions", "decisions"]);
  expect(f.read(hubPin, "decisions")).toEqual(winner);
  expect(f.read(hubPin, "archive")).toEqual(original);
  for (const pin of [hubPin, boxPin]) expect(f.sql(pin, db => db.prepare("SELECT count(*) FROM roam_changes WHERE entity='decisions' AND origin_machine=?")
    .pluck().get(pin.machineId), true)).toBe(1);
});

it("never opens traffic when a committed layout fails final read-back", async () => {
  const f = fixture(), control = await f.restart();
  await restore(f, control);
  f.beforeFinal(() => f.sql(hubPin, db => db.exec(`DROP INDEX ${optionalIndex}`)));
  expect(await run(control, "--apply", f.activationDigest)).toMatchObject({ exit: 3, reply: { status: "held" } });
  expect(f.commits.filter(step => step.includes("seed-store"))).toHaveLength(3);
  await expect(control!.transfer(boxId, stop)).rejects.toThrow("release-hold");
  expect(JSON.parse(readFileSync(f.statePath, "utf8"))).toMatchObject({ phase: "applying" });
});

async function activate(f: Fixture) {
  const control = await f.restart();
  await restore(f, control);
  expect(await run(control, "--apply", f.activationDigest)).toMatchObject({ exit: 0, reply: { status: "applied" } });
  return control!;
}
function deactivated(f: Fixture) {
  return { exit: 0, reply: { code: 0, status: "deactivated", activationDigest: f.activationDigest } };
}
function safeStore({ machineId, storeKey, streamId }: SessionRowReleasePin) { return { machineId, storeKey, streamId }; }
// The red must hit the real CLI. The seed-admission port is added together with the command.
function seedAdmission(control: SessionRowActivationControl) {
  return (control as SessionRowActivationControl & { beginSeed?: SessionRowActivationControl["beginAffected"] }).beginSeed?.();
}
const blocked = { ok: false, reason: "release-hold" };
const trackedPr = { key: "github:example/project/3", url: "https://github.com/example/project/pull/3" };
const report = JSON.stringify({ headline: "Kept report", done: [], now: [], next: [] });

it("returns to P-inactive and exports retained rows from each saved cursor", async () => {
  const f = fixture(), control = await activate(f);
  for (const pin of [hubPin, boxPin]) f.sql(pin, db => {
    const { sessionId } = owners.get(pin.machineId)!;
    db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES (?,1,?,1)").run(sessionId, report);
    db.prepare("INSERT INTO status_pull_requests(session_id,key,url,generation) VALUES (?,?,?,?)")
      .run(sessionId, trackedPr.key, trackedPr.url, uuid(90));
    expect(sessionRowsActive(db)).toBe(true);
  });
  const directions = [[hubPin, boxPin], [boxPin, hubPin]] as const;
  for (const [from, to] of directions) {
    expect((await f.relay(control, from, to, 1)).records.map(row => row.entity)).toEqual(["sessions"]);
    expect(f.cursor(from, to)).toBe(1);
  }
  const head = (pin: SessionRowReleasePin) => f.sql(pin, db => db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number, true);
  const before = directions.map(([from]) => head(from));
  f.staleE(); // Legitimate writes after activation need no replay of the original history cut.
  expect(await run(control, "--deactivate")).toEqual(deactivated(f));
  expect(f.removals()).toEqual([1, 1]);
  expect(seedAdmission(control)).toEqual(blocked);
  expect(await run(control, "--apply", f.activationDigest)).toMatchObject({ exit: 1, reply: { reason: "activation-unapproved" } });
  expect(directions.map(([from, to]) => [head(from), f.cursor(from, to)])).toEqual(before.map(through => [through, 1]));

  for (const [from, to] of directions) {
    const { records, header } = await f.relay(control, from, to);
    const sessionId = owners.get(from.machineId)!.sessionId;
    expect(header.after).toBe(1);
    expect(records.map(row => row.seq)).toEqual(Array.from({ length: header.count }, (_, i) => 2 + i));
    expect(records.filter(row => row.clock.machine === from.machineId).map(row => [row.entity, row.rowKey])).toEqual([
      ["decisions", `${sessionId}/1`], ["status_reports", `${sessionId}/1`], ["status_pull_requests", `${sessionId}/${trackedPr.key}`],
    ]);
    expect(f.cursor(from, to)).toBe(header.through);
    expect(f.sql(to, db => db.prepare("SELECT report_json FROM status_reports WHERE session_id=?").pluck().get(sessionId), true)).toBe(report);
    expect(f.sql(to, db => db.prepare("SELECT url FROM status_pull_requests WHERE session_id=?").pluck().get(sessionId), true)).toBe(trackedPr.url);
  }
  expect(f.read(hubPin, "decisions")).toEqual(winner);
  expect(f.read(boxPin, "decisions", localKey)).toEqual({ body: "Local", delivery: "D1:1" });
  expect(f.read(hubPin, "archive")).toEqual(original);
  expect(f.sql(hubPin, db => db.prepare("SELECT delivered_at FROM decisions WHERE roam_key=?").pluck().get(archiveKey), true)).toBe(3);

  for (const [from] of directions) {
    const { sessionId } = owners.get(from.machineId)!;
    const previous = head(from);
    f.put(from, "decisions", { body: "Stays local", delivery: "D2:19" }, `${sessionId}/2`);
    f.sql(from, db => {
      expect(sessionRowsActive(db)).toBe(false);
      expect(db.prepare("SELECT capture_enabled FROM roam_meta").pluck().get()).toBe(1);
      db.prepare("UPDATE status_reports SET created_at=2 WHERE session_id=?").run(sessionId);
      db.prepare("DELETE FROM status_pull_requests WHERE session_id=?").run(sessionId);
      db.prepare("UPDATE sessions SET name='Core still syncs' WHERE id=?").run(sessionId);
      expect(db.prepare("SELECT entity FROM roam_changes WHERE seq>? ORDER BY seq").pluck().all(previous)).toEqual(["sessions"]);
    });
    expect(f.read(from, "decisions", `${sessionId}/2`)).toEqual({ body: "Stays local", delivery: "D2:19" });
  }
  for (const [from, to] of directions) {
    expect((await f.relay(control, from, to)).records.filter(row => row.clock.machine === from.machineId).map(row => row.entity)).toEqual(["sessions"]);
    expect(f.read(to, "decisions", `${owners.get(from.machineId)!.sessionId}/2`)).toBeUndefined();
  }
  f.offline.add(boxId);
  for (const [from, to] of directions) await expect(f.relay(control, from, to)).rejects.toThrow();
});

it("reports the remaining store and resumes a removal after a lost acknowledgement", async () => {
  const f = fixture(), first = await activate(f);
  f.busyRemoval(true);
  expect(await run(first, "--deactivate")).toEqual({ exit: 3, reply: { code: 3, status: "held", reason: "busy", pending: [safeStore(boxPin)] } });
  expect(f.removals()).toEqual([1, 0]);
  expect(first.beginAffected()).toEqual(blocked);
  expect(seedAdmission(first)).toEqual(blocked);
  const next = (await f.restart())!;
  expect(next.beginAffected()).toEqual(blocked);
  await expect(f.relay(next, hubPin, boxPin)).rejects.toThrow("release-hold");
  await expect(f.relay(next, boxPin, hubPin)).rejects.toThrow("release-hold");
  expect(await run(next, "--apply", f.activationDigest)).toMatchObject({ exit: 1, reply: { reason: "activation-unapproved" } });

  f.busyRemoval(false);
  f.loseAck("deactivate-store", boxId);
  expect(await run(next, "--deactivate")).toMatchObject({ exit: 3, reply: { status: "held", pending: [safeStore(boxPin)] } });
  expect(f.removals()).toEqual([1, 1]);
  expect(next.beginAffected()).toEqual(blocked);
  const final = (await f.restart())!;
  expect(await run(final, "--deactivate")).toEqual(deactivated(f));
  expect(await run(final, "--deactivate")).toEqual(deactivated(f));
  const affected = final.beginAffected();
  expect(affected.ok).toBe(true);
  if (affected.ok) affected.finish();
  expect(f.removals()).toEqual([1, 1]);
  expect(f.commits.filter(row => row.includes("deactivate-store"))).toEqual([`${hubId}:deactivate-store:0`, `${boxId}:deactivate-store:0`]);
  expect(seedAdmission(final)).toEqual(blocked);
});

it("reconciles every possible prepare effect before removing anything after a partial apply", async () => {
  const f = fixture(), first = await f.restart();
  await restore(f, first);
  f.loseAck("prepare-store", hubId);
  expect(await run(first, "--apply", f.activationDigest)).toMatchObject({ exit: 3, reply: { status: "held" } });
  expect(f.commits).toEqual([`${hubId}:prepare-store:0`]);
  f.unavailablePrepare(true);
  expect(await run(first, "--deactivate")).toMatchObject({ exit: 3, reply: { status: "held" } });
  expect(f.removals()).toEqual([0, 0]);
  expect(await run(first, "--apply", f.activationDigest)).toMatchObject({ exit: 1, reply: { reason: "activation-unapproved" } });
  const next = (await f.restart())!;
  f.unavailablePrepare(false);
  expect(await run(next, "--deactivate")).toEqual(deactivated(f));
  expect(f.removals()).toEqual([1, 0]);
  expect(f.commits).toEqual([`${hubId}:prepare-store:0`, `${hubId}:deactivate-store:0`]);
});

it("holds both directions if a removal receipt no longer proves the retained indexes", async () => {
  const f = fixture(), control = await activate(f);
  f.afterRemoval(() => f.sql(boxPin, db => db.exec(`DROP INDEX ${optionalIndex}`)));
  expect(await run(control, "--deactivate")).toMatchObject({ exit: 3, reply: { status: "held", pending: [safeStore(boxPin)] } });
  expect(f.removals()).toEqual([1, 1]);
  const next = (await f.restart())!;
  expect(await run(next, "--deactivate")).toMatchObject({ exit: 3, reply: { status: "held", pending: [safeStore(boxPin)] } });
  expect(f.removals()).toEqual([1, 1]);
  for (const [from, to] of [[hubPin, boxPin], [boxPin, hubPin]]) await expect(f.relay(next, from!, to!)).rejects.toThrow("release-hold");
});

it("stops new seeds while a previously admitted seed is not yet settled", async () => {
  const f = fixture(), control = await activate(f);
  const inFlight = seedAdmission(control);
  try {
    expect(await run(control, "--deactivate")).toMatchObject({ exit: 3, reply: { status: "held", reason: "release-work-unsettled" } });
    expect(inFlight?.ok).toBe(true);
    expect(seedAdmission(control)).toEqual(blocked);
    expect(f.removals()).toEqual([0, 0]);
  } finally { if (inFlight?.ok) inFlight.finish(); }
  expect(await run(control, "--deactivate")).toEqual(deactivated(f));
});

it("does not accept a requested deactivation as controller approval", async () => {
  const f = fixture(), control = await activate(f);
  f.ports.deactivation!.approval.activationDigest = fact("different activation");
  expect(await run(control, "--deactivate")).toMatchObject({ exit: 1, reply: { reason: "deactivation-unapproved" } });
  expect(f.removals()).toEqual([0, 0]);
});

function prepareInBackground(control: SessionRowActivationControl, pin: SessionRowReleasePin): Promise<unknown> | undefined {
  return (control as SessionRowActivationControl & { prepareLinkedWorktree?: (pin: SessionRowReleasePin) => Promise<unknown> })
    .prepareLinkedWorktree?.(pin);
}
const startupIndexNames = ["idx_roam_changes_startup_session", optionalIndex];
function startupIndexes(f: Fixture, pin: SessionRowReleasePin) {
  return f.sql(pin, db => db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND name IN (?,?) ORDER BY name")
    .all(...startupIndexNames) as { name: string; sql: string }[], true);
}

it("prepares one newly linked worktree without seeding or rereading E and removes it with the campaign", async () => {
  const f = fixture(), control = await activate(f), pin = f.future();
  f.missingE(); // The historical plan did not contain this link and need not run again.
  f.put(pin, "decisions", { body: "Stays local", delivery: "D1:1" }, "session-unhomed/1");
  expect(startupIndexes(f, pin)).toEqual([]);
  const before = f.sql(pin, db => db.prepare("SELECT capture_enabled,stream_id FROM roam_meta").get(), true);
  const prepared = await prepareInBackground(control, pin);
  expect(prepared).toMatchObject({ status: "prepared", receiptDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(f.prepareBudgets).toEqual([2_999]);
  const indexes = startupIndexes(f, pin);
  expect(indexes.map(index => index.name)).toEqual(startupIndexNames);
  expect(indexes[0]?.sql).not.toContain("status_reports");
  expect(indexes[1]?.sql).toContain("status_reports");
  f.sql(pin, db => {
    expect(sessionRowsActive(db)).toBe(true);
    expect(db.prepare("SELECT capture_enabled,stream_id FROM roam_meta").get()).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) FROM roam_changes").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM roam_sessions").pluck().get()).toBe(0);
  }, true);
  expect(f.read(pin, "decisions", "session-unhomed/1")).toEqual({ body: "Stays local", delivery: "D1:1" });
  const saved = readFileSync(f.statePath, "utf8");
  expect(await prepareInBackground(control, pin)).toEqual(prepared);
  expect(f.prepareBudgets).toEqual([2_999]);
  expect(readFileSync(f.statePath, "utf8")).toBe(saved);
  expect(await run(control, "--deactivate")).toEqual(deactivated(f));
  expect(f.sql(pin, countFixtureRemovals, true)).toBe(1);
  expect(f.sql(pin, sessionRowsActive, true)).toBe(false);
  expect(startupIndexes(f, pin)).toEqual(indexes);
  expect(await prepareInBackground(control, pin)).toEqual({ status: "held", reason: "release-hold" });
  expect(f.prepareBudgets).toEqual([2_999]);
});

it("does not schedule a layout before activation", async () => {
  const f = fixture(), control = (await f.restart())!, pin = f.future();
  const before = readdirSync(f.root);
  expect(await prepareInBackground(control, pin)).toEqual({ status: "held", reason: "release-hold" });
  expect(readdirSync(f.root)).toEqual(before);
  expect(startupIndexes(f, pin)).toEqual([]);
  expect(f.prepareBudgets).toEqual([]);
});

it.each(["offline consumer", "unlinked worktree", "changed instance"] as const)("leaves no layout or work intent for a %s", async issue => {
  const f = fixture(), control = await activate(f), pin = f.future();
  const state = readFileSync(f.statePath, "utf8");
  if (issue === "offline consumer") f.offline.add(uuid(8));
  if (issue === "unlinked worktree") f.futureLinks.delete(pin.storeKey);
  if (issue === "changed instance") f.futureLinks.set(pin.storeKey, { ...pin, instanceDigest: fact("new instance") });
  expect(await prepareInBackground(control, pin)).toEqual({ status: "held",
    reason: issue === "offline consumer" ? "unsupported-consumer" : "store-changed" });
  expect(readFileSync(f.statePath, "utf8")).toBe(state);
  expect(startupIndexes(f, pin)).toEqual([]);
  expect(f.prepareBudgets).toEqual([]);
});

it("does not start B1 without a positive budget below the owner wait", async () => {
  const f = fixture(), control = await activate(f), pin = f.future();
  f.prepareLimits.ownerBusyWaitMs = 1;
  const state = readFileSync(f.statePath, "utf8");
  expect(await prepareInBackground(control, pin)).toEqual({ status: "held", reason: "resource-hold" });
  expect(readFileSync(f.statePath, "utf8")).toBe(state);
  expect(f.prepareBudgets).toEqual([]);
  expect(startupIndexes(f, pin)).toEqual([]);
  const admission = control.beginAffected();
  expect(admission.ok).toBe(true);
  if (admission.ok) admission.finish();
});

it.each(startupIndexNames)("holds instead of recreating a missing prepared index %s", async name => {
  const f = fixture(), control = await activate(f), pin = f.future();
  expect(await prepareInBackground(control, pin)).toMatchObject({ status: "prepared" });
  f.sql(pin, db => db.exec(`DROP INDEX ${name}`));
  const restart = (await f.restart())!;
  expect(await run(restart, "--apply", f.activationDigest)).toMatchObject({ reply: { status: "held" } });
  expect(startupIndexes(f, pin).map(index => index.name)).not.toContain(name);
  expect(restart.beginAffected()).toEqual(blocked);
  expect(f.prepareBudgets).toEqual([2_999]);
});

it("reopens a future layout receipt on restart instead of executing a lost prepare again", async () => {
  const f = fixture(), control = await activate(f), pin = f.future();
  f.loseAck("prepare-store", boxId);
  expect(await prepareInBackground(control, pin)).toEqual({ status: "held", reason: "session-row-activation-reconcile" });
  expect(f.sql(pin, sessionRowsActive, true)).toBe(true);
  expect(control.beginAffected()).toEqual(blocked);
  const restarted = (await f.restart())!;
  expect(await run(restarted, "--apply", f.activationDigest)).toMatchObject({ reply: { reason: "release-work-unsettled" } });
  expect(await prepareInBackground(restarted, pin)).toMatchObject({ status: "prepared" });
  expect(f.prepareBudgets).toEqual([2_999]);
  expect(restarted.beginAffected()).toEqual(blocked);
  expect(await run(restarted, "--apply", f.activationDigest)).toMatchObject({ reply: { status: "applied" } });
  const admission = restarted.beginAffected();
  expect(admission.ok).toBe(true);
  if (admission.ok) admission.finish();
});

it("deactivation reconciles a future prepare whose commit was never acknowledged", async () => {
  const f = fixture(), control = await activate(f), pin = f.future();
  f.loseAck("prepare-store", boxId);
  expect(await prepareInBackground(control, pin)).toMatchObject({ status: "held" });
  expect(f.sql(pin, sessionRowsActive, true)).toBe(true);
  const restarted = (await f.restart())!;
  expect(await run(restarted, "--deactivate")).toEqual(deactivated(f));
  expect(f.sql(pin, countFixtureRemovals, true)).toBe(1);
  expect(f.sql(pin, sessionRowsActive, true)).toBe(false);
  expect(f.prepareBudgets).toEqual([2_999]);
});

it("keeps the resident gate closed across a corrupt release record", async () => {
  const f = fixture(), control = await f.restart();
  await restore(f, control);
  // Simulate disk corruption after publication, not a cooperating writer changing the journal.
  const torn = `${f.statePath}.corrupt`;
  writeFileSync(torn, "{", { flag: "wx", mode: 0o600 });
  renameSync(torn, f.statePath);
  const next = await f.restart();
  expect(next!.beginAffected()).toEqual({ ok: false, reason: "release-hold" });
  expect(await run(next, "--apply", f.activationDigest)).toMatchObject({ exit: 3, reply: { reason: "session-row-activation-reconcile" } });
  expect(f.commits).toEqual([]);
});
