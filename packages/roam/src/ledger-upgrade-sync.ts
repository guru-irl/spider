import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import type { Db } from "@spider/db-core";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import { canonicalScopedJson, readScopedStoreIdentity, scopedHomeDigest } from "@spider/db-core/roam/scoped-prefix";
import type { Completion, Cut, HomeHistory, Origin, Pin, Plan, Release, Sha, StoreAck } from "@spider/db-core/roam/upgrade-contracts";
import { homeHistory } from "@spider/db-core/roam/upgrade-history";
import { ledgerMoveCut } from "./relocate/ledger-gate";
import { acknowledgeStore, describeNativeEnrollment, readSeedConflict, verifySeedHistory } from "@spider/db-core/roam/upgrade-readback";
import { assertMoveBinding, assertPlannedStore, assertStartupUpgradeSafe, expectRoot, isPlanned, nativeSeedProject, pinLocalRoots, putRoot, readAck, readPlan, readBinding, readRelease, readRoot, readUpgrade, saveAck, saveRelease } from "@spider/db-core/roam/upgrade-state";
import type { JsonObject, MachineId, StoreKey } from "@spider/db-core/roam/types";
import type { AgentPorts, Operation } from "./contracts";
import type { ProofContext, ProofReply, ProofStep } from "./ledger-upgrade-contracts";

