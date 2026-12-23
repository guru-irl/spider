import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDbReadOnly, type Db } from '@spider/db-core';
import { isRoamUuid, storeScope } from '@spider/db-core/roam/codec';
import { isMemoryReplay, MEMORY_REPLAY_PREFIX } from '@spider/db-core/roam/memory-replay';
import { compareHlc } from '@spider/db-core/roam/hlc';
import { captured, evidenceDigest, proveMoveIntervals, type ReadDeparture } from '@spider/db-core/roam/upgrade-evidence';
import { readableTodo } from '@spider/db-core/roam/upgrade-deploy';
import { checkHomeChain } from '@spider/db-core/roam/upgrade-history';
import { LedgerUpgradeHold } from '@spider/db-core/roam/upgrade-state';
import { readChildHeader, type LegacyInventory, type ReplayPart } from '@spider/db-core/roam/upgrade-input';
import { canonicalScopedJson, portableEnvelope, type ScopedLedgerRow } from '@spider/db-core/roam/scoped-prefix';
import type { Cut, Origin, Sha } from '@spider/db-core/roam/upgrade-contracts';
import type { JsonObject, Scope, StoredRecord, StoreKey } from '@spider/db-core/roam/types';

export type Store = { path: string; backup: string; target: string; scope: Scope; project: string | null };
type Span = { root: string; epoch: number; first: number; last: number };
type Member = { session_id: string; state: string; epoch: number; move_id: string | null; freeze_seq: number | null };
type Session = { id: string; origin_machine: string; parent_session_id: string | null };
type Stream = { cut: Cut; spans: Span[]; writers: [string, string, string][]; cursors: [string, string, number][] };
export type FileFact = {
  path: string; scope: Scope; project: string | null; file: LegacyInventory['file'];
  inventory: { machine: string; storeKey: string | null; stream: string; file: { ino: string; dev: string } };
  repoSessions: string[]; repoRows: Sha | null; stream: Stream | null; members: Member[]; sessions: Session[]; inputs: Record<string, Sha>;
};
export type MigratedStore = { path: string; scope: Scope; status: 'already migrated'; openWork: number;
  heldRows: number; events: number; newestEvent: string | null };
export type CatalogGeneration = { path: string; kind: 'initial' } | { path: string; kind: 'migrated'; hub: string;
  generation: string; manifest: string; release: string };
type StorePin = { path: string; source: string; target: string };
export type Part = { machine: string; platform: string; globalRoot: string; files: FileFact[]; alreadyMigrated: MigratedStore[];
  catalogGeneration: CatalogGeneration | null; migratedPins: StorePin[]; skippedForeign: StorePin[]; children: Record<string, string | null>;
  homes: Record<string, { row: JsonObject; chain: StoredRecord[] }>; journal: ReplayPart['journal'] };

export function streamFacts(db: Db, part: Part, fact: FileFact): Stream | null {
  const { machine, storeKey, stream } = fact.inventory;
  const meta = db.prepare('SELECT * FROM roam_meta WHERE id=1').get() as Record<string, unknown>;
  if (machine !== part.machine || !isRoamUuid(stream) || meta.importing !== 0) throw Error('Store identity changed');
  if (storeKey === null) {
    if (meta.capture_enabled !== 0 || ['roam_changes', 'roam_versions', 'roam_receipts', 'roam_cursors',
      ...(fact.scope === 'worktree' ? ['roam_sessions', 'roam_seed_progress'] : [])].some(name => db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())) {
      throw Error('Contradictory native history');
    }
    return null;
  }
  if (storeScope(storeKey) !== fact.scope || meta.capture_enabled !== 1 || meta.roamable !== 1 || meta.problem !== null ||
      fact.scope === 'worktree' && db.prepare('SELECT 1 FROM roam_seed_progress WHERE complete IS NOT 1').get()) {
    throw Error('Invalid capture state');
  }
  const key = storeKey as StoreKey;
  const changes = db.prepare('SELECT *,coalesce(wire_json,body_json) AS portable_json FROM roam_changes ORDER BY seq').iterate() as Iterable<ScopedLedgerRow>;
  const hash = createHash('sha256').update('['), spans = new Map<string, Span>();
  const writers = new Map<string, { stream: string; hash: ReturnType<typeof createHash>; memory: Set<string> }>();
  let through = 0, previous: StoredRecord | undefined;
  for (const row of changes) {
    const record = portableEnvelope(row, key);
    const { seq, clock, writerEpoch, writerSession, ...body } = record;
    if (record.schema !== 14 || seq !== ++through) throw Error('Broken original stream');
    if (seq > 1) hash.update(',');
    hash.update(canonicalScopedJson(record));
    const writer = writers.get(clock.machine) ?? { stream: clock.stream, hash: createHash('sha256'), memory: new Set<string>() };
    if (writer.stream !== clock.stream) throw Error('Original writer stream changed');
    // A replay and its original occupy different slots but represent the same
    // memory version, and a store may keep either one; their envelopes can
    // differ. Compare memory history by version only.
    const replay = isMemoryReplay(record.entity, record.changeId);
    if (record.entity === 'global_memory' || record.entity === 'memory') {
      const changeId = replay ? record.changeId.slice(MEMORY_REPLAY_PREFIX.length) : record.changeId;
      writer.memory.add(canonicalScopedJson([record.entity, record.rowKey, changeId]));
    } else writer.hash.update(canonicalScopedJson({ clock, writerEpoch, writerSession, ...body })).update('\n');
    writers.set(clock.machine, writer);
    if (record.entity === 'session_homes' && Object.hasOwn(part.homes, record.rowKey)) part.homes[record.rowKey].chain.push(record);
    if (clock.machine !== machine || replay) continue;
    if (clock.stream !== stream || clock.ms > Number(meta.hlc_ms) || clock.ms === meta.hlc_ms && clock.count > Number(meta.hlc_count) ||
        previous && compareHlc(previous.clock, clock) >= 0) throw Error('Writer clock disagrees');
    previous = record;
    if (!writerSession || writerEpoch === null) continue;
    const id = JSON.stringify([writerSession, writerEpoch]);
    const span = spans.get(id) ?? { root: writerSession, epoch: writerEpoch, first: seq, last: seq };
    span.last = seq;
    spans.set(id, span);
  }
  const cut = { machine, stream, key, through, instance: fact.file.instance, digest: hash.update(']').digest('hex') as Sha };
  return { cut, spans: [...spans.values()], writers: [...writers].sort(([a], [b]) => a.localeCompare(b))
    .map(([id, writer]) => [id, writer.stream, writer.hash.update(evidenceDigest([...writer.memory].sort())).digest('hex')]),
    cursors: db.prepare("SELECT peer_machine,peer_stream,last_seq FROM roam_cursors WHERE peer_machine<>''").raw().all() as Stream['cursors'] };
}

