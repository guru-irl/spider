import { describe, it, expect, vi } from "vitest";
import { AgentFooter } from "../agents/footer";
import { DockItems } from "../agents/dock-items";
import { AgentStore } from "../agents/store";
import type { RunRow, ThemeAdapter } from "../agents/types";
import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

const id: ThemeAdapter = { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s, glyph: "🕸" };
function row(o: Partial<RunRow>): RunRow {
  return { id: "r1", session_id: "s", agent: "worker", status: "running", step_count: 3, token_count: 120,
    started_at: 0, ...o };
}
function summary(rows: Partial<RunRow>[], theme = id, opts: ConstructorParameters<typeof AgentFooter>[2] = {}) {
  const items = rows.map((value, i) => row({ id: `run-${i}`, ...value }));
  const store = new AgentStore({ listActive: () => items, getRun: id => items.find(run => run.id === id), subscribe: () => () => {} }, () => 5000);
  store.start();
  return { store, footer: new AgentFooter(store, theme, { now: () => 5000, ...opts }) };
}

const roles = (...names: string[]) => names.map(role => ({ role }));
const decisionLinks = () => [
  { id: "decisions", label: "2 open decisions", open() {} },
  { id: "status", label: "status · 37m ago", open() {} },
] as const;

function mouse(type: "press" | "click", x: number, y = 0): TuiMouseEvent {
  return { type, x, y, width: 76, height: 2, button: "left", screenX: x, screenY: y, alt: false, ctrl: false, shift: false };
}

describe("agent summary", () => {
  it.each([
    [roles("watcher", "scout", "reviewer", "worker", "worker", "worker", "reviewer", "planner", "writer"), "◇ 3 workers   ◇ 2 reviewers   ◇ 4 others"],
    [roles("scout", "worker", "reviewer"), "◇ 1 reviewer   ◇ 1 worker   ◇ 1 other"],
    [roles("scout", "scout", "scout", "worker", "reviewer"), "◇ 3 scouts   ◇ 1 reviewer   ◇ 1 other"],
    [roles("writer", "proofreader", "planner"), "◇ 1 planner   ◇ 1 proofreader   ◇ 1 other"],
    [roles("writer", "writer"), "◇ 2 writers"],
  ] as const)("ranks roles for %j", (rows, expected) => {
    const { footer } = summary(rows);
    expect(footer.render(76)).toEqual([expected]);
  });

  it("counts queued and paused runs by role fallback and excludes every finished status, including pins", () => {
    const { footer, store } = summary([
      { agent: "worker", status: "queued" }, { agent: "worker", status: "paused" },
      { role: "reviewer", status: "failed", ended_at: 3000 },
      { role: "worker", status: "done", ended_at: 4000 },
      { role: "scout", status: "cancelled", ended_at: 4500 },
    ]);
    store.togglePin("run-2");
    expect(footer.render(76)).toEqual(["◇ 2 workers"]);
    const finished = summary([{ status: "done", ended_at: 4999 }]).footer;
    expect(finished.render(76)).toEqual([]);
  });

  it("colors and italicizes the count digits as well as each role word", () => {
    const theme: ThemeAdapter = {
      ...id, italic: text => `\x1b[3m${text}\x1b[23m`,
      roleTint: (hex, text) => `\x1b[38;2;${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(";")}m${text}\x1b[39m`,
    };
    const { footer } = summary(roles("reviewer", "worker", "worker", "scout"), theme);
    const [line] = footer.render(76);
    const prefix = (...rgb: number[]) => new RegExp(`(?:\\x1b\\[3m\\x1b\\[38;2;${rgb.join(";")}m|\\x1b\\[38;2;${rgb.join(";")}m\\x1b\\[3m)`);
    expect(line).toMatch(new RegExp(prefix(130, 170, 255).source + "2 workers"));
    expect(line).toMatch(new RegExp(prefix(255, 184, 108).source + "1 reviewer"));
    expect(line).toMatch(new RegExp(prefix(214, 172, 255).source + "1 other"));
  });

  it("animates groups that contain a running agent and keeps paused groups static", () => {
    let now = 0;
    const { footer } = summary([
      { role: "worker", status: "queued" }, { role: "worker", status: "running" }, { role: "reviewer", status: "paused" },
    ], { ...id, iconStyle: "nerd", spiderGlyphs: true }, { now: () => now });
    const marks = new Set<string>();
    for (; now < 3200; now += 80) {
      const [line] = footer.render(76);
      expect(line).toMatch(/\u{F167A} {2}1 reviewer$/u);
      marks.add(line!.split(" ")[0]!);
    }
    expect(marks.size).toBeGreaterThan(1);
  });

  it("keeps one agent's name, dropping turns before elapsed and never showing model or thinking", () => {
    const { footer } = summary([{ name: "scribe", model: "p/luna", thinking: "high" }]);
    expect(footer.render(76)).toEqual(["◇ worker scribe · 3 turns · 5s"]);
    expect(footer.render(22)).toEqual(["◇ worker scribe · 5s"]);
    expect(footer.render(18)).toEqual(["◇ worker scribe"]);
  });

  it.each([
    [76, /1 other +⚖ 2 decisions {4}≡ status · 37m ago$/u],
    [69, /1 other +⚖ 2 decisions {3}≡ 37m ago$/u],
    [56, /1 other +⚖ 2 {3}≡ 37m$/u],
    [43, /1 other +⚖ 2$/u],
    [40, /1 worker +⚖ 2$/u],
    [29, /1 reviewer +⚖ 2$/u],
  ] as const)("compacts links before dropping groups at %i columns", (width, expected) => {
    const { footer } = summary(roles("scout", "worker", "reviewer"), id, { decisionLinks });
    const lines = footer.render(width);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(expected);
    expect(visibleWidth(lines[0]!)).toBe(width);
  });

  it("opens from the agent text but leaves spacing and off-target clicks to Pi", () => {
    const openAgents = vi.fn();
    const { footer } = summary(roles("worker", "reviewer"), id, { decisionLinks, openAgents });
    footer.render(76);
    expect(footer.handleMouse(mouse("press", 2))?.handled).toBe(true);
    expect(openAgents).not.toHaveBeenCalled();
    expect(footer.handleMouse(mouse("click", 2))?.handled).toBe(true);
    expect(openAgents).toHaveBeenCalledTimes(1);
    for (const [x, y] of [[30, 0], [2, 1]] as const) {
      expect(footer.handleMouse(mouse("press", x, y))).toBeUndefined();
      expect(footer.handleMouse(mouse("click", x, y))).toBeUndefined();
    }
    expect(openAgents).toHaveBeenCalledTimes(1);
  });
});

