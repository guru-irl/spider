import type { Db } from "@spider/db-core";
import type { UsageChange, UsageFacts, UsageKind } from "@spider/roam/usage-contract";
import { selectAccountUsage } from "./account-selection.js";
import { nodeId, type Writer } from "./usage-projection-output.js";

export type Version = { kind: UsageKind; key: string; revision: number; fact: string | null };
const decode = (v: Version): UsageChange => ({ kind: v.kind, key: v.key, revision: v.revision,
  fact: v.fact === null ? null : JSON.parse(v.fact) });
const graphKind = (kind: UsageKind) => kind !== "source" && kind !== "attempt" && kind !== "reading" && kind !== "session";

// These edges identify work, not equivalence. In particular a weak alias
// can require reconsidering two strong responses without merging them.
function aliases(source: string, c: UsageChange): string[] {
  if (!c.fact) return [];
  const run = (id: string | null) => id && `run:${id}`;
  const call = (id: string, generation: number) => `${source}:call:${id}:${generation}`;
  const entry = (key: string | null) => key && `${source}:entry:${key}`;
  const keys: (string | null)[] = [];
  switch (c.kind) {
    case "call": {
      const f = c.fact;
      keys.push(call(f.callId, f.sourceGeneration), run(f.run), f.session && `${source}:sibling:${f.session}:${f.entry}`);
      if (!f.report) keys.push(f.response && `response:${f.response}`, f.managed && `managed:${f.managed}`, `fallback:${f.fallback}`);
      if (f.run && !f.copied) keys.push(run(f.parentRun), `${source}:file:${f.file}`);
      break;
    }
    case "run": keys.push(run(c.fact.run), run(c.fact.parentRun)); break;
    case "coverage": keys.push(run(c.fact.reportRun), run(c.fact.includedRun)); break;
    case "ancestry": keys.push(run(c.fact.parent), run(c.fact.child)); break;
    case "occurrence": keys.push(call(c.fact.callId, c.fact.sourceGeneration), entry(c.fact.entryKey)); break;
    case "witness": keys.push(entry(c.fact.entryKey)); break;
    case "conflict": keys.push(call(c.fact.retainedId, c.fact.retainedGeneration)); break;
  }
  return keys.flatMap(k => k ? [`@${k}`] : []);
}

const time = (c: UsageChange) => c.kind === "attempt" ? c.fact?.startedAt ?? c.fact?.sampledAt ?? null
  : c.kind === "reading" ? c.fact?.sampledAt ?? null : null;
const max = Number.MAX_SAFE_INTEGER;
function invalidate(db: Db, source: string, at: number | null) {
  // A poll is either a bracket endpoint or one of its two outside guards.
  // Use strict neighbors so ties invalidate the whole ambiguous neighborhood.
  const bound = (before: boolean) => at === null ? null : db.prepare(`SELECT at FROM usage_projection_fact
    WHERE source=? AND kind='attempt' AND at${before ? '<' : '>'}? ORDER BY at ${before ? 'DESC' : 'ASC'} LIMIT 1 OFFSET 1`)
    .pluck().get(source, at) as number | undefined;
  const lo = bound(true) ?? 0, hi = bound(false) ?? max;
  db.prepare(`INSERT OR IGNORE INTO usage_projection_ranges(source,lo,hi) SELECT ?,?,? WHERE EXISTS
    (SELECT 1 FROM usage_projection_midpoint WHERE source=? AND at BETWEEN ? AND ?)`)
    .run(source, lo, hi, source, lo, hi);
}

export function refreshPrivate(db: Db, writer: Writer, source: string, kind: UsageKind, key: string): void {
  const node = nodeId(source, { kind, key });
  const row = db.prepare("SELECT * FROM usage_projection_fact WHERE node=?").get(node) as Version | undefined;
  if (!row) return;
  if (kind === "call") db.prepare("INSERT OR IGNORE INTO usage_projection_dirty VALUES(?)").run(node);
  else { writer.retire(node); writer.metadata(source, decode(row)); }
}

