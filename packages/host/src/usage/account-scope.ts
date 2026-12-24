import { createHash } from "node:crypto";
import type { Db } from "@spider/db-core";
import { DashboardQueryError, type DashboardQueryContext } from "./dashboard-contract.js";
import type { AccountOption } from "./dashboard-v4-contract.js";
import { countedUsageSql, selectedPredicate, selectionCtes } from "./schema.js";

export type AccountScope = Readonly<{ kind: "all" } | { kind: "unknown" } | { kind: "account"; id: string }>;
export type ChargeKey = Readonly<{ accountId: string; resetKey: string }>;
/** SQL relations are FROM operands, not table names. Callers supply only static
 * SQL fragments and bind all query values as usual. No account bindings needed.
 * Build SQL before opening an iterator: getters and callPredicate may write TEMP. */
export type DashboardSources = Readonly<{
  scope: AccountScope;
  multipleAccounts: boolean;
  projected: boolean;
  /** With no local assignments a named payer has no visible calls. */
  emptyCalls: boolean;
  calls: string;
  counters: string;
  attempts: string;
  /** Metadata may include extra sessions or runs, especially for Unknown.
   * Derive visibility from calls, not these relations. */
  sessions: string;
  /** The owner relation also carries parent links for runs without selected calls. */
  runs: string;
  ownerRuns: string;
  /** Use only on canonical candidates carrying the original call id and row number. */
  callPredicate(alias: string): string;
  countedUsageSql(predicate: string, projection: string, index?: "calls_period_read" | "calls_session_read"): string;
  /** Match an internal reading to the same opaque ID as the picker. */
  accountKey(login: string | null): string | undefined;
  /** Match an internal reading to the same key used by selected charges. */
  counterKey(login: string | null, reset: string | null): ChargeKey | undefined;
  /** Only selected charges with unambiguous account and UTC reset date. */
  chargeKeys(ids: readonly string[]): ReadonlyMap<string, ChargeKey>;
  /** False proves a named payer has no visible inferred charges. */
  hasAssignedCalls(): boolean;
}>;

type Stream = { collector: string; generation: string; history_revision: number };
const all: AccountScope = Object.freeze({ kind: "all" });
function accountId(stream: Stream, login: string): string {
  return createHash("sha256").update(JSON.stringify(["usage-account", stream.collector, stream.generation, login])).digest("hex");
}

/** The history view already rejects invalidated or superseded generations.
 * The global coverage graph must never be built from a payer's subset. */