describe("dock extension items", () => {
  const text = "mail · updates from a very long mailbox!";
  const short = "mail · 12 unread";
  const links = () => [{ id: "decisions", label: "decision · D2", open() {} }] as const;

  it.each([
    [120, `* ${text}   ◇ 1 reviewer   ◇ 1 worker`],
    [80, `* ${short}   ◇ 1 reviewer   ◇ 1 worker`],
    [60, "◇ 1 reviewer   ◇ 1 worker"],
    [40, "◇ 1 reviewer"],
  ] as const)("fits items before dropping groups at %i columns", (width, expected) => {
    const dockItems = new DockItems();
    dockItems.update({ key: "mail", icon: "*", text, short });
    const { footer } = summary(roles("reviewer", "worker"), id, { dockItems, decisionLinks: links });
    const pad = " ".repeat(width - visibleWidth(expected) - visibleWidth("⚖ decision · D2"));
    expect(footer.render(width)).toEqual([`${expected}${pad}⚖ decision · D2`]);
  });

  it("drops the rightmost item first and keeps full text when short text is absent", () => {
    const dockItems = new DockItems();
    dockItems.update({ key: "z", text: "background updates", order: 1 });
    dockItems.update({ key: "a", text: "mail" });
    const { footer } = summary(roles("reviewer", "worker"), id, { dockItems });
    expect(footer.render(56)).toEqual(["mail   background updates   ◇ 1 reviewer   ◇ 1 worker"]);
    expect(footer.render(37)).toEqual(["mail   ◇ 1 reviewer   ◇ 1 worker"]);
  });

  it("renders an item alone and paints its label muted, independently of its icon", () => {
    const dockItems = new DockItems();
    dockItems.update({ key: "mail", text: "mail", icon: "*", color: "warning" });
    const theme: ThemeAdapter = { ...id, fg: (token, text) =>
      token === "warning" ? `\x1b[33m${text}\x1b[39m` : token === "muted" ? `\x1b[90m${text}\x1b[39m` : text };
    const { footer } = summary([], theme, { dockItems });
    expect(footer.render(40)).toEqual(["\x1b[33m*\x1b[39m \x1b[90mmail\x1b[39m"]);
  });

  it("leaves item clicks unhandled while claiming agent and decision clicks", () => {
    const dockItems = new DockItems();
    dockItems.update({ key: "mail", text: "mail" });
    const openAgents = vi.fn(), open = vi.fn();
    const { footer } = summary(roles("reviewer", "worker"), id, {
      dockItems, openAgents, decisionLinks: () => [{ ...links()[0], open }],
    });
    footer.render(76);
    for (const x of [1, 5]) {
      expect(footer.handleMouse(mouse("press", x))).toBeUndefined();
      expect(footer.handleMouse(mouse("click", x))).toBeUndefined();
    }
    expect(openAgents).not.toHaveBeenCalled();
    expect(footer.handleMouse(mouse("press", 7))).toEqual({ handled: true });
    expect(footer.handleMouse(mouse("click", 7))).toEqual({ handled: true });
    expect(openAgents).toHaveBeenCalledTimes(1);
    expect(footer.handleMouse(mouse("press", 75))).toEqual({ handled: true });
    expect(footer.handleMouse(mouse("click", 75))).toEqual({ handled: true });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("has no visible change when a re-send cleans to the same item", () => {
    const dockItems = new DockItems();
    dockItems.update({ key: "mail", text: "mail" });
    const { footer } = summary([], id, { dockItems });
    expect(footer.hasVisibleChange(60)).toBe(true);
    dockItems.update({ key: "mail", text: "  mail  " });
    expect(footer.hasVisibleChange(60)).toBe(false);
    dockItems.update({ key: "mail", text: "new mail" });
    expect(footer.hasVisibleChange(60)).toBe(true);
  });
});

describe("AgentFooter", () => {
  it("renders empty when there are no agents or decision links", () => {
    expect(summary([]).footer.render(40)).toEqual([]);
  });

  it("hasVisibleChange is false when nothing changed between frames", () => {
    const { footer } = summary([{ name: "scribe" }]);
    expect(footer.hasVisibleChange(60)).toBe(true);
    expect(footer.hasVisibleChange(60)).toBe(false);
  });
});