export function replaceFact(db: Db, writer: Writer, source: string, v: Version): void {
  const node = nodeId(source, v), next = decode(v);
  const previous = db.prepare("SELECT * FROM usage_projection_fact WHERE node=?").get(node) as Version | undefined;
  if (previous && previous.revision === v.revision && previous.fact === v.fact) return;
  if (v.kind === "attempt" || v.kind === "reading") {
    if (previous) invalidate(db, source, time(decode(previous)));
    if (next.fact) invalidate(db, source, time(next));
  }
  if (v.kind === "source") {
    // A collector heartbeat changes freshness, not every assignment.
    const old = previous && decode(previous);
    if (old?.kind !== "source" || next.kind !== "source" || !next.fact || old.fact?.machine !== next.fact.machine)
      invalidate(db, source, null);
  }
  if (v.fact === null) db.prepare("DELETE FROM usage_projection_fact WHERE node=?").run(node);
  else db.prepare("INSERT OR REPLACE INTO usage_projection_fact VALUES(?,?,?,?,?,?,?)")
    .run(node, source, v.kind, v.key, v.revision, v.fact, time(next));
  if (v.kind === "reading" || v.kind === "attempt") {
    const login = (c?: UsageChange) => c?.kind === "reading" || c?.kind === "attempt" ? c.fact?.login : null;
    const old = login(previous && decode(previous)), account = login(next);
    if (old !== account) {
      if (old) writer.account(old);
      if (account) writer.account(account);
    }
  }
  if (graphKind(v.kind)) {
    // Keep old edges through the next selection, including tombstones. On a
    // split, every newly separated component must lose its old charge too.
    const edge = db.prepare("INSERT OR IGNORE INTO usage_projection_edge VALUES(?,?)");
    for (const alias of aliases(source, next)) edge.run(node, alias);
    db.prepare("INSERT OR IGNORE INTO usage_projection_dirty VALUES(?)").run(node);
  }
  if (v.kind === "session" || v.kind === "run" || v.kind === "attempt" || v.kind === "reading") {
    writer.retire(node);
    writer.metadata(source, next);
  }
}

export function expandRange(db: Db, limit: number): number {
  const range = db.prepare("SELECT rowid,* FROM usage_projection_ranges LIMIT 1").get() as
    { rowid: number; source: string; lo: number; hi: number; cursor: string } | undefined;
  if (!range) return 0;
  const rows = db.prepare(`SELECT at,node FROM usage_projection_midpoint WHERE source=? AND (at,node)>(?,?) AND at<=?
    ORDER BY at,node LIMIT ?`).all(range.source, range.lo, range.cursor, range.hi, limit) as { at: number; node: string }[];
  const dirty = db.prepare("INSERT OR IGNORE INTO usage_projection_dirty VALUES(?)");
  for (const r of rows) dirty.run(r.node);
  db.prepare("DELETE FROM usage_projection_ranges WHERE rowid=?").run(range.rowid);
  const last = rows.at(-1);
  if (last && rows.length === limit) db.prepare("INSERT OR IGNORE INTO usage_projection_ranges VALUES(?,?,?,?)")
    .run(range.source, last.at, range.hi, last.node);
  return rows.length || 1;
}

