import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { Db } from "@spider/db-core";
import { createCursors, type Cursors, type Position } from "../cursor";
import { fitReply, pageLimit, type PageRow, type ToolReply } from "../pages";
import { assertOwner } from "../store";
import { required } from "../transitions";
import type { Owner, Work } from "../types";
import type { RequestId } from "./requests";
import { countReportScope, pauseIsDue, reportScope } from "./scope";

export interface PreviousReport {
  readonly version: number;
  readonly coveredRevision: number;
}

/** Synchronous host and storage lookups. Never take these values from a tool call. */
export interface SnapshotPorts {
  isCurrentRun(owner: Owner, request: RequestId, runId: string): boolean;
  /** Cancellation may outlive the run, but never its parent activation. */
  isCurrentActivation?(owner: Owner): boolean;
  unresolved(db: Db, owner: Owner): number;
  previous(db: Db, owner: Owner): PreviousReport | null;
  /** One immutable public row at a zero-based index and Unicode scalar offset, or null at end. */
  previousRow(db: Db, owner: Owner, version: number, index: number, offset: number):
    { text: string; moreText: boolean } | null;
  nextPreviousPosition?(db: Db, owner: Owner, version: number,
    scope: { lease: string; since: number; now: number }, index: number): number | null;
}

/** Host-only handle. The reporter receives replies, never this object or the ports. */
export interface Snapshot {
  readonly leaseId: string;
  readonly request: RequestId;
  readonly runId: string;
  readonly revision: number;
  readonly previous: PreviousReport | null;
  readonly unresolvedReviewCount: number;
  readonly referenceCount: number;
  readonly requiredWorkCount: number;
  readonly proseWorkCount: number;
  readonly scopeTime: number;
}

interface Binding {
  db: Db;
  owner: Owner;
  ports: SnapshotPorts;
  cursors: Cursors;
  proseCursors: Cursors;
}

const bindings = new WeakMap<Snapshot, Binding>();
const bind = createCursors();

function binding(snapshot: Snapshot): Binding {
  const value = bindings.get(snapshot);
  if (!value) throw new Error("Unknown report snapshot");
  return value;
}

function checkRun(db: Db, owner: Owner, request: RequestId, runId: string, ports: SnapshotPorts): void {
  assertOwner(db, owner);
  if (ports.isCurrentRun(owner, request, runId) !== true) throw new Error("Inactive report run");
}

export function leaseSnapshot(db: Db, owner: Owner, request: RequestId, runId: string, ports: SnapshotPorts): Snapshot {
  const who = Object.freeze<Owner>({ project: owner.project, sessionId: owner.sessionId });
  return db.transaction(() => {
    checkRun(db, who, request, required(runId, "report run"), ports);
    const leaseId = randomUUID();
    const pending = db.prepare(`UPDATE ledger_pending SET lease_id=? WHERE project=? AND session_id=? AND group_id=?
      AND requested_revision=(SELECT revision FROM ledger_owners WHERE project=? AND session_id=?)
      RETURNING requested_revision AS revision`)
      .get(leaseId, who.project, who.sessionId, request, who.project, who.sessionId) as { revision: number } | undefined;
    if (!pending) throw new Error("Report request is no longer current");
    const { revision } = pending;
    const last = ports.previous(db, who);
    const previous = last && Object.freeze({ ...last });
    const unresolvedReviewCount = ports.unresolved(db, who);
    if (!Number.isSafeInteger(unresolvedReviewCount) || unresolvedReviewCount < 0) throw new Error("Invalid review count");
    db.prepare(`INSERT INTO ledger_snapshot_leases(lease_id, group_id, run_id, home, covered_revision,
        previous_version, previous_revision, unresolved) VALUES (?,?,?,?,?,?,?,?)`)
      .run(leaseId, request, runId, "null", revision, previous?.version ?? null,
        previous?.coveredRevision ?? null, unresolvedReviewCount);
    // Capture the complete owner manifest. Publication policy decides which IDs
    // need individual sections, including pauses and intervening state changes.
    db.prepare(`INSERT INTO ledger_snapshot_sources(lease_id, work_id, source_revision)
      SELECT ?, id, revision FROM ledger_work WHERE project=? AND session_id=?`).run(leaseId, who.project, who.sessionId);
    // Updates and deletes expire the lease via triggers. Pin the total as well so
    // an unversioned insert cannot silently expand an "all" selection.
    const referenceCount = db.prepare(`SELECT count(*) FROM ledger_snapshot_sources s
      JOIN ledger_references r ON r.work_id=s.work_id WHERE s.lease_id=?`).pluck().get(leaseId) as number;
    const scopeTime = Date.now();
    const { requiredWorkCount, proseWorkCount } = countReportScope(db, { lease: leaseId, since: previous?.coveredRevision ?? 0, now: scopeTime });
    const snapshot = Object.freeze({ leaseId, request, runId, revision, previous, unresolvedReviewCount, referenceCount, requiredWorkCount, proseWorkCount, scopeTime });
    const cursorScope = { reader: runId, project: who.project, authority: JSON.stringify(who.sessionId), revision };
    const cursors = bind({ ...cursorScope, filters: JSON.stringify(["snapshot", request, leaseId]) });
    const proseCursors = bind({ ...cursorScope, filters: JSON.stringify(["snapshot-prose", request, leaseId]) });
    bindings.set(snapshot, { db, owner: who, ports, cursors, proseCursors });
    return snapshot;
  }, "immediate")();
}

