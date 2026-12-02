import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { AgentFooter, AgentList, AgentStore, AgentsTable, DockItems, renderAgentStatus, renderGridCell, type AgentSnapshot, type RunEvent, type RunRow } from "@spider/ui";
import { describe, expect, it } from "vitest";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { piTheme } from "./theme-adapter.js";
import { renderSpiderCall, renderSpiderResult, renderSubagentDone } from "../render-result.js";

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
function theme(mode: "truecolor" | "256color" = "truecolor", accent = "#82aaff") {
  const values: Record<string, string> = { ...colors, accent };
  const adapter = piTheme(new Theme(values as ConstructorParameters<typeof Theme>[0], values as ConstructorParameters<typeof Theme>[1], mode), "nerd", true);
  // Chalk disables attributes when Vitest has no TTY; color output still uses the real Pi theme.
  return { ...adapter, bold: (text: string) => `\x1b[1m${text}\x1b[22m`, italic: (text: string) => `\x1b[3m${text}\x1b[23m` };
}
function snapshot(role: string, status: AgentSnapshot["status"] = "running"): AgentSnapshot {
  return { runId: "robot-7854", name: "raven", agent: "worker", role, status, model: "vendor/fixture", thinking: "high",
    stepCount: 27, tokenCount: 0, startedAt: 0, activity: "spider exec: private output", recentActivity: [] };
}
function storeFor(a: AgentSnapshot): AgentStore {
  const row: RunRow = { id: a.runId, session_id: "s", name: a.name, agent: a.agent, role: a.role, status: a.status,
    model: a.model, thinking: a.thinking, started_at: 0, step_count: a.stepCount, token_count: 0 };
  let notify: ((event: RunEvent) => void) | undefined;
  const store = new AgentStore({ listActive: () => [row], getRun: () => row, subscribe: fn => { notify = fn; return () => {}; } }, () => 301000);
  store.start();
  notify?.({ runId: row.id, type: "tool_intent", summary: a.activity, ts: 1 } as RunEvent);
  return store;
}
function views(a: AgentSnapshot, mode: "truecolor" | "256color" = "truecolor", accent = "#82aaff") {
  const t = theme(mode, accent), store = storeFor(a), now = 301000;
  const footer = new AgentFooter(store, t, { now: () => now }).render(180)[0]!;
  const table = new AgentsTable(store, { theme: t, height: () => 10, now: () => now, drill() {}, close() {}, requestRender() {} }).render(180);
  const list = new AgentList(store, t, { now: () => now }).render(180)[0]!;
  const grid = renderGridCell(t, { agent: a, width: 180, height: 2, focused: false, pinned: false, now });
  store.stop();
  return { footer, table, list, grid };
}

it.each([
  ["truecolor", "\x1b[38;2;130;170;255m"],
  ["256color", "\x1b[38;5;111m"],
] as const)("keeps a fixed dock icon colour under a different accent in %s", (mode, blue) => {
  const t = theme(mode, "#ff5555");
  const store = storeFor(snapshot("worker"));
  try {
    const dockItems = new DockItems();
    dockItems.update({ key: "mail", text: "mail", icon: "*", color: "#82aaff" });
    dockItems.update({ key: "clock", text: "clock", icon: "+", color: "accent" });
    const footer = new AgentFooter(store, t, { dockItems, showAgents: false });
    expect(footer.render(80)[0]).toBe(`${t.fg("accent", "+")} ${t.fg("muted", "clock")}   ${blue}*\x1b[39m ${t.fg("muted", "mail")}`);
  } finally { store.stop(); }
});