function requireProof(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid ledger proof");
}
function exact(value: unknown, fields: string): void {
  requireProof(value && typeof value === "object" && !Array.isArray(value) &&
    same(Object.keys(value).sort(), fields.split(" ").sort()));
}
function sha(value: unknown): value is Sha { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }
function natural(n: number): boolean { return Number.isSafeInteger(n) && n >= 0; }
function identifier(s: string): boolean { return typeof s === "string" && s.length > 0 && s.length <= 512 && !/[\x00-\x1f]/.test(s); }
function digest(value: unknown): Sha { return createHash("sha256").update(canonicalScopedJson(value)).digest("hex") as Sha; }
function pin({ machine, key, stream, instance }: Pin): Pin { return { machine, key, stream, instance }; }
function checkPin(value: Pin, key: StoreKey, cut = false): void {
  exact(value, `machine key stream instance${cut ? " through digest" : ""}`);
  requireProof(value.key === key && isRoamUuid(value.machine) && isRoamUuid(value.stream) && sha(value.instance));
}
function checkCut(value: Cut, key: StoreKey): void {
  checkPin(value, key, true);
  requireProof(sha(value.digest) && natural(value.through));
}
function checkResults(results: readonly Completion[], key: StoreKey): void {
  requireProof(Array.isArray(results));
  let last = "";
  for (const r of results as readonly Completion[]) {
    exact(r, "project root input home epoch history after through ids count envelopes rows result");
    exact(r.history, "count sha256"); checkCut(r.home, key);
    requireProof(identifier(r.project) && identifier(r.root) && r.root > last && sha(r.input) && sha(r.result) && sha(r.rows) &&
      natural(r.epoch) && r.epoch > 0 && natural(r.history.count) && sha(r.history.sha256) && natural(r.count) &&
      natural(r.after) && r.after >= r.home.through && natural(r.through) && Array.isArray(r.ids) && Array.isArray(r.envelopes) &&
      r.ids.length === r.through - r.after && r.ids.length === (r.count ? 1 + 3 * r.count : 0) &&
      new Set(r.ids).size === r.ids.length && r.ids.every(id => isRoamUuid(id) || typeof id === "string" && /^[0-9a-f]{32}$/.test(id)) && r.envelopes.length === r.ids.length && r.envelopes.every(sha) &&
      (r.count > 0 || r.rows === digest([])));
    last = r.root;
  }
}
function context({ version, operation, manifest, generation, sender, receiver }: ProofContext): ProofContext {
  return { version, operation, manifest, generation, sender, receiver };
}
const fields = "version operation manifest generation sender receiver kind";
// A direct hop must also fit when carried by the v0 data adapter.
export function proofFrameBytes(operation: Operation): number {
  return Buffer.byteLength(JSON.stringify({ version: 1, kind: "data", operation }));
}
export function checkStep(step: ProofStep, key: StoreKey, id: string, limit: number): void {
  storeScope(key);
  requireProof(Buffer.byteLength(JSON.stringify(step)) <= limit && step.version === 1 && step.operation === id &&
    identifier(id) && sha(step.generation) && sha(step.manifest));
  checkPin(step.sender, key); checkPin(step.receiver, key);
  requireProof(step.sender.machine !== step.receiver.machine);
  if (step.kind === "release") {
    exact(step, `${fields} decisions`);
    requireProof(Array.isArray(step.decisions) && step.decisions.length);
    let last = "";
    for (const decision of step.decisions as readonly Release[]) {
      exact(decision, "root result generation receipts tip"); exact(decision.tip, "count sha256");
      requireProof(identifier(decision.root) && decision.root > last && decision.generation === step.generation &&
        sha(decision.result) && sha(decision.receipts) && natural(decision.tip.count) && sha(decision.tip.sha256));
      last = decision.root;
    }
    return;
  }
  requireProof(step.kind === "expect" || step.kind === "verify");
  exact(step, `${fields} results${step.kind === "verify" ? " cuts" : ""}`); checkResults(step.results, key);
  if (step.kind === "verify") {
    requireProof(Array.isArray(step.cuts) && step.cuts.length === 1);
    checkCut(step.cuts[0], key); requireProof(same(pin(step.cuts[0]), step.sender));
  }
}
function checkAck(ack: StoreAck, holder: Pin, ctx: Pick<ProofContext, "manifest" | "generation">,
  cuts: readonly Cut[], results: readonly Completion[]): void {
  exact(ack, "receiver manifest generation cuts entries");
  const { machine, key, stream, instance } = holder;
  requireProof(same(ack.receiver, { kind: "present", instance, store: { machineId: machine, storeKey: key, stream } }) &&
    ack.manifest === ctx.manifest && ack.generation === ctx.generation && same(ack.cuts, cuts) &&
    Array.isArray(ack.entries) && ack.entries.length === results.length);
  for (const [i, result] of results.entries()) {
    const entry = ack.entries[i];
    requireProof(entry.root === result.root && entry.result === result.result);
    if (entry.kind === "held") {
      exact(entry, "root result kind reason"); requireProof(identifier(entry.reason));
    } else {
      exact(entry, "root result kind rows"); requireProof(entry.kind === "verified" && entry.rows === result.rows);
    }
  }
}
export function checkReply(step: ProofStep, value: unknown, original?: StoreAck): ProofReply {
  const reply = value as ProofReply;
  requireProof(reply.kind === step.kind && same(context(step), context(reply)));
  if (reply.kind === "expect") {
    exact(reply, `${fields} homes`); checkResults(reply.homes, step.sender.key);
    requireProof(reply.homes.every(r => same(pin(r.home), step.receiver)));
  } else if (reply.kind === "verify") {
    exact(reply, `${fields} ack`); requireProof(step.kind === "verify");
    if (original) {
      // Only a downgrade of the requested root can differ from the saved
      // receipt. The move gate requires a verified observation to proceed.
      const observed = reply.ack.entries.find(entry => entry.root === step.results[0].root);
      if (observed?.kind === "held") {
        exact(observed, "root result kind reason");
        requireProof(identifier(observed.reason) && observed.result === step.results[0].result);
      }
      const entries = original.entries.map(entry => observed?.kind === "held" && entry.root === observed.root ? observed : entry);
      requireProof(same(reply.ack, { ...original, entries, cuts: step.cuts }));
    }
    else checkAck(reply.ack, step.receiver, step, step.cuts, step.results);
  } else {
    exact(reply, `${fields} roots`);
    requireProof(step.kind === "release" && same(reply.roots, step.decisions.map(r => r.root)));
  }
  return reply;
}

