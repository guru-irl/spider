import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import type { Db } from "../db";
import { isRoamUuid, storeScope } from "./codec";
import { canonicalScopedJson, readScopedStoreIdentity, scopedFileIdentity, scopedHomeDigest } from "./scoped-prefix";
import { confirmedCut } from "./upgrade-evidence";
import { assertHomeHistory, homeHistory } from "./upgrade-history";
import { isEventTable, projectRunEvents } from "./upgrade-event-evidence";
import { EVIDENCE_PART_LIMIT, estimateEvidenceTables } from "./upgrade-budget";
import { checkNativeRows, nativeLedgerDigest } from "./ledger-seed";
import { describeNativeEnrollment, unresolvedDependencies, verifySeedHistory } from "./upgrade-readback";
import type { CheckedFile, Completion, Cut, Entry, Plan, Release, RootProof, Sha, StoreAck, StoreProof } from "./upgrade-contracts";
import type { MachineId, Scope, StoreKey } from "./types";
import type { LegacyInventory } from "./upgrade-input";

/** Reproduce the initial conversation index identity from the confirmed source. */
export function checkedConversationGeneration(file: Pick<CheckedFile, "manifest" | "inventory">): string {
  return createHash("sha256").update(canonicalScopedJson(["v15-conversation", file.manifest, file.inventory.file.instance])).digest("hex").slice(0, 32);
}

export type UpgradeHold = {
  code: string;
  machine: string;
  store: string;
  root: string | null;
  needs: string;
};

export class LedgerUpgradeHold extends Error {
  readonly hold: UpgradeHold;
  constructor(hold: UpgradeHold) {
    super(`Ledger migration required for ${hold.store}: ${hold.needs}`);
    this.hold = hold;
    this.name = "LedgerUpgradeHold";
  }
}

function hasTodos(db: Db): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='todos'").get();
}

function hold(db: Db, machine?: string): never {
  const columns = db.prepare("PRAGMA table_info(roam_meta)").all() as { name: string }[];
  const names = new Set(columns.map(column => column.name));
  const meta = names.has("id") && names.has("machine_id") && names.has("store_key")
    ? db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as
      { machine_id: string; store_key: string | null } | undefined
    : undefined;
  throw new LedgerUpgradeHold({
    code: "migration-required",
    machine: typeof meta?.machine_id === "string" && meta.machine_id ? meta.machine_id : machine || "unknown",
    store: typeof meta?.store_key === "string" && meta.store_key ? meta.store_key : db.raw.name,
    root: null,
    needs: "Collect and inspect the legacy store before migration.",
  });
}

function fileInstance(db: Db, source = db.raw.name): string {
  const link = lstatSync(source);
  if (!link.isFile() || link.nlink !== 1) throw new Error("Unsafe store file");
  return scopedFileIdentity(source).instance;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).sort().join("\0") === [...expected].sort().join("\0");
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

