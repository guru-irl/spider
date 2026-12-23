import { isUtf8 } from 'node:buffer';
import { statSync } from 'node:fs';
import type { Db } from '../db';
import { canonicalScopedJson, scopedFileIdentity } from './scoped-prefix';
import { evidenceDigest } from './upgrade-evidence';
import type { LegacyInventory } from './upgrade-input';
import type { CheckedFile, Cut, Sha } from './upgrade-contracts';
import type { Scope } from './types';

// Only an inventory constructed from this process's cold handle can use a
// physical recheck. A decoded inventory must still pass the full row replay.
const unreadable = new WeakSet<Record<string, unknown>>();
export function readableTodo(row: Record<string, unknown>): boolean {
  return !unreadable.has(row);
}

const cold = new WeakMap<LegacyInventory, { db: Db; stamp: string; digest: Sha; cut: Cut | null }>();

function stamp(db: Db): string {
  const path = db.raw.name;
  if (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size) throw Error('Cold deploy WAL changed');
  const { size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return `${size}:${mtimeNs}:${ctimeNs}`;
}

export function deployInventory(db: Db, scope: Scope, nativeProject: string | null, file: LegacyInventory['file'],
  cut: Cut | null, sha: (path: string) => Sha): LegacyInventory {
  const before = stamp(db);
  if (sha(db.raw.name) !== file.sha256) throw Error('Cold deploy database changed');
  const tables: LegacyInventory['tables'] = {};
  for (const [name, sql] of [['roam_meta', 'SELECT * FROM roam_meta'], ['todos', 'SELECT * FROM todos NOT INDEXED'],
    ['sessions', 'SELECT id,origin_machine,parent_session_id FROM sessions']] as const) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)) { tables[name] = null; continue; }
    const query = db.prepare(sql);
    tables[name] = { columns: query.columns().map(c => c.name), rows: query.all() as Record<string, unknown>[] };
  }
  // SQLite TEXT can contain arbitrary bytes. A JS string would silently
  // replace malformed sequences. Keep those sources for a SQL-to-SQL copy.
  if (tables.todos) {
    const text = db.prepare('SELECT CAST(text AS BLOB) FROM todos NOT INDEXED WHERE id=?').pluck();
    for (const row of tables.todos.rows) if (typeof row.text !== 'string' ||
        row.text.includes('\uFFFD') && !isUtf8(text.get(row.id) as Buffer)) unreadable.add(row);
  }
  const meta = tables.roam_meta!.rows[0];
  const body = { scope, file, nativeProject, version: Number(db.pragma('user_version')), tables, schema: [],
    machine: String(meta.machine_id), stream: String(meta.stream_id), storeKey: meta.store_key as string | null,
    head: db.prepare('SELECT coalesce(max(seq),0) FROM roam_changes').pluck().get() as number };
  if (body.version !== 14 || before !== stamp(db) || canonicalScopedJson({ ...scopedFileIdentity(db.raw.name), sha256: file.sha256 }) !== canonicalScopedJson(file) ||
      (cut ? cut.instance !== file.instance || cut.machine !== body.machine || cut.stream !== body.stream || cut.key !== body.storeKey ||
        cut.through !== body.head : body.storeKey !== null || body.head !== 0)) throw Error('Cold deploy store changed');
  const digest = evidenceDigest(body), inventory = { ...body, digest };
  cold.set(inventory, { db, stamp: before, digest, cut });
  return inventory;
}

export function deployCut(inventory: LegacyInventory): Cut | null | undefined {
  return cold.get(inventory)?.cut;
}

export function recheckDeploy(db: Db, checked: CheckedFile): boolean {
  const pin = cold.get(checked.inventory);
  if (!pin) return false;
  const { digest, ...body } = checked.inventory;
  if (!db.raw.inTransaction || pin.db !== db || stamp(db) !== pin.stamp || scopedFileIdentity(db.raw.name).instance !== body.file.instance ||
      body.machine !== checked.machine || digest !== pin.digest || digest !== evidenceDigest(body)) throw Error('Cold deploy input changed');
  return true;
}

/** Preserve the exact SQLite values in the same transaction that retires todos. */
export function preserveHeldTodos(db: Db, checked: CheckedFile): Set<string> {
  const saved = new Set<string>();
  if (!cold.has(checked.inventory)) return saved;
  const held = checked.dispositions.filter(row => row.kind === 'unresolved');
  if (!held.length) return saved;
  db.exec('CREATE TABLE ledger_held_todos AS SELECT * FROM todos WHERE 0');
  const insert = db.prepare('INSERT INTO ledger_held_todos SELECT * FROM todos NOT INDEXED WHERE id=?');
  for (const row of held) {
    if (insert.run(row.id).changes !== 1) throw Error('Missing held todo');
    saved.add(row.id);
  }
  return saved;
}
