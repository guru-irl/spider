import {
  matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth,
  type Component, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { renderDecisionFrame, type FrameBody } from "../decisions/screen-frame.js";
import { icon } from "../icons.js";
import { agentElapsed, shortModel } from "./footer.js";
import { orderFooterAgents } from "./footer-model.js";
import type { AgentStore } from "./store.js";
import {
  isAgentActive, renderAgentStatus, renderRoleLabel, type AgentSnapshot, type RunCostFormatter, type RunUsageCosts, type ThemeAdapter,
} from "./types.js";

type CloseReason = "escape" | "interrupt";
type AgentTablePorts = {
  theme: ThemeAdapter;
  height(): number;
  now?: () => number;
  requestRender(): void;
  drill(runId: string): void;
  close(reason: CloseReason): void;
  formatRunCost?: RunCostFormatter;
};

type Cells = Record<ColumnKey, string>;
type ColumnKey = "mark" | "role" | "name" | "turns" | "time" | "model" | "thinking" | "aic" | "task";
type Column = { key: ColumnKey; width: number; right?: true };
const DROP_ORDER: readonly ColumnKey[] = ["task", "aic", "thinking", "turns", "model"];
const OPTIONAL: readonly ColumnKey[] = ["model", "thinking", "aic", "task"];
const plain = (text: string) => stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu, " ").trim();
const pad = (width: number) => " ".repeat(Math.max(0, width));

function tableLayout(rows: Cells[], width: number) {
  const size = (key: ColumnKey, min: number, max = Infinity) =>
    Math.min(max, rows.reduce((largest, row) => Math.max(largest, visibleWidth(row[key])), min));
  let columns: Column[] = [
    { key: "mark", width: 2 },
    { key: "role", width: size("role", 8, 14) },
    { key: "name", width: size("name", 18, 24) },
    { key: "turns", width: size("turns", 5), right: true },
    { key: "time", width: size("time", 6), right: true },
    { key: "model", width: size("model", 16, 24) },
    { key: "thinking", width: size("thinking", 8, 10) },
    { key: "aic", width: size("aic", 5, 16), right: true },
    { key: "task", width: 18 },
  ];
  // An optional column that no agent fills (cost before calibration, say) only adds empty space.
  const blank = (text: string) => text === "" || text === "—";
  columns = columns.filter(col => !OPTIONAL.includes(col.key) || rows.some(row => !blank(row[col.key])));
  let gap = 2;
  let cursor = 2;
  const used = () => cursor + columns.reduce((sum, col) => sum + col.width, (columns.length - 1) * gap);
  for (const key of DROP_ORDER) {
    if (used() <= width) break;
    columns = columns.filter(col => col.key !== key);
  }
  if (used() > width) gap = 1;
  // In very narrow panes keep all required columns and shorten their contents.
  for (const [key, min] of [["name", 4], ["role", 4], ["name", 1], ["role", 1], ["time", 1], ["mark", 1]] as const) {
    const col = columns.find(col => col.key === key)!;
    col.width -= Math.max(0, Math.min(col.width - min, used() - width));
  }
  if (used() > width) { gap = 0; cursor = 1; }
  const task = columns.find(col => col.key === "task");
  if (task) task.width += Math.max(0, width - used());
  return { columns, gap, cursor };
}

function fitCell(text: string, { width, right }: Column): string {
  const cropped = truncateToWidth(text, width, "…");
  const space = pad(width - visibleWidth(cropped));
  return right ? space + cropped : cropped + space;
}

export class AgentsTable implements Component {
  private selected: string | undefined;
  private index = 0;
  private offset = 0;
  private pressed: string | undefined;
  private returnRow: AgentSnapshot | undefined;
  private hits: { top: number; left: number; right: number; ids: string[] } | undefined;
  private readonly now: () => number;
  private readonly costs = new WeakMap<RunUsageCosts, string>();

  constructor(private readonly store: AgentStore, private readonly ports: AgentTablePorts) {
    this.now = ports.now ?? Date.now;
  }

  invalidate(): void { this.hits = undefined; this.pressed = undefined; }

  keepReturnRow(run: AgentSnapshot | undefined): void {
    this.returnRow = run?.runId === this.selected ? run : undefined;
    this.invalidate();
  }

  private read(): AgentSnapshot[] {
    const rows = orderFooterAgents(this.store.snapshot());
    const returned = this.returnRow;
    if (returned) {
      if (rows.some(row => row.runId === returned.runId)) this.returnRow = undefined;
      else rows.splice(this.index, 0, returned);
    }
    const prior = rows.findIndex(row => row.runId === this.selected);
    this.select(rows, prior < 0 ? this.index : prior);
    return rows;
  }