function sha(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function validCut(value: unknown): value is Cut {
  return object(value) && fields(value, ["machine", "key", "instance", "stream", "through", "digest"]) &&
    text(value.machine) && text(value.key) && sha(value.instance) && text(value.stream) &&
    typeof value.through === "number" && Number.isSafeInteger(value.through) && value.through >= 0 && sha(value.digest);
}

function validDispositions(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let previous: string | undefined;
  for (const item of value) {
    if (!object(item) || !fields(item, ["instance", "id", "digest", "reason", "kind"]) ||
        !sha(item.instance) || !text(item.id) || !sha(item.digest) || !text(item.reason) ||
        !["convert", "superseded", "done", "deleted", "replica", "retire", "unresolved"].includes(String(item.kind))) return false;
    const identity = canonicalScopedJson([item.instance, item.id]);
    if (previous !== undefined && identity <= previous) return false;
    previous = identity;
  }
  return true;
}

type LocalBinding = { generation: Sha; hub: MachineId; hubCut?: Cut };

function validLocalBinding(value: unknown, key: unknown, machine: unknown): value is LocalBinding {
  if (!object(value) || !sha(value.generation) || !isRoamUuid(value.hub)) return false;
  if (!Object.hasOwn(value, "hubCut")) return fields(value, ["generation", "hub"]);
  const cut = value.hubCut;
  return fields(value, ["generation", "hub", "hubCut"]) && validCut(cut) && object(cut) &&
    cut.machine === value.hub && cut.machine !== machine && cut.key === key && isRoamUuid(cut.stream);
}

/** Read the local store record; missing or malformed proof is never fresh proof. */
export function readUpgrade(db: Db): StoreProof {
  const row = db.prepare('SELECT proof FROM main.roam_ledger_upgrade WHERE k=?').get('["store"]') as { proof: unknown } | undefined;
  if (!row || typeof row.proof !== "string") throw new Error("Missing store proof");
  const value: unknown = JSON.parse(row.proof);
  if (!object(value)) throw new Error("Malformed store proof");
  const base = ["instance", "key", "kind", "machine", "scope", "stream", "version"];
  const initial = value.kind === "fresh" || value.kind === "noLegacy";
  const upgraded = value.kind === "native" || value.kind === "upgrade";
  const hasBinding = Object.hasOwn(value, "binding");
  const validBinding = !hasBinding || validLocalBinding(value.binding, value.key, value.machine);
  const hasSessions = Object.hasOwn(value, "sessions");
  const validSessions = !hasSessions || Array.isArray(value.sessions) && value.sessions.every((id, i, ids) =>
    text(id) && (i === 0 || ids[i - 1] < id));
  const validUpgrade = upgraded && fields(value, [...base, "release", "manifest", "backup", "inventory", "roots", "cut", "dispositions",
    ...(hasBinding ? ["binding"] : []), ...(hasSessions ? ["sessions"] : [])]) && validBinding && validSessions &&
    text(value.key) && sha(value.release) && sha(value.manifest) && sha(value.backup) && sha(value.inventory) && sha(value.roots) &&
    (value.cut === null || validCut(value.cut)) && validDispositions(value.dispositions);
  if (canonicalScopedJson(value) !== row.proof || value.version !== 1 ||
      !(initial && fields(value, base) || validUpgrade) ||
      (value.scope !== "global" && value.scope !== "repo" && value.scope !== "worktree") ||
      !sha(value.instance) || !text(value.machine) || typeof value.key !== "string" || value.key.includes("\0") ||
      (value.stream !== null && !text(value.stream))) {
    throw new Error("Malformed or unsupported store proof");
  }
  return value as unknown as StoreProof;
}

/** Missing binding is pending; a malformed or replaced local store is an error. */
export function readBinding(db: Db): LocalBinding | undefined {
  const table = db.prepare("SELECT type FROM main.sqlite_schema WHERE name='roam_ledger_upgrade'").get() as { type: string } | undefined;
  if (!table) return undefined;
  if (table.type !== "table") throw new Error("Malformed upgrade state table");
  if (!db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?").get('["store"]')) return undefined;
  const proof = readUpgrade(db);
  const meta = db.prepare("SELECT machine_id, store_key, stream_id FROM roam_meta WHERE id=1").get() as
    { machine_id: string; store_key: string | null; stream_id: string | null } | undefined;
  if (!meta || proof.instance !== fileInstance(db) || proof.machine !== meta.machine_id || proof.stream !== meta.stream_id ||
      (proof.kind === "upgrade" && proof.key !== meta.store_key)) throw new Error("Store proof does not match local file");
  return (proof as StoreProof & { binding?: LocalBinding }).binding;
}

/** The caller must cross-check the confirmed manifest hub against local configuration. */
export function saveBinding(db: Db, binding: LocalBinding): void {
  if (!db.raw.inTransaction) throw new Error("Binding requires a transaction");
  const proof = readUpgrade(db);
  if (!validLocalBinding(binding, proof.key, proof.machine) ||
      proof.kind === "upgrade" && proof.cut && binding.hub !== proof.machine && !binding.hubCut) throw new Error("Malformed binding");
  if (proof.kind !== "native" && proof.kind !== "upgrade") throw new Error("Binding requires an upgraded store");
  const previous = readBinding(db);
  if (previous) {
    if (canonicalScopedJson(previous) !== canonicalScopedJson(binding)) throw new Error("Conflicting binding");
    return;
  }
  db.prepare("UPDATE main.roam_ledger_upgrade SET proof=? WHERE k=?")
    .run(canonicalScopedJson({ ...proof, binding }), '["store"]');
}

function validOrigin(value: unknown): value is Record<string, unknown> {
  if (!object(value) || !fields(value, ["project", "root", "input", "home", "epoch", "history"]) ||
      !text(value.project) || !text(value.root) || !sha(value.input) || !validCut(value.home) ||
      typeof value.epoch !== "number" || !Number.isSafeInteger(value.epoch) || value.epoch < 0 || !object(value.history)) return false;
  return fields(value.history, ["count", "sha256"]) && typeof value.history.count === "number" &&
    Number.isSafeInteger(value.history.count) && value.history.count >= 0 && sha(value.history.sha256);
}

function completionOrigin(value: Record<string, unknown>): Record<string, unknown> {
  return { project: value.project, root: value.root, input: value.input, home: value.home,
    epoch: value.epoch, history: value.history };
}

function validCompletion(value: unknown): value is Record<string, unknown> {
  if (!object(value) || !fields(value, ["project", "root", "input", "home", "epoch", "history",
    "after", "through", "ids", "count", "envelopes", "rows", "result"]) || !validOrigin(completionOrigin(value)) ||
    typeof value.after !== "number" || !Number.isSafeInteger(value.after) || value.after < 0 ||
    typeof value.through !== "number" || !Number.isSafeInteger(value.through) || value.through < value.after ||
    typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < 0 ||
    !Array.isArray(value.ids) || !value.ids.every(text) || new Set(value.ids).size !== value.ids.length ||
    !Array.isArray(value.envelopes) || !value.envelopes.every(sha) || value.ids.length !== value.envelopes.length ||
    !sha(value.rows) || !sha(value.result)) return false;
  return value.count === 0 ? value.ids.length === 0 && value.after === value.through &&
    value.rows === "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945" : value.ids.length > 0;
}

function validMapping(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const sources = new Set<string>(), work = new Map<string, number>(), numbers = new Map<number, string>();
  for (const item of value) {
    if (!object(item) || !fields(item, ["instance", "id", "session", "uuid", "digest", "workId", "number"]) ||
        !sha(item.instance) || typeof item.id !== "number" || !Number.isSafeInteger(item.id) ||
        !text(item.session) || !text(item.uuid) || !sha(item.digest) || !text(item.workId) ||
        typeof item.number !== "number" || !Number.isSafeInteger(item.number) || item.number < 1) return false;
    const source = canonicalScopedJson([item.instance, item.id]);
    if (sources.has(source) || (work.has(item.workId) && work.get(item.workId) !== item.number) ||
        (numbers.has(item.number) && numbers.get(item.number) !== item.workId)) return false;
    sources.add(source); work.set(item.workId, item.number); numbers.set(item.number, item.workId);
  }
  return true;
}

function mappingCount(value: unknown[]): number {
  return new Set(value.map(item => (item as { workId: string }).workId)).size;
}

function validRoot(value: unknown, root: string): value is RootProof {
  if (!object(value)) return false;
  if (value.kind === "waiting") {
    return fields(value, ["kind", "origin", "expected"]) && validOrigin(value.origin) && value.origin.root === root &&
      (value.expected === null || (validCompletion(value.expected) &&
        canonicalScopedJson(completionOrigin(value.expected)) === canonicalScopedJson(value.origin)));
  }
  if (value.kind === "home") {
    return fields(value, ["kind", "value", "mapping"]) && validCompletion(value.value) && value.value.root === root &&
      validMapping(value.mapping) && Array.isArray(value.mapping) && value.value.count === mappingCount(value.mapping);
  }
  if (value.kind === "native") {
    if (!fields(value, ["kind", "owner", "mapping", "rows", "enrollment"]) || !object(value.owner) ||
        !fields(value.owner, ["project", "root", "input"]) || !text(value.owner.project) || value.owner.root !== root ||
        !sha(value.owner.input) || !sha(value.rows) || !validMapping(value.mapping) || !Array.isArray(value.mapping)) return false;
    return value.enrollment === null || (validCompletion(value.enrollment) && value.enrollment.project === value.owner.project &&
      value.enrollment.root === root && value.enrollment.input === value.owner.input && value.enrollment.count === mappingCount(value.mapping));
  }
  return false;
}

function rootKey(key: string, root: string): string {
  if (!text(key) || !text(root)) throw new Error("Invalid root key");
  return canonicalScopedJson(["root", key, root]);
}

export class InvalidRootProof extends Error {}

function decodeRoot(row: { proof: unknown } | undefined, root: string): RootProof {
  if (!row || typeof row.proof !== "string") throw new Error("Missing root proof");
  const value: unknown = JSON.parse(row.proof);
  if (!object(value) || !fields(value, ["version", "value"]) || value.version !== 1 ||
      canonicalScopedJson(value) !== row.proof || !validRoot(value.value, root)) throw new InvalidRootProof("Malformed or unsupported root proof");
  return value.value;
}

/** Read one root by its complete store and root identity. */
export function readRoot(db: Db, key: string, root: string): RootProof {
  const row = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get(rootKey(key, root)) as { proof: unknown } | undefined;
  if (row && typeof row.proof === "string" && !isAbsolute(key)) {
    const link: unknown = JSON.parse(row.proof);
    if (object(link) && Object.hasOwn(link, "native")) {
      if (!fields(link, ["version", "native", "project", "enrollment"]) || link.version !== 1 ||
          canonicalScopedJson(link) !== row.proof || !text(link.project) || !isAbsolute(link.project) ||
          !validCompletion(link.enrollment) || link.enrollment.project !== key || link.enrollment.root !== root) {
        throw new Error("Malformed native enrollment authority");
      }
      const original = readRoot(db, link.project, root);
      if (original.kind !== "native" || original.enrollment || original.owner.project !== link.project ||
          proofDigest(original) !== link.native || original.owner.input !== link.enrollment.input) {
        throw new Error("Native enrollment authority changed");
      }
      return { ...original, enrollment: link.enrollment as unknown as Completion };
    }
  }
  if (!row) return postCutRoot(db, key, root);
  return decodeRoot(row, root);
}

/** Pin a root once; an exact replay is harmless and a conflicting replay fails. */
export function putRoot(db: Db, key: string, root: string, proof: RootProof): void {
  if (!db.raw.inTransaction) throw new Error("Root proof requires a transaction");
  const tuple = rootKey(key, root);
  if (!validRoot(proof, root)) throw new Error("Malformed or unsupported root proof");
  const encoded = canonicalScopedJson({ version: 1, value: proof });
  const prior = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get(tuple) as { proof: unknown } | undefined;
  if (prior) {
    const existing = decodeRoot(prior, root);
    if (prior.proof === encoded) return;
    const pinWaiting = existing.kind === "waiting" && proof.kind === "waiting" && existing.expected === null && proof.expected !== null &&
      canonicalScopedJson(existing.origin) === canonicalScopedJson(proof.origin);
    const pinEnrollment = !isAbsolute(key) && existing.kind === "native" && proof.kind === "native" && existing.enrollment === null && proof.enrollment !== null &&
      canonicalScopedJson(existing) === canonicalScopedJson({ ...proof, enrollment: null });
    if (!pinWaiting && !pinEnrollment) throw new Error("Conflicting root proof");
    db.prepare("UPDATE main.roam_ledger_upgrade SET proof=? WHERE k=?").run(encoded, tuple);
    return;
  }
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k, proof) VALUES (?, ?)").run(tuple, encoded);
}

// Native sessions enroll one at a time at different positions on the same
// stream. A roaming conversion, in contrast, has one cut per home stream.
function cutIdentity(cut: Pick<Cut, "key" | "machine" | "stream" | "through">, native: boolean): string {
  return canonicalScopedJson([cut.key, cut.machine, cut.stream, ...(native ? [cut.through] : [])]);
}

function validAck(value: unknown, native: boolean): value is StoreAck {
  if (!object(value) || !fields(value, ["receiver", "manifest", "generation", "cuts", "entries"]) ||
      !sha(value.manifest) || !sha(value.generation) || !object(value.receiver) ||
      !fields(value.receiver, ["kind", "store", "instance"]) || value.receiver.kind !== "present" ||
      !sha(value.receiver.instance) || !object(value.receiver.store) ||
      !fields(value.receiver.store, ["storeKey", "machineId", "stream"]) ||
      !text(value.receiver.store.storeKey) || !text(value.receiver.store.machineId) || !text(value.receiver.store.stream) ||
      !Array.isArray(value.cuts) || !Array.isArray(value.entries)) return false;
  let previous: string | undefined;
  for (const cut of value.cuts) {
    if (!validCut(cut)) return false;
    const identity = cutIdentity(cut, native);
    if (previous !== undefined && identity <= previous) return false;
    previous = identity;
  }
  previous = undefined;
  for (const entry of value.entries) {
    if (!object(entry) || !text(entry.root) || !sha(entry.result) ||
        !(entry.kind === "held" && fields(entry, ["kind", "root", "result", "reason"]) && text(entry.reason) ||
          entry.kind === "verified" && fields(entry, ["kind", "root", "result", "rows"]) && sha(entry.rows))) return false;
    if (previous !== undefined && entry.root <= previous) return false;
    previous = entry.root;
  }
  return true;
}

function ackKey(key: StoreKey, receiver: MachineId): string {
  if (!text(key) || !text(receiver)) throw new Error("Invalid acknowledgment key");
  return canonicalScopedJson(["ack", key, receiver]);
}

/** A missing acknowledgment is pending; a malformed value is not. */
export function readAck(db: Db, key: StoreKey, receiver: MachineId): StoreAck | undefined {
  const row = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get(ackKey(key, receiver)) as { proof: unknown } | undefined;
  if (!row) return undefined;
  if (typeof row.proof !== "string") throw new Error("Malformed acknowledgment");
  const envelope: unknown = JSON.parse(row.proof);
  if (!object(envelope) || !fields(envelope, ["version", "value"]) || envelope.version !== 1 ||
      canonicalScopedJson(envelope) !== row.proof || !validAck(envelope.value, readUpgrade(db).kind === "native") ||
      envelope.value.receiver.store.storeKey !== key || envelope.value.receiver.store.machineId !== receiver) {
    throw new Error("Malformed acknowledgment");
  }
  return envelope.value;
}

/** Merge newly verified roots without changing pinned results or receiver identity. */
export function saveAck(db: Db, ack: StoreAck): void {
  if (!db.raw.inTransaction) throw new Error("Acknowledgment requires a transaction");
  const native = readUpgrade(db).kind === "native";
  if (!validAck(ack, native)) throw new Error("Malformed acknowledgment");
  const key = ack.receiver.store.storeKey, receiver = ack.receiver.store.machineId;
  const tuple = ackKey(key, receiver), previous = readAck(db, key, receiver);
  let merged = ack;
  if (previous) {
    if (canonicalScopedJson(previous.receiver) !== canonicalScopedJson(ack.receiver) ||
        previous.manifest !== ack.manifest || previous.generation !== ack.generation) throw new Error("Conflicting acknowledgment binding");
    const cuts = new Map<string, Cut>(previous.cuts.map(cut => [cutIdentity(cut, native), cut]));
    for (const cut of ack.cuts) {
      const identity = cutIdentity(cut, native), old = cuts.get(identity);
      if (old && canonicalScopedJson(old) !== canonicalScopedJson(cut)) throw new Error("Conflicting acknowledgment cut");
      cuts.set(identity, cut);
    }
    const entries = new Map<string, Entry>(previous.entries.map(entry => [entry.root, entry]));
    for (const entry of ack.entries) {
      const old = entries.get(entry.root);
      if (old && canonicalScopedJson(old) !== canonicalScopedJson(entry) &&
          !(old.kind === "held" && entry.kind === "verified" && old.result === entry.result)) {
        throw new Error("Conflicting acknowledgment result");
      }
      entries.set(entry.root, entry);
    }
    merged = { ...ack,
      cuts: [...cuts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, cut]) => cut),
      entries: [...entries.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, entry]) => entry) };
  }
  const encoded = canonicalScopedJson({ version: 1, value: merged });
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k, proof) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET proof=excluded.proof")
    .run(tuple, encoded);
}

