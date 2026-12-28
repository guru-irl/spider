import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type OverlayHandle } from "@earendil-works/pi-tui";
import { coverTranscript, FULLSCREEN_READER_OVERLAY, type IconStyle, type StatusPullRequest } from "@spider/ui";
import { fitReply, pauseDueAt, type Owner, type Page, readReport, readReportHistory } from "@spider/ledger";
import { briefingOrder, renderLedgerStatus, type StatusHint, type StatusItem, type StatusPage } from "../../../ui/src/screens/ledger-status";
import { reportTableRow } from "../../../ui/src/screens/report-table";
import { plain } from "../../../ui/src/screens/work-rows";
import { piTheme } from "../agents/theme-adapter";
import type { LedgerSelection } from "./screen-read";
import { readOwned } from "./owner-read";
import type { RefreshReceipt, StatusRefresh } from "./report-runtime";
import type { ReportProgress } from "./report-flow";
import { stopText } from "./reporter";
import type { DecisionId } from "../decisions/types";

export type StatusTarget = { reportId: string; workId: string } & (
  | { kind: "work" }
  | { kind: "reference"; referenceId: string }
);

export interface StatusSelection extends Pick<LedgerSelection, "db" | "reader"> {
  owner: Owner;
  assertCurrent?(): void;
  table?: boolean;
  decisions?(): readonly { id: DecisionId; title: string; revision: number }[];
  draftPending?: boolean;
  refresh?: StatusRefresh;
  /** Recheck access to the exact work or copied reference before opening. Never resolve via current PRs. */
  navigate?(target: StatusTarget): void;
  reference?(target: Extract<StatusTarget, { kind: "reference" }>): string | undefined;
  retained?(): readonly { id: string; at: number; lines: string[] }[] | undefined;
  /** Current tracking only. */
  pullRequests?(): readonly StatusPullRequest[];
}
export interface StatusLifecycle {
  onHandle(handle: OverlayHandle): void;
  onDismiss(): void;
  openDecision?(id: DecisionId): void;
}
interface StatusScreenPorts {
  lifecycle?: StatusLifecycle;
  authorize(): StatusSelection | undefined;
  subscribe(refresh: (nativeUnavailable?: boolean) => false | void, repaint: () => void): () => void;
  onPublished?(): void;
  iconStyle?: IconStyle;
  signal?: AbortSignal;
}

type Location = { kind: "report"; reportId?: string } | { kind: "history" | "prs" | "blockers" | "retained" }
  | Extract<StatusTarget, { kind: "reference" }>
  | { kind: "evidence"; reportId: string; workId: string };
type Bookmark = { cursor?: string; selected?: string; index?: number; offset?: number };
type Frame = Bookmark & { location: Location; previous: Bookmark[] };
type Item = StatusItem & { id: string; target?: StatusTarget; reportId?: string; decisionId?: DecisionId; decisionRevision?: number };
/** `recheckAt` is when this page must be read again even if nothing is written. */
type View = Omit<StatusPage, "items" | "hints"> & { items: Item[]; next?: string; recheckAt?: number };
const latest = (): Frame => ({ location: { kind: "report" }, previous: [] });
const workStates = new Map(briefingOrder.map(state => [state.toLowerCase(), state]));
const SECTION_LIMIT = 60;
const EXPIRED_PAGE = "Refresh the results and try again.";
const reportSections = `FROM (SELECT saved.*, ${pauseDueAt("saved")} AS due_at FROM (
  SELECT s.section_id AS id, s.position, s.payload, s.payload->>'kind' AS kind,
    s.payload->>'state' AS state, s.payload->>'resumeWhen' AS resume_when
  FROM ledger_publications p JOIN ledger_report_sections s USING(publication_id)
  WHERE p.project=@project AND p.session_id=@session AND p.publication_id=@report
) saved) sections`;
const visibleSection = "state IS NOT 'abandoned' AND (kind IS NOT 'paused' OR due_at IS NOT NULL)";
const groups = ["BLOCKED", "DUE NOW", "IN PROGRESS", "WAITING FOR A DATE", "NOT STARTED", "DELIVERED", "PAUSED"] as const;