  private select(rows: AgentSnapshot[], index: number): void {
    this.index = Math.max(0, Math.min(index, rows.length - 1));
    this.selected = rows[this.index]?.runId;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) { this.ports.close("escape"); return; }
    if (matchesKey(data, "ctrl+c")) { this.ports.close("interrupt"); return; }
    const delta = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
    const enter = matchesKey(data, "enter");
    if (!delta && !enter) return;
    const rows = this.read();
    if (!rows.length) return;
    if (enter && this.selected) this.ports.drill(this.selected);
    else if (delta) {
      const next = rows[(this.index + delta + rows.length) % rows.length];
      this.returnRow = undefined;
      this.selected = next?.runId;
      this.read();
      this.ports.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") this.pressed = undefined;
    const hits = this.hits;
    if (!hits || event.button !== "left" || event.shift || event.alt || event.ctrl || event.x < hits.left || event.x >= hits.right) return;
    const id = hits.ids[event.y - hits.top];
    if (event.type === "press" && id) { this.pressed = id; return { handled: true }; }
    if (event.type === "click") {
      const pressed = this.pressed;
      this.pressed = undefined;
      if (!id || id !== pressed) return;
      const rows = this.read();
      const index = rows.findIndex(row => row.runId === id);
      if (index < 0) return;
      if (this.selected === id) this.ports.drill(id);
      else { this.returnRow = undefined; this.select(rows, index); this.ports.requestRender(); }
      return { handled: true };
    }
    return;
  }

  private cost(agent: AgentSnapshot): string {
    if (agent.costText !== undefined) return agent.costText;
    const { usageCosts } = agent;
    const format = this.ports.formatRunCost;
    if (!usageCosts || !format) return "";
    let cost = this.costs.get(usageCosts);
    if (cost === undefined) {
      try { cost = format(usageCosts); } catch { cost = ""; }
      this.costs.set(usageCosts, cost);
    }
    return cost;
  }

  render(width: number): string[] {
    this.hits = undefined;
    const agents = this.read();
    const waiting = agents.filter(agent => agent.status === "waiting").length;
    const running = agents.filter(agent => isAgentActive(agent.status)).length - waiting;
    const done = agents.length - running - waiting;
    const subtitle = [running ? `${running} running` : "", waiting ? `${waiting} waiting` : "", done ? `${done} done` : ""].filter(Boolean).join(" · ");
    return renderDecisionFrame(width, this.ports, agents.length ? "Agents" : "No agents", subtitle, {
      beforeClose: [["↑↓", "agent"], ["Enter", "open"]], bottomShortcut: "Option+Shift+↑",
    }, rect => this.body(width, rect, agents));
  }

  private body(width: number, { top, height, margin }: FrameBody, agents: AgentSnapshot[]) {
    if (height <= 0 || !agents.length) return { rows: [], canScroll: false };
    const { theme } = this.ports;
    const now = this.now();
    const rowCount = Math.max(0, height - 1);
    this.offset = Math.max(0, Math.min(this.offset, agents.length - rowCount));
    if (this.index < this.offset) this.offset = this.index;
    else if (this.index >= this.offset + rowCount && rowCount > 0) this.offset = this.index - rowCount + 1;
    const visible = agents.slice(this.offset, this.offset + rowCount);
    const span = Math.max(1, width - margin * 2);
    const cells = agents.map((agent): Cells => ({
      mark: renderAgentStatus(theme, agent, now),
      role: plain(agent.role ?? agent.agent),
      name: plain(agent.name),
      turns: String(agent.stepCount),
      time: agentElapsed(agent, now),
      model: plain(shortModel(agent.model, theme.modelName)),
      thinking: plain(agent.thinking ?? ""),
      aic: plain(this.cost(agent)),
      task: plain(agent.task ?? ""),
    }));
    const { columns, gap, cursor } = tableLayout(cells, span);
    const prefix = pad(margin);
    const trim = (line: string) => truncateToWidth(line, span, "", true);
    const header = columns.map(col => fitCell(col.key === "mark" ? "" : col.key, col)).join(pad(gap));
    const rows = [prefix + theme.fg("dim", trim(pad(cursor) + header))];
    for (const [i, agent] of visible.entries()) {
      const values = cells[this.offset + i]!;
      const selected = agent.runId === this.selected;
      const content = columns.map(col => {
        const value = fitCell(values[col.key], col);
        switch (col.key) {
          case "mark": return value;
          case "role": return renderRoleLabel(theme, agent.role ?? agent.agent, value);
          case "name": return theme.fg(isAgentActive(agent.status) ? "toolTitle" : "dim", theme.bold(value));
          case "time": case "model": case "aic": return theme.fg("muted", value);
          default: return theme.fg("dim", value);
        }
      }).join(pad(gap));
      const marker = selected ? theme.fg("accent", icon(theme.iconStyle, "select")) + pad(cursor - 1) : pad(cursor);
      const line = trim(marker + content);
      rows.push(prefix + (selected ? theme.bg("selectedBg", line) : line));
    }
    this.hits = { top: top + 1, left: margin, right: margin + span, ids: visible.map(agent => agent.runId) };
    return { rows, canScroll: agents.length > rowCount };
  }
}