function releaseKey(key: StoreKey, root: string): string {
  if (!text(key) || !text(root)) throw new Error("Invalid release key");
  return canonicalScopedJson(["release", key, root]);
}

function validRelease(value: unknown): value is Release {
  return object(value) && fields(value, ["root", "result", "generation", "receipts", "tip"]) &&
    text(value.root) && sha(value.result) && sha(value.generation) && sha(value.receipts) && object(value.tip) &&
    fields(value.tip, ["count", "sha256"]) && typeof value.tip.count === "number" &&
    Number.isSafeInteger(value.tip.count) && value.tip.count >= 0 && sha(value.tip.sha256);
}

/** A missing release is pending; a malformed value is not. */
export function readRelease(db: Db, key: StoreKey, root: string): Release | undefined {
  const row = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get(releaseKey(key, root)) as { proof: unknown } | undefined;
  if (!row) return undefined;
  if (typeof row.proof !== "string") throw new Error("Malformed release");
  const envelope: unknown = JSON.parse(row.proof);
  if (!object(envelope) || !fields(envelope, ["version", "value"]) || envelope.version !== 1 ||
      canonicalScopedJson(envelope) !== row.proof || !validRelease(envelope.value) || envelope.value.root !== root) {
    throw new Error("Malformed release");
  }
  return envelope.value;
}

/** The caller supplies the verified decision inside its own transaction. */
export function saveRelease(db: Db, key: StoreKey, decision: Release): void {
  if (!db.raw.inTransaction) throw new Error("Release requires a transaction");
  if (!validRelease(decision)) throw new Error("Malformed release");
  const tuple = releaseKey(key, decision.root), previous = readRelease(db, key, decision.root);
  if (previous) {
    if (canonicalScopedJson(previous) === canonicalScopedJson(decision)) return;
    const store = readUpgrade(db), binding = readBinding(db);
    // The hub publishes every CAS. A box receives only its own arrivals,
    // after releaseHome verifies the old prefix and the new tip together.
    const box = store.scope === "worktree" && binding && binding.hub !== store.machine;
    if (decision.tip.count <= previous.tip.count || !box && decision.tip.count !== previous.tip.count + 1 ||
        previous.tip.sha256 === decision.tip.sha256 ||
        canonicalScopedJson({ ...previous, tip: decision.tip }) !== canonicalScopedJson(decision)) {
      throw new Error("Conflicting release");
    }
    if (!binding || binding.generation !== decision.generation) throw new Error("Release binding changed");
    if (store.scope === "global") {
      if (binding.hub !== store.machine) throw new Error("Only the hub may advance home history");
      assertHomeHistory(db, binding.hub, decision.root, decision.tip);
    } else if (store.key !== key) throw new Error("Release store changed");
    db.prepare("UPDATE main.roam_ledger_upgrade SET proof=? WHERE k=?")
      .run(canonicalScopedJson({ version: 1, value: decision }), tuple);
    return;
  }
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k, proof) VALUES (?, ?)")
    .run(tuple, canonicalScopedJson({ version: 1, value: decision }));
}

function validPlan(value: unknown): value is Plan {
  if (!object(value) || !fields(value, ["digest", "hub", "holders"]) || !sha(value.digest) || !text(value.hub) ||
      !Array.isArray(value.holders)) return false;
  let previous: string | undefined;
  for (const pin of value.holders) {
    if (!object(pin) || !fields(pin, ["machine", "key", "instance", "stream"]) ||
        !text(pin.machine) || !text(pin.key) || !sha(pin.instance) || !text(pin.stream)) return false;
    const identity = canonicalScopedJson([pin.key, pin.machine]);
    if (previous !== undefined && identity <= previous) return false;
    previous = identity;
  }
  return true;
}

function assertHubGlobal(db: Db, hub: MachineId): void {
  const proof = readUpgrade(db);
  const meta = db.prepare("SELECT machine_id, stream_id FROM roam_meta WHERE id=1").get() as
    { machine_id: string; stream_id: string } | undefined;
  if (!meta || proof.scope !== "global" || proof.machine !== hub || meta.machine_id !== hub ||
      proof.instance !== fileInstance(db) || proof.stream !== meta.stream_id) throw new Error("Plan requires the hub global store");
}