/** Call inside the publication transaction, before consuming any staged parts. */
export function assertSnapshotCurrent(db: Db, target: Owner, snapshot: Snapshot): void {
  const { owner, ports, db: store } = binding(snapshot);
  if (db !== store || !db.raw.inTransaction) throw new Error("Expected the snapshot store transaction");
  if (target.project !== owner.project || target.sessionId !== owner.sessionId) throw new Error("Wrong report owner");
  if (target !== owner) assertOwner(db, target);
  const { request, leaseId, runId, revision, previous, unresolvedReviewCount } = snapshot;
  checkRun(db, owner, request, runId, ports);
  const current = db.prepare(`SELECT 1 FROM ledger_pending p JOIN ledger_owners o USING(project, session_id)
    JOIN ledger_snapshot_leases l USING(group_id, lease_id)
    WHERE p.project=? AND p.session_id=? AND p.group_id=? AND p.lease_id=? AND l.run_id=?
      AND o.revision=? AND p.requested_revision=o.revision AND l.covered_revision=o.revision`)
    .get(owner.project, owner.sessionId, request, leaseId, runId, revision);
  const latest = ports.previous(db, owner);
  if (!current || latest?.version !== previous?.version || latest?.coveredRevision !== previous?.coveredRevision ||
      ports.unresolved(db, owner) !== unresolvedReviewCount) throw new Error("Expired report snapshot");
}

/** An old cancellation must not clear a replacement run's lease. */
export function cancelSnapshot(snapshot: Snapshot): void {
  const { db, owner, ports } = binding(snapshot);
  db.transaction(() => {
    if (!(ports.isCurrentActivation?.(owner) ?? ports.isCurrentRun(owner, snapshot.request, snapshot.runId))) return;
    assertOwner(db, owner);
    db.prepare(`UPDATE ledger_pending SET lease_id=NULL WHERE project=? AND session_id=? AND group_id=? AND lease_id=?`)
      .run(owner.project, owner.sessionId, snapshot.request, snapshot.leaseId);
  }, "immediate")();
}

