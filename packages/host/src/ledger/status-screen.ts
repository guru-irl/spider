import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type OverlayHandle } from "@earendil-works/pi-tui";
import { coverTranscript, FULLSCREEN_READER_OVERLAY, type IconStyle, type StatusPullRequest } from "@spider/ui";
import { fitReply, type Owner, type Page, type ToolReply, readPage, readReport, readReportHistory } from "@spider/ledger";
import { renderLedgerStatus, type StatusPage } from "../../../ui/src/screens/ledger-status";
import { reportTableRow } from "../../../ui/src/screens/report-table";
import { piTheme } from "../agents/theme-adapter";
import type { LedgerSelection } from "./screen-read";
import { readOwned } from "./owner-read";

export type StatusTarget = { reportId: string; workId: string } & (
  | { kind: "work" }
  | { kind: "reference"; referenceId: string }
);

export interface StatusSelection extends Pick<LedgerSelection, "db" | "reader" | "ownerLabel"> {
  owner: Owner;
  assertCurrent?(): void;
  table?: boolean;
  draft: "idle" | "pending" | "unavailable";
  /** Recheck access to the exact work or copied reference before opening. Never resolve via current PRs. */
  navigate?(target: StatusTarget): void;
  reference?(target: Extract<StatusTarget, { kind: "reference" }>): string | undefined;
  retained?(cursor?: string): Page;
  /** Current tracking only. Return at most five authorized summaries and a scope-bound continuation. */
  pullRequests?(cursor?: string): { rows: readonly StatusPullRequest[]; nextCursor?: string };
}
export interface StatusLifecycle {
  onHandle(handle: OverlayHandle): void;
  onDismiss(): void;
}
export interface StatusScreenPorts {
  lifecycle?: StatusLifecycle;
  authorize(): StatusSelection | undefined;
  subscribe(refresh: () => void): () => void;
  iconStyle?: IconStyle;
  signal?: AbortSignal;
}

type Location = { kind: "report"; reportId?: string } | { kind: "history" | "prs" | "blockers" | "retained" }
  | Extract<StatusTarget, { kind: "reference" }>
  | { kind: "evidence"; reportId: string; workId: string };
type Bookmark = { cursor?: string; selected?: string; fragment?: { id: string; text: string } };
type Frame = Bookmark & { location: Location; previous: Bookmark[] };
type Item = { id: string; lines: string[]; target?: StatusTarget; reportId?: string; evidence?: boolean };
type View = Pick<StatusPage, "title" | "context" | "table"> & { items: Item[]; next?: Bookmark };
type Row = ToolReply["details"]["rows"][number];
type Grant = () => StatusSelection;
const latest = (): Frame => ({ location: { kind: "report" }, previous: [] });

function fitted(page: Page) {
  const result = fitReply(page);
  if (result.isError) throw new Error("Status page unavailable");
  return result.details;
}

function section(id: string, reportId: string, text: string): Item {
  const part = JSON.parse(text);
  if (id === "overview" && part.kind === "overview" && typeof part.text === "string") return { id, lines: [part.text] };
  if (part.id !== id || (part.kind !== "section" && part.kind !== "paused")) throw new Error("Invalid section");
  const lines = [`${part.state} · ${part.goal}`];
  if (part.text) lines.push(part.text);
  if (part.blocker) lines.push(`Blocked: ${part.blocker}`);
  if (part.resumeWhen) lines.push(`Resume: ${part.resumeWhen}`);
  if (part.nextAction) lines.push(`Next: ${part.nextAction}`);
  if (part.outcome) lines.push(`Outcome: ${part.outcome}`);
  const count = part.references.length;
  if (count) lines.push(`Evidence: ${count}`);
  return { id, lines, target: { kind: "work", reportId, workId: id }, evidence: count > 0 };
}

function stamp(row: Row) {
  return `v${row.info?.version} · ${row.info?.publishedAt}`;
}

