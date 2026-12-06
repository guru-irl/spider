import { truncateToWidth, visibleWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { DecisionLinks, type DockLink } from "../decisions/links.js";
import type { Component } from "../component";
import { diffLines, hasChanges } from "./diff";
import { agentGlyph, isAgentActive, renderAgentStatus, renderRoleAccent, renderRoleLabel } from "./types";
import type { AgentSnapshot, ThemeAdapter } from "./types";
import type { AgentStore } from "./store";
import type { DockItems } from "./dock-items";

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
  const turns = a.stepCount === 1 ? "1 turn" : `${a.stepCount} turns`;
  const model = shortModel(a.model, t.modelName);
  const sep = t.fg("dim", "·");
  const parts = [
    renderRoleLabel(t, a.role ?? a.agent),
    t.fg("toolTitle", t.bold(a.name)),
  ];
  if (model !== "—") parts.push(sep, t.fg("muted", model));
  if (a.thinking) parts.push(sep, t.fg("dim", a.thinking));
  parts.push(sep, t.fg("dim", turns), sep, t.fg("muted", agentElapsed(a, now)));
  return truncateToWidth(`${renderAgentStatus(t, a, now)} ${parts.join(" ")}`, width, "…");
}

const GAP = "   ";

export function agentElapsed(agent: AgentSnapshot, now: number): string {
  const { startedAt, endedAt } = agent;
  if (startedAt === undefined) return formatDuration(0);
  return formatDuration((endedAt ?? (isAgentActive(agent.status) ? now : startedAt)) - startedAt);
}

function singleAgent(theme: ThemeAdapter, agent: AgentSnapshot, now: number): string[] {
  const role = renderRoleLabel(theme, agent.role ?? agent.agent);
  const name = theme.fg("toolTitle", theme.bold(agent.name));
  const sep = theme.fg("dim", " · ");
  const base = `${renderAgentStatus(theme, agent, now)} ${role} ${name}${agent.status === "waiting" ? sep + theme.fg("muted", "waiting") : ""}`;
  const turns = theme.fg("dim", `${agent.stepCount} turn${agent.stepCount === 1 ? "" : "s"}`);
  const elapsed = theme.fg("muted", agentElapsed(agent, now));
  return [base + sep + turns + sep + elapsed, base + sep + elapsed, base];
}

function agentGroups(theme: ThemeAdapter, agents: AgentSnapshot[], now: number): string[] {
  const byRole = new Map<string, AgentSnapshot[]>();
  for (const agent of agents) {
    const role = agent.role ?? agent.agent;
    const group = byRole.get(role);
    if (group) group.push(agent);
    else byRole.set(role, [agent]);
  }
  const rank = (role: string) => role === "reviewer" ? 0 : role === "worker" ? 1 : 2;
  const groups = [...byRole].sort(([a, first], [b, second]) => second.length - first.length || rank(a) - rank(b) || a.localeCompare(b));
  const shown = groups.slice(0, 2);
  if (groups.length > 2) shown.push(["other", groups.slice(2).flatMap(([, group]) => group)]);
  return shown.map(([role, members]) => {
    const running = members.find(agent => agent.status === "running");
    const mark = running ? renderAgentStatus(theme, { ...running, role }, now) : renderRoleAccent(theme, role, agentGlyph(theme));
    const label = `${members.length} ${role}${members.length === 1 ? "" : "s"}`;
    return `${mark} ${renderRoleLabel(theme, role, label)}`;
  });
}

function fitDockItems(theme: ThemeAdapter, items: ReturnType<DockItems["snapshot"]>, room: number): string {
  const paint = (compact: boolean) => items.map(({ icon, color, text, short }) => {
    const glyph = !icon ? "" : color[0] === "#" ? (theme.fixedTint?.(color, icon) ?? theme.fg("muted", icon)) : theme.fg(color, icon);
    return (glyph ? glyph + " " : "") + theme.fg("muted", compact ? short ?? text : text);
  });
  const full = paint(false).join(GAP);
  if (visibleWidth(full) <= room) return full;
  const compact = paint(true);
  while (compact.length && visibleWidth(compact.join(GAP)) > room) compact.pop();
  return compact.join(GAP);
}