/** The box has no copy of the hub roster. Its own confirmed file must bind the sending cut. */
function readProofBinding(db: Db): { generation: Sha; hub: Cut } {
  const binding: { generation: Sha; hub: MachineId; hubCut?: Cut } | undefined = readBinding(db);
  const store = readUpgrade(db);
  requireProof(binding && store.kind === "upgrade" && sha(binding.generation));
  const hub = binding.hub === store.machine ? store.cut : binding.hubCut;
  requireProof(hub && hub.machine === binding.hub && hub.key === store.key);
  checkCut(hub, hub.key);
  return { generation: binding.generation, hub };
}
function actualPin(db: Db): Pin {
  const { store, instance } = readScopedStoreIdentity(db);
  return { machine: store.machineId, key: store.storeKey, stream: store.stream, instance };
}
export function upgradePlan(globalDb: Db): Plan | undefined {
  const proof = readUpgrade(globalDb);
  if (proof.kind === "fresh" || proof.kind === "noLegacy") return;
  const plan = readPlan(globalDb);
  const local = actualPin(globalDb);
  requireProof(plan.hub === proof.machine && local.key === "global" && plan.holders.some(holder => same(holder, local)));
  if (proof.kind === "native") {
    // A native catalog has no prior roaming cut. Its plan can authorize a
    // local first enrollment only, never a remote participant.
    assertStartupUpgradeSafe(globalDb, Number(globalDb.pragma("user_version")), plan.hub, "global");
    requireProof(proof.cut === null && readBinding(globalDb)?.hub === plan.hub && plan.holders.every(p => p.machine === plan.hub));
  } else requireProof(same(local, pin(readProofBinding(globalDb).hub)));
  return plan;
}
export function assertPeerAdmitted(globalDb: Db, machine: MachineId): void {
  const plan = upgradePlan(globalDb);
  if (plan) requireProof(isPlanned(plan, machine, "global"));
}
function checkLocal(globalDb: Db, db: Db, local: Pin, ctx: ProofContext): void {
  assertPlannedStore(globalDb, local.key, db);
  const store = readUpgrade(db), binding = readProofBinding(db), global = readUpgrade(globalDb);
  requireProof(same(actualPin(db), local) && global.kind === "upgrade" && global.manifest === ctx.manifest &&
    readProofBinding(globalDb).generation === ctx.generation &&
    store.kind === "upgrade" && store.manifest === ctx.manifest && binding.generation === ctx.generation && same(pin(binding.hub), ctx.sender));
}
type Verify = Extract<ProofStep, { kind: "verify" }>;

// A verified empty seed can precede first assignment. A missing projection
// of a nonempty history must still fail the ordinary chain check.
function observedTip(globalDb: Db, hub: MachineId, value: Completion, previous?: HomeHistory) {
  if (!value.count && value.home.machine === hub && same(value.history, scopedHomeDigest([])) &&
      !globalDb.prepare(`SELECT 1 FROM session_homes WHERE session_id=?
        UNION ALL SELECT 1 FROM roam_changes WHERE entity='session_homes' AND row_key=?`).get(value.root, value.root)) {
    return value.history;
  }
  return homeHistory(globalDb, hub, value.root, previous);
}

