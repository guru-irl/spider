import {
  fitReply,
  type Page,
  type ToolReply,
  previous,
  readReport,
  readReportHistory,
  type ReportSelector,
  type DraftPart,
} from "@spider/ledger";
import type { ActionCtx, SpiderArgs } from "../dispatch";
import { reportIsStale } from "./summary";
import type { LedgerGrant } from "./authority";
import type { ParentDraft, ReportFlow } from "./report-flow";

type StatusHandler = (args: SpiderArgs, ctx: Pick<ActionCtx, "sessionId" | "toolCallId">) => Reply;
type Reply = { text: string; details: ToolReply["details"] & { requested?: boolean }; isError?: boolean };

function failure(text: string): Reply {
  return { text, details: { rows: [] }, isError: true };
}

function render(page: Page): Reply {
  // Pi reads `text`, not details. Reserve room for dates and freshness on
  // all five rows and the final toToolResult envelope. Keep fragments intact.
  const { details, content, isError } = fitReply(page, 8192 - 1024);
  if (isError) return failure(content[0].text);
  const lines = details.rows.map(({ id, text, info }) =>
    `v${info?.version} published ${info?.publishedAt}, newer facts: ${info?.newerFacts ? "yes" : "no"}\n${id}: ${text}`);
  if (!lines.length) lines.push("No matching published report.");
  if (details.incomplete) lines.unshift("Incomplete results.");
  if (details.cursor) lines.push(`Cursor: ${details.cursor}`);
  return { text: lines.join("\n"), details };
}

function only(input: object, ...fields: string[]): boolean {
  return Object.keys(input).every(key => fields.includes(key));
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function selector({ version, reportId, sectionId }: SpiderArgs): ReportSelector | undefined {
  if (reportId === undefined && sectionId === undefined && (version === undefined || positive(version))) return version;
  if (version === undefined && nonempty(reportId) && (sectionId === undefined || nonempty(sectionId))) {
    return { reportId, sectionId };
  }
  throw Error("Invalid report selector");
}

// Require explicit IDs from the parent. Only the leased reporter can use
// the shorthand for selecting every reference. The publisher checks the set.
function part(input: unknown): DraftPart {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const { kind, text, unresolvedReviewCount, id, sourceRevision, referenceIds } = input as Record<string, unknown>;
    if (kind === "overview" && only(input, "kind", "text", "unresolvedReviewCount") && nonempty(text) &&
        typeof unresolvedReviewCount === "number" && Number.isSafeInteger(unresolvedReviewCount) && unresolvedReviewCount >= 0) {
      return { kind, text, unresolvedReviewCount };
    }
    if (nonempty(id) && positive(sourceRevision)) {
      if (kind === "paused" && only(input, "kind", "id", "sourceRevision")) return { kind, id, sourceRevision };
      if (kind === "section" && only(input, "kind", "id", "sourceRevision", "text", "referenceIds") &&
          nonempty(text) && Array.isArray(referenceIds) && referenceIds.every(nonempty)) {
        return { kind, id, sourceRevision, text, referenceIds: [...referenceIds] };
      }
    }
  }
  throw Error("Invalid report part");
}

function directDraft(args: SpiderArgs): ParentDraft {
  const { ownerRevision, parts, corrects } = args;
  if (!only(args, "action", "op", "ownerRevision", "parts", "corrects") || !positive(ownerRevision) ||
      !Array.isArray(parts) || (corrects !== undefined && !nonempty(corrects))) throw Error("Invalid draft");
  const ids = new Set<string>();
  const draft = parts.map(value => {
    const item = part(value);
    const id = item.kind === "overview" ? "overview" : item.id;
    if (ids.has(id) || Buffer.byteLength(JSON.stringify(item)) > 8192) throw Error("Invalid report part");
    ids.add(id);
    return item;
  });
  if (!draft.some(item => item.kind === "overview")) throw Error("Missing report overview");
  return { revision: ownerRevision, parts: draft, corrects };
}

/** Bind once per parent activation with its original flow. Resolve a fresh
 * reader on every call so an index change invalidates outstanding cursors. */
export function makeStatusAction(activation: LedgerGrant, current: () => LedgerGrant | undefined, flow: ReportFlow): StatusHandler {
  return (args, ctx) => {
    try {
      const grant = current();
      if (!grant || grant.db !== activation.db || grant.owner !== activation.owner || ctx.sessionId !== grant.owner.sessionId) {
        return failure("Status access unavailable.");
      }
      const { db, reader, owner } = grant;
      const { op, cursor } = args;
      if (args.action !== "status" || (cursor !== undefined && !nonempty(cursor))) return failure("Invalid status request.");
      if (op === "history" && only(args, "action", "op", "cursor")) return render(readReportHistory(db, reader, cursor));
      if (op === "view" && only(args, "action", "op", "cursor", "version", "reportId", "sectionId")) {
        return render(readReport(db, reader, selector(args), cursor));
      }
      if (!nonempty(ctx.toolCallId) || !(op === "set" || (op === "refresh" && only(args, "action", "op")))) {
        return failure("Invalid status operation or missing call identity.");
      }
      const direct = op === "set" ? directDraft(args) : undefined;
      const eventId = `status:${ctx.toolCallId}`;
      const requested = db.transaction(() => {
        activation.assertCanWrite();
        // Rewording an already covered revision is not a new milestone.
        if (direct && !direct.corrects && previous(db, owner)?.coveredRevision === direct.revision) return false;
        if (!direct && previous(db, owner) && !reportIsStale(db, owner)) return false;
        return flow.request({ kind: "status-request", eventId }, direct);
      })();
      return { text: requested ? "Report requested. Use status view to check the result." : "No new report requested.",
        details: { rows: [], requested } };
    } catch {
      return failure(args.op === "set" ? "Cannot request report. Check access, ownerRevision, overview and explicit evidence IDs in parts."
        : "Cannot access status. Check the request and current session.");
    }
  };
}