function makeSources(db: Db, version: number, scope: AccountScope, stream?: Stream, loginSql?: string, projected = false,
  materialize?: (select: string) => string | undefined): DashboardSources {
  const stored = version >= 3, scoped = scope.kind !== "all";
  const history = projected ? "usage_projected_account_history" : "account_history";
  const noAssignments = !projected && (version < 8 || !db.prepare("SELECT 1 FROM account_assignments LIMIT 1").get());
  const assignmentCheck = projected ? `SELECT 1 FROM ${history} WHERE kind='inferred' AND account=${loginSql} LIMIT 1`
    : `SELECT 1 FROM account_assignments seed CROSS JOIN ${history} h ON h.occurrence=seed.occurrence
       WHERE seed.kind='inferred' AND seed.account=${loginSql} LIMIT 1`;
  const hasAssigned = scope.kind === "account" && !!loginSql && !noAssignments && Boolean(db.prepare(assignmentCheck).get());
  const emptyCalls = scope.kind === "account" && !hasAssigned;
  const allCalls = scope.kind === "all" || (scope.kind === "unknown" && noAssignments);
  const sessionTable = projected ? "usage_projected_sessions" : "sessions";
  const runTable = projected ? "usage_projected_runs_meta" : "runs_meta";
  const counterTable = projected ? "usage_projected_counter_snapshots" : "counter_snapshots";
  const attemptTable = projected ? "usage_projected_poll_attempts" : "poll_attempts";
  const callPredicate = (alias: string) => {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new DashboardQueryError("internal");
    if (allCalls) return "1";
    if (emptyCalls || !stream) return "0";
    if (scope.kind === "account" && !loginSql) return "0";
    if (projected) {
      const payer = `(SELECT CASE WHEN count(*)=1 AND kind='inferred' THEN nullif(account,'') END
        FROM ${history} WHERE call_id=${alias}.id)`;
      return scope.kind === "unknown" ? `${payer} IS NULL` : `${payer}=${loginSql}`;
    }
    // Row numbers keep the period and session indexes covering; call ids would read every row.
    const listed = scope.kind === "unknown" ? "NOT IN" : "IN";
    const condition = scope.kind === "unknown" ? "a.account<>''" : `a.account=${loginSql}`;
    // account_history's validity rules, grouped by the already joined call rowid.
    const rows = materialize?.(`SELECT c.rowid FROM account_assignments a
      CROSS JOIN call_occurrences o ON o.occurrence=a.occurrence AND o.retained=1
      CROSS JOIN calls c ON c.id=o.call_id AND c.source_generation=o.source_generation
      WHERE NOT EXISTS (SELECT 1 FROM history_dirty d WHERE d.lo<=a.at AND d.hi>=a.at
        AND (d.lo<a.at OR d.after_id<a.occurrence))
      GROUP BY c.rowid HAVING count(*)=1 AND a.kind='inferred' AND ${condition}`);
    if (!rows) throw new DashboardQueryError("internal");
    return `${alias}.rowid ${listed} (${rows})`;
  };
  const calls = () => projected ? `(SELECT c.* FROM usage_projected_calls c WHERE ${callPredicate("c")})`
    : `(WITH RECURSIVE ${selectionCtes} SELECT c.* FROM calls c
      WHERE ${selectedPredicate("c", stored)} AND ${callPredicate("c")})`;
  // Unknown account holds nearly every older call, so it shares All's sessions and runs instead of reading all calls for them.
  const allOwners = allCalls || scope.kind === "unknown";
  const metadata = () => `WITH RECURSIVE visible AS MATERIALIZED (SELECT session_id,run_id FROM ${calls()}),
    ancestry(id) AS (SELECT run_id FROM visible WHERE run_id IS NOT NULL
      UNION SELECT r.parent_run_id FROM ${runTable} r JOIN ancestry a ON a.id=r.id WHERE r.parent_run_id IS NOT NULL)`;
  const sessions = () => allOwners ? sessionTable : emptyCalls ? `(SELECT * FROM ${sessionTable} WHERE 0)` : `(${metadata()},
    owners(id) AS (SELECT session_id FROM visible UNION SELECT session_id FROM ${runTable} WHERE id IN ancestry
      UNION SELECT s.owner_session_id FROM ${sessionTable} s JOIN owners o ON o.id=s.id WHERE s.owner_session_id IS NOT NULL)
    SELECT * FROM ${sessionTable} WHERE id IN owners)`;
  const runs = () => allOwners ? runTable : emptyCalls ? `(SELECT * FROM ${runTable} WHERE 0)` : `(SELECT * FROM ${runTable} WHERE id IN (SELECT run_id FROM ${calls()}))`;
  const ownerRuns = () => allOwners ? runTable : emptyCalls ? `(SELECT * FROM ${runTable} WHERE 0)` : `(${metadata()}
    SELECT id,session_id,parent_run_id,role,agent FROM ${runTable} WHERE id IN ancestry)`;
  const filter = (column: "account_login" | "login") => !scoped ? "1" : scope.kind === "unknown"
    ? `nullif(trim(${column}),'') IS NULL` : loginSql ? `lower(trim(${column}))=${loginSql}` : "0";
  const counters = `(SELECT rowid,ts,account_login,credits_used,entitlement,remaining,reset_date${projected ? ",source,account_id" : ""}
    FROM ${counterTable} WHERE ${filter("account_login")})`;
  const attempts = version >= 8 ? `(SELECT ${projected ? "" : "rowid,"}* FROM ${attemptTable} WHERE ${filter("login")})`
    : `(SELECT NULL AS rowid,NULL AS attempt_id,NULL AS source_sequence,NULL AS state,NULL AS clock_epoch,
        NULL AS start_mono,NULL AS finish_mono,NULL AS started_at,NULL AS finished_at,NULL AS interval_ms,
        NULL AS uncertainty_ms,NULL AS failure_code,NULL AS sampled_at,NULL AS login,NULL AS credits_used,
        NULL AS entitlement,NULL AS remaining,NULL AS reset_date WHERE 0)`;
  let mixed: boolean | undefined;
  const sources: DashboardSources = {
    scope, projected, emptyCalls, counters, attempts, callPredicate,
    get calls() { return calls(); },
    get sessions() { return sessions(); },
    get runs() { return runs(); },
    get ownerRuns() { return ownerRuns(); },
    get multipleAccounts() {
      if (scoped) return false;
      // An older account can still have an overlapping billing period, but
      // an expired period or an anonymous reading is not a second balance.
      return mixed ??= Boolean(db.prepare(`WITH latest AS (SELECT max(ts) AS at FROM ${counterTable})
        SELECT DISTINCT lower(trim(account_login)) FROM ${counterTable},latest
        WHERE ts>=latest.at-31*86400000 AND nullif(trim(account_login),'') IS NOT NULL
          AND (date(substr(reset_date,1,10)) IS NULL OR date(substr(reset_date,1,10))>date(latest.at/1000,'unixepoch'))
        LIMIT 1 OFFSET 1`).get());
    },
    hasAssignedCalls() { return hasAssigned; },
    accountKey(login) {
      if (!stream || scope.kind === "unknown") return;
      const name = normalizedLogin(login);
      if (!name) return;
      const id = accountId(stream, name);
      if (scope.kind === "all" || scope.id === id) return id;
    },
    counterKey(login, reset) {
      const id = sources.accountKey(login), resetKey = resetDate(reset);
      if (id && resetKey) return { accountId: id, resetKey };
    },
    countedUsageSql(predicate, projection, index) {
      if (index !== undefined && index !== "calls_period_read" && index !== "calls_session_read") throw new DashboardQueryError("internal");
      // Global selection and coverage precede this filter. Reapplying the
      // local report graph here would lose descendants from another source.
      if (projected) return `SELECT ${projection}${projection === "c.*" ? "" : ",c.possible_overlap,c.possible_undercount"}
        FROM ${calls()} c WHERE ${predicate}`;
      return countedUsageSql(scoped ? `(${predicate}) AND ${callPredicate("c")}` : predicate, projection, index, stored);
    },
    chargeKeys(ids) {
      const keys = new Map<string, ChargeKey>();
      if (!stream || scope.kind === "unknown" || !ids.length) return keys;
      const lookup = db.prepare(projected ? `SELECT c.id,h.account,h.reset_date AS first,h.reset_date AS last
        FROM ${calls()} c JOIN usage_projected_account_history h ON h.call_id=c.id
        WHERE c.id IN (SELECT value FROM json_each(?)) AND h.kind='inferred' AND h.reset_date IS NOT NULL`
        : `WITH RECURSIVE ${selectionCtes}
        SELECT c.id,h.account,l.reset_date AS first,r.reset_date AS last FROM calls c
        JOIN account_history h ON h.call_id=c.id
        LEFT JOIN poll_attempts l ON l.attempt_id=h.left_id LEFT JOIN poll_attempts r ON r.attempt_id=h.right_id
        WHERE c.id IN (SELECT value FROM json_each(?)) AND ${selectedPredicate("c", stored)} AND ${callPredicate("c")}
        GROUP BY c.id HAVING count(*)=1 AND h.kind='inferred' AND l.state='ok' AND r.state='ok'
          AND lower(trim(l.login))=h.account AND lower(trim(r.login))=h.account`);
      for (let i = 0; i < ids.length; i += 256) {
        const rows = lookup.all(JSON.stringify(ids.slice(i, i + 256))) as { id: string; account: string; first: string; last: string }[];
        for (const row of rows) {
          const key = sources.counterKey(row.account, row.first);
          if (key && key.resetKey === resetDate(row.last)) keys.set(row.id, key);
        }
      }
      return keys;
    },
  };
  return Object.freeze(sources);
}