/** A later move observes a single root at a new cut. Keep the committed store receipt immutable. */
function observeMove(globalDb: Db, db: Db, step: Verify, atHub: boolean): StoreAck {
  const [value] = step.results, [cut] = step.cuts, key = step.sender.key;
  requireProof(step.results.length === 1);
  const conflict = readSeedConflict(db, key, atHub ? step.sender.machine : step.receiver.machine, value.root);
  const original = readAck(atHub ? globalDb : db, key, step.receiver.machine);
  requireProof(original && original.manifest === step.manifest && original.generation === step.generation &&
    original.entries.some(e => e.root === value.root && e.kind === "verified" && e.rows === value.rows && e.result === value.result));
  if (conflict) {
    requireProof(!atHub);
    return { ...original, entries: original.entries.map(entry => entry.root === value.root
      ? { kind: "held", root: entry.root, result: entry.result, reason: conflict.reason } : entry) };
  }
  if (atHub) requireProof(assertReleased(globalDb, key, value.root).result === value.result);
  else checkDelivery(db, cut);
  verifySeedHistory(db, value);
  const tip = observedTip(globalDb, step.sender.machine, value);
  const installed = ledgerMoveCut(globalDb, db, step.sender, value, tip);
  requireProof(installed.digest === cut.digest && (!atHub || installed.through === cut.through));
  return original;
}
export function checkHub(globalDb: Db, db: Db, step: ProofStep): StoreAck | undefined {
  const plan = upgradePlan(globalDb);
  requireProof(plan && plan.hub === step.sender.machine && plan.holders.some(p => same(p, step.sender)) &&
    plan.holders.some(p => same(p, step.receiver)));
  checkLocal(globalDb, db, step.sender, step);
  if (step.kind === "release") {
    for (const decision of step.decisions) {
      requireProof(same(assertReleased(globalDb, step.sender.key, decision.root), decision) &&
        !readSeedConflict(db, step.sender.key, step.sender.machine, decision.root));
    }
  }
  if (step.kind === "verify" && !same(step.cuts, [readProofBinding(db).hub])) return observeMove(globalDb, db, step, true);
}
function roots(db: Db, key: StoreKey): string[] {
  const rows = db.prepare(`SELECT json_extract(k,'$[2]') AS root FROM main.roam_ledger_upgrade
    WHERE json_extract(k,'$[0]') IN ('root','post-cut') AND json_extract(k,'$[1]')=?`).all(key) as { root: string }[];
  return rows.map(row => row.root).sort();
}
/** The peer reports its own sealed history. Check the cuts that this hub recorded for it as well. */
export function checkRecordedDelivery(db: Db, holder: Pin): void {
  for (const root of roots(db, holder.key)) {
    const record = readRoot(db, holder.key, root);
    if (record.kind === "waiting" && record.expected?.home.machine === holder.machine) checkDelivery(db, record.expected.home);
  }
}
function origin({ project, root, input, home, epoch, history }: Completion): Origin {
  return { project, root, input, home, epoch, history };
}
function expectResults(globalDb: Db, db: Db, local: Pin, results: readonly Completion[]): Completion[] {
  return db.raw.transaction(() => {
    if (!results.length && local.key.startsWith("worktree:") && local.machine !== readBinding(db)?.hub) {
      pinLocalRoots(globalDb, db, local.key);
    }
    for (const result of results) {
      const record = expectRoot(globalDb, db, local.key, result);
      if (record.kind === "home") { requireProof(same(record.value, result)); continue; }
      requireProof(record.kind === "waiting" && same(record.origin, origin(result)));
      if (record.expected) requireProof(same(record.expected, result));
      else putRoot(db, local.key, result.root, { ...record, expected: result });
    }
    const homes: Completion[] = [];
    for (const root of roots(db, local.key)) {
      const record = readRoot(db, local.key, root);
      if (record.kind !== "home") continue;
      requireProof(record.value.root === root && same(pin(record.value.home), local));
      homes.push(record.value);
    }
    return homes;
  }).immediate();
}
export function receiveProof(ports: AgentPorts, operation: Operation): JsonObject {
  const { config } = ports;
  exact(operation, "id kind machineId args expectedEpoch");
  exact(operation.args, "storeKey step");
  const key = operation.args.storeKey as StoreKey, step = operation.args.step as unknown as ProofStep;
  checkStep(step, key, operation.id, config.limits.replyBytes);
  requireProof(config.enabled && config.role === "box" && operation.machineId === config.machineId && operation.expectedEpoch === null &&
    step.sender.machine === config.hubMachineId && step.receiver.machine === config.machineId);
  const globalDb = ports.openStore("global").db, db = ports.openStore(key).db;
  checkLocal(globalDb, db, step.receiver, step);
  const global = readProofBinding(globalDb);
  requireProof(global.generation === step.generation && global.hub.machine === config.hubMachineId && global.hub.key === "global");
  checkDelivery(globalDb, global.hub);
  const hub = readProofBinding(db).hub;
  checkDelivery(db, hub);
  // Begin only after enrollment and binding checks. A done entry binds the
  // arguments but cannot substitute for a current identity or readback.
  const entry = ports.journal.begin(operation);
  let reply: ProofReply, original: StoreAck | undefined;
  if (step.kind === "expect") {
    reply = { ...context(step), kind: "expect", homes: expectResults(globalDb, db, step.receiver, step.results) };
  } else if (step.kind === "verify") {
    for (const value of step.results) {
      const record = readRoot(db, key, value.root);
      requireProof(same(record.kind === "waiting" ? record.expected : record.kind === "home" ? record.value : null, value));
    }
    if (!same(step.cuts, [hub])) original = observeMove(globalDb, db, step, false);
    const ack = original ? { ...original, cuts: step.cuts } : acknowledgeStore(db, step.results, readScopedStoreIdentity(db));
    checkLocal(globalDb, db, step.receiver, step);
    reply = { ...context(step), kind: "verify", ack };
  } else {
    releaseHome(globalDb, db, step.receiver, step, step.decisions);
    reply = { ...context(step), kind: "release", roots: step.decisions.map(d => d.root) };
  }
  const value = checkReply(step, reply, original) as unknown as JsonObject;
  if (entry.kind !== "done") ports.journal.record(operation.id, "done", { value });
  return value;
}