class DataReadError extends Error {}
function dataRead<T>(read: () => T): T {
  try { return read(); } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (typeof code === "string" && code.startsWith("SQLITE_") && !/^SQLITE_(?:BUSY|LOCKED|IOERR)/u.test(code)) throw error;
    throw new DataReadError();
  }
}
function snapshot<T>(selection: StatusSelection, read: () => T): T {
  const { db, owner, assertCurrent } = selection;
  const result = readOwned(db, owner, () => {
    try { return { value: read() }; }
    catch (error) {
      if (error instanceof DataReadError) return { error };
      throw error;
    }
  }, assertCurrent);
  if ("error" in result) throw result.error;
  return result.value;
}

function readAt<T extends object | undefined>(frame: Bookmark, read: (cursor?: string) => T,
  expired = (page: T) => !!page && "error" in page && page.error === EXPIRED_PAGE): T {
  return dataRead(() => {
    try {
      const page = read(frame.cursor);
      if (!frame.cursor || !expired(page)) return page;
    } catch (error) {
      if (!frame.cursor || !(error instanceof Error) || !["Refresh this list", EXPIRED_PAGE].includes(error.message)) throw error;
    }
    frame.cursor = undefined;
    return read();
  });
}

function fitted(page: Page) {
  const result = fitReply(page);
  if (result.isError) throw new Error("Status page unavailable");
  return result.details;
}

const listView = (title: string, items: Item[], next?: string, empty?: string): View =>
  ({ title, warnings: [], items: empty && !items.length ? [{ id: "empty", lines: [empty] }] : items, next });

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const at = Date.parse(value);
  if (Number.isFinite(at)) return at;
}

