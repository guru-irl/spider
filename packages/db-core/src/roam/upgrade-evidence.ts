import { createHash } from "node:crypto";
import type { Db } from "../db";
import { collectNativeEvidence } from "./upgrade-native";
import { assertHlc, compareHlc } from "./hlc";
import { isRoamUuid, storeScope } from "./codec";
import { sameMemoryVersion, MEMORY_REPLAY_PREFIX } from "./memory-replay";
import { checkHomeChain } from "./upgrade-history";
import type { Home, JsonObject, Scope, StoredRecord, StoreKey } from "./types";
import { canonicalScopedJson, portableEnvelope, scopedChangeDigest, scopedStoreFileIdentity, type ScopedLedgerRow } from "./scoped-prefix";
import type { CheckedFile, Cut, HomeCut, HomeProof, Pin, Disposition, Selected, Sha } from "./upgrade-contracts";
import type { LegacyInventory } from "./upgrade-input";

export function evidenceDigest(value: unknown): Sha {
  return createHash("sha256").update(canonicalScopedJson(value)).digest("hex") as Sha;
}

export class UnmatchedRepoRowError extends Error {
  constructor() { super("Repository todo rows do not exactly match the proved home. Reconcile them and recollect the cohort."); }
}

// One replayed ancestry decision per owner on this machine. A NULL SQL
// parent is not a decision. Only the collector's verified links belong here.
export type Owner = {
  session: string; root: string; project: string; instance: string; machine: string;
  // The original child session can be in a different store from the root.
  sourceInstance?: string; parent?: string;
};
type Original = Selected & { done: 0 | 1 };
type Group = Pick<Owner, "root" | "project" | "instance" | "machine"> & { sources: Original[]; rows: Selected[] };
type Impact = { instance: string; id: string; digest: Sha; reason: string };
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const time = (v: unknown): v is number => integer(v) && v <= 8640000000000000;

export function validOriginalUuid(value: unknown): value is string {
  return text(value) && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value);
}

function original(instance: string, row: Record<string, unknown>): Original | undefined {
  const { id, session_id: session, uuid, seq, text: body, created_at: created, updated_at: updated, done } = row;
  if (!integer(id) || !text(session) || !validOriginalUuid(uuid) ||
      !integer(seq) || !seq || !text(body) || !time(created) || !(updated === null || time(updated)) || !(done === 0 || done === 1)) return;
  return { instance, id, digest: evidenceDigest(row), session, uuid, seq, text: body, created, updated, done };
}

/** Route local originals; remote replicas can only be mapped after cohort replay. */
export function routeRepoRows(files: readonly LegacyInventory[], owners: readonly Owner[], retired: readonly Owner[] = [],
  deferred?: Original[]): { groups: Group[]; impacts: Impact[] } {
  const groups = new Map<string, Group>();
  const impacts: Impact[] = [];
  const targets = new Map(files.filter(f => f.scope === "worktree").map(f => [f.file.instance, f]));
  const seen = new Map<string, { group: Group; source: Original; bytes: string }>();
  for (const file of files) {
    const { instance } = file.file;
    const table = file.tables.todos;
    if (!table) {
      if (file.schema.some(r => r.name === "todos")) impacts.push({ instance, id: "todos", digest: evidenceDigest(file.schema), reason: "unreadable originals" });
      continue;
    }
    // v14 quarantined native duplicates without dropping them. Original UUIDs,
    // not display sequences, identify the work after the checked conversion.
    const meta = file.tables.roam_meta?.rows[0];
    const nativeDuplicates = file.version === 14 && file.scope === "worktree" && file.storeKey === null &&
      file.nativeProject && file.head === 0 && meta?.capture_enabled === 0 && meta.roamable === 0 &&
      typeof meta.problem === "string" && /^Duplicate todo sequence for row IDs [0-9]+(?:,[0-9]+)+$/.test(meta.problem);
    const sequences = new Set<string>();
    for (const row of table.rows) {
      const slot = canonicalScopedJson([row.session_id, row.seq]);
      if (!nativeDuplicates && sequences.has(slot)) impacts.push({ instance, id: String(row.id), digest: evidenceDigest(row), reason: "duplicate sequence" });
      sequences.add(slot);
    }
    for (const row of table.rows) {
      const hold = (reason: string) => impacts.push({ instance, id: String(row.id), digest: evidenceDigest(row), reason });
      if (file.version === 0) { hold("unversioned input"); continue; }
      if (!table.columns.includes("uuid") || !row.uuid) { hold("missing original UUID"); continue; }
      const source = original(instance, row);
      if (!source) { hold("invalid original"); continue; }
      if (file.version !== 14 || file.scope === "global") { hold("unsupported older input"); continue; }
      if (retired.some(o => o.instance === instance && o.session === source.session)) continue;
      const matches = owners.filter(o => o.session === source.session && o.machine === file.machine);
      // A repo-only holder has no local owner. It must not create a local group.
      if (!matches.length && file.scope === "repo" && deferred) {
        deferred.push(source); continue;
      }
      const owner = matches[0];
      const target = owner && targets.get(owner.instance);
      const origin = owner && targets.get(owner.sourceInstance ?? owner.instance);
      const sessions = origin?.tables.sessions?.rows.filter(r => r.id === source.session);
      const parent = sessions?.[0]?.parent_session_id;
      if (matches.length !== 1 || !target || target.machine !== file.machine || !text(owner.root) ||
          (target.storeKey ?? target.nativeProject) !== owner.project || (file.scope === "worktree" && file !== origin) ||
          (file.scope === "repo" && file.storeKey && `repo:${owner.project.slice(9, owner.project.lastIndexOf(":"))}` !== file.storeKey) ||
          sessions?.length !== 1 || (parent != null && parent !== (owner.parent ?? owner.root)) ||
          !target.tables.sessions?.rows.some(r => r.id === owner.root)) {
        hold("unproved owner"); continue;
      }
      const { root, project, machine } = owner;
      const key = canonicalScopedJson([owner.instance, root]);
      let group = groups.get(key);
      if (!group) {
        group = { root, project, machine, instance: owner.instance, sources: [], rows: [] };
        groups.set(key, group);
      }
      group.sources.push(source);
      const { id: _id, ...portable } = row;
      const bytes = canonicalScopedJson(portable);
      const prior = seen.get(source.uuid);
      if (prior) {
        if (prior.bytes !== bytes || prior.group !== group || prior.source.instance === instance) {
          hold("conflicting UUID");
          impacts.push({ instance: prior.source.instance, id: String(prior.source.id), digest: prior.source.digest, reason: "conflicting UUID" });
          continue;
        }
        if (file.scope !== "worktree") continue;
      }
      seen.set(source.uuid, { group, source, bytes });
    }
  }
  for (const { group, source: { done, ...row } } of seen.values()) if (!done) group.rows.push(row);
  for (const group of groups.values()) group.rows.sort((a, b) => {
    if (a.session !== b.session) {
      if (a.session === group.root) return -1;
      if (b.session === group.root) return 1;
      return a.session < b.session ? -1 : 1;
    }
    return a.seq - b.seq || (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : a.id - b.id);
  });
  return { groups: impacts.length ? [] : [...groups.values()], impacts };
}