function resetDate(value: string | null): string | undefined {
  if (!value || !/^\d{4}-\d\d-\d\d(?:T00:00:00(?:\.0+)?Z)?$/.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time) && new Date(time).toISOString().startsWith(value.slice(0, 10))) return value.slice(0, 10);
}

export function sourcesFor(ctx: DashboardQueryContext): DashboardSources {
  if (ctx.sources && (!ctx.scope || ctx.sources.scope === ctx.scope)) return ctx.sources;
  if (ctx.sources || (ctx.scope && ctx.scope.kind !== "all")) throw new DashboardQueryError("ledger-unavailable");
  return makeSources(ctx.db, Number(ctx.db.pragma("user_version")), all);
}

function normalizedLogin(value: string | null) {
  const login = value?.trim().toLowerCase();
  if (login && login !== "[redacted]" && Buffer.byteLength(login) <= 256) return login;
}

const optionLimit = 64, balanceLimit = 512;
type Account = { option: AccountOption; balanceOption: AccountOption; loginSql?: string };

/** Resolve an opaque id to a local row *inside* the read transaction. Only a
 * checked SQLite row number enters the SQL, never a login or request value. */
function directory(db: Db, stream: Stream, aliases?: ReadonlyMap<string, string>, projected = false) {
  const accounts = new Map<string, Account>();
  let truncated = false;
  const add = (name: string, alias?: string, loginSql?: string) => {
    const login = normalizedLogin(name);
    if (!login) return;
    const id = accountId(stream, login), prior = accounts.get(id);
    if (prior) { prior.loginSql ??= loginSql; return; }
    if (accounts.size >= balanceLimit) { truncated = true; return; }
    const label = alias?.trim();
    const safe = (value: string | undefined) => value && Buffer.byteLength(JSON.stringify(value)) <= 98 && !/[\p{C}<>\\/:]/u.test(value);
    const fallback = `Account ${id.slice(0, 8)}`;
    accounts.set(id, { option: Object.freeze({ id, label: safe(label) ? label! : fallback }),
      balanceOption: Object.freeze({ id, label: safe(label) ? label! : safe(login) ? login : fallback }), loginSql });
  };
  for (const [login, label] of [...aliases ?? []].sort(([a], [b]) => a.localeCompare(b))) add(login, label);
  if (projected) {
    const entries = db.prepare(`SELECT account,rowid AS anchor FROM usage_projected_accounts ORDER BY id LIMIT ?`)
      .all(balanceLimit + 1) as { account: string; anchor: number }[];
    for (const { account, anchor } of entries) {
      if (Number.isSafeInteger(anchor)) add(account, undefined, `(SELECT account FROM usage_projected_accounts WHERE rowid=${anchor})`);
    }
    return { get: (id: string) => accounts.get(id), list: sortedOptions, balances: sortedBalances, complete: () => !truncated };
  }
  function sortedOptions() {
    return [...accounts.values()].slice(0, optionLimit).map(entry => entry.option).sort((a, b) => a.id.localeCompare(b.id));
  }
  function sortedBalances() {
    return [...accounts.values()].map(entry => entry.balanceOption).sort((a, b) => a.id.localeCompare(b.id));
  }
  const rows = db.prepare(`SELECT lower(trim(account_login)) AS login,min(rowid) AS anchor FROM counter_snapshots
    WHERE account_login IS NOT NULL AND length(account_login) BETWEEN 1 AND 256 GROUP BY 1 ORDER BY 1 LIMIT ?`).all(balanceLimit + 1) as
    { login: string; anchor: number }[];
  for (const { login, anchor } of rows) {
    if (!Number.isSafeInteger(anchor)) continue;
    add(login, undefined, `(SELECT lower(trim(account_login)) FROM counter_snapshots WHERE rowid=${anchor})`);
  }
  // A normal status/period read already has its counter anchor. Only the
  // picker and missing readings need to consult historical assignments.
  let loaded = false;
  function loadHistory() {
    if (loaded) return;
    const history = db.prepare(`SELECT a.account AS login,min(a.rowid) AS anchor FROM account_assignments a
      JOIN account_history h ON h.occurrence=a.occurrence WHERE h.kind='inferred' AND length(a.account) BETWEEN 1 AND 256
      GROUP BY 1 ORDER BY 1 LIMIT ?`).all(balanceLimit + 1) as { login: string; anchor: number }[];
    for (const { login, anchor } of history) {
      if (Number.isSafeInteger(anchor)) add(login, undefined, `(SELECT account FROM account_assignments WHERE rowid=${anchor})`);
    }
    loaded = true;
  }
  return {
    get(id: string) {
      if (!accounts.get(id)?.loginSql) loadHistory();
      return accounts.get(id);
    },
    list() {
      loadHistory();
      return sortedOptions();
    },
    balances() {
      loadHistory();
      return sortedBalances();
    },
    complete() {
      loadHistory();
      return !truncated;
    },
  };
}