function optional(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function section(id: string, reportId: string, text: string, dueAt: number | null, now: number, view: View) {
  const part = JSON.parse(text);
  if (id === "overview" && part.kind === "overview" && typeof part.text === "string") {
    view.overview = part.text;
    return;
  }
  if (part.id !== id || (part.kind !== "section" && part.kind !== "paused")) throw new Error("Invalid section");
  const state = workStates.get(part.state);
  if (!state || typeof part.goal !== "string" || !Array.isArray(part.references)) throw new Error("Invalid work section");
  const group = state === "Blocked" ? "BLOCKED" : state === "Ongoing" ? "IN PROGRESS" : state === "Next" ? "NOT STARTED"
    : state === "Delivered" ? "DELIVERED" : dueAt == null ? "PAUSED" : dueAt <= now ? "DUE NOW" : "WAITING FOR A DATE";
  view.items.push({ id, group, lines: optional(part.text) ? [part.text] : [], target: { kind: "work", reportId, workId: id }, work: {
    state, goal: part.goal, dueAt: dueAt ?? undefined, links: part.references.length, blocker: state === "Paused" ? optional(part.reason)
      : stopText(plain(optional(part.blocker) ?? ""), "Waiting for", plain(optional(part.waitingFor) ?? "")) || undefined,
    next: optional(part.nextAction), resume: optional(part.resumeWhen), outcome: optional(part.outcome),
  } });
}

function anchorCursor({ db, reader }: Pick<StatusSelection, "db" | "reader">,
  page: Exclude<Page, { error: string }>, selected: string | undefined, reportId?: string): string | undefined {
  if (!selected) return;
  const row = dataRead(() => reportId === undefined
    ? db.prepare(`SELECT version+1 AS anchor FROM ledger_publications WHERE project=? AND session_id=? AND publication_id=?`)
      .get(reader.project, reader.sessionId, selected)
    : db.prepare(`SELECT position-1 AS anchor ${reportSections} WHERE id=@id AND ${visibleSection}`)
      .get({ project: reader.project, session: reader.sessionId, report: reportId, id: selected })) as { anchor: number } | undefined;
  if (row) return page.cursors.seal({ sortKey: String(row.anchor), id: selected, offset: 0 });
}

function history(selection: StatusSelection, frame: Frame): View {
  const { db, reader } = selection;
  return snapshot(selection, () => {
    const page = readAt(frame, cursor => readReportHistory(db, reader, cursor));
    if ("error" in page) throw new Error("History unavailable");
    let result = fitted(page);
    if (frame.selected && result.rows.length && !result.rows.some(row => row.id === frame.selected)) {
      const cursor = anchorCursor({ db, reader }, page, frame.selected);
      if (cursor) {
        frame.cursor = cursor;
        result = fitted(dataRead(() => readReportHistory(db, reader, cursor)));
      }
    }
    const items = result.rows.map(row => ({ id: row.id, reportId: row.id, at: timestamp(row.info?.publishedAt), lines: [row.text] }));
    return listView("Milestones", items, result.cursor, "No published reports");
  });
}

function report(selection: StatusSelection, frame: Frame): View {
  const { db, reader, table } = selection;
  const target = frame.location.kind === "report" && frame.location.reportId ? { reportId: frame.location.reportId } : undefined;
  return snapshot(selection, () => {
    function collect() {
      const view: View = { title: "Status", earlier: !!target, warnings: [], items: [] };
      const first = readAt(frame, cursor => readReport(db, reader, target, cursor, table));
      if ("error" in first) throw new Error("Status unavailable");
      const info = first.rows[0]?.info;
      const reportId = optional(info?.publicationId);
      if (!info || !reportId) {
        view.items.push({ id: "empty", lines: [target || first.incomplete ? "Report unavailable" : "No published report"] });
        return { first, view, reportId };
      }
      view.at = timestamp(info.publishedAt);
      if (info.newerFacts) view.warnings.push("Older report, facts have changed since");
      if (info.corrects) view.warnings.push("corrected");
      if (typeof info.unresolvedReviewCount === "number" && info.unresolvedReviewCount > 0) {
        view.warnings.push(`${info.unresolvedReviewCount} to review`);
      }
      const scope = { project: reader.project, session: reader.sessionId, report: reportId };
      const { blocked, ongoing, next, delivered, pausedSections, pausedParts, folded, closedItems } = dataRead(() => db.prepare(`SELECT
        count(*) FILTER (WHERE kind='section' AND state='blocked') AS blocked,
        count(*) FILTER (WHERE kind='section' AND state='ongoing') AS ongoing,
        count(*) FILTER (WHERE kind='section' AND state='next') AS next,
        count(*) FILTER (WHERE kind='section' AND state='delivered') AS delivered,
        count(*) FILTER (WHERE kind='section' AND state='paused') AS pausedSections,
        count(*) FILTER (WHERE kind='paused') AS pausedParts,
        count(*) FILTER (WHERE kind='paused' AND due_at IS NULL) AS folded,
        count(*) FILTER (WHERE state='abandoned') AS closedItems ${reportSections}`).get(scope)) as
        { blocked: number; ongoing: number; next: number; delivered: number; pausedSections: number; pausedParts: number; folded: number; closedItems: number };
      view.totals = { Blocked: blocked, Ongoing: ongoing, Next: next, Delivered: delivered };
      // The old pausedCount stored only unchanged parts; newer reports store the total.
      view.pausedTotal = pausedSections + pausedParts;
      if (!frame.cursor) view.unchangedPauses = folded;
      // The tool's fragment budget does not apply to this authorized local snapshot.
      const rows = dataRead(() => db.prepare(`SELECT id, position, payload AS text, due_at AS dueAt,
        substr(payload->>'goal',1,121) AS workstream, substr(state,1,16) AS state,
        substr(CASE WHEN state='paused' THEN resume_when ELSE payload->>'nextAction' END,1,121) AS action ${reportSections}
        WHERE position>=@start AND ${visibleSection} ORDER BY position LIMIT ${SECTION_LIMIT + 1}`)
        .all({ ...scope, start: Number(first.rows[0].sortKey) })) as
        { id: string; position: number; text: string; dueAt: number | null; workstream: string | null; state: string | null; action: string | null }[];
      const clip = (value: string) => {
        const scalars = Array.from(value);
        return scalars.length > 120 ? scalars.slice(0, 120).join("") + "…" : value;
      };
      const now = target ? view.at ?? Date.now() : Date.now();
      for (const row of rows.slice(0, SECTION_LIMIT)) {
        if (table && row.id !== "overview" && row.workstream && row.state) {
          const cells = reportTableRow({ workstream: clip(row.workstream), state: row.state, action: row.action && clip(row.action) });
          if (cells) (view.table ??= []).push(cells);
        }
        section(row.id, reportId, row.text, row.dueAt, now, view);
      }
      if (rows.length > SECTION_LIMIT) {
        const last = rows[SECTION_LIMIT - 1];
        view.next = first.cursors.seal({ id: last.id, sortKey: String(last.position), offset: 0 });
      }
      if (!view.next && closedItems) view.closedItems = closedItems;
      const waiting = view.items.flatMap(item => item.work?.dueAt !== undefined && item.work.dueAt > now ? item.work.dueAt : []);
      if (!target && waiting.length) view.recheckAt = Math.min(...waiting);
      const ongoingItems = view.items.filter(item => item.work?.state === "Ongoing");
      if (!target && ongoingItems.length) {
        const progress = dataRead(() => db.prepare(`SELECT w.id,
          (SELECT count(*) FROM ledger_steps s WHERE s.work_id=w.id AND s.disposition='completed') AS done,
          (SELECT count(*) FROM ledger_steps s WHERE s.work_id=w.id AND s.disposition<>'removed') AS total,
          (SELECT required_result FROM ledger_steps s WHERE s.work_id=w.id AND s.disposition='pending' ORDER BY position LIMIT 1) AS firstOpen
          FROM ledger_work w WHERE w.project=@project AND w.session_id=@session AND w.state='ongoing'
            AND w.id IN (SELECT value FROM json_each(@ids))`).all({ project: reader.project, session: reader.sessionId,
          ids: JSON.stringify(ongoingItems.map(item => item.id)) })) as { id: string; done: number; total: number; firstOpen: string | null }[];
        const byId = new Map(progress.map(({ id, done, total, firstOpen }) => [id, { done, total, firstOpen: firstOpen ?? undefined }]));
        for (const item of ongoingItems) item.work!.progress = byId.get(item.id);
      }
      view.items.sort((a, b) => groups.indexOf(a.group as typeof groups[number]) - groups.indexOf(b.group as typeof groups[number]) ||
        (a.work?.dueAt ?? 0) - (b.work?.dueAt ?? 0));
      return { first, view, reportId };
    }
    let { first, view, reportId } = collect();
    if (frame.selected && view.next && reportId && !frame.selected.startsWith("decision:") && !view.items.some(item => item.id === frame.selected)) {
      const cursor = anchorCursor({ db, reader }, first, frame.selected, reportId);
      if (cursor) { frame.cursor = cursor; view = collect().view; }
    }
    if (!target && !frame.cursor && selection.decisions) {
      try {
        view.items.unshift(...selection.decisions().map(({ id, title, revision }) => ({
          id: `decision:${id}`, decisionId: id, decisionRevision: revision, decision: title, group: "NEEDS YOU", lines: [],
        })));
      } catch {
        view.warnings.push("Decisions can't be read right now");
        view.recheckAt = 0;
      }
    }
    return view;
  });
}

/** Page just the copied labels. Paths and destinations never enter the navigation callback. */
function evidence(selection: StatusSelection, frame: Frame, { reportId, workId }: Extract<Location, { kind: "evidence" }>): View {
  const { db, reader } = selection;
  const rows = snapshot(selection, () => readAt(frame, cursor => db.prepare(`SELECT r.value->>'id' AS id, substr(r.value->>'label',1,160) AS label
    FROM ledger_publications p JOIN ledger_report_sections s USING(publication_id), json_each(s.payload,'$.references') r
    WHERE p.project=? AND p.session_id=? AND p.publication_id=? AND s.section_id=?
    ORDER BY r.key LIMIT 6 OFFSET ?`).all(reader.project, reader.sessionId, reportId, workId, Number(cursor ?? 0)),
  rows => !rows.length)) as { id: string; label: string }[];
  return listView("Published evidence", rows.slice(0, 5).map(({ id, label }) => ({
    id, lines: [label], target: { kind: "reference", reportId, workId, referenceId: id },
  })), rows.length > 5 ? String(Number(frame.cursor ?? 0) + 5) : undefined);
}

function blockers(selection: StatusSelection): View {
  const { db, reader } = selection;
  return snapshot(selection, () => {
    const rows = dataRead(() => db.prepare(`SELECT id, goal, reason, next FROM ledger_work
      WHERE project=? AND session_id=? AND state='blocked' ORDER BY updated_at DESC, id ASC`)
      .all(reader.project, reader.sessionId)) as { id: string; goal: string; reason: string; next: string }[];
    return listView("Current blockers", rows.map(({ id, goal, reason, next }) => ({
      id, lines: [], work: { state: "Blocked", goal, blocker: optional(reason), next: optional(next) },
    })), undefined, reader.incomplete ? "Blockers unknown" : "No current blockers");
  });
}

function readView(selection: StatusSelection, frame: Frame): View {
  const { location, cursor } = frame;
  switch (location.kind) {
    case "history": return history(selection, frame);
    case "evidence": return evidence(selection, frame, location);
    case "blockers": return blockers(selection);
    case "reference": {
      const destination = selection.reference?.(location);
      return listView("Published link", [{ id: location.referenceId, lines: [destination ?? "Link unavailable"] }]);
    }
    case "retained": {
      const rows = snapshot(selection, () => dataRead(() => selection.retained?.()));
      if (!rows) throw new DataReadError();
      return listView("Earlier status reports · read only", rows.map(({ id, at, lines }) => ({ id, at, lines })), undefined, "No earlier reports");
    }
    case "prs": {
      const rows = snapshot(selection, () => dataRead(() => selection.pullRequests?.()));
      if (!rows) throw new DataReadError();
      return listView("Current pull requests", rows.map(pr => ({ id: pr.label,
        lines: [`${pr.label} ${pr.title ?? pr.fallback ?? "Title unavailable"}${pr.draft ? " · draft" : ""}`] })), undefined, "No tracked pull requests");
    }
    default: {
      const view = report(selection, frame);
      if (location.kind === "report" && !location.reportId && !cursor) {
        const draftPending = snapshot(selection, () => dataRead(() => selection.draftPending));
        if (draftPending || view.items.some(item => item.id === "empty")) {
          const current = blockers(selection);
          if (draftPending) view.warnings.unshift("Draft pending");
          const first = current.items[0];
          view.items.push({ id: "current", lines: first.work ? ["Current blockers", first.work.goal,
            first.work.blocker ?? "", first.work.next ?? ""].filter(Boolean) : first.lines });
        }
      }
      return view;
    }
  }
}

/** Mount from a human command only. The host owns selection, authorization and change notifications. */
export async function mountLedgerStatusScreen(ui: Pick<ExtensionUIContext, "custom">, ports: StatusScreenPorts): Promise<void> {
  let detach: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    await ui.custom<void>((tui, theme, _keys, done) => {
      const colors = piTheme(theme, ports.iconStyle);
      let back: Frame[] = [];
      let frame = latest();
      let view: View | undefined;
      let scope = "";
      let boundDb: StatusSelection["db"] | undefined;
      let minOffset = 0, maxOffset = 0, pageSize = 1;
      let closed = false;
      let refresh: StatusRefresh | undefined, unwatch: (() => void) | undefined;
      let receipt: { progress: ReportProgress; result?: RefreshReceipt; attempt?: AbortSignal } | undefined;
      const atLatest = () => frame.location.kind === "report" && !frame.location.reportId;
      function watchRefresh(next: StatusRefresh | undefined) {
        if (next === refresh) return;
        unwatch?.();
        refresh = next;
        receipt = undefined;
        unwatch = next?.subscribe(() => {
          if (closed) return;
          if (next.progress().kind === "published" && ports.onPublished) ports.onPublished();
          else if (atLatest()) {
            if (next.progress().kind === "published") update();
            else tui.requestRender();
          }
        });
      }
      const identity = ({ reader, owner }: StatusSelection) => {
        if (reader.kind !== "human" || !reader.project || !reader.sessionId || !reader.readerId ||
            owner.project !== reader.project || owner.sessionId !== reader.sessionId) throw new Error("No human selection");
        return JSON.stringify([reader.project, reader.sessionId, reader.readerId, reader.cursorAuthority]);
      };
      function reset() {
        frame = latest();
        back = [];
        view = undefined;
        scope = "";
        boundDb = undefined;
        minOffset = maxOffset = 0;
        watchRefresh(undefined);
      }
      function bound() {
        const current = ports.authorize();
        if (!current || identity(current) !== scope || current.db !== boundDb) throw new Error("Selection unavailable");
        current.assertCurrent?.();
        return current;
      }
      function update(data?: string, quiet = false): false | void {
        if (closed) return;
        if (data && matchesKey(data, "escape") && !back.length) {
          close();
          ports.lifecycle?.onDismiss();
          return;
        }
        try {
          const selection = ports.authorize();
          if (!selection) throw new Error("No selection");
          selection.assertCurrent?.();
          const nextScope = identity(selection);
          if (nextScope !== scope || selection.db !== boundDb) {
            reset();
            scope = nextScope;
            boundDb = selection.db;
            data = undefined;
          }
          const item = view?.items[frame.index ?? 0];
          if (data && item && ((matchesKey(data, "enter") && (item.decisionId && ports.lifecycle?.openDecision || item.reportId || (item.target?.kind === "work" ? selection.navigate : item.target && (selection.reference || selection.navigate)))) ||
              (matchesKey(data, "v") && item.work?.links && item.target))) {
            if (update(undefined, true) === false) return false;
            if (!view) return;
            const refreshed = view.items[frame.index ?? 0];
            if (selection.db !== boundDb || identity(selection) !== scope || refreshed?.id !== item.id ||
                refreshed.decisionRevision !== item.decisionRevision) {
              tui.requestRender();
              return;
            }
          }
          let candidate = { ...frame };
          const parents = [...back];
          if (data && view) {
            const index = candidate.index ?? 0;
            const item = view.items[index];
            if (matchesKey(data, "escape")) candidate = { ...parents.pop()! };
            else if (matchesKey(data, "up") || matchesKey(data, "down")) {
              candidate.index = Math.max(0, Math.min(view.items.length - 1, index + (matchesKey(data, "up") ? -1 : 1)));
              candidate.selected = view.items[candidate.index]?.id;
              candidate.offset = 0;
              frame = candidate;
              if (!quiet) tui.requestRender();
              return;
            } else if (matchesKey(data, "pageDown") || matchesKey(data, "pageUp")) {
              candidate.offset = Math.max(minOffset, Math.min(maxOffset, (candidate.offset ?? 0) + (matchesKey(data, "pageUp") ? -pageSize : pageSize)));
              frame = candidate;
              if (!quiet) tui.requestRender();
              return;
            } else if (matchesKey(data, "right") && view.next) {
              const { location, previous, ...bookmark } = candidate;
              candidate = { location, previous: [...previous, bookmark], cursor: view.next };
            } else if (matchesKey(data, "left") && candidate.previous.length) {
              const previous = [...candidate.previous];
              candidate = { location: candidate.location, ...previous.pop(), previous };
            } else if (matchesKey(data, "r") && atLatest()) {
              const port = bound().refresh;
              const progress = port?.progress();
              if (!port || !progress || progress.kind === "requested" || progress.kind === "writing") return;
              const result = port.request();
              receipt = { progress, result, attempt: port.progress().attempt };
            } else {
              let location: Location | undefined;
              if (matchesKey(data, "h") && !parents.length) location = { kind: "history" };
              else if (matchesKey(data, "l") && selection.retained && !parents.length) location = { kind: "retained" };
              else if (matchesKey(data, "p") && selection.pullRequests && candidate.location.kind === "report") location = { kind: "prs" };
              else if (matchesKey(data, "b") && !parents.length) location = { kind: "blockers" };
              else if (matchesKey(data, "v") && item?.work?.links && item.target) {
                location = { kind: "evidence", reportId: item.target.reportId, workId: item.target.workId };
              } else if (matchesKey(data, "enter") && item?.decisionId && ports.lifecycle?.openDecision) {
                bound();
                return ports.lifecycle.openDecision(item.decisionId);
              } else if (matchesKey(data, "enter") && item?.reportId) location = { kind: "report", reportId: item.reportId };
              else if (matchesKey(data, "enter") && item?.target?.kind === "reference" && selection.reference) location = item.target;
              else if (matchesKey(data, "enter") && item?.target) return bound().navigate?.(item.target);
              else return;
              parents.push(candidate);
              candidate = { location, previous: [] };
            }
          }
          const cursor = candidate.cursor, kind = candidate.location.kind;
          const samePage = candidate.location === frame.location && cursor === frame.cursor;
          const next = readView(selection, candidate);
          bound();
          if (cursor && !candidate.cursor && kind !== "report" && kind !== "history") {
            candidate = { ...(candidate.location === frame.location ? frame : candidate), cursor: undefined, previous: [] };
          }
          if (selection.reader.incomplete) next.warnings.unshift("incomplete");
          if (samePage && candidate.location.kind === "report" && view && candidate.selected &&
              view.items.map(item => `${item.id}:${item.group}`).join("|") !== next.items.map(item => `${item.id}:${item.group}`).join("|")) {
            candidate.offset = 0;
          }
          const found = next.items.findIndex(item => item.id === candidate.selected);
          candidate.index = found < 0 ? Math.min(candidate.index ?? 0, Math.max(0, next.items.length - 1)) : found;
          candidate.selected = next.items[candidate.index]?.id;
          frame = candidate;
          back = parents;
          view = next;
          watchRefresh(selection.refresh);
          if (!quiet) tui.requestRender();
        } catch (error) {
          if (error instanceof DataReadError) {
            try { bound(); return false; } catch { /* Lost authority takes precedence over a failed read. */ }
          }
          reset();
          tui.requestRender();
        }
      }
      const close = () => { if (!closed) { closed = true; watchRefresh(undefined); done(); } };
      if (ports.signal?.aborted) close();
      ports.signal?.addEventListener("abort", close, { once: true });
      detach = () => { watchRefresh(undefined); ports.signal?.removeEventListener("abort", close); };
      unsubscribe = ports.subscribe(nativeUnavailable => {
        if (nativeUnavailable && !atLatest()) return;
        if (receipt?.result?.kind === "current") receipt = undefined;
        return update();
      }, () => {
        if (view?.recheckAt !== undefined && view.recheckAt <= Date.now()) update();
        else tui.requestRender();
      });
      update();
      return coverTranscript(tui, {
        handleInput: update, invalidate() {},
        render(width: number) {
          if (closed || width < 1 || tui.terminal.rows < 1) return [];
          // Pi may repaint a cached page before a change signal reaches the subscription.
          let selection: StatusSelection | undefined;
          try { selection = bound(); } catch { reset(); }
          if (!view || !selection) return [truncateToWidth("Status unavailable · Esc close", width)];
          const index = frame.index ?? 0;
          const item = view.items[index];
          const hints: StatusHint[] = [];
          if (view.items.length > 1) hints.push(["↑↓", "move"]);
          if (item?.decisionId && ports.lifecycle?.openDecision) hints.push(["Enter", "decision"]);
          else if (item?.reportId) hints.push(["Enter", "open report"]);
          else if (item?.target?.kind === "work" && selection.navigate) hints.push(["Enter", "open in Ledger"]);
          else if (item?.target?.kind === "reference" && (selection.reference || selection.navigate)) hints.push(["Enter", "open link"]);
          if (item?.work?.links) hints.push(["v", "links"]);
          if (!back.length) hints.push(["h", "history"], ["b", "blockers"]);
          const progress = atLatest() ? refresh?.progress() : undefined;
          const busy = progress?.kind === "requested" || progress?.kind === "writing";
          if (progress && !busy) hints.push(["r", "refresh"]);
          if (selection.pullRequests && frame.location.kind === "report") hints.push(["p", "PRs"]);
          if (selection.retained && !back.length) hints.push(["l", "earlier reports"]);
          if (view.next || frame.previous.length) hints.push([view.next && frame.previous.length ? "←→" : view.next ? "→" : "←", "page"]);
          hints.push(["Esc", back.length ? "back" : "close"]);
          const { title, at, earlier, overview, totals, pausedTotal, unchangedPauses, closedItems, table } = view;
          let status = receipt?.result && receipt.progress === progress ? receipt.result : progress;
          if (status?.kind === "failed" && status === progress && progress?.kind === "failed" &&
              (at === undefined ? !progress.attempt || progress.attempt !== receipt?.attempt : progress.at <= at)) {
            status = undefined;
          }
          const stamp = status?.kind === "requested" ? "Report requested" : status?.kind === "writing" ? "Writing a new report"
            : status?.kind === "current" ? "Already up to date" : undefined;
          const warnings = stamp || status?.kind === "failed" ? view.warnings.filter(value => value !== "Draft pending") : [...view.warnings];
          if (status?.kind === "failed") warnings.unshift("Couldn't write the report", status.reason);
          const items = view.items.map(({ work, lines, at, group, decision }) => ({ work, lines, at, group, decision }));
          const result = renderLedgerStatus({ title, at, earlier, progress: stamp, warnings, overview, totals, pausedTotal,
            unchangedPauses, closedItems, table, items, hints }, index, frame.offset ?? 0, width, tui.terminal.rows, colors, Date.now());
          ({ maxOffset, minOffset, pageSize } = result);
          frame.offset = Math.max(minOffset, Math.min(frame.offset ?? 0, maxOffset));
          return result.lines;
        },
      });
    }, { ...FULLSCREEN_READER_OVERLAY, onHandle: ports.lifecycle?.onHandle });
  } finally { detach?.(); unsubscribe?.(); }
}