function reports(grant: Grant, frame: Frame): View {
  const { location, cursor, fragment, selected } = frame;
  const history = location.kind === "history";
  const target = location.kind === "report" && location.reportId ? { reportId: location.reportId } : undefined;
  function read(at?: string) {
    const { db, reader, table, assertCurrent } = grant();
    const page = history ? readReportHistory(db, reader, at) : readReport(db, reader, target, at, table);
    assertCurrent?.();
    if ("error" in page) throw new Error("Status unavailable");
    return { page, result: fitted(page) };
  }
  let { page, result } = read(cursor);
  // Refresh invalidates signed cursors. Seek directly before the selected ID in the new scope,
  // without following intervening pages or carrying old fragments into a different publication.
  if (!cursor && selected && result.rows.length && !result.rows.some(row => row.id === selected)) {
    const { db, reader, owner, assertCurrent } = grant();
    const query = history
      ? `SELECT version+1 AS anchor FROM ledger_publications WHERE project=? AND session_id=? AND publication_id=?`
      : `SELECT s.position-1 AS anchor FROM ledger_publications p JOIN ledger_report_sections s USING(publication_id)
         WHERE p.project=? AND p.session_id=? AND p.publication_id=? AND s.section_id=?`;
    const keys = history ? [selected] : [result.rows[0].info!.publicationId, selected];
    const row = readOwned(db, owner, () => db.prepare(query).get(reader.project, reader.sessionId, ...keys), assertCurrent) as { anchor: number } | undefined;
    if (row) {
      frame.previous.push({});
      frame.cursor = page.cursors.seal({ sortKey: String(row.anchor), id: selected, offset: 0 });
      ({ page, result } = read(frame.cursor));
    }
  }
  const view: View = { title: history ? "Milestones" : "Status", context: [], items: [],
    next: result.cursor ? { cursor: result.cursor } : undefined };
  if (!result.rows.length) {
    view.items.push({ id: "empty", lines: [target || result.incomplete ? "Report unavailable" : "No published report"] });
    return view;
  }
  const first = result.rows[0];
  const info = first.info!;
  if (!history) {
    view.title += ` · ${stamp(first)}`;
    view.context.push([info.newerFacts ? "Newer facts" : "", `${info.unresolvedReviewCount} unresolved at publication`,
      info.pausedCount ? `${info.pausedCount} paused` : "", info.corrects ? "Correction" : ""].filter(Boolean).join(" · "));
  }
  for (const [i, row] of result.rows.entries()) {
    const raw = page.rows[i];
    const reportId = String(row.info!.publicationId);
    if (history) {
      view.items.push({ id: row.id, reportId, lines: [stamp(row), row.text] });
      continue;
    }
    const cells = reportTableRow(row.info);
    if (cells) {
      view.table ??= { afterOverview: first.id === "overview", rows: [] };
      view.table.rows.push(cells);
    }
    if (i === 0 && fragment && fragment.id !== row.id) throw new Error("Section changed");
    const text = (i === 0 && fragment ? fragment.text : "") + row.text;
    // The storage projection and the encoded reply can both split a single JSON section.
    if (raw.moreText || raw.text !== row.text) {
      view.next = { cursor: result.cursor, fragment: { id: row.id, text } };
      view.items.push({ id: row.id, lines: ["Continue → to read the full section"] });
    } else view.items.push(section(row.id, reportId, text));
  }
  return view;
}

/** Page just the copied labels. Paths and destinations never enter the navigation callback. */
function evidence(grant: Grant, location: Extract<Location, { kind: "evidence" }>, cursor?: string): View {
  const { db, reader, owner, assertCurrent } = grant();
  const { reportId, workId } = location;
  const start = Number(cursor ?? 0);
  const rows = readOwned(db, owner, () => db.prepare(`SELECT r.value->>'id' AS id, substr(r.value->>'label',1,160) AS label
    FROM ledger_publications p JOIN ledger_report_sections s USING(publication_id), json_each(s.payload,'$.references') r
    WHERE p.project=? AND p.session_id=? AND p.publication_id=? AND s.section_id=?
    ORDER BY r.key LIMIT 6 OFFSET ?`).all(reader.project, reader.sessionId, reportId, workId, start), assertCurrent) as { id: string; label: string }[];
  return { title: "Published evidence", context: [], items: rows.slice(0, 5).map(({ id, label }) => ({
    id, lines: [label], target: { kind: "reference", reportId, workId, referenceId: id },
  })), next: rows.length > 5 ? { cursor: String(start + 5) } : undefined };
}

function blockers(grant: Grant, cursor?: string): View {
  const { db, reader } = grant();
  const result = fitted(readPage(db, reader, { op: "list", state: "blocked", cursor }));
  const items = result.rows.map(({ id, text }) => {
    const fresh = grant();
    const detail = fitted(readPage(fresh.db, fresh.reader, { op: "view", id })).rows[0];
    return { id, lines: [`Blocked: ${text}`, String(detail.info?.reason), `Next: ${detail.info?.next}`] };
  });
  if (!items.length) items.push({ id: "empty", lines: [reader.incomplete ? "Blockers unknown" : "No current blockers"] });
  return { title: "Current blockers", context: [], items, next: result.cursor ? { cursor: result.cursor } : undefined };
}

