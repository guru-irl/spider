import type { DashboardQueryContext, Period } from './dashboard-contract.js';
import { DAY_MS } from './dashboard-selection.js';
import { panelOwnerResolver, readCorrectionFactors, UNATTRIBUTED_SESSION_ID } from './query-redesign-shared.js';
import { supportedDetailId } from './dashboard-identities.js';
import type { scopeFor } from './query-session.js';
import { selectionCtes, selectedPredicate, storedSelection } from './schema.js';

type Slice = [endpoint: number, start: number, end: number];
type Totals = { calls: number; priced: number; credits: number };
type Day = Totals & Period;
type Scope = Pick<ReturnType<typeof scopeFor>, 'ownerId' | 'bindings'>;
const empty: Totals = { calls: 0, priced: 0, credits: 0 };
const MIN_REBUILD_MS = 5 * 60_000;
const MAX_REBUILD_MS = 60 * 60_000;

/** Cache raw daily credit sums. A changed revision may mean an old correction
 * or just a parser checkpoint. Between rebuilds, leave old facts alone and add
 * only newly visible calls. This cache never supplies an exact dashboard read. */
export class PanelCreditRange {
  #days = new Map<number, Day>();
  #seed?: { key: string; revision: string; at: number; rowid: number };
  #previous = { start: 0, end: 0, rowid: 0 };
  #factors = new Map<number, number>();
  #generations = new Map<string, number>();
  #coveredRuns = new Set<string>();

