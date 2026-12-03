import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { INJECTION_NOTE } from "@spider/memory";
import type { SpiderArgs } from "../dispatch";
import { processToolContent } from "../routing/safety";
import type { StatusPullRequest } from "@spider/ui";
import { PR_INPUT_HELP, parsePullRequest, pullRequestLabel, pullRequestView } from "./pull-requests";
import { DECISION_FIELD_NAMES, DecisionDatabaseError, DecisionInputError, decisionText, validateDecisionFields, type DecisionStore } from "./store";
import type { AnsweredDecision, Decision, DecisionAnswer, DecisionId, DecisionPatch, OpenDecision, StatusReport, StoredStatus, WithdrawnDecision } from "./types";

export type DecisionChange =
  | { kind: "posted" | "updated"; decision: OpenDecision }
  | { kind: "withdrawn"; decision: WithdrawnDecision }
  | { kind: "answered"; decision: AnsweredDecision }
  | { kind: "status"; status: StoredStatus }
  | { kind: "pull-requests" };
export type DecisionAccess = {
  store: DecisionStore;
  canPost: boolean;
  onChange(change: DecisionChange): void;
  pullRequests?: { origin?: string; edited(added: boolean): void; refresh(): void };
};
type ClosedDecisionSummary =
  | Pick<AnsweredDecision, "id" | "title" | "state" | "answer" | "note">
  | Pick<WithdrawnDecision, "id" | "title" | "state" | "withdrawReason">;
type DecisionList = { open: OpenDecision[]; closed: ClosedDecisionSummary[] };
type OpenReceipt = Pick<OpenDecision, "id" | "state" | "title" | "waiting" | "options" | "recommended">;
type DecisionReceipt = OpenReceipt | Pick<WithdrawnDecision, "id" | "state">;

function openReceipt({ id, state, title, waiting, options, recommended }: OpenDecision): OpenReceipt {
  return { id, state, title, waiting, options, ...(recommended ? { recommended } : {}) };
}
export type DecisionRefusal = { error: string; field?: string };
type PullRequestsDetails = { pullRequests: StatusPullRequest[] };
export type DecisionToolResult = DecisionRefusal | { text: string; details: DecisionReceipt | DecisionList | StoredStatus | PullRequestsDetails | null };

export const DECISION_NO_UI = "Nobody can answer a decision here. Ask in your final reply instead.";
export const DECISION_DB_UNAVAILABLE = "Session database unavailable. Run /doctor.";
export function isDecisionDatabaseError(error: unknown): boolean {
  return error instanceof DecisionDatabaseError || (error instanceof Error &&
    (error.name === "SqliteError" || /^SQLITE_BUSY after \d+ retries:/.test(error.message)));
}
const ASK_FIELDS = { post: DECISION_FIELD_NAMES, update: ["id", ...DECISION_FIELD_NAMES], withdraw: ["id", "reason"], list: [] } as const;
const STATUS_FIELDS = { set: ["headline", "done", "now", "next", "risks"], view: [], pr: ["add", "remove"] } as const;

export function presentDecisionArgs({ action, ...args }: SpiderArgs): SpiderArgs {
  const clearsRecommendation = action === "ask" && args.op === "update";
  return { action, ...Object.fromEntries(Object.entries(args).filter(([key, value]) =>
    value != null || (clearsRecommendation && key === "recommended" && value === null))) };
}

/** Scope is checked before any project or accounting database can be opened. */
export function checkDecisionScope(args: SpiderArgs): DecisionRefusal | undefined {
  const operations = args.action === "ask" ? ASK_FIELDS : STATUS_FIELDS;
  const op = args.op;
  if (typeof op !== "string" || !Object.hasOwn(operations, op)) {
    return { field: "op", error: `op: Choose ${Object.keys(operations).join(", ")}.` };
  }
  const allowed: readonly string[] = (operations as Record<string, readonly string[]>)[op];
  for (const [key, value] of Object.entries(args)) {
    if (value == null || key === "action" || key === "op" || allowed.includes(key)) continue;
    const field = /^[\w.-]+$/.test(key) ? key : "input";
    return { field, error: `${field}: Remove this field. This operation only uses the current session.` };
  }
}

