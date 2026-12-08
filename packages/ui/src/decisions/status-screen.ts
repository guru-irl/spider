import {
  matchesKey, stripTerminalSequences, visibleWidth, wrapTextWithAnsi,
  type Component, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { ReaderPane } from "../components/reader.js";
import { escapePaneText, type DecisionId } from "./decision-screen.js";
import { renderDecisionFrame, type DecisionFramePorts } from "./screen-frame.js";
import { renderStatusPullRequest, type StatusPullRequest } from "./status-pull-request.js";

interface StatusContent {
  readonly headline: string;
  readonly done: readonly string[];
  readonly now: readonly string[];
  readonly next: readonly string[];
  readonly risks?: readonly string[];
}

type ReportSnapshot = { readonly sessionId: string; readonly report: StatusContent };
type WaitingDecision = { readonly id: DecisionId; readonly title: string };
export type StatusView = ReportSnapshot & { readonly sessionName: string; readonly createdAt: number };
export interface StatusSeenSnapshot {
  readonly reports: readonly ReportSnapshot[];
  readonly waiting: readonly WaitingDecision[];
}

export interface StatusScreenPorts extends DecisionFramePorts {
  readStatus(): readonly StatusView[];
  readOpen(): readonly WaitingDecision[];
  readPullRequests?(): readonly StatusPullRequest[];
  currentSessionId: string;
  previousView?: StatusSeenSnapshot;
  openDecision(id: DecisionId): void;
  close(): void;
  now(): number;
  requestRender(): void;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A label and the wall-clock boundary when that label next changes. */
export function statusAge(createdAt: number, now: number): { label: string; nextAt: number } {
  const elapsed = Math.max(0, now - createdAt);
  if (elapsed < MINUTE) return { label: "just now", nextAt: createdAt + MINUTE };
  const [unit, suffix] = elapsed < HOUR ? [MINUTE, "m"] as const : elapsed < DAY ? [HOUR, "h"] as const : [DAY, "d"] as const;
  const count = Math.floor(elapsed / unit);
  return { label: `${count}${suffix} ago`, nextAt: createdAt + (count + 1) * unit };
}

type WaitingHit = { id: DecisionId; row: number; width: number };

export class StatusScreen implements Component {
  private readonly pane: ReaderPane;
  private readonly previousReports: ReadonlyMap<string, StatusContent>;
  private reports: readonly StatusView[] = [];
  private waiting: readonly WaitingDecision[] = [];
  private pullRequests: readonly StatusPullRequest[] = [];
  private selected: DecisionId | undefined;
  private reveal = false;
  private hits: WaitingHit[] = [];
  private pressed: DecisionId | undefined;
  private viewport: { x: number; y: number; width: number; height: number } | undefined;

  constructor(private readonly ports: StatusScreenPorts) {
    this.previousReports = new Map(ports.previousView?.reports.map(row => [row.sessionId, row.report]));
    this.pane = new ReaderPane({ render: width => this.renderReportBody(width), invalidate() {} }, ports);
    this.read();
  }

  private read(): void {
    this.reports = this.ports.readStatus();
    this.waiting = this.ports.readOpen();
    this.pullRequests = this.ports.readPullRequests?.() ?? [];
    if (!this.waiting.some(row => row.id === this.selected)) this.selected = this.waiting[0]?.id;
  }

  refresh(): void {
    this.read();
    this.invalidate();
    this.ports.requestRender();
  }

  invalidate(): void { this.pane.invalidate(); }
  dispose(): void { this.pane.dispose(); }

  private open(id: DecisionId | undefined): void {
    if (!id || !this.waiting.some(row => row.id === id)) return;
    this.ports.close();
    this.ports.openDecision(id);
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) this.ports.close();
    else if (matchesKey(data, "enter")) this.open(this.selected);
    else if (matchesKey(data, "pageUp")) this.pane.page(-1);
    else if (matchesKey(data, "pageDown")) this.pane.page(1);
    else if (matchesKey(data, "home")) this.pane.start();
    else if (matchesKey(data, "end")) this.pane.end();
    else {
      const delta = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
      if (!delta) return;
      if (!this.waiting.length) { this.pane.scrollBy(delta); return; }
      const index = this.waiting.findIndex(row => row.id === this.selected);
      this.selected = this.waiting[Math.max(0, Math.min(this.waiting.length - 1, index + delta))]?.id;
      this.reveal = true;
      this.invalidate();
      this.ports.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") this.pressed = undefined;
    const view = this.viewport;
    if (!view) return;
    const { x, y, width, height } = view;
    const local = { ...event, x: event.x - x, y: event.y - y, width, height };
    const inBody = local.x >= 0 && local.x < width && local.y >= 0 && local.y < height;
    if (event.type !== "wheel" || inBody) {
      const handled = this.pane.handleMouse(local);
      if (handled) return handled;
    }
    if (!inBody || event.button !== "left" || event.alt || event.ctrl || event.shift) return;
    const row = this.pane.rowAt(local.y);
    const hit = this.hits.find(item => item.row === row && local.x < item.width);
    if (event.type === "press" && hit) { this.pressed = hit.id; return { handled: true }; }
    if (event.type === "click") {
      const pressed = this.pressed;
      this.pressed = undefined;
      if (hit && hit.id === pressed) { this.open(hit.id); return { handled: true }; }
    }
    return;
  }

  private renderReportBody(width: number): string[] {
    this.hits = [];
    const { currentSessionId, previousView, theme } = this.ports;
    const now = this.ports.now();
    const rows: string[] = [];
    const marked = (text: string, added: boolean) => text + (added && previousView ? theme.fg("accent", "  new") : "");
    const write = (text: string, prefix = ""): string[] => {
      const prefixWidth = visibleWidth(prefix);
      const indent = prefixWidth < width ? prefixWidth : 0;
      const [first, ...rest] = wrapTextWithAnsi(text, width - indent);
      const lines = [(indent ? prefix : "") + (first ?? ""), ...rest.map(line => " ".repeat(indent) + line)];
      rows.push(...lines);
      return lines;
    };
    const section = (title: string, bullets: readonly string[], previous: readonly string[] = [], bullet = "• "): void => {
      if (bullets.length === 0) return;
      rows.push("", theme.fg("muted", title));
      const seen = new Set(previous);
      for (const text of bullets) write(marked(theme.fg("text", escapePaneText(text)), !seen.has(text)), theme.fg("dim", `  ${bullet}`));
    };
    const renderPullRequests = () => {
      if (!this.pullRequests.length) return;
      rows.push("", theme.fg("muted", "Pull requests"));
      const indent = width >= 8 ? "  " : "";
      for (const row of this.pullRequests) rows.push(indent + renderStatusPullRequest(row, width - indent.length, theme));
    };
    const renderWaiting = () => {
      if (this.waiting.length === 0) return;
      rows.push("", theme.fg("muted", "Waiting on you"));
      for (const row of this.waiting) {
        const wasSeen = previousView?.waiting.some(old => old.id === row.id && old.title === row.title);
        const first = rows.length;
        const lines = write(marked(theme.fg("accent", escapePaneText(row.title)), !wasSeen), row.id === this.selected ? theme.fg("accent", "  ▸ ") : "    ");
        for (const [offset, line] of lines.entries()) this.hits.push({ id: row.id, row: first + offset, width: visibleWidth(line) });
      }
    };
    if (!this.reports.some(row => row.sessionId === currentSessionId)) {
      rows.push(theme.fg("muted", "No status report yet."));
      renderPullRequests();
      renderWaiting();
    }
    for (const { sessionId, sessionName, createdAt, report } of this.reports) {
      if (rows.length) rows.push("", "");
      const current = sessionId === currentSessionId;
      const previous = this.previousReports.get(sessionId);
      if (!current) {
        write(theme.fg("muted", escapePaneText(sessionName)) + theme.fg("dim", ` · ${statusAge(createdAt, now).label}`));
      }
      write(marked(theme.bold(theme.fg("text", escapePaneText(report.headline))), report.headline !== previous?.headline));
      if (current) renderPullRequests();
      section("Done", report.done, previous?.done, "✓ ");
      section("Now", report.now, previous?.now);
      section("Next", report.next, previous?.next);
      if (current) renderWaiting();
      section("Risks", report.risks ?? [], previous?.risks);
    }
    return rows;
  }

  render(width: number): string[] {
    this.viewport = undefined;
    const current = this.reports.find(row => row.sessionId === this.ports.currentSessionId);
    const name = escapePaneText(stripTerminalSequences(current?.sessionName || this.ports.sessionName)
      .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu, " ")).trim() || "Untitled session";
    const age = current ? ` · updated ${statusAge(current.createdAt, this.ports.now()).label}` : "";
    const keys = this.waiting.length ? { afterClose: [["↑↓", "focus"], ["Enter", "open decision"]] as const } : {};
    return renderDecisionFrame(width, this.ports, "Status", name + age, keys, ({ top, height, margin }) => {
      const paneWidth = width - margin;
      this.viewport = { x: margin, y: top, width: paneWidth, height };
      let rows = this.pane.render(paneWidth, height);
      if (this.reveal) {
        this.reveal = false;
        const hit = this.hits.find(row => row.id === this.selected);
        if (hit) {
          this.pane.reveal(hit.row);
          rows = this.pane.render(paneWidth, height);
        }
      }
      return { rows: rows.map(row => " ".repeat(margin) + row), canScroll: this.pane.canScroll };
    });
  }
}