// Explicit public projections only: no command JSON, launch data or archive rows.
const projections = [
  ["work", "ledger_work", "t.id", `json_object('kind','work','goal',goal,'doneWhen',done_when,'state',state,'next',next,
    'revision',revision,'checkpoint',checkpoint,'reason',reason,'waitingFor',waiting_for,'resumeWhen',resume_when,
    'outcome',outcome,'warning',warning,
    'recentWorker',json((SELECT json_object('stepId',e.step_id,'result',e.result,'late',e.late,'revision',e.revision)
      FROM ledger_events e WHERE e.work_id=t.id AND e.owner_revision>@since AND e.phase IN ('result','blocker')
      ORDER BY e.owner_revision DESC LIMIT 1)))`],
  ["event", "ledger_events", "t.work_id", `json_object('kind','event','workId',t.work_id,'revision',revision,'ownerRevision',owner_revision,
    'phase',phase,'stepId',step_id,'late',late,'time',time,'decision',decision,'reason',reason,'result',result,'stepFacts',step_facts)`],
  ["step", "ledger_steps", "t.work_id", `json_object('kind','step','workId',t.work_id,'position',position,'requiredResult',required_result,
    'disposition',disposition,'reason',reason,'result',result)`],
  ["reference", "ledger_references", "t.work_id", `json_object('workId',t.work_id,'eventId',event_id,'role',role,'kind',kind,
    'label',label,'destination',destination,'state',state,'dependencyOwner',dependency_owner,'requiredOutcome',required_outcome)`],
] as const;

function pageRows(snapshot: Snapshot, position?: Position, proseOnly = false): PageRow[] {
  const { db, owner, ports } = binding(snapshot);
  const since = snapshot.previous?.coveredRevision ?? 0;
  const rows: PageRow[] = [];
  const limit = pageLimit() + 1;
  if (!position) {
    const info = {
      revision: snapshot.revision, unresolvedReviewCount: snapshot.unresolvedReviewCount,
      requiredWorkCount: snapshot.requiredWorkCount,
      previousVersion: snapshot.previous?.version ?? null, previousRevision: snapshot.previous?.coveredRevision ?? null,
    };
    rows.push({ id: "report", sortKey: "report", text: JSON.stringify(info), info });
  }
  let resume = position && position.sortKey !== "report" ? position : undefined;
  for (const [kind, table, workId, text] of projections) {
    if (resume && resume.sortKey !== kind) continue;
    const offset = resume?.offset ?? 0;
    // 8193 scalars can never fit in an 8 KiB reply. fitReply will seal the
    // exact partial offset, even when SQLite returned only a prefix.
    const facts = db.prepare(`${reportScope}
      SELECT t.id, s.work_id, s.source_revision, s.work_state, s.changed_at,
        substr(${text}, CASE WHEN t.id=@id THEN @start ELSE 1 END, 8193) AS text
      FROM report_scope s JOIN ${table} t ON ${workId}=s.work_id
      WHERE s.inclusion='section' ${proseOnly ? "AND NOT s.fold_pause" : ""} AND t.id ${offset ? ">=" : ">"} @id ${kind === "event" ? "AND t.owner_revision>@since" : ""}
      ORDER BY t.id LIMIT @limit`)
      .all({ lease: snapshot.leaseId, since, now: snapshot.scopeTime, id: resume?.id ?? "", start: offset + 1, limit: limit - rows.length }) as
      { id: string; work_id: string; source_revision: number; work_state: Work["state"]; changed_at: number; text: string }[];
    for (const fact of facts) {
      const info = { kind, workId: fact.work_id, sourceRevision: fact.source_revision };
      rows.push({ id: fact.id, sortKey: kind, text: fact.text, offset: fact.id === resume?.id ? offset : 0,
        info: kind === "work" ? { ...info, complete: false, state: fact.work_state,
          changed: fact.changed_at > since } : info });
    }
    if (rows.length === limit) return rows;
    resume = undefined;
  }
  if (snapshot.previous) {
    let index = resume ? Number(resume.id.slice("previous:".length)) + (resume.offset ? 0 : 1) : 0;
    let offset = resume?.offset ?? 0;
    while (rows.length < limit) {
      if (proseOnly && ports.nextPreviousPosition && !offset) {
        const next = ports.nextPreviousPosition(db, owner, snapshot.previous.version,
          { lease: snapshot.leaseId, since, now: snapshot.scopeTime }, index);
        if (next === null) break;
        index = next;
      }
      const row = ports.previousRow(db, owner, snapshot.previous.version, index, offset);
      if (!row) break;
      rows.push({ id: `previous:${index}`, sortKey: "previous", text: row.text, offset, moreText: row.moreText });
      if (row.moreText) break;
      index++;
      offset = 0;
    }
  }
  return rows;
}