type FooterOptions = {
  now?: () => number;
  decisionLinks?: () => readonly DockLink[];
  dockItems?: DockItems;
  showAgents?: boolean;
  openAgents?: () => void;
};

export class AgentFooter implements Component {
  private readonly now: () => number;
  private readonly links: DecisionLinks;
  private cachedWidth?: number;
  private cachedLines: string[] = [];
  private linkRow = 0;
  private agentStart = 0;
  private agentEnd = 0;
  private pressed = false;

  constructor(private readonly store: AgentStore, private readonly theme: ThemeAdapter, private readonly opts: FooterOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.links = new DecisionLinks(theme);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") this.pressed = false;
    if (event.x < 0 || event.y < 0 || event.x >= event.width || event.y >= event.height) return;
    const link = this.links.handleMouse({ ...event, y: event.y - this.linkRow });
    if (link) return link;
    const open = this.opts.openAgents;
    if (!open || event.button !== "left" || event.shift || event.alt || event.ctrl) return;
    const hit = event.y === 0 && event.x >= this.agentStart && event.x < this.agentEnd;
    if (event.type === "press" && hit) { this.pressed = true; return { handled: true }; }
    if (event.type === "click") {
      const pressed = this.pressed;
      this.pressed = false;
      if (pressed && hit) { open(); return { handled: true }; }
    }
    return;
  }

  private build(width: number): string[] {
    this.linkRow = 0;
    this.agentStart = this.agentEnd = 0;
    const agents = this.opts.showAgents === false ? [] : this.store.snapshot().filter(agent => isAgentActive(agent.status));
    const links = this.opts.decisionLinks?.() ?? [];
    const now = this.now();
    const candidates = agents.length === 1 ? singleAgent(this.theme, agents[0]!, now) : undefined;
    const waiting = candidates ? [] : agents.filter(agent => agent.status === "waiting");
    const groups = candidates ? [] : agentGroups(this.theme, agents.filter(agent => agent.status !== "waiting"), now);
    if (waiting.length) groups.unshift(`${renderAgentStatus(this.theme, waiting[0]!, now)} ${this.theme.fg("muted", `${waiting.length} waiting`)}`);
    const base = candidates ? candidates[2]! : groups.join(GAP);
    const baseWidth = visibleWidth(base);
    const link = this.links.layout(width, links, base ? baseWidth + GAP.length : undefined);
    const room = link ? link.x - GAP.length : width;
    const items = fitDockItems(this.theme, this.opts.dockItems?.snapshot() ?? [], room - (base ? baseWidth + GAP.length : 0));
    const prefix = items && base ? items + GAP : items;
    const agentRoom = room - visibleWidth(prefix);
    let summary = candidates?.find(text => visibleWidth(text) <= agentRoom);
    if (!candidates) {
      while (groups.length > 1 && visibleWidth(groups.join(GAP)) > agentRoom) groups.pop();
      summary = groups.join(GAP);
    }
    summary ??= base;
    if (!prefix && !summary) return link ? [" ".repeat(link.x) + link.text] : [];
    const left = truncateToWidth(prefix + summary, width, "…");
    const leftWidth = visibleWidth(left);
    if (summary) {
      this.agentStart = visibleWidth(prefix);
      this.agentEnd = leftWidth;
    }
    if (!link) return [left];
    if (visibleWidth(prefix + summary) <= room) return [left + " ".repeat(link.x - leftWidth) + link.text];
    this.linkRow = 1;
    return [left, " ".repeat(link.x) + link.text];
  }

  hasVisibleChange(width: number): boolean {
    const next = this.build(width);
    const changed = this.cachedWidth !== width || hasChanges(diffLines(this.cachedLines, next));
    this.cachedLines = next;
    this.cachedWidth = width;
    return changed;
  }

  render(width: number): string[] {
    this.cachedLines = this.build(width);
    this.cachedWidth = width;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = [];
    this.agentStart = this.agentEnd = 0;
    this.pressed = false;
    this.links.invalidate();
  }
}