/** The cold sync proof needs only original stream rows, not application data. */
export type DeliveryHistory = Pick<LegacyInventory, "machine" | "stream" | "scope" | "storeKey" | "head"> & {
  tables: Record<string, { rows: Record<string, unknown>[] } | null>;
};

export function originalChanges(file: DeliveryHistory): StoredRecord[] {
  const rows = file.tables.roam_changes?.rows;
  if (!rows || rows.length !== file.head || !isRoamUuid(file.machine) || !isRoamUuid(file.stream) ||
      storeScope(file.storeKey) !== file.scope) throw new Error("Missing legacy stream");
  const ids = new Set<string>();
  return rows.map((row, i) => {
    const record = portableEnvelope({ ...row, portable_json: row.wire_json ?? row.body_json } as ScopedLedgerRow, file.storeKey as StoreKey);
    if (record.schema !== 14 || record.seq !== i + 1 || ids.has(record.changeId) ||
        (record.clock.machine === file.machine && record.clock.stream !== file.stream)) throw new Error("Broken original stream");
    ids.add(record.changeId);
    return record;
  });
}

type SlotGap = { sender: string; seq: number; reason: "tail" | "receipt" | "skip" | "stream" };
function receiptMatches(file: DeliveryHistory, records: StoredRecord[], receipt: Record<string, unknown>, relay: boolean) {
  const { after_seq: after, through_seq: through, batch_id: batchId } = receipt;
  if (!integer(after) || !integer(through) || !text(batchId) || through <= after || through > records.length) return false;
  // Recreate v14 wire bytes, not canonical JSON. Header and record property order matter.
  const header = { protocol: 1, schema: 14, batchId, senderMachine: file.machine, senderStream: file.stream,
    storeKey: file.storeKey, after, through, count: through - after };
  const hash = createHash("sha256").update(JSON.stringify(header)).update("\n");
  for (const record of records.slice(after, through)) {
    const line = relay && record.clock.machine !== file.machine ? { seq: record.seq, relayedChangeId: record.changeId } : record;
    hash.update(JSON.stringify(line)).update("\n");
  }
  return hash.digest("hex") === receipt.sha256;
}

function direction(from: DeliveryHistory, to: DeliveryHistory, records: StoredRecord[], destination: StoredRecord[]): SlotGap[] {
  const sender = from.machine!;
  const matches = (row: Record<string, unknown>) => row.peer_machine === sender && row.peer_stream === from.stream;
  const cursors = to.tables.roam_cursors?.rows.filter(matches);
  const receipts = to.tables.roam_receipts?.rows.filter(matches).sort((a, b) => Number(a.after_seq) - Number(b.after_seq));
  const cursor = cursors?.length ? cursors[0].last_seq : 0;
  if (!cursors || cursors.length > 1 || !receipts || !integer(cursor) || cursor > records.length) return [{ sender, seq: 0, reason: "receipt" }];
  let through = 0;
  for (const receipt of receipts) {
    if (receipt.after_seq !== through || (!receiptMatches(from, records, receipt, false) && !receiptMatches(from, records, receipt, true))) {
      return [{ sender, seq: through + 1, reason: "receipt" }];
    }
    through = Number(receipt.through_seq);
  }
  if (through !== cursor) return [{ sender, seq: through + 1, reason: "receipt" }];
  const installed = new Map(destination.map(r => [r.changeId, r]));
  const gaps: SlotGap[] = [];
  for (const record of records) {
    const { seq, changeId, entity } = record;
    if (seq > cursor) { gaps.push({ sender, seq, reason: "tail" }); continue; }
    const alias = changeId.startsWith(MEMORY_REPLAY_PREFIX) ? changeId.slice(MEMORY_REPLAY_PREFIX.length) : MEMORY_REPLAY_PREFIX + changeId;
    const other = installed.get(changeId) ?? (sameMemoryVersion(entity, changeId, alias) ? installed.get(alias) : undefined);
    if (!other || scopedChangeDigest({ ...other, changeId }) !== scopedChangeDigest(record)) gaps.push({ sender, seq, reason: "skip" });
  }
  return gaps;
}

export function checkDelivery(a: DeliveryHistory, b: DeliveryHistory): SlotGap[] {
  try {
    if (a.storeKey !== b.storeKey || a.machine === b.machine) throw new Error("Different stores");
    const left = originalChanges(a), right = originalChanges(b);
    return [...direction(a, b, left, right), ...direction(b, a, right, left)];
  } catch { return [{ sender: a.machine ?? "unknown", seq: 0, reason: "stream" }]; }
}