export function readSnapshotPage(snapshot: Snapshot, cursor?: string, proseOnly = false): ToolReply {
  try {
    const { db, owner, cursors: fullCursors, proseCursors } = binding(snapshot);
    const cursors = proseOnly ? proseCursors : fullCursors;
    return db.transaction(() => {
      assertSnapshotCurrent(db, owner, snapshot);
      const position = cursor === undefined ? undefined : cursors.open(cursor);
      if (position && "error" in position) return fitReply(position);
      const rows = pageRows(snapshot, position, proseOnly);
      const reply = fitReply({ cursors, rows });
      // A work ID alone is not a disclosure of its facts. The final fragment
      // matches the whole remaining projection. true costs one byte less than false.
      for (const [i, row] of reply.details.rows.entries()) {
        if (row.info?.kind === "work" && row.text === rows[i].text) row.info = { ...row.info, complete: true };
      }
      return reply;
    })();
  } catch {
    return fitReply({ error: "Report snapshot unavailable. Request a fresh snapshot." });
  }
}

export type DraftPart =
  | { kind: "overview"; text: string; unresolvedReviewCount: number }
  | { kind: "section"; id: string; sourceRevision: number; text: string; referenceIds: "all" | readonly string[] }
  | { kind: "paused"; id: string; sourceRevision: number };

export interface DraftReceipt {
  accepted: true;
  id: string;
}

// Normalize field order for retries and reject extra tool fields rather than
// persisting reporter claims about authoritative state.
function normalizePart(part: DraftPart): DraftPart {
  const keys = Object.keys(part);
  if (part.kind === "overview") {
    if (keys.length !== 3 || !Number.isSafeInteger(part.unresolvedReviewCount) || part.unresolvedReviewCount < 0) {
      throw new Error("Invalid draft overview");
    }
    return { kind: part.kind, text: required(part.text, "draft text"), unresolvedReviewCount: part.unresolvedReviewCount };
  }
  const id = required(part.id, "work ID");
  const { sourceRevision } = part;
  if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1) throw new Error("Invalid source revision");
  if (part.kind === "paused" && keys.length === 3) return { kind: part.kind, id, sourceRevision };
  if (part.kind !== "section" || keys.length !== 5 ||
      (part.referenceIds !== "all" && !Array.isArray(part.referenceIds))) {
    throw new Error("Invalid draft section");
  }
  return { kind: part.kind, id, sourceRevision, text: required(part.text, "draft text"),
    referenceIds: part.referenceIds === "all" ? "all" : part.referenceIds.map(ref => required(ref, "reference")) };
}

const digestStates = ["blocked", "ongoing", "next", "paused", "delivered"] as const;
type DigestState = typeof digestStates[number];
const partLimit = 8192;