/** A missing plan is not evidence that a store is fresh. */
export function readPlan(db: Db): Plan {
  const row = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get('["plan"]') as { proof: unknown } | undefined;
  if (!row || typeof row.proof !== "string") throw new Error("Missing plan");
  const envelope: unknown = JSON.parse(row.proof);
  if (!object(envelope) || !fields(envelope, ["version", "value"]) || envelope.version !== 1 ||
      canonicalScopedJson(envelope) !== row.proof || !validPlan(envelope.value)) throw new Error("Malformed plan");
  assertHubGlobal(db, envelope.value.hub);
  return envelope.value;
}

/** Called by the checked migration inside the hub global transaction. */
export function putPlan(db: Db, plan: Plan): void {
  if (!db.raw.inTransaction) throw new Error("Plan requires a transaction");
  if (!validPlan(plan)) throw new Error("Malformed plan");
  assertHubGlobal(db, plan.hub);
  const row = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get('["plan"]') as { proof: unknown } | undefined;
  if (row) {
    if (canonicalScopedJson(readPlan(db)) !== canonicalScopedJson(plan)) throw new Error("Conflicting plan");
    return;
  }
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k, proof) VALUES (?, ?)")
    .run('["plan"]', canonicalScopedJson({ version: 1, value: plan }));
}

function checkedFileProof(db: Db, scope: Scope, key?: StoreKey, source = db.raw.name): StoreProof {
  const proof = readUpgrade(db);
  const meta = db.prepare("SELECT machine_id, store_key, stream_id FROM roam_meta WHERE id=1").get() as
    { machine_id: string; store_key: string | null; stream_id: string | null } | undefined;
  if (meta && key !== undefined && meta.store_key !== null && meta.store_key !== key) {
    throw new Error("Local file belongs to another store key");
  }
  if (!meta || proof.scope !== scope || proof.instance !== fileInstance(db, source) || proof.machine !== meta.machine_id ||
      proof.stream !== meta.stream_id ||
      (key !== undefined && proof.kind === "upgrade" && (proof.key !== key || meta.store_key !== key))) {
    throw new Error("Store proof does not match local file");
  }
  return proof;
}

/** Refuse a planned replacement, while permitting independently proved new files. */
export function assertPlannedStore(globalDb: Db, key: StoreKey, db: Db): void {
  const global = checkedFileProof(globalDb, "global");
  const local = checkedFileProof(db, storeScope(key), key);
  if (local.machine !== global.machine) throw new Error("Store is not ready: machine differs from global");
  const planRow = globalDb.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?").get('["plan"]');
  const globalInitial = global.kind === "fresh" || global.kind === "noLegacy";
  const localInitial = local.kind === "fresh" || local.kind === "noLegacy";
  if (planRow) {
    const plan = readPlan(globalDb);
    const pin = plan.holders.find(holder => holder.key === key && holder.machine === global.machine);
    if (pin) {
      if (pin.instance !== local.instance || pin.stream !== local.stream) throw new Error("Planned store identity changed");
    } else if (!localInitial) throw new Error("Store is not in the plan");
  } else if (globalInitial && localInitial) {
    return;
  } else if (globalInitial || localInitial) {
    throw new Error("Missing planned store binding");
  }
  if (!globalInitial) {
    const globalBinding = readBinding(globalDb), localBinding = readBinding(db);
    if (!globalBinding || !localBinding || globalBinding.hub !== localBinding.hub ||
        globalBinding.generation !== localBinding.generation || !("manifest" in global) || !("manifest" in local) ||
        global.manifest !== local.manifest || global.release !== local.release ||
        (globalBinding.hub !== global.machine && (global.cut && !globalBinding.hubCut || local.cut && !localBinding.hubCut))) {
      throw new Error("Store generation binding is pending or changed");
    }
  }
}

function holdRoot(db: Db, project: string, root: string): never {
  const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id?: unknown } | undefined;
  throw new LedgerUpgradeHold({ code: "root-unavailable", machine: text(meta?.machine_id) ? meta.machine_id : "unknown",
    store: project, root, needs: "Verify the root result and its release before using Ledger." });
}

function proofDigest(value: unknown): Sha {
  return createHash("sha256").update(canonicalScopedJson(value)).digest("hex") as Sha;
}

/** Only the expectation and the later enrollment can change after conversion. */
function frozenRoots(db: Db, project: string): RootProof[] {
  const rows = db.prepare(`SELECT k,proof FROM main.roam_ledger_upgrade WHERE k GLOB '[[]"root",*'`).all() as
    { k: string; proof: string }[];
  const roots: Array<[string, RootProof]> = [];
  for (const row of rows) {
    const [, key, root] = JSON.parse(row.k);
    if (row.k !== rootKey(key, root)) throw new Error("Malformed root identity");
    if (key !== project) continue;
    const proof = decodeRoot(row, root);
    roots.push([root, proof.kind === "waiting" ? { ...proof, expected: null } : proof]);
  }
  return roots.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, proof]) => proof);
}

// Old proofs can still verify their original roots, but cannot establish absence.
function rootDigest(roots: RootProof[], sessions?: readonly string[]): Sha {
  return proofDigest(sessions ? { roots, sessions } : roots);
}

function postCutRoot(db: Db, project: string, root: string, globalDb?: Db, offer?: Completion): RootProof {
  const read = () => {
    const proof = checkedFileProof(db, "worktree"), binding = readBinding(db);
    if (!("manifest" in proof) || !proof.sessions || proof.sessions.includes(root) || proof.key !== project ||
        rootDigest(frozenRoots(db, project), proof.sessions) !== proof.roots || !binding) throw new Error("Missing root proof");
    const tuple = canonicalScopedJson(["post-cut", project, root]);
    const saved = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get(tuple) as { proof: unknown } | undefined;
    const owner = { project, root, input: proofDigest(["post-cut", proof.manifest, project, root]) };
    const rows = proofDigest([]);
    let value: RootProof;
    if (proof.kind === "native") {
      if (!nativeReadback(db, proof)) throw new Error("Missing native readback");
      value = { kind: "native", owner, mapping: [], rows, enrollment: null };
    } else {
      const prior = saved && decodeRoot(saved, root);
      const pinned = prior?.kind === "home" ? prior.value : prior?.kind === "waiting" ? prior.expected : undefined;
      const localHub = binding.hub === proof.machine;
      const home = pinned?.home ?? offer?.home ?? (globalDb || localHub ? proof.cut : binding.hubCut);
      if (!home || home.key !== project) throw new Error("Missing home cut");
      const localHome = home.machine === proof.machine;
      if (localHome && canonicalScopedJson(home) !== canonicalScopedJson(proof.cut)) throw new Error("Changed local cut");
      let history = scopedHomeDigest([]) as Completion["history"];
      if (home.machine === binding.hub) {
        if (!localHub && canonicalScopedJson(home) !== canonicalScopedJson(binding.hubCut)) throw new Error("Changed hub cut");
      } else if (pinned) {
        history = pinned.history;
      } else {
        if (!globalDb || !globalDb.prepare(`SELECT 1 FROM session_homes WHERE session_id=? AND machine_id=?
          AND epoch=1 AND move_id IS NULL AND destination IS NULL AND (state IS NULL OR state='running')`).get(root, home.machine)) {
          throw new Error("Missing initial box assignment");
        }
        assertPlannedStore(globalDb, home.key, db);
        history = homeHistory(globalDb, binding.hub, root);
        if (history.count !== 1) throw new Error("Not an initial assignment");
      }
      const origin = { ...owner, epoch: 1, home, history };
      const seed = { ...origin, after: home.through, through: home.through, count: 0, ids: [], envelopes: [], rows };
      const result = { ...seed, result: proofDigest(seed) };
      value = localHome ? { kind: "home", mapping: [], value: result } : { kind: "waiting", origin, expected: result };
    }
    const encoded = canonicalScopedJson({ version: 1, value });
    if (saved) {
      if (saved.proof !== encoded) throw new Error("Changed post-cut proof");
      return value;
    }
    if (value.kind === "waiting") {
      if (!offer || canonicalScopedJson(offer) !== canonicalScopedJson(value.expected)) throw new Error("Missing hub seed");
    } else if (!db.prepare(`SELECT 1 FROM sessions s, roam_meta m WHERE s.id=? AND s.parent_session_id IS NULL
      AND s.origin_machine=? AND m.id=1 AND m.store_key IS ? AND m.importing=0 AND m.problem IS NULL
      AND NOT EXISTS (SELECT 1 FROM roam_sessions WHERE session_id=s.id AND (m.store_key IS NULL OR state<>'active' OR epoch<>1))`)
      .get(root, proof.machine, proof.kind === "native" ? null : project)) throw new Error("Missing root proof");
    if (nativeLedgerDigest(db, owner) !== rows) throw new Error("Unexpected existing Ledger rows");
    db.prepare("INSERT INTO main.roam_ledger_upgrade(k,proof) VALUES (?,?)").run(tuple, encoded);
    return value;
  };
  return db.raw.inTransaction || db.raw.readonly ? read() : db.raw.transaction(read).immediate();
}

