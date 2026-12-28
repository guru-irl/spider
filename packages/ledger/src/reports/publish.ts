import { randomUUID } from "node:crypto";
import type { Db } from "@spider/db-core";
import type { Owner, Work } from "../types";
import { validateCoverage, type CoverageSection, type CoverageWorkstream } from "./coverage";
import { previous } from "./history";
import { countReportScope, endedSentence, pauseIsDue, reportScope } from "./scope";
import { assertSnapshotCurrent, type DraftPart, type Snapshot } from "./snapshot";

/** Only the host can supply the original lease handle and a correction target. */
export interface Draft {
  snapshot: Snapshot;
  corrects?: string;
  silent?: boolean;
}

export interface Publication {
  publicationId: string;
  version: number;
  coveredRevision: number;
  publishedAt: string;
}

export function unresolved(db: Db, owner: Owner): number {
  return db.prepare(`SELECT count(*) FROM ledger_current_reviews
    WHERE project=? AND session_id=? AND disposition='pending-review'`).pluck().get(owner.project, owner.sessionId) as number;
}

interface Source {
  id: string;
  revision: number;
  ownerRevision: number;
  state: Work["state"];
  next: string | null;
  reason: string | null;
  resumeWhen: string | null;
  inclusion: string | null;
  sourceRevision: number | null;
  draft: string | null;
  overdue: number;
}

// The draft pass keeps only section metadata. The second pass streams the
// complete owner, including work missing from both the manifest and the draft.
function* coverageRows(db: Db, owner: Owner, snapshot: Snapshot, staged: boolean):
    Generator<{ fact: CoverageWorkstream; draft: string | null; included: boolean }> {
  const since = snapshot.previous?.coveredRevision ?? 0;
  const work = db.prepare(`${reportScope}
    SELECT w.id, w.revision, w.owner_revision AS ownerRevision, w.state, w.next, w.reason,
      w.resume_when AS resumeWhen, s.source_revision AS sourceRevision, s.inclusion,
      ${pauseIsDue("w")} AS overdue, ${staged ? "d.part_json" : "NULL"} AS draft
    FROM ledger_work w LEFT JOIN report_scope s ON s.work_id=w.id
    ${staged ? "JOIN ledger_draft_parts d ON d.lease_id=@lease AND d.part_id=w.id" : ""}
    WHERE w.project=@project AND w.session_id=@session`);
  const refs = db.prepare(`SELECT r.id, r.kind, e.revision FROM ledger_references r
    JOIN ledger_events e ON e.work_id=r.work_id AND e.id=r.event_id WHERE r.work_id=? ORDER BY r.id`);
  const scope = { since, now: Date.now(), lease: snapshot.leaseId, project: owner.project, session: owner.sessionId };
  for (const w of work.iterate(scope) as Iterable<Source>) {
    if (w.sourceRevision !== w.revision || w.ownerRevision > snapshot.revision) throw new Error("Stale report source");
    const links = Array.from(refs.iterate(w.id) as Iterable<{ id: string; kind: string; revision: number }>);
    const fact: CoverageWorkstream = {
      id: w.id, revision: w.revision, state: w.state, changedSinceReport: w.ownerRevision > since || Boolean(w.overdue),
      nextAction: w.next, blocker: w.state === "blocked" ? w.reason : null,
      pause: w.state === "paused" ? { reason: w.reason ?? "", resumeCondition: w.resumeWhen ?? "" } : undefined,
      decisionIds: links.filter(link => link.kind === "decision").map(link => link.id), references: links,
    };
    yield { fact, draft: w.draft, included: w.inclusion === "section" };
  }
}

function validate(db: Db, owner: Owner, snapshot: Snapshot) {
  const { revision, leaseId } = snapshot;
  const last = previous(db, owner);
  const count = unresolved(db, owner);
  if (last?.version !== snapshot.previous?.version || last?.coveredRevision !== snapshot.previous?.coveredRevision ||
      count !== snapshot.unresolvedReviewCount) throw new Error("Stale report facts");
  const overview = db.prepare(`SELECT part_json FROM ledger_draft_parts WHERE lease_id=? AND part_id='overview'`)
    .get(leaseId) as { part_json: string } | undefined;
  if (!overview) throw new Error("Missing report overview");
  const header: DraftPart = JSON.parse(overview.part_json);
  if (header.kind !== "overview") throw new Error("Invalid report overview");
  const sections: CoverageSection[] = [];
  const paused: string[] = [];
  for (const { fact, draft } of coverageRows(db, owner, snapshot, true)) {
    if (!draft) throw new Error("Missing report part");
    const part: DraftPart = JSON.parse(draft);
    if (part.kind === "overview" || part.id !== fact.id || part.sourceRevision !== fact.revision) {
      throw new Error("Invalid report source");
    }
    if (part.kind === "paused") paused.push(fact.id);
    else if (part.referenceIds === "all") {
      // Expand only this leased work revision. The second pass still checks every link.
      sections.push({ ...fact, sourceRevision: part.sourceRevision });
    } else {
      const byId = new Map(fact.references.map(link => [link.id, link.revision]));
      sections.push({ ...fact, sourceRevision: part.sourceRevision,
        references: part.referenceIds.map(id => ({ id, revision: byId.get(id) ?? -1 })) });
    }
  }
  let sources = 0;
  let referenceCount = 0;
  function* facts(): Generator<CoverageWorkstream> {
    for (const { fact, included } of coverageRows(db, owner, snapshot, false)) {
      sources++;
      referenceCount += fact.references.length;
      if (included) yield fact;
    }
  }
  const result = validateCoverage({ revision, unresolvedReviewCount: count, workstreams: facts() }, {
    coveredRevision: snapshot.revision, sections, pausedSummary: { ids: paused, count: paused.length },
    unresolvedReviewCount: header.unresolvedReviewCount,
  });
  if (referenceCount !== snapshot.referenceCount) throw new Error("Stale report references");
  const sizes = db.prepare(`SELECT (SELECT count(*) FROM ledger_snapshot_sources WHERE lease_id=?) AS sources,
    (SELECT count(*) FROM ledger_draft_parts WHERE lease_id=?) AS parts`).get(leaseId, leaseId) as
    { sources: number; parts: number };
  if (sizes.sources !== sources || sizes.parts !== sections.length + paused.length + 1) throw new Error("Unknown report source");
  if (!result.ok) throw new Error(`Invalid report coverage: ${result.issues[0].code}`);
  const scope = countReportScope(db, { lease: leaseId, since: last?.coveredRevision ?? 0, now: snapshot.scopeTime });
  if (scope.requiredWorkCount !== snapshot.requiredWorkCount) throw new Error("Stale report scope");
  const ended = endedSentence(scope);
  const late = scope.lateWorkers ? `${scope.lateWorkers} late worker ${scope.lateWorkers === 1 ? "update" : "updates"} arrived for previously finished work.` : "";
  return { headline: [header.text, ended, late].filter(Boolean).join("\n"),
    pausedCount: scope.pausedCount, count, version: (last?.version ?? 0) + 1 };
}