// Only the journal decoder can supply a departure. Never serialize these
// bindings into the plan: inspect and apply both replay the collected bytes.
type MoveCut = { key: string; sender: string; streamId: string; through: number };
export type ReadDeparture = (hub: string, root: string, key: string, moveId: string) => {
  source: Home; arrival: Home; historyMachine: string; sourcePlacement: unknown;
} & ({ disposition?: "relocated"; destinationStream: string; cut: MoveCut; destinationPlacement: unknown } |
  { disposition: "undone"; destinationMachine: string; cut?: MoveCut });

export function proveMovedHistory(hub: string, root: string, key: string, chain: StoredRecord[],
  stores: LegacyInventory[], readDeparture?: ReadDeparture): { authorized: Set<string>; placements: Map<string, unknown>; first: string } {
  const { intervals, placements, first } = proveMoveIntervals(hub, root, key, chain, stores, readDeparture);
  const central = unique(stores.filter(s => s.machine === hub && s.storeKey === key), "move store");
  const authorized = new Set<string>();
  for (const file of stores) {
    const machine = file.machine!;
    const meta = unique(file.tables.roam_meta?.rows ?? [], "writer clock");
    let previous: StoredRecord | undefined;
    for (const record of originalChanges(file)) {
      if (record.clock.machine !== machine) continue;
      assertHlc(record.clock);
      if (!integer(meta.hlc_ms) || !integer(meta.hlc_count) || record.clock.ms > meta.hlc_ms ||
          record.clock.ms === meta.hlc_ms && record.clock.count > meta.hlc_count ||
          previous && compareHlc(previous.clock, record.clock) >= 0) throw new Error("Writer clock disagrees");
      previous = record;
      if (record.writerSession !== root) continue;
      const allowed = intervals.get(record.writerEpoch!);
      if (!allowed || allowed.machine !== machine || record.seq <= allowed.after || record.seq > allowed.through) {
        throw new Error("Write outside frozen move interval");
      }
      authorized.add(record.changeId);
    }
  }
  // Every spoke must have delivered its full original stream to the hub,
  // which must have delivered the same envelopes to the current home.
  for (const file of stores) if (file !== central && checkDelivery(central, file).length) throw new Error("Incomplete move delivery");
  return { authorized, placements, first };
}

type MoveInterval = { machine: string; after: number; through: number; arrival: string | null; departure: string | null };

/** The cold deploy checks both endpoints of each writer's sequence range
 * against the same intervals as offline replay, without shipping the rows. */
export function proveMoveIntervals(hub: string, root: string, key: string, chain: StoredRecord[],
  stores: Pick<LegacyInventory, "machine" | "storeKey" | "head" | "stream" | "tables">[], readDeparture?: ReadDeparture):
  { intervals: Map<number, MoveInterval>; placements: Map<string, unknown>; first: string } {
  let baseEpoch = 1;
  if (chain[0]?.body?.state === null) {
    // Callers independently check the full chain against the hub stream and live row.
    checkHomeChain(chain, hub, chain[0].clock.stream, root, chain.at(-1)?.body ?? undefined);
    baseEpoch = Number(chain[0].body.epoch);
    chain = chain.slice(1);
  }
  if (chain.length < 3 || chain.length % 2 !== 1) throw new Error("Invalid move history length");
  if (!readDeparture) throw new Error("Missing move checkpoint");
  const store = (machine: string) => unique(stores.filter(s => s.machine === machine && s.storeKey === key), "move store");
  const placements = new Map<string, unknown>();
  const intervals = new Map<number, MoveInterval>();
  const last = new Map<string, number>();
  const arrivals = new Map<string, Map<string, number>>();
  const running = (index: number): Home => {
    const body = chain[index].body;
    if (body?.state !== "running" || body.epoch !== baseEpoch + index || body.session_id !== root || !isRoamUuid(body.machine_id) ||
        !integer(body.updated_at) || !(body.move_id === null || text(body.move_id))) throw new Error("Unproved running epoch");
    return { sessionId: root, epoch: body.epoch, machineId: body.machine_id, updatedAt: body.updated_at, moveId: body.move_id };
  };
  const tip = running(chain.length - 1), first = running(0).machineId;
  const matches = (a: Home, b: Home) => a.machineId === b.machineId && a.sessionId === b.sessionId && a.epoch === b.epoch &&
    a.moveId === b.moveId && a.updatedAt === b.updatedAt;
  for (let i = 0; i < chain.length; i += 2) {
    const home = running(i), machine = home.machineId, source = store(machine);
    const prior = last.get(machine), after = prior ? intervals.get(prior)!.through : 0;
    let through = source.head!, move: string | null = null;
    if (i + 1 < chain.length) {
      const moving = chain[i + 1].body, next = running(i + 2);
      if (moving?.state !== "moving" || moving.session_id !== root || moving.machine_id !== machine || moving.epoch !== home.epoch + 1 ||
          !text(moving.move_id) || moving.updated_at !== next.updatedAt || next.moveId !== moving.move_id) {
        throw new Error("Unproved move transition");
      }
      move = moving.move_id;
      const departure = readDeparture(hub, root, key, move), { cut } = departure;
      const undone = departure.disposition === "undone";
      if (undone ? moving.destination !== departure.destinationMachine || next.machineId !== machine : moving.destination !== next.machineId) {
        throw new Error("Unproved move transition");
      }
      // A new home is checked before its first row is inserted, so its saved plan has updatedAt=0.
      const firstPreflight = i === 0 && home.moveId === null && home.updatedAt > 0 &&
        departure.source.updatedAt === 0 && matches({ ...home, updatedAt: 0 }, departure.source);
      if (undone && !cut) throw new Error("Missing undo boundary");
      if (!(matches(home, departure.source) || firstPreflight) || !matches(next, departure.arrival) || departure.historyMachine !== first ||
          !undone && departure.destinationStream !== store(next.machineId).stream || !cut || cut.sender !== machine || cut.streamId !== source.stream ||
          cut.key !== key || !integer(cut.through) || cut.through < after || cut.through > source.head!) throw new Error("Move cut disagrees with history");
      through = cut.through;
      placements.set(machine, departure.sourcePlacement);
      if (!undone) {
        placements.set(next.machineId, departure.destinationPlacement);
        const proven = arrivals.get(next.machineId) ?? new Map<string, number>();
        proven.set(move, next.epoch); arrivals.set(next.machineId, proven);
      }
    }
    intervals.set(home.epoch, { machine, after, through, arrival: home.moveId, departure: move });
    last.set(machine, home.epoch);
  }
  store(hub);
  for (const file of stores) {
    const machine = file.machine!, epoch = last.get(machine), interval = epoch && intervals.get(epoch);
    const membership = unique(file.tables.roam_sessions?.rows.filter(r => r.session_id === root) ?? [], "membership");
    const priorArrival = typeof membership.move_id === "string" ? arrivals.get(machine)?.get(membership.move_id) : undefined;
    if (machine === tip.machineId) {
      if (membership.state !== "active" || membership.epoch !== tip.epoch || membership.freeze_seq !== null ||
          membership.move_id !== null && membership.move_id !== tip.moveId && !(priorArrival !== undefined && priorArrival < tip.epoch)) {
        throw new Error("Conflicting active membership");
      }
    } else if (interval) {
      // Participant activation pins the arrival ID. A v0 freeze changes only state.
      if (!["frozen", "retired"].includes(String(membership.state)) || membership.epoch !== epoch ||
          membership.move_id !== null && membership.move_id !== interval.arrival && membership.move_id !== interval.departure &&
            !(priorArrival !== undefined && epoch !== undefined && priorArrival < epoch) ||
          membership.freeze_seq !== null && membership.freeze_seq !== interval.through) throw new Error("Conflicting frozen membership");
    } else if (membership.state !== "retired" || !integer(membership.epoch) || !intervals.has(membership.epoch) ||
        membership.freeze_seq !== null || membership.move_id !== null) {
      // v14 apply keeps the first received writer epoch. It never grants this replica a writing interval.
      throw new Error("Conflicting replica membership");
    }
    const session = unique(file.tables.sessions?.rows.filter(r => r.id === root) ?? [], "moved session");
    if (session.origin_machine !== first || session.parent_session_id !== null) throw new Error("Moved session origin disagrees");
  }
  return { intervals, placements, first };
}