type AccountSnapshot = Required<Pick<DashboardQueryContext, "scope" | "sources" | "revision" | "accountOptions" | "accountBalanceOptions" | "accountBalancesComplete">>;

/** Called after the reader has pinned the SQLite snapshot with a revision read. */
export function resolveAccount(db: Db, version: number, revision: string, account?: string, aliases?: ReadonlyMap<string, string>, projected = false,
  localLogin?: () => string | undefined, materialize?: (select: string) => string | undefined): AccountSnapshot {
  const stream = version >= 8 ? db.prepare("SELECT collector,generation,history_revision FROM usage_source WHERE id=1").get() as Stream | undefined : undefined;
  if (version >= 8 && !stream) throw new DashboardQueryError("ledger-unavailable");
  let entries: ReturnType<typeof directory> | undefined;
  const options = () => stream ? entries ??= directory(db, stream, aliases, projected) : undefined;
  const scope: AccountScope = account === undefined ? all : account === "unknown" ? Object.freeze({ kind: "unknown" })
    : Object.freeze({ kind: "account", id: account });
  const chosen = scope.kind === "account" ? options()?.get(scope.id) : undefined;
  if (scope.kind === "account" && !chosen) throw new DashboardQueryError("invalid-query");
  // A published image carries its own revision. Local evidence changes on
  // both invalidation and replay, never just because a lease was renewed.
  const scopedRevision = scope.kind === "all" ? revision : createHash("sha256").update(JSON.stringify([
    revision, scope, projected ? null : stream?.history_revision,
  ])).digest("hex");
  return { scope, sources: makeSources(db, version, scope, stream, chosen?.loginSql, projected, materialize), revision: scopedRevision,
    accountOptions: () => {
      const list = options()?.list() ?? [], login = list.length && localLogin ? normalizedLogin(localLogin() ?? null) : undefined;
      const local = login && stream ? accountId(stream, login) : undefined;
      return Object.freeze(local ? list.map(option => option.id === local ? Object.freeze({ ...option, local: true }) : option) : list);
    },
    accountBalanceOptions: () => Object.freeze(options()?.balances() ?? []),
    accountBalancesComplete: () => options()?.complete() ?? true };
}
