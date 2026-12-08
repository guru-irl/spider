import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { StatusPullRequest, StatusSeenSnapshot, StatusView } from "@spider/ui";
import { pullRequestView } from "./pull-requests";
import { isDeepStrictEqual } from "node:util";
import { latestCustomEntry } from "../session-history.js";
import type { DecisionSession } from "./session";

const STATUS_SEEN_ENTRY = "spider.status-seen";

type SeenReport = StatusSeenSnapshot["reports"][number];
type SeenDecision = StatusSeenSnapshot["waiting"][number];
type StatusHistorySession = { sessionId: string; ctx: { sessionManager: Pick<DecisionSession["ctx"]["sessionManager"], "getEntries"> } };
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
function previousView(session: StatusHistorySession): StatusSeenSnapshot | undefined {
  const manager = session.ctx.sessionManager;
  const read = latestCustomEntry(manager, STATUS_SEEN_ENTRY, () => manager.getEntries(), row => object(row.data)?.sessionId === session.sessionId);
  if (read.kind === "unknown") throw new Error("Session history is unavailable");
  const entry = read.value;
  if (!entry) return;
  const snapshot = object(object(entry.data)?.snapshot);
  if (snapshot && Array.isArray(snapshot.reports) && snapshot.reports.every(isSeenReport) &&
    Array.isArray(snapshot.waiting) && snapshot.waiting.every(isSeenDecision)) {
    return { reports: snapshot.reports, waiting: snapshot.waiting };
  }
  return;
}

export function sessionStatusView(session: DecisionSession): StatusView | undefined {
  const status = session.store.viewStatus();
  if (!status) return;
  const name = session.ctx.sessionManager.getSessionName();
  const display = name ? stripTerminalSequences(name).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu, " ")
    .replace(/\p{Cf}/gu, char => {
      const point = char.codePointAt(0)!;
      return point <= 0xffff ? `\\u${point.toString(16).padStart(4, "0")}` : `\\u{${point.toString(16)}}`;
    }).trim() : "";
  return { sessionId: session.sessionId, sessionName: display || "Untitled session", createdAt: status.createdAt, report: status.report };
}

export function sessionStatusPullRequests(session: DecisionSession): StatusPullRequest[] {
  return session.store.listPullRequests().map(pullRequestView);
}

export function recordStatusView(
  pi: Pick<ExtensionAPI, "appendEntry">, session: StatusHistorySession, status: StatusView | undefined, waiting: StatusSeenSnapshot["waiting"],
): StatusSeenSnapshot | undefined {
  const previous = previousView(session);
  const snapshot: StatusSeenSnapshot = { reports: status ? [{ sessionId: status.sessionId, report: status.report }] : [], waiting };
  if (!isDeepStrictEqual(previous, snapshot)) pi.appendEntry?.(STATUS_SEEN_ENTRY, { sessionId: session.sessionId, snapshot });
  return previous;
}