/** A receiver may pin only the exact empty seed for a root outside its own cut. */
export function expectRoot(globalDb: Db, db: Db, key: StoreKey, offer: Completion): RootProof {
  if (db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?").get(rootKey(key, offer.root))) {
    return readRoot(db, key, offer.root);
  }
  return postCutRoot(db, key, offer.root, globalDb, offer);
}

/** A failed first access can roll back its transaction. Discover new local
 * parents again under the proof round, never from a replica's session row. */
export function pinLocalRoots(globalDb: Db, db: Db, key: StoreKey): void {
  const proof = checkedFileProof(db, "worktree", key);
  if (proof.kind !== "upgrade" || !proof.sessions) return;
  const hub = readBinding(db)?.hub === proof.machine;
  const existing = new Set(proof.sessions);
  const sessions = db.prepare(`SELECT s.id FROM sessions s LEFT JOIN roam_sessions r ON r.session_id=s.id
    WHERE s.parent_session_id IS NULL AND s.origin_machine=? AND (r.session_id IS NULL OR (r.state='active' AND r.epoch=1))`)
    .pluck().all(proof.machine) as string[];
  const pinned = db.prepare("SELECT 1 FROM roam_ledger_upgrade WHERE k IN (?,?)");
  const assigned = globalDb.prepare(`SELECT machine_id FROM session_homes WHERE session_id=? AND epoch=1 AND move_id IS NULL
    AND destination IS NULL AND (state IS NULL OR state='running')`).pluck();
  const history = globalDb.prepare("SELECT 1 FROM roam_changes WHERE entity='session_homes' AND row_key=?");
  for (const id of sessions) {
    if (existing.has(id) || pinned.get(rootKey(key, id), canonicalScopedJson(["post-cut", key, id]))) continue;
    if (hub ? history.get(id) : assigned.get(id) !== proof.machine) continue;
    postCutRoot(db, key, id, globalDb);
  }
}

function nativeReadback(db: Db, proof: StoreProof): boolean {
  const row = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").get('["native-readback"]') as
    { proof: string } | undefined;
  if (!row) return false;
  if (row.proof !== canonicalScopedJson({ version: 1, digest: proofDigest(proof) })) throw new Error("Native proof changed");
  return true;
}

/** Only migration may finish an interrupted native readback. Diagnostic
 * readers and ordinary access checks must not repair missing evidence. */
export function resumeNativeReadback(db: Db, scope: Scope, machine?: MachineId): void {
  if (db.raw.readonly || db.raw.inTransaction) return;
  try {
    const proof = readUpgrade(db);
    if (proof.kind !== "native" || proof.scope !== scope || machine && proof.machine !== machine || nativeReadback(db, proof)) return;
    assertRoamMetadata(db);
    confirmNativeReadback(db);
  } catch {
    // Preserve the startup hold and its diagnostic for absent or invalid evidence.
    assertStartupUpgradeSafe(db, 15, machine, scope);
  }
}

/** Check the committed native rows once. Later legitimate edits change their digest. */
export function confirmNativeReadback(db: Db): void {
  if (db.raw.inTransaction || Number(db.pragma("user_version")) !== 15) throw new Error("Expected committed native store");
  db.raw.transaction(() => {
    const proof = checkedFileProof(db, readUpgrade(db).scope);
    if (proof.kind !== "native" || proof.scope === "worktree" && !isAbsolute(proof.key) || !readBinding(db)) throw new Error("Missing native binding");
    const roots = frozenRoots(db, proof.key);
    if (rootDigest(roots, proof.sessions) !== proof.roots) throw new Error("Native roots changed");
    if (nativeReadback(db, proof)) return;
    for (const root of roots) {
      if (root.kind !== "native" || root.enrollment || root.owner.project !== proof.key) throw new Error("Invalid native root");
      checkNativeRows(db, root);
    }
    db.prepare("INSERT INTO main.roam_ledger_upgrade(k,proof) VALUES (?,?)")
      .run('["native-readback"]', canonicalScopedJson({ version: 1, digest: proofDigest(proof) }));
  }).immediate();
}

function verifiedResult(db: Db, key: StoreKey, sessionId: string, proof: StoreProof & { manifest: Sha },
  binding: LocalBinding, root: RootProof) {
  const value = root.kind === "waiting" ? root.expected : root.kind === "home" ? root.value : root.enrollment;
  const ack = readAck(db, key, proof.machine), gaps = unresolvedDependencies(db, key);
  const cut = binding.hub === proof.machine ? value?.home : binding.hubCut;
  if (!value || !ack || !cut || !ack.cuts.some(saved => canonicalScopedJson(saved) === canonicalScopedJson(cut)) ||
      binding.hub !== proof.machine && ack.cuts.length !== 1 || gaps.all || gaps.roots.has(sessionId) ||
      ack.generation !== binding.generation || ack.manifest !== proof.manifest ||
      canonicalScopedJson(ack.receiver) !== canonicalScopedJson({ ...readScopedStoreIdentity(db), instance: proof.instance }) ||
      !ack.entries.some(entry => entry.kind === "verified" && entry.root === sessionId && entry.result === value.result &&
        entry.rows === value.rows)) return holdRoot(db, key, sessionId);
  verifySeedHistory(db, value);
  return value;
}

/** Keep the original project identity intact when its Ledger rows acquire a store key. */
export function nativeSeedProject(db: Db): string | undefined {
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='roam_ledger_upgrade'").get()) {
    if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='ledger_standalone'").get()) return;
    throw new Error("Missing store proof before assignment");
  }
  const proof = readUpgrade(db);
  if (proof.kind !== "native") return;
  if (!isAbsolute(proof.key) || !readBinding(db) || !nativeReadback(db, proof) ||
      rootDigest(frozenRoots(db, proof.key), proof.sessions) !== proof.roots) throw new Error("Missing native readback before enrollment");
  return proof.key;
}

/** The final page owns this write. An interrupted self receipt can replay without reseeding. */
export function closeNativeEnrollment(db: Db, project: string, key: StoreKey, root: string): Completion {
  if (!db.raw.inTransaction || !isAbsolute(project)) throw new Error("Expected native seed transaction");
  const tuple = rootKey(key, root);
  if (db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?").get(tuple)) {
    const existing = readRoot(db, key, root);
    if (existing.kind !== "native" || !existing.enrollment || existing.owner.project !== project) throw new Error("Changed native enrollment");
    verifySeedHistory(db, existing.enrollment);
    return existing.enrollment;
  }
  const original = readRoot(db, project, root), enrollment = describeNativeEnrollment(db, project, root);
  if (enrollment.project !== key) throw new Error("Native enrollment key changed");
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k,proof) VALUES (?,?)").run(tuple,
    canonicalScopedJson({ version: 1, native: proofDigest(original), project, enrollment }));
  return enrollment;
}

/** Read access to a verified replica does not confer membership or edit authority. */
export function assertLedgerReady(db: Db, project: string, sessionId: string): void {
  checkLedgerRoot(db, project, sessionId, db.raw.name);
}

/** Only for a diagnostic reader's verified copy. Never return a Db, grant or mutable binding. */
export function diagnoseSnapshotRoot(db: Db, sourcePath: string, project: string, session: string): boolean {
  if (!db.raw.readonly || !isAbsolute(sourcePath)) return false;
  try {
    if (Number(db.pragma("user_version")) !== 15) return false;
    checkLedgerRoot(db, project, session, sourcePath);
    return true;
  } catch { return false; }
}

