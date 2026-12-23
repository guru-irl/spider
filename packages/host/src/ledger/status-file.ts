import type { StatusFile } from "../reports";
import type { LedgerGrant } from "./authority";

export function statusFile({ db, owner, assertCanWrite }: LedgerGrant, version: number): StatusFile {
  return db.transaction(() => {
    assertCanWrite();
    const { project, sessionId } = owner;
    const head = db.prepare(`SELECT publication_id AS publicationId, published_at AS publishedAt,
      headline, unresolved FROM ledger_publications WHERE project=? AND session_id=? AND version=?`)
      .get(project, sessionId, version) as { publicationId: string; publishedAt: string; headline: string; unresolved: number };
    const lines = [`Ledger status v${version} · ${head.publishedAt}`, "", head.headline];
    if (head.unresolved) lines.push(`Awaiting review: ${head.unresolved}`);
    const rows = db.prepare(`SELECT payload FROM ledger_report_sections WHERE publication_id=? AND position>0
      ORDER BY position`).pluck().iterate(head.publicationId) as Iterable<string>;
    for (const payload of rows) {
      const part = JSON.parse(payload);
      lines.push("", `${part.state}: ${part.goal}`);
      if (part.text) lines.push(part.text);
      if (part.reason) lines.push(`Reason: ${part.reason}`);
      if (part.waitingFor) lines.push(`Waiting for: ${part.waitingFor}`);
      if (part.resumeWhen) lines.push(`Resume when: ${part.resumeWhen}`);
      if (part.outcome) lines.push(`Outcome: ${part.outcome}`);
      if (part.nextAction) lines.push(`Next: ${part.nextAction}`);
      for (const ref of part.references) lines.push(`- ${ref.label}: ${ref.destination}`);
    }
    return { sessionId, version, publicationId: head.publicationId, publishedAt: head.publishedAt, text: lines.join("\n") + "\n" };
  })();
}
