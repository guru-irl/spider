import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { main } from "../cli";
import { DEFAULT_LIMITS, disabledIntercom, type RoamConfig, type SessionRowReleaseArgs, type SessionRowReleaseCommit,
  type SessionRowReleaseHome, type SessionRowReleasePin, type Transport } from "../contracts";
import * as controls from "../production-controls";
import type { SessionRowActivationPorts, SessionRowActivationControl, SessionRowApplyWork, SessionRowDecisionDivergence } from "../production-controls";
import type { SessionRowFleetSource } from "../remote-observations";
import { sessionRowReleaseDigest as digest } from "../session-row-activation";
import pinned from "./fixtures/session-row-release.json";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hubId = uuid(1), boxId = uuid(2);
const releaseId = uuid(10);
const original = { body: "A", delivery: "D1:3" }, winner = { body: "B", delivery: "D1:7" };
function stop(): never { throw new Error("Unexpected fixture operation"); }
const fact = (value: unknown) => digest("fixture", value);
const instance = (machineId: string): SessionRowReleasePin => ({ machineId, storeKey: "worktree:fixture:main",
  streamId: machineId === hubId ? uuid(11) : uuid(12), instanceDigest: fact(machineId) });
const hubPin = instance(hubId), boxPin = instance(boxId);
const awayHome = pinned.context.home as SessionRowReleaseHome;
const localHome = { ...awayHome, machineId: hubId, sessionId: "session-local", moveId: null };
const archiveKey = `${awayHome.sessionId}/1`;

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
  function sql<T>(pin: SessionRowReleasePin, run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(root, `${pin.streamId}.db`));
    try { return run(db); } finally { db.close(); }
  }
  for (const pin of [hubPin, boxPin]) sql(pin, db => db.exec(`
    CREATE TABLE decisions (key TEXT PRIMARY KEY, body TEXT NOT NULL, delivery TEXT NOT NULL);
    CREATE TABLE archive (key TEXT PRIMARY KEY, body TEXT NOT NULL, delivery TEXT NOT NULL);
    CREATE TABLE emitted (key TEXT PRIMARY KEY, body TEXT NOT NULL, delivery TEXT NOT NULL);
    CREATE TABLE receipts (work TEXT NOT NULL, step INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(work, step));
    CREATE TABLE restored (marker TEXT PRIMARY KEY);
  `));
  const read = (pin: SessionRowReleasePin, table: "decisions" | "archive" | "emitted", key = archiveKey) => sql(pin, db => {
    const row = db.prepare(`SELECT body, delivery FROM ${table} WHERE key=?`).get(key);
    return row && { body: String(row.body), delivery: String(row.delivery) };
  });
  const put = (pin: SessionRowReleasePin, table: "decisions" | "archive", row: typeof original, key = archiveKey) => sql(pin, db => {
    db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?,?,?)`).run(key, row.body, row.delivery);
  });
  put(hubPin, "decisions", original);
  put(boxPin, "decisions", winner);
  put(hubPin, "decisions", { body: "Local", delivery: "D1:1" }, `${localHome.sessionId}/1`);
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
  let historyEpoch = 1, drains = 0;
  const ports: SessionRowActivationPorts = {
    source, approval: { releaseId, planDigest },
    lock: { identity: { pid: process.pid, startIdentity: "fixture-controller" },
      async probe(pid) { return pid === process.pid ? { kind: "live", startIdentity: "fixture-controller" } : { kind: "unknown" }; } },
    sync: { async drain() { drains++; }, async assertSettled() {} },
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
      const saved = sql(pin, db => db.prepare("SELECT body FROM receipts WHERE work=? AND step=?")
        .get(request.step.workId, request.step.index));
      if (!saved) return null;
      const receipt = JSON.parse(String(saved.body)) as SessionRowReleaseCommit;
      if (request.action === "prepare-store") {
        const indexes = sql(pin, db => db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('startup_base','startup_rows') ORDER BY name").all());
        if (indexes.length !== 2) throw new Error("Cannot read back the fixture layout");
      }
      readbacks.push(`${pin.machineId}:${request.action}:${request.step.index}`);
      return { receipt, assertCurrent: effect.assertCurrent };
    },
    async execute(input, effect) {
      effect.assertCurrent();
      const { request, releaseId, target, requestDigest } = input;
      if (request.action !== "prepare-store" && request.action !== "seed-store") stop();
      const { step } = request;
      expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ phase: "applying", releaseId });
      const pin = target as SessionRowReleasePin;
      const body = { version: 1, action: request.action, target, releaseId, requestDigest, ...step,
        ...(request.action === "prepare-store" ? { status: "complete", proof: pinned.replies.prepare.value.outcome.value.proof }
          : { status: pin.machineId === boxId && step.index === 0 ? "progress" : "complete",
              proof: { home: request.home, sourceCut: request.seedCut, seedDigest: fact(step) },
              boundary: { family: "decisions", through: 1, committedRows: step.index === 0 ? 1 : 0 } }),
      };
      const receipt = { ...body, receiptDigest: digest("receipt", body) } as SessionRowReleaseCommit;
      sql(pin, db => {
        db.exec("BEGIN IMMEDIATE");
        if (request.action === "prepare-store") db.exec(`
          CREATE INDEX startup_base ON emitted(key) WHERE key IS NOT NULL;
          CREATE INDEX startup_rows ON emitted(key,delivery) WHERE body IS NOT NULL;
        `);
        else if (step.index === 0) db.prepare("INSERT INTO emitted SELECT * FROM decisions WHERE key=?").run(`${request.home.sessionId}/1`);
        db.prepare("INSERT INTO receipts VALUES (?,?,?)").run(step.workId, step.index, JSON.stringify(receipt));
        effect.assertCurrent();
        db.exec("COMMIT");
      });
      commits.push(`${pin.machineId}:${request.action}:${step.index}`);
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
  return { root, ports, config, offline, statePath, planDigest, activationDigest, commits, readbacks, restart, drains: () => drains,
    read, put, sql, staleE() { staleE = true; }, missingE() { missingE = true; }, crash() { lostSeedAck = true; },
    afterLayout(fn: () => void) { afterLastLayout = fn; }, beforeFinal(fn: () => void) { beforeFinal = fn; }, changeHistory() { historyEpoch++; },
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
  await next!.transfer(boxId, (peer, assertCurrent) => {
    assertCurrent();
    expect(peer.machineId).toBe(boxId);
    const seeded = f.read(boxPin, "emitted");
    expect(seeded).toEqual(winner);
    f.put(hubPin, "decisions", seeded!);
  });
  expect(f.read(hubPin, "decisions")).toEqual(winner);
  expect(f.read(hubPin, "archive")).toEqual(original);
  expect(f.sql(boxPin, db => db.prepare("SELECT count(*) AS n FROM emitted").get()?.n)).toBe(1);
  expect(f.sql(hubPin, db => db.prepare("SELECT count(*) AS n FROM emitted").get()?.n)).toBe(1);
});

it("never opens traffic when a committed layout fails final read-back", async () => {
  const f = fixture(), control = await f.restart();
  await restore(f, control);
  f.beforeFinal(() => f.sql(hubPin, db => db.exec("DROP INDEX startup_rows")));
  expect(await run(control, "--apply", f.activationDigest)).toMatchObject({ exit: 3, reply: { status: "held" } });
  expect(f.commits.filter(step => step.includes("seed-store"))).toHaveLength(3);
  await expect(control!.transfer(boxId, stop)).rejects.toThrow("release-hold");
  expect(JSON.parse(readFileSync(f.statePath, "utf8"))).toMatchObject({ phase: "applying" });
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