function checkLedgerRoot(db: Db, project: string, sessionId: string, source: string): void {
  if (!text(project) || !text(sessionId)) throw new Error("Invalid Ledger owner");
  try {
    const proof = checkedFileProof(db, "worktree", undefined, source);
    const meta = db.prepare("SELECT store_key, capture_enabled, roamable, importing, problem FROM roam_meta WHERE id=1").get() as
      { store_key: string | null; capture_enabled: number; roamable: number; importing: number; problem: string | null } | undefined;
    if (!meta || (meta.store_key !== null && meta.store_key !== project)) return holdRoot(db, project, sessionId);
    if (!("manifest" in proof)) return;
    const binding = (proof as StoreProof & { binding?: LocalBinding }).binding;
    const root = readRoot(db, project, sessionId);
    const owner = db.prepare(`SELECT s.parent_session_id, s.origin_machine, r.state, r.epoch FROM sessions s
      LEFT JOIN roam_sessions r ON r.session_id=s.id WHERE s.id=?`).get(sessionId) as
      { parent_session_id: string | null; origin_machine: string; state: string | null; epoch: number | null } | undefined;
    if (!binding || !owner || owner.parent_session_id !== null || meta.importing !== 0 || meta.problem !== null ||
        rootDigest(frozenRoots(db, proof.key), proof.sessions) !== proof.roots) return holdRoot(db, project, sessionId);
    if (proof.kind === "native" && meta.store_key === null) {
      if (root.kind !== "native" || root.owner.project !== project || proof.key !== project || root.enrollment ||
          owner.state !== null || owner.origin_machine !== proof.machine || !nativeReadback(db, proof)) return holdRoot(db, project, sessionId);
      return;
    }
    if (meta.store_key !== project || storeScope(project) !== "worktree" || meta.roamable !== 1 ||
        proof.kind === "upgrade" && proof.key !== project) return holdRoot(db, project, sessionId);
    const key = project as StoreKey, value = verifiedResult(db, key, sessionId, proof, binding, root);
    const release = readRelease(db, key, sessionId);
    if (root.kind === "waiting" && owner.origin_machine !== proof.machine && (owner.state === null ||
        !release && binding.hub !== proof.machine && owner.state === "retired" && owner.epoch === value.epoch)) return;
    const initializedBox = root.kind === "home" && proof.machine !== binding.hub && value.count === 0 &&
      value.epoch === 1 && value.history.count === 1 && release?.tip.count === 2;
    if (!release || release.result !== value.result || release.generation !== binding.generation ||
        owner.state !== "active" || owner.epoch === null || owner.epoch < value.epoch || meta.capture_enabled !== 1 ||
        (owner.epoch === value.epoch && (value.home.machine !== proof.machine || value.home.instance !== proof.instance ||
          value.home.stream !== proof.stream || !initializedBox && canonicalScopedJson(release.tip) !== canonicalScopedJson(value.history)))) {
      return holdRoot(db, project, sessionId);
    }
  } catch (error) {
    if (error instanceof LedgerUpgradeHold) throw error;
    holdRoot(db, project, sessionId);
  }
}

/** Validate the store binding before the caller resolves its current home. */
export function assertBoundUpgrade(globalDb: Db, db: Db, sessionId: string): void {
  const meta = db.prepare("SELECT store_key, capture_enabled, roamable, importing, problem FROM roam_meta WHERE id=1").get() as
    { store_key: string | null; capture_enabled: number; roamable: number; importing: number; problem: string | null } | undefined;
  const project = meta?.store_key ?? db.raw.name;
  try {
    if (!text(sessionId) || !meta || meta.store_key !== null && storeScope(meta.store_key) !== "worktree") return holdRoot(db, project, sessionId);
    const global = checkedFileProof(globalDb, "global"), local = checkedFileProof(db, "worktree");
    if (global.machine !== local.machine) return holdRoot(db, project, sessionId);
    if (meta.store_key === null) {
      if (local.kind === "upgrade" || global.kind === "upgrade" || meta.importing !== 0 || meta.problem !== null ||
          local.kind !== "native" && local.key !== "" ||
          !db.prepare(`SELECT 1 FROM sessions s WHERE id=? AND parent_session_id IS NULL AND origin_machine=?
            AND NOT EXISTS (SELECT 1 FROM roam_sessions r WHERE r.session_id=s.id)`).get(sessionId, local.machine) ||
          globalDb.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get(sessionId)) return holdRoot(db, project, sessionId);
      assertLedgerReady(db, local.key || project, sessionId);
      return;
    }
    assertPlannedStore(globalDb, meta.store_key as StoreKey, db);
    const root = db.prepare("SELECT parent_session_id FROM sessions WHERE id=?").get(sessionId) as
      { parent_session_id: string | null } | undefined;
    const home = globalDb.prepare("SELECT machine_id,epoch,state,destination FROM session_homes WHERE session_id=?").get(sessionId) as
      { machine_id: string; epoch: number; state: string | null; destination: string | null } | undefined;
    const owner = db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(sessionId) as
      { epoch: number; state: string } | undefined;
    const catalog = globalDb.prepare("SELECT importing,roamable,problem FROM roam_meta WHERE id=1").get() as
      { importing: number; roamable: number; problem: string | null } | undefined;
    if ("manifest" in local) {
      const binding = readBinding(db), key = meta.store_key as StoreKey;
      if (!binding || !root || root.parent_session_id !== null || !catalog || catalog.importing !== 0 ||
          catalog.roamable !== 1 || catalog.problem !== null || rootDigest(frozenRoots(db, local.key), local.sessions) !== local.roots) {
        return holdRoot(db, project, sessionId);
      }
      const record = readRoot(db, key, sessionId), value = verifiedResult(db, key, sessionId, local, binding, record);
      const release = readRelease(binding.hub === global.machine ? globalDb : db, key, sessionId);
      if (!release || release.result !== value.result || release.generation !== binding.generation) return holdRoot(db, project, sessionId);
      if (home) assertHomeHistory(globalDb, binding.hub, sessionId, release.tip);
      else if (!(record.kind === "native" || record.kind === "home" && !value.count && value.home.machine === binding.hub) ||
          release.tip.count !== 0 || canonicalScopedJson(value.history) !== canonicalScopedJson(release.tip) ||
          globalDb.prepare("SELECT 1 FROM roam_changes WHERE entity='session_homes' AND row_key=?").get(sessionId)) {
        return holdRoot(db, project, sessionId);
      }
      // The move gate also checks the current owner and destination. This predicate
      // only proves the holder. Local edits still require assertLedgerReady.
      return;
    }
    if (!root || root.parent_session_id !== null || !catalog || catalog.importing !== 0 || catalog.roamable !== 1 ||
        catalog.problem !== null || meta.importing !== 0 || meta.roamable !== 1 || meta.problem !== null ||
        (home ? home.machine_id !== local.machine || !Number.isSafeInteger(home.epoch) || home.epoch < 1 ||
          home.state !== null && home.state !== "running" || home.destination !== null ||
          !owner || owner.state !== "active" || owner.epoch !== home.epoch || meta.capture_enabled !== 1 : !!owner)) {
      return holdRoot(db, project, sessionId);
    }
    assertLedgerReady(db, project, sessionId);
  } catch (error) {
    if (error instanceof LedgerUpgradeHold) throw error;
    holdRoot(db, project, sessionId);
  }
}

/** Creation cannot substitute for a pinned or unknown store. */
export function assertStoreMayCreate(globalDb: Db, key: StoreKey): void {
  storeScope(key);
  const global = checkedFileProof(globalDb, "global");
  const planRow = globalDb.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?").get('["plan"]');
  if (planRow) {
    const plan = readPlan(globalDb);
    if (plan.holders.some(holder => holder.key === key && holder.machine === global.machine)) {
      throw new Error("Planned store is missing");
    }
    if (global.kind !== "fresh" && global.kind !== "noLegacy") throw new Error("New store binding is not established");
    return;
  }
  if (global.kind !== "fresh" && global.kind !== "noLegacy") throw new Error("Cannot establish whether the store is planned");
}