function readView(grant: Grant, frame: Frame): View {
  const { location, cursor } = frame;
  switch (location.kind) {
    case "evidence": return evidence(grant, location, cursor);
    case "blockers": return blockers(grant, cursor);
    case "reference": {
      const destination = grant().reference?.(location);
      return { title: "Published link", context: [], items: [{ id: location.referenceId, lines: [destination ?? "Link unavailable"] }] };
    }
    case "retained": {
      const title = "Earlier status reports · read only";
      try {
        const page = grant().retained?.(cursor);
        if (!page) throw new Error("History unavailable");
        const result = fitted(page);
        const items = result.rows.map(({ id, text }) => ({ id, lines: [id, ...text.split("\n")] }));
        if (!items.length) items.push({ id: "empty", lines: ["No earlier reports"] });
        return { title, context: [], items, next: result.cursor ? { cursor: result.cursor } : undefined };
      } catch {
        return { title, context: [], items: [{ id: "unavailable", lines: ["Earlier reports unavailable"] }] };
      }
    }
    case "prs": {
      const selection = grant();
      const title = "Current pull requests";
      try {
        const page = selection.pullRequests?.(cursor);
        if (!page || page.rows.length > 5 || Buffer.byteLength(JSON.stringify(page)) > 8192) throw new Error("PRs unavailable");
        const items = page.rows.map(pr => ({ id: pr.label,
          lines: [`${pr.label} ${pr.title ?? pr.fallback ?? "Title unavailable"}${pr.draft ? " · draft" : ""}`] }));
        if (!items.length) items.push({ id: "empty", lines: ["No tracked pull requests"] });
        return { title, context: [], items, next: page.nextCursor ? { cursor: page.nextCursor } : undefined };
      } catch {
        return { title, context: [], items: [{ id: "unavailable", lines: ["Pull requests unavailable"] }] };
      }
    }
    default: {
      const view = reports(grant, frame);
      if (location.kind === "report" && !location.reportId && !cursor) {
        const { draft } = grant();
        if (draft !== "idle" || view.items[0].id === "empty") {
          const current = blockers(grant);
          if (draft !== "idle") view.context.unshift(`Draft ${draft} · b current blockers`);
          view.items[0].lines.push(...current.items[0].lines);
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
      const back: Frame[] = [];
      let frame = latest();
      let view: View | undefined;
      let scope = "", revision = "";
      let index = 0, offset = 0, maxOffset = 0;
      let closed = false;
      let canNavigate = false, hasPRs = false, hasRetained = false;
      const identity = ({ reader, owner }: StatusSelection) => {
        if (reader.kind !== "human" || !reader.project || !reader.sessionId || !reader.readerId ||
            owner.project !== reader.project || owner.sessionId !== reader.sessionId) throw new Error("No human selection");
        return JSON.stringify([reader.project, reader.sessionId, reader.readerId]);
      };
      const epoch = ({ reader }: StatusSelection) => JSON.stringify([reader.indexRevision, !!reader.incomplete]);
      function grant() {
        const selection = ports.authorize();
        if (!selection || identity(selection) !== scope || epoch(selection) !== revision) throw new Error("Selection unavailable");
        selection.assertCurrent?.();
        return selection;
      }
      function reset() {
        frame = latest();
        back.length = 0;
        view = undefined;
      }
      function open(location: Location) {
        back.push(frame);
        frame = { location, previous: [] };
      }
      function update(data?: string) {
        if (closed) return;
        if (data && matchesKey(data, "escape") && !back.length) {
          close();
          // Only a root Escape ends the interaction. Abort can hand off to Ledger work.
          ports.lifecycle?.onDismiss();
          return;
        }
        try {
          const selection = ports.authorize();
          if (!selection) throw new Error("No selection");
          const nextRevision = epoch(selection);
          canNavigate = !!selection.navigate;
          hasRetained = !!selection.retained;
          hasPRs = !!selection.pullRequests;
          if (identity(selection) !== scope) {
            reset();
            scope = identity(selection);
            data = undefined;
          }
          if (revision !== nextRevision || !data) {
            for (const entry of [...back, frame]) {
              // Evidence offsets belong to the immutable copied array, not the live work revision.
              if (entry.location.kind === "evidence") continue;
              entry.cursor = entry.fragment = undefined;
              entry.previous = [];
            }
            revision = nextRevision;
            data = undefined;
          }
          if (data && view) {
            const item = view.items[index];
            if (matchesKey(data, "escape")) frame = back.pop()!;
            else if (matchesKey(data, "up") || matchesKey(data, "down")) {
              index = Math.max(0, Math.min(view.items.length - 1, index + (matchesKey(data, "up") ? -1 : 1)));
              frame.selected = view.items[index]?.id;
              offset = 0;
              return;
            } else if (matchesKey(data, "pageDown") || matchesKey(data, "pageUp")) {
              offset = Math.max(0, Math.min(maxOffset, offset + (matchesKey(data, "pageUp") ? -1 : 1)));
              return;
            } else if (matchesKey(data, "right") && view.next) {
              const { location, previous, ...bookmark } = frame;
              previous.push(bookmark);
              frame = { location, previous, ...view.next };
            } else if (matchesKey(data, "left") && frame.previous.length) {
              frame = { location: frame.location, previous: frame.previous, ...frame.previous.pop() };
            } else if (matchesKey(data, "h") && !back.length) open({ kind: "history" });
            else if (matchesKey(data, "l") && hasRetained && !back.length) open({ kind: "retained" });
            else if (matchesKey(data, "p") && selection.pullRequests && frame.location.kind === "report") open({ kind: "prs" });
            else if (matchesKey(data, "b") && !back.length) open({ kind: "blockers" });
            else if (matchesKey(data, "v") && item?.evidence && item.target) {
              open({ kind: "evidence", reportId: item.target.reportId, workId: item.target.workId });
            } else if (matchesKey(data, "enter") && item?.reportId) open({ kind: "report", reportId: item.reportId });
            else if (matchesKey(data, "enter") && item?.target?.kind === "reference" && selection.reference) open(item.target);
            else if (matchesKey(data, "enter") && item?.target) return grant().navigate?.(item.target);
            else return;
          }
          view = readView(grant, frame);
          view.context.unshift(`${selection.ownerLabel}${selection.reader.incomplete ? " · Incomplete" : ""}`);
          index = Math.max(0, view.items.findIndex(item => item.id === frame.selected));
          frame.selected = view.items[index]?.id;
          offset = 0;
        } catch { reset(); }
        finally { tui.requestRender(); }
      }
      const close = () => { if (!closed) { closed = true; done(); } };
      if (ports.signal?.aborted) close();
      ports.signal?.addEventListener("abort", close, { once: true });
      detach = () => ports.signal?.removeEventListener("abort", close);
      unsubscribe = ports.subscribe(() => update());
      update();
      return coverTranscript(tui, {
        handleInput: update, invalidate() {},
        render(width: number) {
          if (closed || width < 1 || tui.terminal.rows < 1) return [];
          // Pi may repaint a cached page before a change signal reaches the subscription.
          try {
            const selection = ports.authorize();
            if (!selection || identity(selection) !== scope) reset();
            else if (view && epoch(selection) !== revision) update();
          } catch { reset(); }
          if (!view) return [truncateToWidth("Status unavailable. Enter refresh · Esc close", width)];
          const item = view.items[index];
          const hints = [back.length ? "Esc back" : "Esc close"];
          if (item?.reportId || (canNavigate && item?.target)) hints.push("Enter open");
          if (item?.evidence) hints.push("v evidence");
          if (!back.length) hints.push("h history", "b blockers");
          if (hasRetained && !back.length) hints.push("l earlier reports");
          if (hasPRs && frame.location.kind === "report") hints.push("p current PRs");
          if (view.next || frame.previous.length) hints.push("←→ page");
          if (view.items.length > 1) hints.push("↑↓ select");
          hints.push("PgUp/PgDn scroll");
          const { title, context, table } = view;
          const items = view.items.map(({ lines }) => ({ lines }));
          const result = renderLedgerStatus({ title, context, table, items, hints }, index, offset, width, tui.terminal.rows, colors);
          maxOffset = result.maxOffset;
          offset = Math.min(offset, maxOffset);
          return result.lines;
        },
      });
    }, { ...FULLSCREEN_READER_OVERLAY, onHandle: ports.lifecycle?.onHandle });
  } finally { detach?.(); unsubscribe?.(); }
}