/** No live joins on historical reads. Copy only public fields, including each link's originating revision. */
function copySections(db: Db, publicationId: string, leaseId: string): void {
  db.prepare(`INSERT INTO ledger_report_sections(publication_id,position,section_id,payload)
    SELECT publication_id,0,'overview',json_object('kind','overview','text',headline,'version',version,
      'publishedAt',published_at,'coveredRevision',covered_revision,'unresolvedReviewCount',unresolved,
      'pausedCount',paused_count,'corrects',corrects) FROM ledger_publications WHERE publication_id=?`).run(publicationId);
  db.prepare(`INSERT INTO ledger_report_sections(publication_id,position,section_id,payload)
    SELECT ?,row_number() OVER (ORDER BY w.state<>'blocked',w.display_number),w.id,
      json_object('kind',d.part_json->>'kind','id',w.id,'sourceRevision',w.revision,'text',d.part_json->>'text',
        'goal',w.goal,'state',w.state,'nextAction',w.next,'blocker',CASE WHEN w.state='blocked' THEN w.reason END,
        'reason',w.reason,'waitingFor',w.waiting_for,'resumeWhen',w.resume_when,'outcome',w.outcome,
        'decisionIds',(SELECT json_group_array(id ORDER BY id) FROM ledger_references WHERE work_id=w.id AND kind='decision'),
        'references',(SELECT json_group_array(json_object('id',r.id,'eventId',r.event_id,'revision',e.revision,
          'kind',r.kind,'role',r.role,'state',r.state,'label',r.label,'destination',r.destination,
          'dependencyOwner',r.dependency_owner,'requiredOutcome',r.required_outcome) ORDER BY r.id)
          FROM ledger_references r JOIN ledger_events e ON e.work_id=r.work_id AND e.id=r.event_id WHERE r.work_id=w.id))
    FROM ledger_draft_parts d JOIN ledger_work w ON w.id=d.part_id WHERE d.lease_id=? AND d.part_id<>'overview'`)
    .run(publicationId, leaseId);
}

/** Both direct and delegated drafts use a host-issued snapshot. No callbacks until commit. */
export function publishReport(db: Db, owner: Owner, { snapshot, corrects, silent }: Draft): Publication {
  return db.transaction(() => {
    assertSnapshotCurrent(db, owner, snapshot);
    const { project, sessionId } = owner;
    const { request, leaseId, revision } = snapshot;
    const { version, headline, count, pausedCount } = validate(db, owner, snapshot);
    if (corrects !== undefined && !db.prepare(`SELECT 1 FROM ledger_publications
      WHERE project=? AND session_id=? AND publication_id=?`).get(project, sessionId, corrects)) {
      throw new Error("Unknown correction target");
    }
    const publicationId = randomUUID();
    const publishedAt = new Date().toISOString();
    db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
        published_at,headline,unresolved,paused_count,corrects) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(publicationId, project, sessionId, version, request, revision, publishedAt, headline, count, pausedCount, corrects ?? null);
    copySections(db, publicationId, leaseId);
    const consumed = db.prepare(`DELETE FROM ledger_pending WHERE project=? AND session_id=? AND group_id=?
      AND lease_id=? AND requested_revision=? RETURNING urgent`).get(project, sessionId, request, leaseId, revision) as { urgent: number } | undefined;
    if (!consumed) throw new Error("Report request changed");
    // An imported blocker can make a quiet request urgent without telling its flow.
    db.prepare("INSERT INTO ledger_notice_intents(publication_id,acknowledged_at) VALUES (?,?)")
      .run(publicationId, silent && !consumed.urgent ? publishedAt : null);
    return { publicationId, version, coveredRevision: revision, publishedAt };
  }, "immediate")();
}

export function rebuildStatusIndex(db: Db): void {
  db.transaction(() => {
    db.exec(`DELETE FROM ledger_status_fts;
      INSERT INTO ledger_status_fts(rowid,project,session_id,report_id,section_id,headline,body,labels,destinations)
        SELECT * FROM ledger_status_projection ORDER BY section_row;`);
  }, "immediate")();
}