export function captured(file: LegacyInventory, root: string, authors: ReadonlyMap<number, string>, records: StoredRecord[] = originalChanges(file)):
  { history: Map<string, StoredRecord>; winners: Map<string, StoredRecord>; sources: Map<string, Original> } {
  const versions = file.tables.roam_versions?.rows.filter(r => r.entity === "todos");
  const todos = file.tables.todos?.rows.filter(r => r.session_id === root);
  if (!versions || !todos) throw new Error("Missing original rows");
  const winners = new Map<string, StoredRecord>();
  const history = new Map<string, StoredRecord>();
  const byId = new Map(records.map(r => [r.changeId, r]));
  for (const version of versions) {
    const record = byId.get(String(version.change_id));
    if (record?.entity !== "todos" || record.rowKey !== version.row_key) throw new Error("Orphaned todo version");
  }
  for (const record of records) {
    if (record.entity !== "todos" || record.writerSession !== root) continue;
    const old = winners.get(record.rowKey);
    if (authors.get(record.writerEpoch!) !== record.clock.machine || (!old && record.op === "delete") ||
        (old && (old.op === "delete" || compareHlc(old.clock, record.clock) >= 0 || old.writerEpoch! > record.writerEpoch!))) {
      throw new Error("Unproved todo transition");
    }
    history.set(record.changeId, record);
    winners.set(record.rowKey, record);
  }
  const live = new Map(todos.map(row => [row.uuid, row]));
  if (live.size !== todos.length) throw new Error("Duplicate original");
  const sources = new Map<string, Original>();
  for (const [uuid, record] of winners) {
    const version = versions.find(v => v.row_key === uuid);
    const { clock } = record;
    if (!version || version.change_id !== record.changeId || version.origin_machine !== clock.machine || version.origin_stream !== clock.stream ||
        version.hlc_ms !== clock.ms || version.hlc_count !== clock.count || version.deleted !== Number(record.op === "delete")) {
      throw new Error("Missing or different todo version");
    }
    if (record.op === "delete") continue;
    const row = live.get(uuid);
    const source = row && original(file.file.instance, row);
    if (!row || !source) throw new Error("Missing captured original");
    const { id: _, ...body } = row;
    if (canonicalScopedJson(body) !== canonicalScopedJson(record.body)) throw new Error("Different captured original");
    live.delete(uuid);
    sources.set(uuid, source);
  }
  if (live.size) throw new Error("Uncaptured original");
  return { history, winners, sources };
}

export function explainInputs(home: LegacyInventory, peer: LegacyInventory, root: string, authors: ReadonlyMap<number, string>): Disposition[] {
  const authoritative = captured(home, root, authors);
  const replica = home === peer ? authoritative : captured(peer, root, authors);
  for (const [id, record] of replica.history) {
    const original = authoritative.history.get(id);
    if (!original || scopedChangeDigest(original) !== scopedChangeDigest(record)) throw new Error("Unexplained contribution");
  }
  const dispositions: Disposition[] = [];
  for (const [file, cut] of [[home, authoritative], [peer, replica]] as const) {
    if (file === home && dispositions.length) continue;
    for (const [uuid, winner] of cut.winners) {
      const latest = authoritative.winners.get(uuid)!;
      const source = cut.sources.get(uuid);
      const kind = winner.changeId !== latest.changeId ? "superseded" :
        !source ? "deleted" : source.done ? "done" : file === home ? "convert" : "replica";
      dispositions.push({ instance: file.file.instance, id: source ? String(source.id) : winner.changeId,
        digest: source?.digest ?? scopedChangeDigest(winner) as Sha, kind, reason: `Home change ${latest.changeId}` });
    }
  }
  return dispositions;
}

