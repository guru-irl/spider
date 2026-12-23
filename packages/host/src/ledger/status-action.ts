import {
  fitReply,
  isRetryableLedgerError,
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
import { parsePreferencePatch, type ReportPreferenceStore } from "./report-preferences";
import type { ParentDraft, ReportFlow } from "./report-flow";
import { isLedgerAuthorityError, logLedgerError } from "./error-log";

class StatusInputError extends Error {}

const preferenceUnavailable = "Cannot read or save status preferences. Check session access and history, then refresh and retry.";
function preferenceSetupError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (typeof code === "string" && ["EACCES", "EPERM", "ENOENT", "ENOSPC", "EROFS"].includes(code)) return true;
  return error instanceof Error && ["Status preference storage unavailable.", "Cannot determine current status preferences.",
    "Cannot confirm status preferences.", "Session history unavailable"].includes(error.message);
}

type StatusHandler = (args: SpiderArgs, ctx: Pick<ActionCtx, "sessionId" | "toolCallId">) => Reply;
type Reply = { text: string; details: ToolReply["details"] & { requested?: boolean; currentVersion?: number }; isError?: boolean };

function failure(text: string): Reply {
  return { text, details: { rows: [] }, isError: true };
}

function render(page: Page): Reply {
  // Pi reads `text`, not details. Reserve room for dates and freshness on
  // all five rows, the optional omission warning and the tool envelope.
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
  throw new StatusInputError("Invalid report selector");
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
  throw new StatusInputError("Invalid report part");
}

function directDraft(args: SpiderArgs): ParentDraft {
  const { ownerRevision, parts, corrects } = args;
  if (!only(args, "action", "op", "ownerRevision", "parts", "corrects") || !positive(ownerRevision) ||
      !Array.isArray(parts) || (corrects !== undefined && !nonempty(corrects))) throw new StatusInputError("Invalid draft");
  const ids = new Set<string>();
  const draft = parts.map(value => {
    const item = part(value);
    const id = item.kind === "overview" ? "overview" : item.id;
    if (ids.has(id) || Buffer.byteLength(JSON.stringify(item)) > 8192) throw new StatusInputError("Invalid report part");
    ids.add(id);
    return item;
  });
  if (!draft.some(item => item.kind === "overview")) throw new StatusInputError("Missing report overview");
  return { revision: ownerRevision, parts: draft, corrects };
}

/** Validate a first publication before allocating its store. */
export function startsReport(args: SpiderArgs, toolCallId: string): boolean {
  if (!nonempty(toolCallId)) return false;
  if (args.op === "refresh") return only(args, "action", "op");
  if (args.op === "preferences") {
    const patch = parsePreferencePatch(args);
    return !!patch && (patch.instructions !== undefined || patch.table !== undefined);
  }
  if (args.op !== "set") return false;
  try { directDraft(args); return true; } catch { return false; }
}

export function emptyStatus(args: SpiderArgs, preferences?: ReportPreferenceStore): Reply {
  if (args.op === "preferences" && preferences && only(args, "action", "op")) {
    const known = preferences.readKnown();
    if (known) return { text: JSON.stringify(known), details: { rows: [] } };
  }
  if (args.cursor === undefined && ((args.op === "history" && only(args, "action", "op")) ||
      (args.op === "view" && only(args, "action", "op", "version", "reportId", "sectionId")))) {
    try {
      selector(args);
      return { text: "No matching published report.", details: { rows: [] } };
    } catch { /* Invalid selector. */ }
  }
  return failure("Cannot access status. Check the request and current session.");
}

/** Bind once per parent activation with its original flow. Resolve a fresh
 * reader on every call so an index change invalidates outstanding cursors. */
export function makeStatusAction(
  activation: LedgerGrant, current: () => LedgerGrant | undefined, flow: ReportFlow, preferences?: ReportPreferenceStore,
): StatusHandler {
  return (args, ctx) => {
    try {
      const grant = current();
      if (!grant || grant.db !== activation.db || grant.owner !== activation.owner || ctx.sessionId !== grant.owner.sessionId) {
        return failure("Status access unavailable.");
      }
      const { db, reader, owner } = grant;
      const { op, cursor } = args;
      if (args.action !== "status" || (cursor !== undefined && !nonempty(cursor))) return failure("Invalid status request.");
      if (op === "preferences") {
        if (!preferences) return failure(preferenceUnavailable);
        const patch = parsePreferencePatch(args);
        if (!patch) return failure("Invalid status preferences.");
        if (patch.instructions === undefined && patch.table === undefined) {
          const known = preferences.readKnown();
          if (!known) return failure(preferenceUnavailable);
          return { text: JSON.stringify(known), details: { rows: [] } };
        }
        if (!nonempty(ctx.toolCallId)) return failure("Missing call identity.");
        activation.assertCanWrite();
        preferences.update(patch);
        return { text: "Status preferences saved for this session.", details: { rows: [] } };
      }
      if (op === "history" && only(args, "action", "op", "cursor")) return render(readReportHistory(db, reader, cursor));
      if (op === "view" && only(args, "action", "op", "cursor", "version", "reportId", "sectionId")) {
        return render(readReport(db, reader, selector(args), cursor, preferences?.read().table));
      }
      if (!nonempty(ctx.toolCallId) || !(op === "set" || (op === "refresh" && only(args, "action", "op")))) {
        return failure("Invalid status operation or missing call identity.");
      }
      const direct = op === "set" ? directDraft(args) : undefined;
      const eventId = `status:${ctx.toolCallId}`;
      const checkCoverage = () => {
        activation.assertCanWrite();
        // Rewording an already covered revision is not a new milestone.
        const latest = previous(db, owner);
        if (direct && !direct.corrects && latest?.coveredRevision === direct.revision) return false;
        if (!direct && latest && !reportIsStale(db, owner)) return latest;
        return undefined;
      };
      let result = db.transaction(checkCoverage)();
      if (result === undefined) {
        db.openForWrite?.();
        result = db.transaction(() =>
          checkCoverage() ?? flow.request({ kind: "status-request", eventId }, direct), "immediate")();
      }
      const text = typeof result === "object" ? `Report v${result.version} is current. Use status view to read it.`
        : result ? "Report requested. Use status view to check the result." : "No new report requested.";
      return { text, details: { rows: [], requested: result === true,
        ...(typeof result === "object" ? { currentVersion: result.version } : {}) } };
    } catch (error) {
      if (error instanceof StatusInputError) return failure("Invalid status request. Check the selectors and required fields.");
      if (isRetryableLedgerError(error)) return failure("Status busy or changed. Refresh and retry.");
      if (args.op === "preferences" && preferenceSetupError(error)) return failure(preferenceUnavailable);
      if (isLedgerAuthorityError(error)) {
        return failure("Status access unavailable.");
      }
      return failure(`Status server error. ${logLedgerError("status", error)}`);
    }
  };
}