describe("agent role presentation", () => {
  it.each([
    ["#82aaff", "worker", "130;170;255"],
    ["#ff5555", "worker", "255;85;85"],
    ["#ff5555", "reviewer", "255;184;108"],
    ["#8be9fd", "worker", "139;233;253"],
    ["#8be9fd", "scout", "130;170;255"],
    ["#8ce8fc", "scout", "130;170;255"],
    ["#72c9d8", "scout", "139;233;253"],
    ["#bd93f9", "planner", "130;170;255"],
    ["#ffb86c", "reviewer", "130;170;255"],
    ["#c792ea", "planner", "130;170;255"],
    ["#ff92df", "watcher", "130;170;255"],
    ["#d6acff", "bespoke", "130;170;255"],
  ])("renders %s accent for %s across the dock, table, grid, and cards", (accent, role, rgb) => {
    const a = snapshot(role);
    const rendered = views(a, "truecolor", accent);
    const cardColors: Record<string, string> = { ...colors, accent };
    const pi = new Theme(cardColors as ConstructorParameters<typeof Theme>[0], cardColors as ConstructorParameters<typeof Theme>[1], "truecolor");
    const result = renderSpiderResult({ details: { run: { agent: role, name: "raven", status: "running" } } }, {}, pi, { args: { action: "run" } }).render(180);
    const title = renderSpiderCall({ action: "run" }, pi, { titleDetails: [{ text: role, agent: true }] }).render(180);
    const done = renderSubagentDone({ details: { agent: role, name: "raven", status: "done" } }, {}, pi).render(180);
    const label = new RegExp(`\\x1b\\[38;2;${rgb}m(?:\\x1b\\[[0-9;]*m)*${role}`);
    for (const lines of [[rendered.footer], [rendered.list], rendered.table, rendered.grid, result, title, done]) {
      expect(lines.some(line => label.test(line))).toBe(true);
    }
  });

  it("maps the cyan accent to terminal palette colors in 256-color mode", () => {
    const worker = views(snapshot("worker"), "256color", "#8be9fd");
    const scout = views(snapshot("scout"), "256color", "#8be9fd");
    for (const line of [worker.footer, worker.list, worker.grid[0]]) expect(line).toContain("\x1b[38;5;117m");
    for (const line of [scout.footer, scout.list, scout.grid[0]]) expect(line).toContain("\x1b[38;5;111m");
  });

  it("recolors already-mounted rows and invalidated cards when the live theme changes and restores", () => {
    let current = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
    const live = new Proxy({} as Theme, { get: (_target, key) => Reflect.get(current, key, current) });
    const store = storeFor(snapshot("worker"));
    const footer = new AgentFooter(store, piTheme(live), { now: () => 301000 });
    const card = renderSpiderResult({ details: { run: { agent: "worker", name: "raven", status: "running" } } }, {}, live, { args: { action: "run" } });
    const title = renderSpiderCall({ action: "run" }, live, { titleDetails: [{ text: "worker", agent: true }] });
    const done = renderSubagentDone({ details: { agent: "worker", name: "raven", status: "done" } }, {}, live);
    const components = [footer, card, title, done];
    const rendered = () => components.flatMap(component => component.render(180)).join("\n");
    const invalidate = () => components.forEach(component => component.invalidate?.());
    expect(rendered().split("\x1b[38;2;130;170;255mworker")).toHaveLength(5);
    const red: Record<string, string> = { ...colors, accent: "#ff5555" };
    current = new Theme(red as ConstructorParameters<typeof Theme>[0], red as ConstructorParameters<typeof Theme>[1], "truecolor");
    invalidate();
    expect(rendered().split("\x1b[38;2;255;85;85mworker")).toHaveLength(5);
    current = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
    invalidate();
    expect(rendered().split("\x1b[38;2;130;170;255mworker")).toHaveLength(5);
    store.stop();
  });
  it("puts the italic role before the bold name and removes activity from the footer", () => {
    const { footer, list } = views(snapshot("reviewer"));
    const plain = stripTerminalSequences(footer);
    expect(plain).toMatch(/reviewer raven · 27 turns · 5m1s$/);
    expect(plain).not.toContain("private output");
    expect(footer).toMatch(/\x1b\[3m[^]*reviewer[^]*\x1b\[23m/u);
    expect(footer).toMatch(/\x1b\[1m[^]*raven[^]*\x1b\[22m/u);
    expect(stripTerminalSequences(list)).toContain("reviewer raven · fixture · high · 27 turns · 5m1s");
  });

  it.each([
    ["worker", "130;170;255", 111], ["reviewer", "255;184;108", 215],
    ["scout", "139;233;253", 117], ["planner", "199;146;234", 176],
    ["watcher", "255;146;223", 212], ["bespoke", "214;172;255", 183],
    ["researcher", "214;172;255", 183], ["oracle", "214;172;255", 183],
    ["constructor", "214;172;255", 183], ["__proto__", "214;172;255", 183],
  ])("uses the %s accent in footer, list and grid", (role, rgb, index) => {
    const lines = views(snapshot(role));
    const ansi = `\x1b[38;2;${rgb}m`;
    for (const row of [lines.footer, lines.list]) expect(row.split(ansi).length - 1).toBeGreaterThanOrEqual(2);
    expect(lines.grid[0]).toContain(ansi);
    expect(lines.grid[1]).toContain(ansi);
    const narrow = views(snapshot(role), "256color");
    for (const row of [narrow.footer, narrow.list, ...narrow.grid]) {
      expect(row).toContain(`\x1b[38;5;${index}m`);
      expect(row).not.toContain("\x1b[38;2;");
    }
  });

  it.each(["text", "nerd"] as const)("pulses the %s fallback marker toward its role color", iconStyle => {
    const t = { ...theme(), iconStyle, spiderGlyphs: false };
    const agent = { ...snapshot("reviewer"), runId: "stock-3023" };
    const start = renderAgentStatus(t, agent, 0);
    const half = renderAgentStatus(t, agent, 450);
    const peak = renderAgentStatus(t, agent, 900);
    expect(start).toContain("\x1b[38;2;155;155;156m");
    expect(peak).toContain("\x1b[38;2;255;184;108m");
    expect(half).not.toBe(start);
    expect(half).not.toBe(peak);
    if (iconStyle === "text") expect(stripTerminalSequences(peak)).toBe("◇");
  });

  it.each([["done", "80;250;123"], ["failed", "255;110;110"], ["cancelled", "255;203;107"]] as const)
    ("keeps the %s status color independently of the reviewer role", (status, rgb) => {
      const a = snapshot("reviewer", status);
      const result = views(a);
      expect(result.footer).toBeUndefined();
      for (const row of [result.table.find(line => line.includes("raven")), result.list, result.grid[0]]) {
        expect(row).toContain(`\x1b[38;2;${rgb}m`);
      }
      expect(result.table.find(line => line.includes("raven"))).toContain("\x1b[38;2;255;184;108m");
    });
});