export function compareInputs(home: LegacyInventory, peer: LegacyInventory, root: string, epoch: number): { inputsExplained: boolean; slotsDelivered: boolean; gaps: SlotGap[]; dispositions: Disposition[] } {
  const gaps = checkDelivery(home, peer);
  const delivery = { gaps, slotsDelivered: !gaps.length };
  try {
    const dispositions = explainInputs(home, peer, root, new Map([[epoch, home.machine!]]));
    return { ...delivery, dispositions, inputsExplained: true };
  } catch { return { ...delivery, dispositions: [], inputsExplained: false }; }
}

/** Internal output of F03/F04 replay, never decoded from the manifest as a verdict. */
export type ReplayedCut = {
  readDeparture?: ReadDeparture;
  release: Sha; generation: Sha; hub: string | null; limit: number;
  writers: readonly string[]; observed: readonly string[];
  pins: readonly { machine: string; key: string; instance: string; stream: string }[];
  placements: readonly { machine: string; root: string; project: string; epoch: number; home: string; generation: Sha }[];
  operations: readonly { kind: string; result: "complete" | "aborted" | null }[];
  owners: readonly Owner[];
  missing: readonly Owner[];
  backup: readonly Sha[];
  retired?: readonly Owner[];
};
export type CollectedFile = { inventory: LegacyInventory; globalRoot: string; machine: string };

function unique<T>(items: readonly T[], what: string): T {
  if (items.length !== 1) throw new Error(`Missing or ambiguous ${what}`);
  return items[0];
}

function checkWriters(files: readonly CollectedFile[], facts: ReplayedCut): Pin[] {
  const writers = new Set(facts.writers);
  if (writers.size !== facts.writers.length || !writers.size || facts.observed.some(m => !writers.has(m)) ||
      facts.writers.some(m => !isRoamUuid(m) || !files.some(f => f.machine === m))) throw new Error("Unbounded writer roster");
  if (facts.operations.some(op => op.result !== "complete" && op.result !== "aborted")) throw new Error("Incomplete operation");
  if (![facts.generation, facts.release].every(s => /^[0-9a-f]{64}$/.test(s))) throw new Error("Invalid generation or release");
  const pins: Pin[] = [];
  const instances = new Set<string>();
  for (const { inventory: file, machine } of files) {
    const { digest, ...body } = file;
    const { instance } = file.file;
    if (instances.has(instance) || digest !== evidenceDigest(body) || file.machine !== machine || !writers.has(machine)) {
      throw new Error("Inventory digest, identity or writer mismatch");
    }
    instances.add(instance);
    for (const table of ["sessions", "runs", "roam_changes", "roam_versions"]) {
      for (const row of file.tables[table]?.rows ?? []) {
        if (row.origin_machine != null && !writers.has(String(row.origin_machine))) throw new Error("Omitted writer");
      }
    }
    for (const row of file.tables.session_homes?.rows ?? []) if (!writers.has(String(row.machine_id))) throw new Error("Unlisted home writer");
    if (facts.hub === null) {
      // F03 owns catalog and file continuity. Reject contradictory store facts
      // here as well, before an unassigned local row can look like a home.
      if ((file.storeKey !== null && !(file.scope === "global" && file.storeKey === "global")) ||
          file.tables.roam_meta?.rows.some(row => row.capture_enabled !== 0) ||
          ["roam_sessions", "roam_seed_progress", "session_homes", "roam_receipts", "roam_cursors"].some(t => file.tables[t]?.rows.length)) {
        throw new Error("Contradictory native history");
      }
      continue;
    }
    const pin = unique(facts.pins.filter(p => p.instance === instance), "holder");
    const meta = unique(file.tables.roam_meta?.rows ?? [], "metadata");
    if (pin.machine !== machine || pin.key !== file.storeKey || pin.stream !== file.stream || storeScope(pin.key) !== file.scope ||
        file.version !== 14 || meta.machine_id !== machine || meta.stream_id !== pin.stream || meta.store_key !== pin.key ||
        meta.capture_enabled !== 1 || meta.importing !== 0 || meta.roamable !== 1 || meta.problem !== null) throw new Error("Capture or store identity changed");
    if (file.scope === "worktree" && (!file.tables.roam_seed_progress || file.tables.roam_seed_progress.rows.some(r => r.complete !== 1))) {
      throw new Error("Incomplete seed progress");
    }
    if (file.scope === "worktree") {
      const roots = new Set(facts.owners.filter(o => o.instance === instance && o.machine === machine && o.project === pin.key).map(o => o.root));
      const memberships = file.tables.roam_sessions?.rows;
      if (!memberships || memberships.some(m => !roots.has(String(m.session_id)))) throw new Error("Unproved membership");
      for (const row of file.tables.roam_changes?.rows ?? []) {
        if (row.entity === "todos" && !roots.has(String(row.writer_session))) throw new Error("Unproved original writer");
      }
    }
    if (pins.some(p => p.key === pin.key && p.machine === machine)) throw new Error("Duplicate holder");
    pins.push({ ...pin, key: pin.key as StoreKey });
  }
  if (pins.length !== facts.pins.length) throw new Error("Missing holder");
  if (facts.hub) {
    for (const { inventory: file } of files) {
      const central = unique(files.filter(f => f.machine === facts.hub && f.inventory.storeKey === file.storeKey), "hub store").inventory;
      if (central !== file && checkDelivery(central, file).length) throw new Error("Incomplete delivery");
      for (const record of originalChanges(file)) {
        const author = unique(pins.filter(p => p.key === file.storeKey && p.machine === record.clock.machine), "original writer");
        if (author.stream !== record.clock.stream) throw new Error("Wrong original writer stream");
        if (record.entity === "session_homes" && (!writers.has(String(record.body?.machine_id)) ||
            (record.body?.destination && !writers.has(String(record.body.destination))))) throw new Error("Missing former writer");
      }
    }
  }
  return pins;
}