export function sessionFacts(db: Db, part: Part, fact: FileFact): void {
  if (fact.scope === 'global') {
    for (const row of db.prepare('SELECT * FROM session_homes').iterate() as Iterable<JsonObject>) {
      part.homes[String(row.session_id)] = { row, chain: [] };
    }
  }
  if (fact.scope !== 'worktree') return;
  fact.members = db.prepare('SELECT * FROM roam_sessions').all() as Member[];
  fact.sessions = db.prepare('SELECT id,origin_machine,parent_session_id FROM sessions').all() as Session[];
  // Event payloads are opaque SQLite values. Read only local locators; the
  // database pin covers every byte, including non-UTF-8 TEXT in old events.
  const events = db.prepare(`SELECT e.run_id,e.session_id,CAST(e.payload AS BLOB) AS payload FROM run_events e
    JOIN runs r ON r.id=e.run_id AND r.session_id=e.session_id WHERE e.type='child_transcript' AND r.origin_machine=?`);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const event of events.iterate(part.machine) as Iterable<{ run_id: string; session_id: string; payload: Buffer }>) {
    if (!event.payload) continue;
    let directory: unknown;
    try { directory = JSON.parse(decoder.decode(event.payload))?.directory; } catch { continue; }
    if (typeof directory !== 'string' || !existsSync(directory)) continue;
    try {
      const header = readChildHeader({ machine: part.machine, dispatchStore: fact.path, stores: [], remote: [],
        transcriptRoots: [dirname(dirname(directory))] }, directory, event.run_id);
      const old = part.children[header.id];
      part.children[header.id] = old === undefined || old === event.session_id ? event.session_id : null;
    } catch (error) { if (!(error instanceof LedgerUpgradeHold)) throw error; }
  }
}

export function moveJournal(dir: string, homes: Part['homes']): Part['journal'] {
  const ids = [...new Set(Object.values(homes).flatMap(({ chain }) => chain.filter(r => r.body?.state === 'moving').map(r => r.body!.move_id)))];
  if (!ids.length) return null;
  const path = join(dir, 'journal.db'), db = openDbReadOnly(path);
  if (!db) return null;
  try {
    const read = (sql: string) => ({ columns: [], rows: db.prepare(sql).all(JSON.stringify(ids)) as Record<string, unknown>[] });
    const tables = {
      roam_operations: read(`SELECT operation_id,machine_id,expected_epoch,kind,digest,result_json,completed_at
        FROM roam_operations WHERE operation_id IN (SELECT value FROM json_each(?))`),
      roam_operation_actions: read(`SELECT operation_id,seq,action,CASE WHEN action IN ('relocate-checkpoint','relocate-context-source',
        'relocate-incoming','relocate-receiver-links','relocate-capture','relocate-transcript-ready','relocate-installed',
        'relocate-arrival-finalized','relocate-startup-spawn','done') THEN result_json ELSE '{}' END AS result_json
        FROM roam_operation_actions WHERE operation_id IN (SELECT value FROM json_each(?))`),
    };
    return { path, sha256: evidenceDigest(tables), tables };
  } finally { db.close(); }
}