/** Current work facts for the host reporter, bound to the leased manifest. */
export function readSnapshotWorks(snapshot: Snapshot): {
  id: string; sourceRevision: number; state: Work["state"]; goal: string; changed: boolean; folded: boolean;
  checkpoint: string | null; outcome: string | null; doneWhen: string; reason: string | null;
  waitingFor: string | null; next: string | null; resumeWhen: string | null; pauseDue: boolean;
  workerResultSinceCheckpoint: string | null;
}[] {
  const { db, owner } = binding(snapshot);
  return db.transaction(() => {
    assertSnapshotCurrent(db, owner, snapshot);
    const since = snapshot.previous?.coveredRevision ?? 0;
    const rows = db.prepare(`${reportScope} SELECT w.id, s.source_revision AS sourceRevision, w.state, w.goal,
      s.changed_at>@since AS changed, s.fold_pause AS folded, w.checkpoint, w.outcome, w.done_when AS doneWhen,
      w.reason, w.waiting_for AS waitingFor, w.next, w.resume_when AS resumeWhen, ${pauseIsDue("w")} AS pauseDue,
      (SELECT result FROM (SELECT e.step_id, e.phase, e.result, max(e.owner_revision) AS latest FROM ledger_events e
          WHERE e.work_id=w.id AND e.late=0 AND e.phase IN ('assign','result','blocker')
          AND e.owner_revision > coalesce((SELECT max(p.owner_revision) FROM ledger_events p
            WHERE p.work_id=w.id AND p.phase IN ('record','resume','reopen','deliver')), 0) GROUP BY e.step_id)
        WHERE phase='result' OR (phase='blocker' AND step_id IN (SELECT id FROM ledger_steps WHERE disposition='pending'))
        ORDER BY phase='blocker' DESC, latest DESC LIMIT 1) AS workerResultSinceCheckpoint
      FROM report_scope s JOIN ledger_work w ON w.id=s.work_id
      WHERE s.inclusion='section' ORDER BY w.id`).all({ lease: snapshot.leaseId, since, now: snapshot.scopeTime }) as {
        id: string; sourceRevision: number; state: Work["state"]; goal: string; changed: number; folded: number;
        checkpoint: string | null; outcome: string | null; doneWhen: string; reason: string | null;
        waitingFor: string | null; next: string | null; resumeWhen: string | null; pauseDue: number;
        workerResultSinceCheckpoint: string | null;
      }[];
    if (rows.length !== snapshot.requiredWorkCount) throw Error("Missing report work");
    return rows.map(row => ({ ...row, changed: Boolean(row.changed), folded: Boolean(row.folded), pauseDue: Boolean(row.pauseDue) }));
  })();
}

/** Stage unchanged, not-yet-due pauses without sending their facts to the writer. */
export function stageFoldedPauses(snapshot: Snapshot): void {
  const { db, owner } = binding(snapshot);
  db.transaction(() => {
    assertSnapshotCurrent(db, owner, snapshot);
    const rows = db.prepare(`${reportScope} SELECT work_id AS id, source_revision AS sourceRevision FROM report_scope
      WHERE inclusion='section' AND fold_pause`).all({ lease: snapshot.leaseId,
      since: snapshot.previous?.coveredRevision ?? 0, now: snapshot.scopeTime }) as { id: string; sourceRevision: number }[];
    for (const { id, sourceRevision } of rows) submitDraft(snapshot, { kind: "paused", id, sourceRevision });
  }, "immediate")();
}

/** The same factual text is used for bulk and individual digest sections. */
export function digestSectionText(checkpoint: string | null, excerpt: (text: string, width: number) => string): string {
  const cleaned = checkpoint === null ? "No checkpoint yet." : stripVTControlCharacters(excerpt(checkpoint, 200))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/gu, " ").trim() || "…";
  return cleaned.length <= 200 ? cleaned : cleaned.slice(0, 199).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

/** For backlogs larger than the model budget, use current facts rather than
 * paging through every historical event. Publication still binds the full
 * goals, next actions, blockers and evidence and checks every revision. */