// The preview counts each item once. Conversion also needs the source of
// every exact alias so that repo retirement can verify its own mapping.
export function selectedRows(group: Group | undefined): Selected[] {
  if (!group) return [];
  const order = new Map(group.rows.map((row, index) => [row.uuid, index]));
  return group.sources.filter(source => !source.done).map(({ done: _done, digest: _original, ...fields }) =>
    ({ ...fields, digest: evidenceDigest(fields) }))
    .sort((a, b) => order.get(a.uuid)! - order.get(b.uuid)! || a.id - b.id || (a.instance < b.instance ? -1 : 1));
}

function roamingRoot(files: CheckedFile[], facts: ReplayedCut, pins: Pin[], project: string, root: string, groups: Group[],
  deferred: Original[], assigned: Set<Original>, rowSets: ReadonlyMap<string, string>) {
  const holders = files.filter(f => f.inventory.storeKey === project);
  const globals = files.filter(f => f.inventory.scope === "global");
  const hub = facts.hub!;
  const global = unique(globals.filter(f => f.machine === hub), "hub global").inventory;
  const chain = (file: LegacyInventory) => originalChanges(file).filter(r => r.entity === "session_homes" && r.rowKey === root);
  const records = chain(global);
  const tip = records.at(-1)?.body;
  if (!tip || tip.state !== "running" || !isRoamUuid(tip.machine_id) || !integer(tip.epoch)) throw new Error("No stable home");
  const epoch = tip.epoch;
  const authors = new Map<number, string>();
  for (const record of records) if (record.body?.state === "running") authors.set(Number(record.body.epoch), String(record.body.machine_id));
  const historyAt = (file: LegacyInventory) => checkHomeChain(chain(file), hub, global.stream!, root,
    unique(file.tables.session_homes?.rows.filter(r => r.session_id === root) ?? [], "live home") as JsonObject);
  const history = historyAt(global), baseEpoch = Number(records[0].body!.epoch);
  if (epoch > baseEpoch) proveMovedHistory(hub, root, project, records, holders.map(h => h.inventory), facts.readDeparture);
  const home = unique(holders.filter(f => f.machine === tip.machine_id), "home worktree");
  const pin = unique(pins.filter(p => p.instance === home.inventory.file.instance), "home pin");
  const cut: Cut = { ...pin, through: home.inventory.head!, digest: evidenceDigest(originalChanges(home.inventory)) };
  const selected = groups.find(g => g.machine === home.machine && g.project === project && g.root === root);
  const rows = selectedRows(selected);
  const binding = { project, root, home: cut, epoch, history, input: evidenceDigest(selected?.sources ?? []) };
  const byInstance = new Map(files.map(file => [file.inventory.file.instance, file]));
  const homeRepoRows = new Set<string>();
  for (const source of selected?.sources ?? []) {
    const original = byInstance.get(source.instance);
    if (original?.machine === home.machine && original.inventory.scope === "repo") {
      homeRepoRows.add(canonicalScopedJson([original.inventory.storeKey, source.id, source.digest]));
    }
  }
  const peerRepoSources: Original[] = [];
  for (const holder of holders) {
    const { machine, inventory } = holder;
    const local = unique(globals.filter(f => f.machine === machine), "local global");
    if (historyAt(local.inventory).sha256 !== history.sha256) throw new Error("Different original home history");
    const placement = unique(facts.placements.filter(p => p.project === project && p.root === root && p.machine === machine), "placement");
    if (placement.epoch !== epoch || placement.home !== home.machine || placement.generation !== facts.generation) throw new Error("Stale placement");
    const membership = unique(inventory.tables.roam_sessions?.rows.filter(r => r.session_id === root) ?? [], "membership");
    if (epoch === baseEpoch && (membership.epoch !== epoch || membership.state !== (home === holder ? "active" : "retired"))) throw new Error("Conflicting membership");
    const explained = explainInputs(home.inventory, inventory, root, authors);
    const dispositions = explained.filter(d => d.instance === inventory.file.instance);
    const own = groups.find(g => g.instance === inventory.file.instance && g.root === root);
    if (home !== holder) {
      const repoKey = `repo:${project.slice(9, project.lastIndexOf(":"))}`;
      for (const peerRepo of files.filter(file => file.machine === machine && file.inventory.scope === "repo" &&
          file.inventory.storeKey === repoKey)) {
        const homeRepo = unique(files.filter(file => file.machine === home.machine && file.inventory.scope === "repo" &&
          file.inventory.storeKey === repoKey), "home repo");
        if (rowSets.get(peerRepo.inventory.file.instance) !== rowSets.get(homeRepo.inventory.file.instance)) throw new UnmatchedRepoRowError();
      }
    }
    for (const source of own?.sources ?? []) {
      if (source.session === root && source.instance === inventory.file.instance) continue;
      const match = selected?.sources.some(s => sameOriginal(s, source));
      const origin = unique(files.filter(f => f.inventory.file.instance === source.instance), "source file");
      if (home !== holder && origin.inventory.scope === "repo") {
        if (!match || !homeRepoRows.has(canonicalScopedJson([origin.inventory.storeKey, source.id, source.digest]))) {
          throw new UnmatchedRepoRowError();
        }
        peerRepoSources.push(source);
      } else if (!match) throw new Error("Unexplained worker or repo contribution");
      origin.dispositions = [...origin.dispositions, disposition(source, home === holder ? "convert" : "replica")];
    }
    holder.dispositions = [...holder.dispositions, ...dispositions];
    const result: HomeCut = home === holder ? { ...binding, kind: "home", rows } : { ...binding, kind: "waiting" };
    holder.roots = [...holder.roots, result];
  }
  for (const source of deferred) {
    const origin = byInstance.get(source.instance)!;
    if (origin.machine === home.machine || !homeRepoRows.has(canonicalScopedJson([origin.inventory.storeKey, source.id, source.digest]))) continue;
    const homeRepo = unique(files.filter(file => file.machine === home.machine && file.inventory.scope === "repo" &&
      file.inventory.storeKey === origin.inventory.storeKey), "home repo");
    if (rowSets.get(origin.inventory.file.instance) !== rowSets.get(homeRepo.inventory.file.instance)) continue;
    if (assigned.has(source)) throw new Error("Ambiguous repo original home");
    assigned.add(source);
    peerRepoSources.push(source);
    origin.dispositions = [...origin.dispositions, disposition(source, "replica")];
  }
  if (selected && peerRepoSources.length) {
    // The writer pins and delivery checks already bind each repo's stream.
    // Map only exact peer copies of a repo original selected at the home.
    const rows = selectedRows({ ...selected, sources: [...selected.sources, ...peerRepoSources] });
    home.roots = home.roots.map(rootCut => rootCut.kind === "home" && rootCut.project === project && rootCut.root === root
      ? { ...rootCut, rows } : rootCut);
  }
}