function decisionId(id: unknown): DecisionId {
  if (typeof id !== "string" || !/^D[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id.slice(1)))) {
    throw new DecisionInputError("id", "Use a decision ID such as D1 from ask list.");
  }
  return id as DecisionId;
}

function statusBullets(value: unknown, field: string, requiredItem: boolean): string[] {
  if (!Array.isArray(value) || (requiredItem && value.length === 0)) {
    throw new DecisionInputError(field, requiredItem ? "Provide an array with at least one bullet." : "Provide an array of bullets, or [].");
  }
  return value.map((item, index) => decisionText(item, `${field}[${index}]`, { singleLine: true }));
}

const modelTitle = (title: string) => stripTerminalSequences(truncateToWidth(title, 120, "…"));
const viewTitle = ({ title, fallback, pending }: StatusPullRequest) => title === null
  ? `${fallback ?? ""} · title ${pending ? "pending" : "unavailable"}` : modelTitle(title);

/** PR authors write the titles, and spider's results skip the routing injection scan, so scan them here. */
function withTitleNote(text: string, titles: readonly (string | null)[]): string {
  const fetched = titles.filter((title): title is string => title !== null);
  const flagged = fetched.length > 0
    && processToolContent(fetched.join("\n"), { secretScrub: false, injectionScan: true }).flagged.length > 0;
  return flagged ? `${INJECTION_NOTE}\n\n${text}` : text;
}

function statusText(status: StoredStatus | null, pullRequests: readonly StatusPullRequest[]): string {
  const report = status?.report;
  const sections = [["Done", report?.done], ["Now", report?.now], ["Next", report?.next], ["Risks", report?.risks]] as const;
  return withTitleNote([report?.headline ?? "No status report yet.",
    ...(pullRequests.length ? ["Pull requests:", ...pullRequests.map(row => `- ${row.label} ${viewTitle(row)} ${row.url}`)] : []),
    ...sections.flatMap(([label, items]) => items?.length ? [`${label}:`, ...items.map(item => `- ${item}`)] : [])].join("\n"),
    pullRequests.map(row => row.title));
}

function editStatusPullRequests(args: SpiderArgs, { store, pullRequests }: DecisionAccess): DecisionToolResult {
  const refs = (field: "add" | "remove", values: unknown) => {
    if (values === undefined) return [];
    if (!Array.isArray(values)) throw new DecisionInputError(field, `Provide a list. ${PR_INPUT_HELP}`);
    return values.map((value, i) => {
      const ref = parsePullRequest(value, pullRequests?.origin);
      if (!ref) throw new DecisionInputError(`${field}[${i}]`, PR_INPUT_HELP);
      return ref;
    });
  };
  const add = refs("add", args.add), remove = refs("remove", args.remove);
  const editing = add.length > 0 || remove.length > 0;
  const rows = editing ? store.editPullRequests(add, remove) : store.listPullRequests();
  if (editing) pullRequests?.edited(add.length > 0);
  return { details: null, text: withTitleNote(rows.map(({ ref, title, state, lastAttempt }) => `${pullRequestLabel(ref)} ${title ? modelTitle(title) : `title ${lastAttempt === null ? "pending" : "unavailable"}`} (${state ?? "unknown"})`).join("\n") || "No pull requests.", rows.map(row => row.title)) };
}

function summaryOf(row: Exclude<Decision, OpenDecision>): ClosedDecisionSummary {
  const { id, title, state } = row;
  return state === "withdrawn" ? { id, title, state, withdrawReason: row.withdrawReason }
    : { id, title, state, answer: row.answer, ...(row.note === undefined ? {} : { note: row.note }) };
}

export function answerText(answer: DecisionAnswer): string {
  return answer.kind === "custom" ? answer.text : answer.labels.join(", ");
}