export class HistoryRequired extends Error {
  constructor(readonly after: number, readonly through: number) { super("history-required"); }
}
export function checkPrefixReady(after: number, sealedThrough: number): void {
  requireProof(natural(after) && natural(sealedThrough));
  if (after < sealedThrough) throw new HistoryRequired(after, sealedThrough);
}
export function sealedThrough(db: Db): number {
  const proof = readUpgrade(db);
  if (proof.kind !== "upgrade") return 0;
  requireProof(proof.cut && natural(proof.cut.through));
  return proof.cut.through;
}
export function checkDelivery(db: Db, cut: Pick<Cut, "machine" | "stream" | "through">): void {
  requireProof(isRoamUuid(cut.machine) && isRoamUuid(cut.stream));
  const cursor = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?")
    .get(cut.machine, cut.stream) as { last_seq: number } | undefined;
  checkPrefixReady(cursor?.last_seq ?? 0, cut.through);
  if (!cut.through) return;
  const receipts = db.prepare(`SELECT after_seq, through_seq, sha256 FROM roam_receipts
    WHERE peer_machine=? AND peer_stream=? AND after_seq<? ORDER BY after_seq,through_seq`)
    .all(cut.machine, cut.stream, cut.through) as { after_seq: number; through_seq: number; sha256: string }[];
  let through = 0;
  for (const row of receipts) {
    if (row.after_seq !== through || !natural(row.through_seq) || row.through_seq <= through || !sha(row.sha256))
      throw new HistoryRequired(through, cut.through);
    through = row.through_seq;
  }
  checkPrefixReady(through, cut.through);
  requireProof(through <= cursor!.last_seq);
}
function releaseHome(globalDb: Db, db: Db, local: Pin, ctx: ProofContext, decisions: readonly Release[]): void {
  db.raw.transaction(() => {
    const ack = readAck(db, local.key, local.machine);
    requireProof(ack && same(ack.receiver, readScopedStoreIdentity(db)) && ack.manifest === ctx.manifest && ack.generation === ctx.generation);
    for (const decision of decisions) {
      requireProof(!readSeedConflict(db, local.key, local.machine, decision.root));
      const record = readRoot(db, local.key, decision.root);
      const value = record.kind === "home" ? record.value : record.kind === "waiting" ? record.expected : record.enrollment;
      requireProof(value && value.root === decision.root && value.result === decision.result && decision.generation === ctx.generation &&
        ack.entries.some(e => e.kind === "verified" && e.root === decision.root && e.result === decision.result && e.rows === value.rows));
      verifySeedHistory(db, value);
      const previous = readRelease(db, local.key, decision.root);
      const tip = observedTip(globalDb, ctx.sender.machine, value, previous?.tip);
      requireProof(same(tip, decision.tip));
      if (same(tip, value.history)) {
        requireProof(record.kind === "home" && same(pin(value.home), local));
      } else {
        // A move changes the home, not the original seed or receipt. Check
        // the retained prefix and the installed suffix before granting it.
        // Initializing an assigned box changes NULL to running without
        // changing the epoch. The checked two-record chain proves both ends.
        const initialized = record.kind === "home" && same(pin(value.home), local) && value.count === 0 &&
          value.epoch === 1 && value.history.count === 1 && tip.count === 2 && previous &&
          (same(previous.tip, value.history) || same(previous, decision)) && globalDb.prepare(`SELECT 1 FROM session_homes
            WHERE session_id=? AND machine_id=? AND state='running' AND epoch=1 AND move_id IS NULL AND destination IS NULL`)
            .get(decision.root, local.machine);
        requireProof(tip.count > value.history.count && (initialized || globalDb.prepare(`SELECT 1 FROM session_homes
          WHERE session_id=? AND machine_id=? AND state IN ('running','stopped') AND move_id IS NOT NULL`)
          .get(decision.root, local.machine)));
        ledgerMoveCut(globalDb, db, ctx.sender, value, tip);
      }
      saveRelease(db, local.key, decision);
    }
  }).immediate();
}
function holdersFor(plan: Plan, key: StoreKey): Pin[] {
  const holders = plan.holders.filter(p => p.key === key).sort((a, b) => a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0);
  requireProof(isPlanned(plan, plan.hub, key) && new Set(holders.map(p => p.machine)).size === holders.length);
  return holders;
}
function receiptsFor(globalDb: Db, holders: Pin[], root: string, result: Sha, generation: Sha): Sha {
  const store = readUpgrade(globalDb);
  requireProof("manifest" in store && (store.kind === "native"
    ? readBinding(globalDb)?.generation === generation && holders.length === 1 && holders[0].machine === store.machine
    : readProofBinding(globalDb).generation === generation));
  const receipts = holders.map(({ key, machine, instance, stream }) => {
    const ack = readAck(globalDb, key, machine);
    requireProof(ack && ack.manifest === store.manifest && ack.generation === generation &&
      same(ack.receiver, { kind: "present", instance, store: { machineId: machine, storeKey: key, stream } }));
    const entry = ack.entries.find(e => e.root === root);
    requireProof(entry?.kind === "verified" && entry.result === result);
    // A later session can introduce another home stream. A release binds
    // only the cuts present when its own receipt was published.
    const tuple = canonicalScopedJson(["release-cuts", key, machine, root]);
    const saved = globalDb.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(tuple) as string | undefined;
    const cuts: Cut[] = saved ? JSON.parse(saved) : ack.cuts.slice();
    requireProof(cuts.every(cut => ack.cuts.some(current => same(current, cut))));
    if (!saved && globalDb.raw.inTransaction && !readRelease(globalDb, key, root)) {
      globalDb.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)").run(tuple, canonicalScopedJson(cuts));
    }
    return { receiver: ack.receiver, cuts, entry };
  });
  return digest(receipts);
}
export function assertReleased(globalDb: Db, key: StoreKey, root: string): Release {
  const decision = readRelease(globalDb, key, root), plan = upgradePlan(globalDb);
  requireProof(decision && plan && decision.root === root &&
    decision.receipts === receiptsFor(globalDb, holdersFor(plan, key), root, decision.result, decision.generation));
  return decision;
}