function sameOriginal({ instance: _i, id: _id, digest: _d, ...a }: Original, { instance: _j, id: _key, digest: _hash, ...b }: Original) {
  return canonicalScopedJson(a) === canonicalScopedJson(b);
}
function disposition(source: Original, kind: "convert" | "replica"): Disposition {
  return { instance: source.instance, id: String(source.id), digest: source.digest,
    kind: source.done ? "done" : kind, reason: "Exact local original at the proved owner" };
}

// Size the portable completion, including all IDs and envelope hashes. A nonempty
// conversion emits one owner plus work, event and operation for every original.
function checkProofSize(files: CheckedFile[], file: CheckedFile, pins: Pin[], limit: number) {
  const holders = pins.filter(pin => pin.key === file.inventory.storeKey);
  const results = files.filter(f => f.inventory.storeKey === file.inventory.storeKey).flatMap(f =>
    f.roots.flatMap(cut => {
      if (cut.kind !== "home") return [];
      const { rows, kind: _, ...origin } = cut;
      const count = new Set(rows.map(row => row.uuid)).size, length = count ? 1 + 3 * count : 0;
      const ids = Array<string>(length).fill("0".repeat(32)), envelopes = Array<string>(length).fill(file.manifest);
      return [{ ...origin, count, ids, envelopes, after: Number.MAX_SAFE_INTEGER, through: Number.MAX_SAFE_INTEGER,
        rows: file.manifest, result: file.manifest }];
    }));
  const cuts = holders.map(pin => ({ ...pin, through: Number.MAX_SAFE_INTEGER, digest: file.manifest }));
  const largest = holders.sort((a, b) => Buffer.byteLength(canonicalScopedJson(b)) - Buffer.byteLength(canonicalScopedJson(a)))[0];
  const proof = { version: 1, operation: file.manifest, manifest: file.manifest, generation: file.generation,
    sender: largest, receiver: largest, kind: "verify", results, cuts };
  if (!integer(limit) || Buffer.byteLength(canonicalScopedJson(proof)) > limit) throw new Error("Proof size exceeds control limit");
}

export function confirmedCut(inventory: CheckedFile["inventory"]): Cut {
  if (!inventory.machine || !inventory.stream || !inventory.storeKey || inventory.head === null) throw new Error("Missing original cut");
  return { machine: inventory.machine, key: inventory.storeKey as StoreKey, instance: inventory.file.instance,
    stream: inventory.stream, through: inventory.head, digest: evidenceDigest(originalChanges(inventory)) };
}

// Only a fresh replay over the complete cohort can vouch for a remote cut.
// A deserialized CheckedFile (or one substituted after replay) has no provenance.
const replayedHubCuts = new WeakMap<CheckedFile, { digest: Sha; cut: Cut }>();
export function checkedHubCut(file: CheckedFile, hub: string): Cut {
  const evidence = replayedHubCuts.get(file);
  if (!evidence || evidence.cut.machine !== hub || evidence.cut.key !== file.inventory.storeKey ||
      evidence.digest !== evidenceDigest(file)) throw new Error("Missing or changed confirmed hub cut");
  return { ...evidence.cut };
}