  read(ctx: DashboardQueryContext, period: Period, billingStart: number, session?: { id: string; scope: () => Scope | null }): { calls: number; credits: number | null } {
    if (session && !supportedDetailId(session.id)) return { calls: 0, credits: null };
    const now = ctx.now(), key = `${ctx.instanceId}:${billingStart}:${ctx.calibrationMode}`;
    const rowid = (ctx.db.prepare('SELECT COALESCE(MAX(rowid),0) AS id FROM calls').get() as { id: number }).id;
    const seed = this.#seed, age = seed ? now - seed.at : Infinity;
    const dirty = seed !== undefined && seed.revision !== ctx.revision;
    const rebuild = !seed || seed.key !== key || now < this.#previous.end || age >= MAX_REBUILD_MS || (dirty && age >= MIN_REBUILD_MS);
    const stale = !rebuild && dirty;
    const prior = rebuild ? undefined : this.#days;
    // Do not subtract today's view of an expired call from a subtotal seeded
    // under an older revision. The stale rolling edge catches up at rebuild.
    const from = stale ? Math.min(period.start, this.#previous.start) : period.start;
    const days = new Map<number, Day>(), added: Slice[] = [], removed: Slice[] = [];
    // A warm interval often has no calls at either moving edge. A time-indexed
    // existence probe avoids rebuilding selection or touching cached history.
    const exists = ctx.db.prepare('SELECT 1 FROM calls INDEXED BY calls_period_read WHERE ts>=? AND ts<? LIMIT 1');
    const add = (list: Slice[], endpoint: number, start: number, end: number) => {
      if (start < end && exists.get(start, end)) list.push([endpoint, start, end]);
    };
    for (let start = from; start < period.end;) {
      const endpoint = (Math.floor(start / DAY_MS) + 1) * DAY_MS;
      const end = Math.min(endpoint, period.end), old = prior?.get(endpoint);
      if (old && old.start <= end && start <= old.end) {
        days.set(endpoint, { ...old, start, end });
        if (!stale) {
          add(added, endpoint, start, old.start);
          add(added, endpoint, old.end, end);
          add(removed, endpoint, old.start, start);
          add(removed, endpoint, end, old.end);
        }
      } else {
        days.set(endpoint, { ...empty, start, end });
        if (!stale) add(added, endpoint, start, end);
      }
      start = end;
    }
    const scope = added.length || removed.length ? session?.scope() : undefined;
    for (const [slices, sign] of [[removed, -1], [added, 1]] as const) {
      if (!slices.length || scope === null) continue;
      for (const row of readSlices(ctx, slices, scope)) {
        const day = days.get(row.endpoint)!;
        day.calls += sign * row.calls;
        day.priced += sign * row.priced;
        day.credits = day.priced ? day.credits + sign * row.credits : 0;
      }
    }
    const admittedReports: Slice[] = [];
    if (stale && (rowid > this.#previous.rowid || exists.get(this.#previous.end, now))) {
      for (const row of deltaCalls(ctx, from, now, this.#previous, seed.rowid, this.#generations, JSON.stringify([...this.#coveredRuns]), session?.id)) {
        const day = days.get((Math.floor(row.ts / DAY_MS) + 1) * DAY_MS)!;
        day.calls++;
        if (row.isReport) admittedReports.push([0, row.ts, row.ts + 1]);
        if (row.aic !== null) { day.priced++; day.credits += row.aic; }
      }
    }
    this.#days = days;
    this.#previous = { start: from, end: now, rowid: rebuild ? rowid : Math.max(rowid, this.#previous.rowid) };
    if (rebuild) {
      this.#seed = { key, revision: ctx.revision, at: now, rowid };
      // A newer source generation can replace rows already in these subtotals.
      this.#generations = new Map((ctx.db.prepare('SELECT path,generation FROM import_state WHERE generation>0').all() as { path: string; generation: number }[])
        .map(row => [row.path, row.generation]));
      // Preserve coverage even if later ingestion removes an edge or report.
      this.#coveredRuns = new Set(reportCoverage(ctx, [[0, from, now]]));
      this.#factors.clear();
    } else {
      // A future-dated report can become visible on either delta path.
      if (!stale && added.length) {
        const reportExists = ctx.db.prepare('SELECT 1 FROM calls INDEXED BY calls_period_read WHERE ts>=? AND ts<? AND is_report=1 LIMIT 1');
        if (added.some(([, start, end]) => reportExists.get(start, end))) admittedReports.push(...added);
      }
      if (admittedReports.length) for (const id of reportCoverage(ctx, admittedReports)) this.#coveredRuns.add(id);
    }
    const used = [...days].filter(([, day]) => day.calls);
    if (!used.length) return { calls: 0, credits: null };
    if (!stale || !this.#factors.size) this.#factors = readCorrectionFactors(ctx, used.map(([end]) => end));
    const latest = [...this.#factors.values()].at(-1) ?? 1;
    let calls = 0, credits: number | null = null;
    for (const [end, day] of used) {
      calls += day.calls;
      if (day.priced) credits = (credits ?? 0) + day.credits * (this.#factors.get(end) ?? latest);
    }
    return { calls, credits };
  }
}

function reportCoverage(ctx: DashboardQueryContext, slices: Slice[]): string[] {
  const rows = ctx.db.prepare(`WITH RECURSIVE ${selectionCtes},
    seeded_coverage(id) AS (
      SELECT r.run_id FROM calls r INDEXED BY calls_reports
      WHERE r.is_report=1 AND EXISTS (SELECT 1 FROM json_each(?) slice
        WHERE r.ts>=json_extract(slice.value,'$[1]') AND r.ts<json_extract(slice.value,'$[2]'))
        AND ${selectedPredicate('r', storedSelection(ctx.db))}
      UNION SELECT edges.child FROM seeded_coverage JOIN edges ON edges.parent=seeded_coverage.id
    ) SELECT id FROM seeded_coverage`).all(JSON.stringify(slices)) as { id: string }[];
  return rows.map(row => row.id);
}

type Call = { id: number; ts: number; actor: string; aic: number | null; sessionId: string | null; runId: string | null; sourceFile: string; generation: number; isReport: number };
const DELTA_PAGE = 512;
function* deltaCalls(ctx: DashboardQueryContext, from: number, to: number, previous: { end: number; rowid: number }, seededRowid: number, generations: Map<string, number>, coveredRuns: string, sessionId?: string): Iterable<Call> {
  const selected = selectedPredicate('c', storedSelection(ctx.db));
  const cols = 'c.rowid AS id,c.ts,c.actor,c.aic,c.session_id AS sessionId,c.run_id AS runId,c.source_file AS sourceFile,c.source_generation AS generation,c.is_report AS isReport';
  // Reports, native details that supersede a cached report, and replacements
  // for a copied call are corrections, not additive usage.
  const additive = `(c.rowid<=@seededRowid OR (c.is_report=0 AND NOT EXISTS (
    SELECT 1 FROM calls prior WHERE prior.fingerprint=c.fingerprint AND prior.rowid<=@rowid AND prior.ts>=@from AND prior.ts<@end)))
    AND (c.run_id IS NULL OR c.run_id NOT IN (SELECT value FROM json_each(@coveredRuns)))`;
  const bounds = `${additive} AND ${selected}`;
  const base = { from, to, seededRowid, coveredRuns, end: previous.end, rowid: previous.rowid, limit: DELTA_PAGE };
  const appended = ctx.db.prepare(`WITH RECURSIVE ${selectionCtes}
    SELECT ${cols} FROM calls c WHERE c.rowid>@cursor AND +c.ts>=@from AND +c.ts<@end AND ${bounds}
    ORDER BY c.rowid LIMIT @limit`);
  const visible = ctx.db.prepare(`WITH RECURSIVE ${selectionCtes}
    SELECT ${cols} FROM calls c INDEXED BY calls_ts_actor
    WHERE c.ts>=MAX(@from,@end,@ts) AND c.ts<@to AND (c.ts,c.actor,c.rowid)>(@ts,@actor,@cursor) AND ${bounds}
    ORDER BY c.ts,c.actor,c.rowid LIMIT @limit`);
  function* owned(rows: Call[]): Iterable<Call> {
    // Keep a re-import out until the cached historical subtotal is rebuilt.
    rows = rows.filter(row => row.generation === (generations.get(row.sourceFile) ?? 0));
    if (sessionId === undefined) { yield* rows; return; }
    if (!rows.length) return;
    const owner = panelOwnerResolver(ctx), target = sessionId === UNATTRIBUTED_SESSION_ID ? null : sessionId;
    for (const row of rows) if (owner(row.sessionId, row.runId) === target) yield row;
  }
  for (let cursor = previous.rowid;;) {
    const rows = appended.all({ ...base, cursor }) as Call[];
    yield* owned(rows);
    if (rows.length < DELTA_PAGE) break;
    cursor = rows.at(-1)!.id;
  }
  for (let cursor = { ts: Math.max(from, previous.end), actor: '', cursor: 0 };;) {
    const rows = visible.all({ ...base, ...cursor }) as Call[];
    yield* owned(rows);
    if (rows.length < DELTA_PAGE) break;
    const last = rows.at(-1)!;
    cursor = { ts: last.ts, actor: last.actor, cursor: last.id };
  }
}

function readSlices(ctx: DashboardQueryContext, slices: Slice[], scope?: Scope): ({ endpoint: number } & Totals)[] {
  const time = `c.ts>=json_extract(p.value,'$[1]') AND c.ts<json_extract(p.value,'$[2]')`;
  const selected = selectedPredicate('c', storedSelection(ctx.db));
  const sessions = 'SELECT value FROM json_each(@sessions)';
  const runs = 'SELECT value FROM json_each(@runs)';
  // Like scope.owns, known run metadata takes precedence (including ambiguous
  // runs). An unknown run falls back to the call's session identity.
  const owned = `CASE WHEN c.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM runs_meta WHERE id=c.run_id)
    THEN c.run_id IN (${runs}) ELSE c.session_id IN (${sessions})${scope?.ownerId === null ? ' OR c.session_id IS NULL' : ''} END`;
  const candidates = scope ? `SELECT c.aic FROM calls c INDEXED BY calls_session_read
    WHERE c.session_id IN (${sessions}) AND ${time} AND ${owned} AND ${selected}
    ${scope.bindings.runs === '[]' ? '' : `UNION ALL SELECT c.aic FROM calls c INDEXED BY calls_period_read
      WHERE ${time} AND c.run_id IN (${runs}) AND (c.session_id IS NULL OR c.session_id NOT IN (${sessions})) AND ${owned} AND ${selected}`}
    ${scope.ownerId !== null ? '' : `UNION ALL SELECT c.aic FROM calls c INDEXED BY calls_session_read
      WHERE c.session_id IS NULL AND c.run_id IS NULL AND ${time} AND ${selected}`}`
    : `SELECT c.aic FROM calls c INDEXED BY calls_period_read WHERE ${time} AND ${selected}`;
  // One scalar aggregate per slice. No call rows or history-sized GROUP BY
  // sorter are materialized. Report precedence is global, outside the bounds.
  const rows = ctx.db.prepare(`WITH RECURSIVE ${selectionCtes}
    SELECT json_extract(p.value,'$[0]') AS endpoint,
      (SELECT json_array(COUNT(*),COUNT(aic),COALESCE(SUM(aic),0)) FROM (${candidates})) AS counts
    FROM json_each(@slices) p`).all({ ...scope?.bindings, slices: JSON.stringify(slices) }) as { endpoint: number; counts: string }[];
  return rows.map(({ endpoint, counts }) => {
    const [calls, priced, credits] = JSON.parse(counts) as [number, number, number];
    return { endpoint, calls, priced, credits };
  });
}