/** The confirmed plan, not a missing peer or an empty inventory, proves that
 * the hub is the only holder. The seed transaction has already committed. */
export function releaseNativeHolder(globalDb: Db, db: Db, key: StoreKey, root: string): void {
  requireProof(!globalDb.raw.inTransaction && !db.raw.inTransaction);
  const plan = upgradePlan(globalDb);
  requireProof(plan);
  const holders = holdersFor(plan, key);
  requireProof(holders.length === 1 && same(holders[0], actualPin(db)));
  const hub = plan.hub;
  db.raw.transaction(() => {
    assertPlannedStore(globalDb, key, db);
    const project = nativeSeedProject(db);
    requireProof(project);
    const proof = readRoot(db, key, root);
    requireProof(proof.kind === "native" && proof.owner.project === project && proof.enrollment);
    const value = proof.enrollment, ack = readAck(db, key, hub);
    requireProof(same(value, describeNativeEnrollment(db, project, root)) && value.epoch === 1 &&
      same(pin(value.home), holders[0]) && ack && same(ack.receiver, readScopedStoreIdentity(db)) &&
      db.prepare("SELECT 1 FROM sessions WHERE id=? AND parent_session_id IS NULL AND origin_machine=?").get(root, hub));
    verifySeedHistory(db, value);
    ledgerMoveCut(globalDb, db, holders[0], value, value.history, holders);
    const decision = globalDb.raw.transaction(() => {
      requireProof(same(upgradePlan(globalDb), plan) && !globalDb.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get(root));
      saveAck(globalDb, ack);
      const receipts = receiptsFor(globalDb, holders, root, value.result, ack.generation);
      const release = { root, result: value.result, receipts, generation: ack.generation, tip: value.history };
      saveRelease(globalDb, key, release);
      assertMoveBinding(globalDb, db, root);
      return release;
    }).immediate();
    saveRelease(db, key, decision);
  }).immediate();
}

