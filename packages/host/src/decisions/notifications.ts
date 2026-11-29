import { openDb } from "@spider/db-core";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { cleanNotificationText } from "../notifications/action.js";
import { storeNotification } from "../notifications/store.js";
import { openSessionHistoryDb } from "../session-run-db";
import type { DecisionChange } from "./actions";
import type { DecisionStore } from "./store";

function noticeLine(value: string, limit: number): string {
  const text = cleanNotificationText(value).replace(/[\n\t]/g, " ");
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit - 1).join("")}…`;
}

export function decisionNoticeTitle(name: string, count: number): string {
  return `${noticeLine(name, 140) || "Spider"} is waiting on ${count} ${count === 1 ? "decision" : "decisions"}`;
}

/** A successful tool write produces one occurrence in the existing Herdr feed. */
export function publishDecisionNotification(change: DecisionChange, store: DecisionStore,
  caller: { cwd: string; sessionId: string; toolCallId: string; sessionName?: string }): boolean {
  if (change.kind !== "posted" && change.kind !== "status") return false;
  const { cwd, toolCallId, sessionName, sessionId } = caller;
  const name = sessionName || sessionId;
  const input = change.kind === "posted" ? {
    source: "decision" as const, urgency: "attention" as const, message: "",
    title: decisionNoticeTitle(name, store.list().filter(row => row.state === "open").length),
  } : {
    source: "status" as const, urgency: "low" as const,
    title: `${noticeLine(name, 140) || "Spider"} posted a status update`,
    message: noticeLine(change.status.report.headline, 500),
  };
  const history = openSessionHistoryDb(cwd, sessionId);
  const dbPath = history.dbPath;
  history.db.close();
  const db = openDb(dbPath, { fileMustExist: true });
  try { storeNotification(db, { sessionId: sessionId as SessionId, runId: null }, toolCallId, input, Date.now()); }
  finally { db.close(); }
  return true;
}