export function stageLedgerDigest(snapshot: Snapshot, excerpt: (text: string, width: number) => string): void {
  const { db, owner } = binding(snapshot);
  db.transaction(() => {
    assertSnapshotCurrent(db, owner, snapshot);
    const since = snapshot.previous?.coveredRevision ?? 0;
    const rows = db.prepare(`${reportScope} SELECT w.id, s.source_revision, w.state, w.goal, COALESCE(w.checkpoint, w.outcome) AS checkpoint, s.fold_pause
      FROM report_scope s JOIN ledger_work w ON w.id=s.work_id
      WHERE s.inclusion='section' ORDER BY s.changed_at DESC, w.id`)
      .all({ lease: snapshot.leaseId, since, now: snapshot.scopeTime }) as {
        id: string; source_revision: number; state: DigestState; goal: string; checkpoint: string | null; fold_pause: number;
      }[];
    const summaries = new Map<DigestState, { count: number; goals: string[] }>();
    let total = 0;
    for (const { id, source_revision: sourceRevision, state, goal, checkpoint, fold_pause } of rows) {
      let summary = summaries.get(state);
      if (!summary) summaries.set(state, summary = { count: 0, goals: [] });
      summary.count++;
      total++;
      const unchanged = Boolean(fold_pause);
      if (!unchanged && summary.goals.length < 5) {
        const sample = excerpt(goal, 70);
        // 25 bounded excerpts plus the counts must fit in one overview part.
        summary.goals.push(sample && Buffer.byteLength(JSON.stringify(sample)) <= 300 ? sample : "…");
      }
      if (unchanged) {
        submitDraft(snapshot, { kind: "paused", id, sourceRevision });
      } else {
        submitDraft(snapshot, { kind: "section", id, sourceRevision, text: digestSectionText(checkpoint, excerpt), referenceIds: "all" });
      }
    }
    const totals: string[] = [], topics: string[] = [];
    for (const state of digestStates) {
      const summary = summaries.get(state);
      if (!summary) continue;
      const { count, goals } = summary;
      totals.push(`${count} ${state}`);
      if (!goals.length) continue;
      const remaining = count - goals.length;
      const list = goals.join("; ") + (remaining ? `; and ${remaining} more` : "");
      topics.push(`${state[0].toUpperCase()}${state.slice(1)}: ${list}${/[.!?…]$/u.test(list) ? "" : "."}`);
    }
    const counts = totals.length > 1 ? `${totals.slice(0, -1).join(", ")} and ${totals.at(-1)}` : totals[0];
    const headline = `${total} ${total === 1 ? "workstream" : "workstreams"}: ${counts}.`;
    submitDraft(snapshot, { kind: "overview", text: [headline, ...topics].join("\n"),
      unresolvedReviewCount: snapshot.unresolvedReviewCount });
  }, "immediate")();
}

/** Staging does not publish or decide coverage. Links and work facts remain authoritative in storage. */
export function submitDraft(snapshot: Snapshot, part: DraftPart): DraftReceipt {
  part = normalizePart(part);
  const { db, owner } = binding(snapshot);
  const json = JSON.stringify(part);
  if (Buffer.byteLength(json) > partLimit) throw new Error("Draft part exceeds 8 KiB");
  const id = part.kind === "overview" ? "overview" : part.id;
  return db.transaction((): DraftReceipt => {
    assertSnapshotCurrent(db, owner, snapshot);
    const { leaseId } = snapshot;
    if (part.kind !== "overview") {
      if (!db.prepare(`SELECT 1 FROM ledger_snapshot_sources s JOIN ledger_work w ON w.id=s.work_id
          WHERE s.lease_id=? AND s.work_id=? AND s.source_revision=? AND w.revision=s.source_revision`)
        .get(leaseId, id, part.sourceRevision)) throw new Error("Unknown draft source");
      if (part.kind === "section" && part.referenceIds !== "all") {
        const link = db.prepare("SELECT 1 FROM ledger_references WHERE work_id=? AND id=?");
        if (part.referenceIds.some(ref => !link.get(id, ref))) throw new Error("Unknown draft reference");
      }
    }
    const prior = db.prepare("SELECT part_json FROM ledger_draft_parts WHERE lease_id=? AND part_id=?")
      .get(leaseId, id) as { part_json: string } | undefined;
    if (prior && prior.part_json !== json) throw new Error("Conflicting draft part");
    if (!prior) db.prepare("INSERT INTO ledger_draft_parts(lease_id, part_id, part_json) VALUES (?,?,?)").run(leaseId, id, json);
    return { accepted: true, id };
  }, "immediate")();
}
