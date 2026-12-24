import { createHash } from "node:crypto";
import type { Db } from "@spider/db-core";
import type { UsageChange, UsageFacts } from "@spider/roam/usage-contract";
import type { AccountSelection, SelectedCharge } from "./account-selection.js";
import { priceCall, REPORTED_COST_RATE_VERSION } from "./price.js";
import type { Output } from "./usage-projection-schema.js";

export type Stream = { source: string; generation: string };
export const hash = (...parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const nodeId = (source: string, change: Pick<UsageChange, "kind" | "key">): string => `${source}:${change.kind}:${change.key}`;
const ref = (source: string, key: string | null) => key && hash(source, key);
type Row = Record<string, unknown>;

function price(c: UsageFacts["call"], local: Row) {
  if (c.reportedCostOnly) {
    if (local.rate_version === REPORTED_COST_RATE_VERSION && local.price_status === "priced") return {
      price_status: local.price_status, aic: local.aic, rate_version: local.rate_version, tier: local.tier, confidence: local.confidence,
      aic_input: local.aic_input, aic_output: local.aic_output, aic_cache_read: local.aic_cache_read, aic_cache_write: local.aic_cache_write,
    };
    return { price_status: "unpriced", unpriced_reason: "missing-attribution" };
  }
  const result = priceCall({ provider: c.provider, id: c.model }, {
    input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite,
    cacheWrite1h: c.cacheWrite1h ?? undefined, reasoning: c.reasoning ?? undefined, totalTokens: c.totalTokens ?? undefined,
  }, c.ts, { aggregate: c.aggregate });
  if (result.status === "unpriced") return { price_status: result.status, unpriced_reason: result.reason };
  return { price_status: result.status, aic: result.aic, aic_input: result.components.input, aic_output: result.components.output,
    aic_cache_read: result.components.cacheRead, aic_cache_write: result.components.cacheWrite,
    rate_version: result.rateVersion, tier: result.tier, confidence: result.confidence };
}

/** All outputs belonging to a fact (including duplicates' links) retire with
 * the representative. The work graph includes both sides of a changed alias. */
export type Writer = {
  retire(node: string): void;
  metadata(source: string, change: UsageChange): void;
  account(login: string): void;
  selection(selected: AccountSelection, inputs: Map<string, UsageChange[]>): void;
};
export function outputWriter(db: Db, local: Stream, born: number): Writer {
  const insert = db.prepare("INSERT INTO usage_projection_output(relation,owner,born,data) VALUES(?,?,?,?)");
  const retire = db.prepare("UPDATE usage_projection_output SET dead=? WHERE owner=? AND dead IS NULL");
  // The raw row can already describe the next collection. Attach private
  // fields only while its key still names the exact projected journal head.
  const identity = db.prepare(`SELECT i.identity FROM usage_projection_fact f
    JOIN usage_projection_identity i ON i.kind=f.kind AND i.key=f.key
    WHERE f.node=? AND NOT EXISTS (SELECT 1 FROM usage_export_queue q WHERE q.kind=i.kind AND q.identity=i.identity)
      AND NOT EXISTS (SELECT 1 FROM usage_export_versions v WHERE v.generation=?
        AND v.kind=f.kind AND v.key=f.key AND v.revision>f.revision)`).pluck();
  const accountId = (login: string | null) => login && hash("usage-account", local.source, local.generation, login);
  function write(owner: string, relation: Output, data: Row) { insert.run(relation, owner, born, JSON.stringify(data)); }
  function primary(source: string, kind: UsageChange["kind"], key: string): (string | number)[] {
    if (source !== local.source) return [];
    const value = identity.get(nodeId(source, { kind, key }), local.generation) as string | undefined;
    return value ? JSON.parse(value) : [];
  }
  function metadata(source: string, change: UsageChange) {
    const owner = nodeId(source, change);
    if (!change.fact) return;
    const keys = primary(source, change.kind, change.key);
    if (change.kind === "session") {
      const s = change.fact, id = ref(source, s.session);
      const row = keys.length ? db.prepare("SELECT * FROM sessions WHERE id=?").get(...keys) as Row : undefined;
      write(owner, "sessions", { name: id, name_source: "id", name_order: 0, ...row, source, id, owner_session_id: ref(source, s.owner) });
    } else if (change.kind === "run") {
      const r = change.fact;
      const row = keys.length ? db.prepare("SELECT * FROM runs_meta WHERE db_path=? AND id=?").get(...keys) as Row : undefined;
      write(owner, "runs_meta", { db_path: source, ...row, source, id: ref(source, r.run), session_id: ref(source, r.session),
        parent_run_id: ref(source, r.parentRun), started_at: r.startedAt, ended_at: r.endedAt });
    } else if (change.kind === "reading" || change.kind === "attempt") {
      const p = change.fact;
      const values = { source, account_id: accountId(p.login), reset_date: p.resetDate, credits_used: p.creditsUsed,
        entitlement: p.entitlement, remaining: p.remaining };
      if (change.kind === "reading") {
        if (p.sampledAt !== null && p.creditsUsed !== null) write(owner, "counter_snapshots", { ...values, ts: p.sampledAt, account_login: p.login });
      } else {
        const a = change.fact;
        write(owner, "poll_attempts", { ...values, attempt_id: ref(source, a.attemptId), source_sequence: a.sequence, state: a.state,
          sampled_at: a.sampledAt, login: a.login, clock_epoch: a.clockEpoch, start_mono: a.startMono, finish_mono: a.finishMono,
          started_at: a.startedAt, finished_at: a.finishedAt, interval_ms: a.intervalMs, uncertainty_ms: a.uncertaintyMs });
      }
    }
  }
  function charge(q: SelectedCharge, resets: Map<string, string | null>) {
    const c = q.call, source = q.source, id = hash("charge", q.id);
    const owner = nodeId(source, { kind: "call", key: q.links[0].key });
    let privateRow: Row = {};
    for (const link of q.links) {
      const keys = primary(link.source, "call", link.key);
      if (keys.length && !privateRow.id) privateRow = db.prepare("SELECT * FROM calls WHERE id=? AND source_generation=?").get(...keys) as Row ?? {};
      write(owner, "links", { call_id: id, source: link.source, key: link.key, local_id: keys[0], source_generation: link.sourceGeneration,
        session_id: ref(link.source, link.session), run_id: ref(link.source, link.run), parent_run_id: ref(link.source, link.parentRun), copied: +link.copied });
    }
    const own: Row = source === local.source ? privateRow : {};
    write(owner, "calls", { id, source, ts: c.ts, source_file: own.source_file ?? c.file, entry_id: own.entry_id ?? c.entry,
      source_generation: c.sourceGeneration, project: privateRow.project, repo: privateRow.repo, session_id: ref(source, c.session),
      run_id: ref(source, c.run), parent_run_id: ref(source, c.parentRun), actor: c.actor, role: own.role ?? c.role,
      agent: own.agent, run_name: own.run_name, phase: own.phase, aux_purpose: own.aux_purpose, api: own.api,
      provider: own.provider ?? c.provider, model: own.model ?? c.model, raw_model: own.raw_model ?? c.rawModel,
      raw_provider: own.raw_provider ?? c.rawProvider, requested_model: own.requested_model, thinking: own.thinking ?? c.thinking,
      source_kind: c.sourceKind, input: c.input, output: c.output, cache_read: c.cacheRead, cache_write: c.cacheWrite,
      cache_write_1h: c.cacheWrite1h, reasoning: c.reasoning, total_tokens: c.totalTokens, ...price(c, privateRow),
      pi_cost: privateRow.pi_cost, latency_ms: c.latencyMs, aggregate: +c.aggregate, counted: 1, response_id: own.response_id ?? c.response,
      copied: +c.copied, fingerprint: own.fingerprint ?? c.fingerprint, is_report: +c.report, selection_shadowed: 0,
      selection_undercount: +q.undercount, possible_overlap: +q.possibleOverlap, possible_undercount: +q.undercount,
      thinking_level: c.thinkingLevel, provider_thinking_level: c.providerThinkingLevel, tool_call_id: own.tool_call_id,
      tool_duration_ms: c.toolDurationMs, execution_machine: own.execution_machine ?? c.executionMachine,
      managed_entry_key: own.managed_entry_key ?? c.managed });

    const evidence = q.evidence.flatMap(e => e.attribution.kind === "inferred" && e.attribution.account === q.account
      ? [{ source: e.source, occurrence: e.occurrence, clock: e.clock,
        left: ref(e.source, e.attribution.support[0])!, right: ref(e.source, e.attribution.support[1])! }] : []);
    const dates = new Set(evidence.flatMap(e => [resets.get(e.left), resets.get(e.right)]));
    const reset = dates.size === 1 ? [...dates][0] : null, support = reset ? evidence[0] : undefined;
    write(owner, "account_history", { call_id: id, at: c.ts, kind: q.provenance, account: q.account, reason: q.reason,
      account_id: accountId(q.account), source: support?.source, occurrence: support?.occurrence,
      left_id: support?.left, right_id: support?.right, reset_date: reset,
      // Only the selected witness can bound this charge. Keep the scalar on
      // the private revisioned row, not the public view or the wire.
      uncertainty_ms: evidence.length === 1 && support?.source === source && support.clock?.at === c.ts
        ? support.clock.uncertaintyMs : null });
    return owner;
  }
  return {
    retire: (node: string) => retire.run(born, node), metadata,
    account(login) {
      const id = accountId(login), owner = `account:${id}`;
      const present = db.prepare(`SELECT 1 FROM usage_projection_fact WHERE kind IN ('attempt','reading')
        AND json_extract(fact,'$.login')=? LIMIT 1`).get(login);
      if (!present) retire.run(born, owner);
      else if (!db.prepare("SELECT 1 FROM usage_projection_output WHERE owner=? AND dead IS NULL").get(owner))
        write(owner, "accounts", { account: login, id });
    },
    selection(selected: AccountSelection, inputs: Map<string, UsageChange[]>) {
      const resets = new Map<string, string | null>(), reports = new Map<string, string>();
      for (const [source, changes] of inputs) for (const c of changes) if (c.kind === "attempt" && c.fact) {
        resets.set(ref(source, c.fact.attemptId)!, c.fact.resetDate?.slice(0, 10) ?? null);
      }
      for (const q of selected.charges) {
        const owner = charge(q, resets);
        if (q.call.report && q.call.run) reports.set(q.call.run, owner);
      }
      for (const e of selected.covered) write(reports.get(e.reportRun)!, "coverage", { report_run_id: e.reportRun, included_run_id: e.includedRun });
    },
  };
}