// Match the midpoint used by evidenceReader. An ineligible occurrence can
// become eligible when its witness or run changes; both are graph edges.
function evidence(db: Db, source: string, changes: UsageChange[]) {
  const witnesses = new Map<string, UsageFacts["witness"]>(), starts = new Map<string, number | null>();
  for (const c of changes) {
    if (c.kind === "witness" && c.fact) witnesses.set(c.fact.entryKey, c.fact);
    if (c.kind === "run" && c.fact) starts.set(c.fact.runKey, c.fact.startedAt);
  }
  const anchors = new Set<number>();
  const record = db.prepare("INSERT OR IGNORE INTO usage_projection_midpoint VALUES(?,?,?)");
  for (const c of changes) if (c.kind === "occurrence" && c.fact?.retained) {
    const o = c.fact, run = o.proof === "run-origin";
    const first = run && o.runKey ? starts.get(o.runKey) : o.requestStartedAt;
    const last = run ? o.observedAt : o.entryKey ? witnesses.get(o.entryKey)?.observedAt : null;
    // A source machine can contradict even an occurrence without a poll
    // bracket. Keep it in the invalidation index when the machine changes.
    const at = first == null || last == null ? null : Math.floor((first + last) / 2);
    record.run(source, at ?? o.at, nodeId(source, c));
    if (at !== null) anchors.add(at);
  }
  if (changes.some(c => c.kind === "occurrence")) {
    const origins = db.prepare("SELECT * FROM usage_projection_fact WHERE source=? AND kind='source' LIMIT 2").all(source) as Version[];
    changes.push(...origins.map(decode));
  }
  if (!anchors.size) return;
  const extra = new Map<string, UsageChange>();
  function add(rows: Version[]) { for (const r of rows) extra.set(`${r.kind}:${r.key}`, decode(r)); }
  add(db.prepare("SELECT * FROM usage_projection_fact WHERE source=? AND kind='attempt' AND at IS NULL LIMIT 1").all(source) as Version[]);
  const nearby = (before: boolean) => db.prepare(`SELECT * FROM usage_projection_fact WHERE source=? AND kind='attempt'
    AND at${before ? '<' : '>='}? ORDER BY at ${before ? 'DESC' : 'ASC'},key ${before ? 'DESC' : 'ASC'} LIMIT 2`);
  const left = nearby(true), right = nearby(false);
  const readings = db.prepare(`SELECT * FROM usage_projection_fact WHERE source=? AND kind='reading' AND at BETWEEN ? AND ?
    ORDER BY at,key LIMIT 3`);
  for (const at of anchors) {
    const a = left.all(source, at) as Version[], b = right.all(source, at) as Version[];
    add(a); add(b);
    if (a.length && b.length) {
      const l = decode(a[0]), r = decode(b[0]);
      // The third reading is already a barrier. No later row can repair it.
      if (l.kind === "attempt" && r.kind === "attempt") add(readings.all(source, l.fact?.startedAt ?? null, r.fact?.finishedAt ?? null) as Version[]);
    }
  }
  changes.push(...extra.values());
}

// selectAccountUsage consumes an atomic component. Refuse pathological
// components rather than scanning an unbounded graph under the writer lock.
const maxVertices = 32768;
export function selectComponent(db: Db, writer: Writer, sources: string[]): number {
  const first = db.prepare("SELECT node FROM usage_projection_dirty LIMIT 1").pluck().get() as string | undefined;
  if (!first) return 0;
  const vertices = db.prepare(`WITH RECURSIVE work(id) AS (VALUES(?)
    UNION SELECT e.alias FROM work w JOIN usage_projection_edge e ON e.node=w.id
    UNION SELECT e.node FROM work w JOIN usage_projection_edge e ON e.alias=w.id LIMIT ?)
    SELECT id FROM work`).pluck().all(first, maxVertices + 1) as string[];
  if (vertices.length > maxVertices) throw new Error("Usage selection component exceeds writer limit");
  const inputs = new Map(sources.map(source => [source, [] as UsageChange[]]));
  const lookup = db.prepare("SELECT * FROM usage_projection_fact WHERE node=?");
  const clean = db.prepare("DELETE FROM usage_projection_dirty WHERE node=?");
  const forget = db.prepare("DELETE FROM usage_projection_midpoint WHERE node=?");
  const clear = db.prepare("DELETE FROM usage_projection_edge WHERE node=?");
  const edge = db.prepare("INSERT OR IGNORE INTO usage_projection_edge VALUES(?,?)");
  let count = 0;
  for (const node of vertices) {
    if (node.startsWith("@")) continue;
    count++;
    if (node.includes(":call:")) writer.retire(node);
    clean.run(node); forget.run(node); clear.run(node);
    const v = lookup.get(node) as (Version & { source: string }) | undefined;
    if (!v) continue;
    const c = decode(v);
    inputs.get(v.source)!.push(c);
    for (const alias of aliases(v.source, c)) edge.run(node, alias);
  }
  for (const [source, changes] of inputs) if (changes.length) evidence(db, source, changes);
  writer.selection(selectAccountUsage([...inputs].map(([source, changes]) => ({ source, changes }))), inputs);
  return count;
}