export function checkedCut(collected: readonly CollectedFile[], facts: ReplayedCut, manifest: Sha, homes: readonly HomeProof[]): CheckedFile[] {
  const pins = checkWriters(collected, facts).sort((a, b) => {
    const left = canonicalScopedJson([a.key, a.machine]), right = canonicalScopedJson([b.key, b.machine]);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  if (facts.missing.length) throw new Error("Missing transcript");
  const files: CheckedFile[] = collected.map(f => ({ ...f, generation: facts.generation, release: facts.release, manifest,
    roots: [], dispositions: [], homes, plan: f.machine === facts.hub && f.inventory.scope === "global"
      ? { hub: facts.hub, holders: pins, digest: evidenceDigest(pins) } : null }));
  for (const file of files) {
    const children = facts.owners.filter(owner => owner.machine === file.machine && owner.session !== owner.root &&
      (owner.sourceInstance ?? owner.instance) === file.inventory.file.instance);
    if (children.length) file.childRoots = children.map(({ session, root }) => ({ session, root }));
    else delete file.childRoots;
  }
  const retired = facts.retired ?? [];
  for (const owner of retired) {
    const file = unique(files.filter(f => f.inventory.file.instance === owner.instance), "retirement file");
    if (file.inventory.scope !== "worktree" || !facts.backup.includes(file.inventory.file.sha256 as Sha)) throw new Error("Unverified backup");
    for (const row of file.inventory.tables.todos?.rows ?? []) {
      if (row.session_id !== owner.session) continue;
      file.dispositions = [...file.dispositions, { instance: owner.instance, id: String(row.id), digest: evidenceDigest(row),
        kind: "retire", reason: canonicalScopedJson([owner.project, owner.root, owner.session, manifest]) }];
    }
  }
  const groups: Group[] = [], deferred: Original[] = [];
  for (const machine of facts.writers) {
    const routed = routeRepoRows(files.filter(f => f.machine === machine).map(f => f.inventory), facts.owners, retired,
      facts.hub ? deferred : undefined);
    if (routed.impacts.length) throw new Error(routed.impacts[0].reason);
    groups.push(...routed.groups);
  }
  const roots = new Set<string>(), assigned = new Set<Original>();
  const rowSets = new Map(files.filter(file => file.inventory.scope === "repo").map(file => [file.inventory.file.instance,
    canonicalScopedJson((file.inventory.tables.todos?.rows ?? []).map(evidenceDigest).sort())]));
  for (const owner of facts.owners) {
    const { project, root } = owner;
    const token = canonicalScopedJson([project, root]);
    if (roots.has(token)) continue;
    roots.add(token);
    if (retired.some(o => o.project === project && o.root === root) &&
        !groups.some(g => g.project === project && g.root === root && g.rows.length)) continue;
    if (facts.hub) roamingRoot(files, facts, pins, project, root, groups, deferred, assigned, rowSets);
    else {
      const target = unique(files.filter(f => f.inventory.file.instance === owner.instance), "native owner");
      const group = groups.find(g => g.instance === owner.instance && g.root === root);
      target.roots = [...target.roots, { kind: "native", project, root, rows: selectedRows(group), input: evidenceDigest(group?.sources ?? []) }];
      for (const source of group?.sources ?? []) {
        const file = unique(files.filter(f => f.inventory.file.instance === source.instance), "native source");
        file.dispositions = [...file.dispositions, disposition(source, "convert")];
      }
    }
  }
  // No machine may commit while a peer original lacks an exact home mapping.
  if (deferred.some(source => !assigned.has(source))) throw new UnmatchedRepoRowError();
  for (const file of files) {
    const { inventory } = file;
    for (const row of inventory.tables.todos?.rows ?? []) {
      if (!file.dispositions.some(d => d.id === String(row.id) && d.digest === evidenceDigest(row))) throw new Error("Unresolved original");
    }
    if (facts.hub && inventory.scope === "worktree") {
      checkProofSize(files, file, pins, facts.limit);
    }
  }
  if (facts.hub) {
    const cuts = new Map(files.filter(file => file.machine === facts.hub)
      .map(file => [file.inventory.storeKey, confirmedCut(file.inventory)]));
    for (const file of files) {
      const cut = cuts.get(file.inventory.storeKey);
      if (!cut) throw new Error("Missing confirmed hub cut");
      replayedHubCuts.set(file, { digest: evidenceDigest(file), cut });
    }
  }
  const order = { global: 0, worktree: 1, repo: 2 };
  return files.sort((a, b) => order[a.inventory.scope] - order[b.inventory.scope]);
}

/** Compare the still-open original before any repair can backfill identities. */
export function assertOriginalLayout(db: Db, inventory: LegacyInventory): void {
  const expected = inventory.tables.todos;
  const table = db.prepare("SELECT type, sql FROM main.sqlite_schema WHERE name='todos'").get() as { type: string; sql: string } | undefined;
  if (db.pragma("user_version") !== inventory.version || !!table !== !!expected ||
      (table && (table.type !== "table" || !inventory.schema.some(r => r.name === "todos" && r.sql === table.sql)))) {
    throw new Error("Changed original layout");
  }
  if (!expected) return;
  const fields = db.prepare("PRAGMA main.table_xinfo(todos)").all() as { name: string; hidden: number; pk: number }[];
  if (fields.some(f => f.hidden !== 0) || !fields.some(f => f.name === "id" && f.pk === 1) ||
      canonicalScopedJson(fields.map(f => f.name)) !== canonicalScopedJson(expected.columns)) throw new Error("Unsupported original layout");
  const rows = db.prepare("SELECT * FROM main.todos NOT INDEXED").all();
  if (canonicalScopedJson(rows.map(evidenceDigest).sort()) !== canonicalScopedJson(expected.rows.map(evidenceDigest).sort())) {
    throw new Error("Changed original todos");
  }
}

/** Never fall back from an unknown or previously enrolled history to local ownership. */
export function inspectNativeStart(db: Db, scope: Scope, globalRoot: string): CheckedFile {
  const read = () => {
    const { files, facts, homes = [] } = collectNativeEvidence(db, scope, globalRoot);
    if (facts.hub !== null || facts.writers.length !== 1 || facts.placements.length || facts.pins.length || facts.retired?.length) {
      throw new Error("Unknown native history");
    }
    const { instance } = scopedStoreFileIdentity(db);
    const target = unique(files.filter(f => f.inventory.file.instance === instance && f.inventory.scope === scope &&
      f.globalRoot === globalRoot), "native file");
    assertOriginalLayout(db, target.inventory);
    const manifest = evidenceDigest({ files, facts });
    const selected = checkedCut(files, facts, manifest, homes);
    if (scope === "repo") {
      for (const file of selected) for (const cut of file.roots) {
        if (cut.kind !== "native" || !cut.rows.some(row => row.instance === instance)) continue;
        const proof = unique(homes.filter(home => home.kind === "native" && home.instance === file.inventory.file.instance &&
          home.root.owner.root === cut.root), "committed native repo home");
        if (proof.kind !== "native" || proof.manifest !== manifest || proof.root.owner.input !== cut.input ||
            proof.root.owner.project !== cut.project || proof.readback !== proof.root.rows) throw new Error("Native repo mapping changed");
      }
    }
    return unique(selected.filter(f => f.inventory === target.inventory), "native result");
  };
  return db.raw.inTransaction ? read() : db.raw.transaction(read)();
}