/** Finish publication of the same freshly created inode, never a copied store. */
export function bindNewPrivateStore(db: Db, previous: ReturnType<typeof scopedFileIdentity>): void {
  if (!db.raw.inTransaction) throw new Error("Private store binding requires a transaction");
  const proof = readUpgrade(db), current = scopedFileIdentity(db.raw.name);
  if (proof.kind !== "fresh" || proof.instance !== previous.instance || fileInstance(db) !== current.instance ||
      previous.path === current.path || dirname(previous.path) !== dirname(current.path) ||
      !/^\.store-[0-9a-f-]+\.db$/.test(basename(previous.path)) || previous.dev !== current.dev ||
      previous.ino !== current.ino || previous.birthtimeNs !== current.birthtimeNs) {
    throw new Error("Private store is not the created inode");
  }
  db.prepare("UPDATE main.roam_ledger_upgrade SET proof=? WHERE k=?")
    .run(canonicalScopedJson({ ...proof, instance: current.instance }), '["store"]');
}

/** Called only in the initial migration transaction, never on a v15 reopen. */
export function installInitialUpgrade(db: Db, scope: Scope, kind: "fresh" | "noLegacy"): void {
  const version = Number(db.pragma("user_version"));
  if (!db.raw.inTransaction || version >= 14 || (kind === "fresh" && version !== 0)) {
    throw new Error("Initial store proof requires an initial migration transaction");
  }
  const meta = db.prepare("SELECT machine_id, store_key, stream_id FROM roam_meta WHERE id=1").get() as
    { machine_id: string; store_key: string | null; stream_id: string | null };
  const proof: StoreProof = { version: 1, kind, scope, instance: fileInstance(db), machine: meta.machine_id,
    key: meta.store_key ?? "", stream: meta.stream_id };
  db.exec("CREATE TABLE main.roam_ledger_upgrade(k TEXT PRIMARY KEY, proof TEXT NOT NULL) WITHOUT ROWID");
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k, proof) VALUES (?, ?)").run('["store"]', canonicalScopedJson(proof));
}

const INVENTORY_TABLES = ["roam_meta", "global_memory", "memory", "sessions", "runs", "run_events", "run_routes", "session_bindings", "roam_locations",
  "session_homes", "roam_sessions", "roam_seed_progress", "todos", "roam_changes", "roam_versions", "roam_receipts", "roam_cursors"] as const;

function inventoryValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new Error("Unsafe integer in confirmed inventory");
    return number;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid confirmed inventory number");
  if (Buffer.isBuffer(value)) return { blobBase64: value.toString("base64") };
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  throw new Error("Invalid confirmed inventory value");
}

function inventoryRows(db: Db, sql: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const row of db.prepare(sql).safeIntegers().iterate() as Iterable<Record<string, unknown>>) {
    rows.push(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, inventoryValue(value)])));
  }
  return rows;
}