export function verifyDelivery(parts: Part[], file: FileFact): Cut {
  const { cut, writers } = file.stream!;
  const central = parts[0].files.find(f => f.stream?.cut.key === cut.key)?.stream;
  if (!central || evidenceDigest(central.writers) !== evidenceDigest(writers)) throw Error('Incomplete delivery');
  for (const [machine, stream] of writers) {
    const participant = parts.find(p => p.machine === machine);
    if (participant && !participant.files.some(f => f.stream?.cut.key === cut.key && f.stream.cut.stream === stream)) {
      throw Error('Wrong original writer stream');
    }
  }
  // Equal per-writer history above proves every original row reached both
  // sides. The site must also have read the hub's whole stream. The hub's
  // cursor for the site can trail by relayed copies of rows it already has:
  // each sync round pushes before the next round acknowledges.
  if (central !== file.stream) {
    const cursor = file.stream!.cursors.find(([machine, stream]) => machine === central.cut.machine && stream === central.cut.stream);
    if ((cursor?.[2] ?? 0) !== central.cut.through) throw Error('Incomplete delivery');
  }
  return central.cut;
}

export function verifiedOrigin(parts: Part[], project: string, root: string, departure: ReadDeparture): Origin | undefined {
  const hub = parts[0], global = hub.files.find(f => f.scope === 'global')?.stream;
  const home = hub.homes[root];
  if (!global || !home || home.row.state !== 'running' || home.chain.some(record =>
    !parts.some(part => part.machine === record.body?.machine_id))) return;
  const history = checkHomeChain(home.chain, hub.machine, global.cut.stream, root, home.row);
  const holders = parts.flatMap(part => part.files.filter(f => f.stream?.cut.key === project));
  const target = holders.find(f => f.inventory.machine === home.row.machine_id);
  const input = target?.inputs[root];
  if (!target || !input) return;
  const epoch = Number(home.row.epoch);
  for (const holder of holders) {
    const local = parts.find(p => p.machine === holder.inventory.machine)?.homes[root];
    if (!local || checkHomeChain(local.chain, hub.machine, global.cut.stream, root, local.row).sha256 !== history.sha256 ||
        holder.inputs[root] !== input) return;
  }
  if (epoch > Number(home.chain[0].body!.epoch)) {
    const stores = holders.map(f => ({ ...f.inventory, head: f.stream!.cut.through, tables: {
      sessions: { rows: f.sessions, columns: [] }, roam_sessions: { rows: f.members, columns: [] } } }));
    const { intervals } = proveMoveIntervals(hub.machine, root, project, home.chain, stores, departure);
    for (const holder of holders) for (const span of holder.stream!.spans) if (span.root === root) {
      const allowed = intervals.get(span.epoch);
      if (!allowed || allowed.machine !== holder.inventory.machine || span.first <= allowed.after || span.last > allowed.through) return;
    }
  } else for (const holder of holders) {
    const membership = holder.members.find(m => m.session_id === root);
    if (membership?.epoch !== epoch || membership.state !== (holder === target ? 'active' : 'retired')) return;
  }
  return { root, project, history, epoch, home: target.stream!.cut, input };
}

/** Only todo envelopes are needed to prove the winners. No event or memory
 * bodies survive the streaming prefix scan. */
export function inputFacts(db: Db, part: Part, fact: FileFact, inventory: LegacyInventory): void {
  const rows = inventory.tables.todos?.rows ?? [];
  if (fact.scope === 'repo' && rows.length) {
    fact.repoSessions = [...new Set(rows.map(r => String(r.session_id)))];
    fact.repoRows = evidenceDigest(rows.map(evidenceDigest).sort());
  }
  if (!fact.stream || !fact.members.length) return;
  const versions = db.prepare("SELECT * FROM roam_versions WHERE entity='todos'").all() as Record<string, unknown>[];
  const records = db.prepare("SELECT *,coalesce(wire_json,body_json) AS portable_json FROM roam_changes WHERE entity='todos' ORDER BY seq").all() as ScopedLedgerRow[];
  const changes = records.map(row => portableEnvelope(row, fact.stream!.cut.key));
  const source = { ...inventory, tables: { ...inventory.tables, roam_versions: { columns: [], rows: versions } } };
  for (const { session_id: root } of fact.members) {
    const home = part.homes[root];
    if (!home || home.row.state !== 'running' || rows.some(row => row.session_id === root && !readableTodo(row))) continue;
    const authors = new Map<number, string>();
    for (const record of home.chain) if (record.body?.state === 'running') authors.set(Number(record.body.epoch), String(record.body.machine_id));
    try {
      const { winners } = captured(source, root, authors, changes);
      fact.inputs[root] = evidenceDigest([...winners].map(([uuid, record]) => [uuid, record.changeId]).sort());
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      console.warn(`Holding legacy todos for an unproved capture: ${error.message}`);
    }
  }
}