export class GlobalProofFailures extends Error {
  constructor(readonly failures: ReadonlyMap<MachineId, unknown>) {
    super("Global holder proof failed");
  }
}

/** Each async call owns only one peer slot. No SQLite transaction spans a transfer. */
export interface ProofRound {
  globalDb: Db;
  open(key: StoreKey): Db;
  exchange(step: ProofStep): Promise<ProofReply>;
  transfer(holder: Pin, direction: "pull" | "push"): Promise<void>;
}
export async function proveStore(round: ProofRound, plan: Plan, key: StoreKey): Promise<void> {
  const { globalDb } = round, db = round.open(key), holders = holdersFor(plan, key);
  const sender = holders.find(p => p.machine === plan.hub)!, boxes = holders.filter(p => p !== sender);
  const store = readUpgrade(db), { generation, hub } = readProofBinding(db);
  requireProof(store.kind === "upgrade" && same(sender, pin(hub)));
  const ctx = (receiver: Pin): ProofContext => ({ version: 1, sender, receiver, generation, manifest: store.manifest, operation: randomUUID() });
  const recheck = () => {
    requireProof(same(upgradePlan(globalDb), plan));
    checkLocal(globalDb, round.open(key), sender, ctx(sender));
  };
  recheck();
  if (key.startsWith("worktree:") && store.sessions) {
    db.raw.transaction(() => pinLocalRoots(globalDb, db, key)).immediate();
  }
  const records = roots(db, key).map(root => readRoot(db, key, root));
  const results = new Map<string, Completion>();
  const sources = new Set<string>();
  for (const record of records) {
    requireProof(record.kind !== "native");
    if (record.kind === "home") results.set(record.value.root, record.value);
    else sources.add(record.origin.home.machine);
  }
  if (key.startsWith("worktree:") && store.sessions) {
    const assigned = globalDb.prepare(`SELECT session_id, machine_id FROM session_homes WHERE epoch=1 AND move_id IS NULL
      AND destination IS NULL AND (state IS NULL OR state='running') AND machine_id<>?`).all(plan.hub) as
      { session_id: string; machine_id: string }[];
    for (const row of assigned) if (!readRelease(globalDb, key, row.session_id)) sources.add(row.machine_id);
  }
  // Gather from homes first. A pure replica needs only the subsequent, complete offer.
  for (const box of boxes) {
    if (!sources.has(box.machine)) continue;
    const reply = await round.exchange({ ...ctx(box), kind: "expect", results: [] });
    requireProof(reply.kind === "expect");
    for (const value of reply.homes) {
      requireProof(!results.has(value.root) && same(pin(value.home), box)); results.set(value.root, value);
    }
  }
  recheck();
  const all = [...results.values()].sort((a, b) => a.root < b.root ? -1 : 1);
  checkResults(all, key);
  expectResults(globalDb, db, sender, all);
  requireProof(same(roots(db, key), all.map(value => value.root)));
  for (const box of boxes) {
    for (const value of all) if (value.home.machine === box.machine) checkDelivery(db, value.home);
    await round.transfer(box, "pull");
  }
  recheck();
  const cuts = [...new Map(all.map(value => [value.home.machine, value.home])).values()]
    .sort((a, b) => a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0);
  const local = acknowledgeStore(db, all, readScopedStoreIdentity(db));
  checkAck(local, sender, ctx(sender), cuts, all);
  const observed = [local];
  const remember = (ack: StoreAck) => {
    recheck();
    globalDb.raw.transaction(() => {
      const saved = readAck(globalDb, key, ack.receiver.store.machineId);
      if (!saved) { saveAck(globalDb, ack); return; }
      // A replay can report a new hold without changing the original ack.
      // Never promote an earlier hold or let one conflict erase its siblings.
      const added = ack.entries.filter(entry => !saved.entries.some(old => old.root === entry.root));
      if (added.length) {
        requireProof(added.every(entry => all.some(value => value.root === entry.root && value.history.count <= 1 && !value.count)));
        saveAck(globalDb, { ...ack, entries: added });
      }
      const merged = readAck(globalDb, key, ack.receiver.store.machineId)!;
      const entries = merged.entries.map((entry, i) => {
        const current = ack.entries[i];
        return entry.kind === "verified" && current?.kind === "held" &&
          current.root === entry.root && current.result === entry.result ? current : entry;
      });
      requireProof(same(ack, { ...merged, entries }));
    }).immediate();
  };
  remember(local);
  // A held seed cannot be forwarded on the ordinary stream. The store receipt
  // remains durable for diagnosis; independent stores still run this round.
  requireProof(local.entries.every(entry => entry.kind === "verified"));
  const verify = async (box: Pin) => {
    if (all.some(value => value.home.machine !== box.machine)) {
      const reply = await round.exchange({ ...ctx(box), kind: "expect", results: all });
      requireProof(reply.kind === "expect" && same(reply.homes, all.filter(r => r.home.machine === box.machine)));
    }
    await round.transfer(box, "push");
    const reply = await round.exchange({ ...ctx(box), kind: "verify", results: all, cuts: [hub] });
    requireProof(reply.kind === "verify"); remember(reply.ack); observed.push(reply.ack);
  };
  if (key === "global") {
    // Each exchange uses its own peer slot. Settle every reply before
    // deciding whether this store can release anything.
    const replies = await Promise.allSettled(boxes.map(verify));
    const failed = new Map<MachineId, unknown>();
    replies.forEach((reply, i) => {
      if (reply.status === "rejected") failed.set(boxes[i].machine, reply.reason);
    });
    // A changed plan or local store is a shared failure, not a peer outage.
    recheck();
    if (failed.size) throw new GlobalProofFailures(failed);
  } else {
    for (const box of boxes) await verify(box);
    recheck();
  }
  const groups = new Map<Pin, Release[]>();
  globalDb.raw.transaction(() => {
    for (const [i, value] of all.entries()) {
      if (observed.some(ack => ack.entries[i].kind !== "verified") || readSeedConflict(db, key, sender.machine, value.root)) continue;
      const home = holders.find(p => same(p, pin(value.home)));
      requireProof(home);
      const receipts = receiptsFor(globalDb, holders, value.root, value.result, generation);
      const decision = { root: value.root, result: value.result, generation, receipts, tip: value.history };
      const prior = readRelease(globalDb, key, value.root);
      if (prior && !same(prior.tip, value.history)) {
        // Only relocation can publish an advanced tip. A routine proof
        // replay must neither reset it nor release the former home.
        requireProof(same(prior, { ...decision, tip: prior.tip }) && prior.tip.count > value.history.count &&
          same(homeHistory(globalDb, sender.machine, value.root), prior.tip));
        continue;
      }
      saveRelease(globalDb, key, decision);
      const group = groups.get(home) ?? []; group.push(decision); groups.set(home, group);
    }
  }).immediate();
  for (const [home, decisions] of groups) {
    recheck();
    if (home === sender) releaseHome(globalDb, db, sender, ctx(sender), decisions);
    else await round.exchange({ ...ctx(home), kind: "release", decisions });
  }
}