/** Recheck the recorded cut while the SQLite writer lock is held. */
export function assertInventoryTransaction(db: Db, inventory: LegacyInventory, machine: string, options: { evidenceBudget?: boolean } = {}): void {
  if (!db.raw.inTransaction) throw new Error("Confirmed recheck requires a transaction");
  const { sha256: _sha256, ...identity } = inventory.file;
  if (Number(db.pragma("user_version")) !== inventory.version || fileInstance(db) !== identity.instance ||
      canonicalScopedJson(scopedFileIdentity(db.raw.name)) !== canonicalScopedJson(identity) ||
      inventory.machine !== null && inventory.machine !== machine ||
      canonicalScopedJson(Object.keys(inventory.tables).sort()) !== canonicalScopedJson([...INVENTORY_TABLES].sort())) {
    throw new Error("Confirmed input changed before migration");
  }
  const eventTable = inventory.tables.run_events;
  const projected = !!eventTable && Object.hasOwn(eventTable, "projection");
  if (Object.entries(inventory.tables).some(([name, table]) => name !== "run_events" && table && Object.hasOwn(table, "projection")) ||
      projected && (inventory.version !== 14 || inventory.scope !== "worktree" || !isEventTable(eventTable))) {
    throw new Error("Invalid confirmed event projection");
  }
  const otherBytes = options.evidenceBudget ? estimateEvidenceTables(db.raw, projected ? INVENTORY_TABLES.filter(name => name !== "run_events") : INVENTORY_TABLES) : 0;
  const schema = inventoryRows(db, "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name");
  if (canonicalScopedJson(schema) !== canonicalScopedJson(inventory.schema)) throw new Error("Confirmed schema changed before migration");
  const names = new Set(schema.filter(row => row.type === "table").map(row => row.name));
  const events = projected && names.has("run_events") ? projectRunEvents(db, EVIDENCE_PART_LIMIT - otherBytes) : null;
  for (const name of INVENTORY_TABLES) {
    const expected = inventory.tables[name];
    if (!names.has(name)) {
      if (expected !== null) throw new Error("Confirmed table changed before migration");
      continue;
    }
    if (!expected) throw new Error("Confirmed table changed before migration");
    if (name === "run_events" && projected) {
      if (canonicalScopedJson(events) !== canonicalScopedJson(expected)) {
        throw new Error("Confirmed rows changed before migration");
      }
      continue;
    }
    const columns = Array.from(db.prepare(`PRAGMA table_info(${name})`).iterate() as Iterable<{ name: string }>, column => column.name);
    const rows = inventoryRows(db, `SELECT * FROM ${name}`);
    if (name === "roam_changes" && columns.includes("seq")) rows.sort((a, b) => Number(a.seq) - Number(b.seq));
    else rows.sort((a, b) => {
      const left = canonicalScopedJson(a), right = canonicalScopedJson(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    if (canonicalScopedJson({ columns, rows }) !== canonicalScopedJson(expected)) {
      throw new Error("Confirmed rows changed before migration");
    }
  }
}

export function assertCheckedTransaction(db: Db, checked: CheckedFile, options: { evidenceBudget?: boolean } = {}): void {
  assertInventoryTransaction(db, checked.inventory, checked.machine, options);
}

/** Create storage before the converter pins roots in the version transaction. */
export function beginCheckedProof(db: Db): void {
  if (!db.raw.inTransaction) throw new Error("Checked proof requires a transaction");
  db.exec("CREATE TABLE main.roam_ledger_upgrade(k TEXT PRIMARY KEY, proof TEXT NOT NULL) WITHOUT ROWID");
}

/** Only an empty, unassigned worktree is eligible without a v14 inventory. */
export function assertConvertibleInput(checked: CheckedFile): void {
  const { inventory, dispositions, roots } = checked;
  if (inventory.version !== 14) {
    if (inventory.version < 1 || inventory.scope !== "worktree" || inventory.storeKey !== null || inventory.machine !== null ||
        !text(inventory.nativeProject) || inventory.tables.roam_meta !== null ||
        Object.values(inventory.tables).some(table => table !== null && (table.rows.length !== 0 || Object.hasOwn(table, "projection"))) ||
        roots.length || dispositions.length || checked.homes.length || checked.plan !== null) {
      throw new Error("Checked proof requires a confirmed empty native store before v14");
    }
    return;
  }
  const todos = inventory.tables.todos?.rows ?? [];
  for (const row of todos) {
    if (!text(row.uuid)) throw new Error("Missing original UUID");
    const matches = dispositions.filter(d => d.instance === inventory.file.instance && d.id === String(row.id) &&
      d.digest === proofDigest(row) && d.kind !== "unresolved");
    if (matches.length !== 1) throw new Error("Missing or ambiguous original disposition");
    if (inventory.scope === "worktree" && matches[0].kind === "convert" && !roots.some(cut => cut.kind !== "waiting" &&
        cut.rows.some(original => original.instance === inventory.file.instance && original.id === row.id))) {
      throw new Error("Missing selected worktree original");
    }
  }
  if (inventory.scope !== "worktree") return;
  const verified = new Set(roots.map(cut => cut.root));
  for (const row of inventory.tables.sessions?.rows ?? []) {
    const links = checked.childRoots?.filter(link => link.session === row.id) ?? [];
    if (links.length) {
      if (links.length !== 1 || !verified.has(links[0].root) || links[0].root === row.id) throw new Error("Unproved worktree session");
      continue;
    }
    if (row.parent_session_id === null && !verified.has(String(row.id)) &&
        !dispositions.some(d => d.kind === "retire" && todos.some(todo => todo.session_id === row.id && String(todo.id) === d.id))) {
      throw new Error("Unproved worktree session");
    }
  }
}

function nativeSelection(checked: CheckedFile): boolean {
  const { inventory } = checked;
  return inventory.storeKey === null || inventory.scope === "global" && checked.plan === null && inventory.head === 0 &&
    inventory.tables.roam_meta?.rows[0]?.capture_enabled === 0;
}

export function installCheckedProof(db: Db, checked: CheckedFile, backup: Sha): void {
  if (!db.raw.inTransaction) throw new Error("Checked proof requires a transaction");
  assertConvertibleInput(checked);
  const inventory = checked.inventory, meta = db.prepare("SELECT machine_id, store_key, stream_id FROM roam_meta WHERE id=1").get() as
    { machine_id: string; store_key: string | null; stream_id: string | null } | undefined;
  const key = inventory.storeKey ?? inventory.nativeProject ?? (inventory.scope === "worktree" ? null : checked.globalRoot);
  if (!text(key) || !sha(backup) || !sha(inventory.digest) || !sha(checked.release) || !sha(checked.manifest) ||
      fileInstance(db) !== inventory.file.instance || !meta || meta.machine_id !== checked.machine || meta.store_key !== inventory.storeKey ||
      !text(meta.stream_id) || inventory.stream !== null && meta.stream_id !== inventory.stream ||
      Number(db.pragma("user_version")) !== inventory.version) throw new Error("Invalid checked store identity");
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='roam_ledger_upgrade'").get()) beginCheckedProof(db);
  const roots = frozenRoots(db, key);
  if (roots.length !== checked.roots.length || checked.roots.some(cut => cut.project !== key || readRoot(db, key, cut.root).kind !== cut.kind)) {
    throw new Error("Committed root set does not match selection");
  }
  const dispositions = [...checked.dispositions].sort((a, b) => {
    const x = canonicalScopedJson([a.instance, a.id]), y = canonicalScopedJson([b.instance, b.id]);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const sessions = (inventory.tables.sessions?.rows ?? []).map(({ id }) => {
    if (!text(id)) throw new Error("Invalid session at conversion cut");
    return id;
  }).sort();
  const native = nativeSelection(checked);
  const proof: StoreProof = { version: 1, kind: native ? "native" : "upgrade", scope: inventory.scope,
    instance: inventory.file.instance, machine: checked.machine, key, stream: meta.stream_id, release: checked.release,
    manifest: checked.manifest, backup, inventory: inventory.digest as Sha, sessions, roots: rootDigest(roots, sessions),
    cut: native ? null : confirmedCut(inventory), dispositions };
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k, proof) VALUES (?, ?)").run('["store"]', canonicalScopedJson(proof));
  readUpgrade(db);
  if (native) db.prepare("INSERT INTO main.roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run('["native-source"]', inventory.file.sha256);
  if (checked.plan) putPlan(db, checked.plan);
}

/** A verified snapshot of a completed file can stand in for its old input on retry. */
export function committedUpgrade(db: Db, file: CheckedFile, hub: MachineId): Sha {
  const proof = checkedFileProof(db, file.inventory.scope, undefined, file.inventory.file.path);
  const binding = (proof as StoreProof & { binding?: LocalBinding }).binding;
  const key = file.inventory.storeKey ?? file.inventory.nativeProject ?? file.globalRoot;
  if (Number(db.pragma("user_version")) !== 15 || !("inventory" in proof) || !binding ||
      proof.machine !== file.machine || proof.instance !== file.inventory.file.instance || proof.key !== key ||
      proof.kind !== (nativeSelection(file) ? "native" : "upgrade") || proof.manifest !== file.manifest ||
      proof.inventory !== file.inventory.digest || proof.release !== file.release || binding.generation !== file.generation ||
      binding.hub !== hub || proof.roots !== rootDigest(frozenRoots(db, key), proof.sessions) ||
      proof.kind === "upgrade" && canonicalScopedJson(proof.cut) !== canonicalScopedJson(confirmedCut(file.inventory))) {
    throw new Error("Completed store differs from the confirmed input");
  }
  for (const cut of file.roots) {
    const root = readRoot(db, key, cut.root);
    const origin = root.kind === "home" ? root.value : root.kind === "native" ? root.owner : root.origin;
    if (root.kind !== cut.kind || origin.project !== cut.project || origin.input !== cut.input) throw new Error("Changed committed root");
    if (root.kind === "home") verifySeedHistory(db, root.value);
  }
  if (file.plan) {
    const plan = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").pluck().get('["plan"]');
    if (plan !== canonicalScopedJson({ version: 1, value: file.plan })) throw new Error("Changed committed plan");
  }
  return proof.backup;
}

/** Match the read-only metadata checks in roam/layout before any upgrade hold. */
function assertRoamMetadata(db: Db): void {
  const rows = db.prepare(`SELECT id, machine_id, stream_id, store_key, hlc_ms, hlc_count,
    capture_enabled, importing, roamable, problem FROM roam_meta`).all() as Array<Record<string, unknown>>;
  if (rows.length === 0) throw new Error("Missing core roaming metadata row");
  const meta = rows[0];
  if (rows.length !== 1 || meta.id !== 1 || typeof meta.machine_id !== "string" || !meta.machine_id ||
      typeof meta.stream_id !== "string" || !meta.stream_id ||
      (meta.store_key !== null && typeof meta.store_key !== "string") ||
      (meta.problem !== null && typeof meta.problem !== "string") ||
      ![meta.capture_enabled, meta.importing, meta.roamable].every(value => value === 0 || value === 1) ||
      ![meta.hlc_ms, meta.hlc_count].every(value => Number.isSafeInteger(value) && (value as number) >= 0)) {
    throw new Error("Invalid core roaming metadata");
  }
}

/** Refuse an unproved v14 store or older populated legacy table before startup writes. */
export function assertStartupUpgradeSafe(db: Db, version: number, machine?: string, scope?: Scope): void {
  if (version >= 14 && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_meta'").get()) {
    assertRoamMetadata(db);
  }
  if (version === 15) {
    try {
      const proof = readUpgrade(db);
      const meta = db.prepare("SELECT machine_id, store_key, stream_id FROM roam_meta WHERE id=1").get() as
        { machine_id: string; store_key: string | null; stream_id: string | null } | undefined;
      if (!meta || proof.instance !== fileInstance(db) || proof.machine !== meta.machine_id || proof.stream !== meta.stream_id ||
          (scope !== undefined && proof.scope !== scope) || (proof.kind !== "native" && proof.key !== "" && proof.key !== meta.store_key)) {
        hold(db, machine);
      }
      if (proof.kind === "native" || proof.kind === "upgrade") {
        const binding = readBinding(db);
        if (!binding || machine && proof.machine !== machine || rootDigest(frozenRoots(db, proof.key), proof.sessions) !== proof.roots) hold(db, machine);
        if (proof.kind === "native") {
          if (!nativeReadback(db, proof)) hold(db, machine);
        } else {
          const cut = proof.cut;
          if (binding.hub !== proof.machine && !binding.hubCut || !cut || cut.key !== proof.key || cut.machine !== proof.machine || cut.instance !== proof.instance ||
              cut.stream !== proof.stream || storeScope(proof.key) !== proof.scope) hold(db, machine);
          if (proof.scope === "global" && binding.hub === proof.machine && readPlan(db).hub !== binding.hub) hold(db, machine);
        }
      }
    } catch (error) {
      if (error instanceof LedgerUpgradeHold) throw error;
      hold(db, machine);
    }
  }
  if (version === 0) {
    // FTS shadow tables contain housekeeping rows even when their logical table
    // is empty. Inspect the logical tables, not their private backing tables.
    const tables = db.prepare("PRAGMA main.table_list").all() as Array<{ name: string; type: string }>;
    for (const { name, type } of tables) {
      if ((type !== "table" && type !== "virtual") || name.startsWith("sqlite_")) continue;
      let populated: unknown;
      try { populated = db.prepare(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get(); }
      catch { hold(db, machine); }
      if (populated) hold(db, machine);
    }
  }
  if (version === 14 || (version < 14 && hasTodos(db) && db.prepare("SELECT 1 FROM todos LIMIT 1").get())) {
    hold(db, machine);
  }
}

/** Direct layout operations must never retire legacy work or disguise an old file as fresh. */
export function assertLedgerLayoutSafe(db: Db, from: "fresh" | "pre14" | "v14"): void {
  const version = Number(db.pragma("user_version"));
  const todos = hasTodos(db);
  if ((from === "fresh" && (version !== 0 || todos)) ||
      (todos && db.prepare("SELECT 1 FROM todos LIMIT 1").get())) {
    hold(db);
  }
}