function listDecisions(store: DecisionStore): DecisionToolResult {
  const rows = store.list();
  const open = rows.filter(row => row.state === "open");
  const closed = rows.filter(row => row.state !== "open").reverse().map(summaryOf);
  return {
    details: { open, closed },
    text: [
      open.length ? `Open decisions (${open.length})` : "No open decisions.",
      ...open.map(row => [
        `${row.id}: ${row.title}`, `Why: ${row.why}`, `Question: ${row.question}`,
        ...row.options.map(option => `- ${option.label}: ${option.effect}${option.preview === undefined ? "" : `\n  Preview: ${option.preview}`}`),
        ...(row.recommended ? [`Recommended: ${row.recommended.label}. ${row.recommended.reason}`] : []),
        `Multi-select: ${row.multiSelect ? "yes" : "no"}. Waiting: ${row.waiting ? "yes" : "no"}.`,
      ].join("\n")),
      ...(closed.length ? ["Closed decisions", ...closed.map(row => `${row.id}: ${row.title} (${row.state})\n${row.state === "withdrawn"
        ? `Reason: ${row.withdrawReason}` : `Answer: ${answerText(row.answer)}${row.note === undefined ? "" : `\nNote: ${row.note}`}`}`)] : []),
    ].join("\n\n"),
  };
}

function decisionFieldsOf(args: SpiderArgs): Record<string, unknown> {
  const { title, why, question, options, recommended, multiSelect, waiting } = args;
  return Object.fromEntries(Object.entries({ title, why, question, options, recommended, multiSelect, waiting })
    .filter(([, value]) => value !== undefined));
}

export function executeDecisionAction(args: SpiderArgs, access: DecisionAccess): DecisionToolResult {
  args = presentDecisionArgs(args);
  const invalid = checkDecisionScope(args);
  if (invalid) return invalid;
  const { store, canPost, onChange } = access;
  try {
    if (args.action === "status") {
      if (args.op === "pr") return editStatusPullRequests(args, access);
      const pullRequests = store.listPullRequests().map(pullRequestView);
      if (args.op === "view") {
        const status = store.viewStatus();
        access.pullRequests?.refresh();
        const details = pullRequests.length ? { ...status, pullRequests } : status;
        return { details, text: statusText(status, pullRequests) };
      }
      const report: StatusReport = {
        headline: decisionText(args.headline, "headline", { singleLine: true }),
        done: statusBullets(args.done, "done", false), now: statusBullets(args.now, "now", true), next: statusBullets(args.next, "next", true),
        ...(args.risks === undefined ? {} : { risks: statusBullets(args.risks, "risks", false) }),
      };
      const status = store.setStatus(report);
      onChange({ kind: "status", status });
      return { text: `Saved status report ${status.version}.\n${statusText(status, [])}${pullRequests.length ? `\nPull requests: ${pullRequests.length} tracked.` : ""}`, details: pullRequests.length ? { ...status, pullRequests } : status };
    }
    switch (args.op) {
      case "list": return listDecisions(store);
      case "post": {
        if (!canPost) return { error: DECISION_NO_UI };
        const decision = store.post(validateDecisionFields(decisionFieldsOf(args)));
        onChange({ kind: "posted", decision });
        return { text: `Posted ${decision.id}: ${decision.title}`, details: openReceipt(decision) };
      }
      case "update": {
        // The store parses this patch against the current row in the same write transaction.
        const decision = store.update(decisionId(args.id), decisionFieldsOf(args) as DecisionPatch);
        onChange({ kind: "updated", decision });
        return { text: `Updated ${decision.id}: ${decision.title}`, details: openReceipt(decision) };
      }
      case "withdraw": {
        const decision = store.withdraw(decisionId(args.id), decisionText(args.reason, "reason"));
        onChange({ kind: "withdrawn", decision });
        return { text: `Withdrew ${decision.id}: ${decision.title}\nReason: ${decision.withdrawReason}`, details: { id: decision.id, state: decision.state } };
      }
      default: return { field: "op", error: "op: Choose post, update, withdraw, or list." };
    }
  } catch (error) {
    if (error instanceof DecisionInputError) return { error: error.message, field: error.field };
    if (isDecisionDatabaseError(error)) return { error: DECISION_DB_UNAVAILABLE };
    throw error;
  }
}
