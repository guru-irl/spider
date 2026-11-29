import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { StatusSeenSnapshot, StatusView } from "@spider/ui";
import { isDeepStrictEqual } from "node:util";
import type { DecisionSession } from "./session";

const STATUS_SEEN_ENTRY = "spider.status-seen";

type SeenReport = StatusSeenSnapshot["reports"][number];
type SeenDecision = StatusSeenSnapshot["waiting"][number];
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text => typeof text === "string");

function isSeenReport(value: unknown): value is SeenReport {
  const row = object(value);
  const report = object(row?.report);
  return typeof row?.sessionId === "string" && typeof report?.headline === "string" &&
    strings(report.done) && strings(report.now) && strings(report.next) && (report.risks === undefined || strings(report.risks));
}
function isSeenDecision(value: unknown): value is SeenDecision {
  const row = object(value);
  return typeof row?.id === "string" && /^D[1-9]\d*$/u.test(row.id) && typeof row.title === "string";
}
function previousView(session: DecisionSession): StatusSeenSnapshot | undefined {
  const entry = session.ctx.sessionManager.getEntries().findLast(row =>
    row.type === "custom" && row.customType === STATUS_SEEN_ENTRY && object(row.data)?.sessionId === session.sessionId);
  if (entry?.type !== "custom") return;
  const snapshot = object(object(entry.data)?.snapshot);
  if (snapshot && Array.isArray(snapshot.reports) && snapshot.reports.every(isSeenReport) &&
    Array.isArray(snapshot.waiting) && snapshot.waiting.every(isSeenDecision)) {
    return { reports: snapshot.reports, waiting: snapshot.waiting };
  }
  return;
}

export function projectStatusRows(session: DecisionSession): StatusView[] {
  return session.store.listProjectStatus().map(({ sessionId, sessionName, createdAt, report }) => {
    const name = sessionId === session.sessionId ? session.ctx.sessionManager.getSessionName() : sessionName;
    const display = name ? stripTerminalSequences(name).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu, " ").trim() : "";
    return { sessionId, sessionName: display || "Untitled session", createdAt, report };
  });
}

export function recordStatusView(
  pi: Pick<ExtensionAPI, "appendEntry">, session: DecisionSession, reports: readonly StatusView[], waiting: StatusSeenSnapshot["waiting"],
): StatusSeenSnapshot | undefined {
  const previous = previousView(session);
  const snapshot: StatusSeenSnapshot = { reports: reports.map(({ sessionId, report }) => ({ sessionId, report })), waiting };
  if (!isDeepStrictEqual(previous, snapshot)) pi.appendEntry?.(STATUS_SEEN_ENTRY, { sessionId: session.sessionId, snapshot });
  return previous;
}
