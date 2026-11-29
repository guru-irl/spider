import { truncateToWidth, visibleWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { DecisionLinks, type DockLink } from "../decisions/links.js";
import { icon } from "../icons.js";
import type { Component } from "../component";
import { buildFooterModel, orderFooterAgents } from "./footer-model";
import { diffLines, hasChanges } from "./diff";
import { agentGlyph, renderAgentStatus, renderRoleAccent } from "./types";
import type { AgentSnapshot, ThemeAdapter } from "./types";
import type { AgentStore } from "./store";

export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

/** Short model label (drop provider prefix + redundant 'claude-'). */
export function shortModel(m?: string | null, modelName?: ThemeAdapter["modelName"]): string {
  if (!m) return "—";
  return modelName?.(m)?.trim() || (m.split("/").pop() ?? m).replace(/^claude-/, "");
}

/** Shared one-line summary with a single leading activity or status mark. */
export function formatAgentLine(t: ThemeAdapter, a: AgentSnapshot, width: number, now: number): string {
  const ital = (s: string) => (t.italic ? t.italic(s) : s);
  const elapsedMs = a.startedAt === undefined ? 0 : (a.endedAt ?? now) - a.startedAt;
  const turns = a.stepCount === 1 ? "1 turn" : `${a.stepCount} turns`;
  const model = shortModel(a.model, t.modelName);
  const sep = t.fg("dim", "·");
  const parts = [
    ital(renderRoleAccent(t, a.role ?? a.agent, a.role ?? a.agent)),
    t.fg("toolTitle", t.bold(a.name)),
  ];
  if (model !== "—") parts.push(sep, t.fg("muted", model));
  if (a.thinking) parts.push(sep, t.fg("dim", a.thinking));
  parts.push(sep, t.fg("dim", turns), sep, t.fg("muted", formatDuration(elapsedMs)));
  return truncateToWidth(`${renderAgentStatus(t, a, now)} ${parts.join(" ")}`, width, "…");
}

export class AgentFooter implements Component {
  private theme: ThemeAdapter;
  private maxVisible: number;
  private now: () => number;
  private cachedWidth?: number;
  private cachedLines: string[] = [];
  private offset = 0;
  private lastSelectedRunId?: string;
  private readonly links: DecisionLinks | undefined;
  private readonly linksSource: (() => readonly DockLink[]) | undefined;
  private readonly showAgents: boolean;
  private frameLinks: readonly DockLink[] = [];
  private linkStart: number | undefined;
  private agentRows = 0;
  private visibleCapacity = 0;

  constructor(private store: AgentStore, theme: ThemeAdapter,
    opts: { maxVisible?: number; now?: () => number; decisionLinks?: () => readonly DockLink[]; showAgents?: boolean } = {}) {
    this.theme = theme;
    this.maxVisible = Math.max(2, Math.min(3, opts.maxVisible ?? 3));
    this.now = opts.now ?? Date.now;
    this.showAgents = opts.showAgents !== false;
    this.linksSource = opts.decisionLinks;
    if (opts.decisionLinks) this.links = new DecisionLinks(theme, () => this.frameLinks);
  }

  private agentLine(a: AgentSnapshot, width: number, selecting: boolean, selected?: string): string {
    const t = this.theme;
    const now = this.now();
    const cursor = selecting ? (a.runId === selected ? t.fg("accent", `${icon(t.iconStyle, "select")} `) : "  ") : "";
    const role = renderRoleAccent(t, a.role ?? a.agent, a.role ?? a.agent);
    const pin = this.store.isPinned(a.runId) ? t.fg("warning", ` ${icon(t.iconStyle, "pin")}`) : "";
    const base = `${cursor}${renderAgentStatus(t, a, now)} ${t.italic ? t.italic(role) : role} ${t.fg("toolTitle", t.bold(a.name))}${pin}`;
    const sep = t.fg("dim", " · ");
    const turns = `${sep}${t.fg("dim", a.stepCount === 1 ? "1 turn" : `${a.stepCount} turns`)}`;
    const elapsed = `${sep}${t.fg("muted", formatDuration(a.startedAt === undefined ? 0 : (a.endedAt ?? now) - a.startedAt))}`;
    const label = shortModel(a.model, t.modelName);
    const model = label === "—" ? "" : t.fg("muted", label);
    const thinking = a.thinking ? (model ? sep : "") + t.fg("dim", a.thinking) : "";
    let left = base + turns + elapsed;
    let right = model + thinking;
    const fits = () => visibleWidth(left) + (right ? 1 + visibleWidth(right) : 0) <= width;
    if (!fits()) left = base + elapsed;
    if (!fits()) left = base;
    if (!fits()) right = model;
    if (!fits()) right = truncateToWidth(model, Math.max(0, width - visibleWidth(base) - 1), "…");
    if (!right) return truncateToWidth(left, width, "…");
    return left + " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right))) + right;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.x < 0 || event.y < 0 || event.x >= event.width || event.y >= event.height) return;
    if (event.type !== "wheel") {
      if (this.linkStart === undefined || this.store.isSelecting()) return;
      return this.links?.handleMouse({ ...event, y: event.y - this.linkStart, height: event.height - this.linkStart });
    }
    if (!event.wheelDelta || event.y >= this.agentRows) return;
    const count = this.store.snapshot().length;
    if (!this.visibleCapacity || count <= this.visibleCapacity) return;
    const limit = count - this.visibleCapacity;
    const previous = this.offset;
    this.offset = Math.max(0, Math.min(limit, this.offset + event.wheelDelta));
    return { handled: true, render: this.offset !== previous };
  }

  private build(width: number): string[] {
    const agents = this.showAgents ? this.store.snapshot() : [];
    this.linkStart = undefined;
    this.frameLinks = this.linksSource?.() ?? [];
    const selecting = this.store.isSelecting();
    const linkRow = !selecting && this.frameLinks.length > 0 ? this.links : undefined;
    if (!linkRow) this.links?.invalidate();
    if (agents.length === 0) {
      this.offset = 0; this.lastSelectedRunId = undefined;
      this.agentRows = this.visibleCapacity = 0;
      if (!linkRow) return [];
      this.linkStart = 0;
      return linkRow.render(width);
    }
    // With links, exactly three agents also need the overflow row. With no links
    // keep the existing three-agent dock, and retain the picker row while selecting.
    const maxRows = this.frameLinks.length > 0 ? 2 : this.maxVisible;
    const visibleCount = agents.length > maxRows ? Math.min(2, this.maxVisible - 1) : maxRows;
    this.visibleCapacity = visibleCount;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, agents.length - visibleCount)));
    const selected = this.store.selectedRunId();
    if (selected !== this.lastSelectedRunId && selected) {
      const index = orderFooterAgents(agents).findIndex(a => a.runId === selected);
      if (index >= 0 && index < this.offset) this.offset = index;
      else if (index >= this.offset + visibleCount) this.offset = index - visibleCount + 1;
    }
    this.lastSelectedRunId = selected;
    const model = buildFooterModel(agents, visibleCount, this.offset);
    const lines = model.visible.map((a) => this.agentLine(a, width, selecting, selected));
    if (model.overflow && selecting) {
      const direction = this.offset + visibleCount < agents.length ? "arrowDown" : "arrowUp";
      const index = selected ? orderFooterAgents(agents).findIndex(a => a.runId === selected) : -1;
      const left = this.theme.fg("muted", `${icon(this.theme.iconStyle, direction)} view more`)
        + (index < 0 ? "" : this.theme.fg("muted", " ") + this.theme.fg("dim", "·")
          + this.theme.fg("muted", ` ${index + 1}/${agents.length}`));
      const right = `${agents.length} subagents`;
      const padding = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
      lines.push(truncateToWidth(left + this.theme.fg("muted", padding + right), width, "…"));
    } else if (model.overflow) {
      const overflow = truncateToWidth(this.theme.fg("muted", `${agentGlyph(this.theme)} +${model.overflow.hidden} more`), width, "…");
      this.agentRows = lines.length + 1;
      if (linkRow) {
        this.linkStart = lines.length;
        lines.push(...linkRow.render(width, overflow));
      } else lines.push(overflow);
      return lines;
    }
    this.agentRows = lines.length;
    if (linkRow) {
      this.linkStart = lines.length;
      lines.push(...linkRow.render(width));
    }
    return lines.map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width, "…") : l));
  }

  hasVisibleChange(width: number): boolean {
    const next = this.build(width);
    const d = diffLines(this.cachedLines, next);
    const changed = this.cachedWidth !== width || hasChanges(d);
    this.cachedLines = next;
    this.cachedWidth = width;
    return changed;
  }

  render(width: number): string[] {
    // Always rebuild: the activity mark and elapsed time are time-derived, and pi may re-create the
    // widget instance (e.g. after an overlay closes) — a cached short-circuit would
    // then freeze the animation permanently. Rebuilding a few lines each paint is cheap.
    this.cachedLines = this.build(width);
    this.cachedWidth = width;
    return this.cachedLines;
  }

  invalidate(): void { this.cachedWidth = undefined; this.cachedLines = []; this.links?.invalidate(); }
}
