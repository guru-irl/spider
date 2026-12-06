// packages/host/src/__tests__/agents-ui.test.ts
import { describe, it, expect, vi, afterEach } from "vitest";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { controlConfig } from "../control";
import { mountAgentsUI, registerDockItems } from "../agents/mount";
import { EventEmitter } from "node:events";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openDb, migrate, bus, type Db } from "@spider/db-core";
import { stripTerminalSequences, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { scratchDbPath, cleanupScratch } from "@spider/db-core/testutil";
import { installAgentsUI, registerAgentsUI } from "../agents/agents-ui";
import { agentsHostFixture } from "./fixtures/agents-host";

const opened: { close(): void }[] = [];
const closeHarnesses: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeHarnesses.splice(0).reverse()) await close();
  for (const d of opened) d.close(); opened.length = 0; cleanupScratch();
});

function fakeUi() {
  const widgets = new Map<string, unknown>();
  return {
    widgets,
    setWidget: vi.fn((k: string, v: unknown) => { if (v === undefined) widgets.delete(k); else widgets.set(k, v); }),
    custom: vi.fn(),
    requestRender: vi.fn(),
    notify: vi.fn(),
    theme: { fg: (_t: string, s: string) => s, bg: (_t: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => s },
  };
}

function seededDb(name: string, count = 2): Db {
  const db = openDb(scratchDbPath(name)); opened.push(db); migrate(db, "project");
  const insert = db.prepare(`INSERT INTO runs (id, session_id, agent, name, status, step_count, token_count, started_at)
    VALUES (?, 's', 'worker', ?, 'running', 1, 0, ?)`);
  for (let i = 1; i <= count; i++) insert.run(`r${i}`, i === 1 ? "one" : "two", i);
  return db;
}

function realCustomHarness(db: Db, options: { mode?: "regular" | "fullscreen"; documentRows?: number; modelName?: (id: string) => string | undefined; formatRunCost?: () => string; showFooter?: boolean } = {}) {
  const h = agentsHostFixture(options);
  const pi = { registerShortcut: vi.fn(), registerCommand: vi.fn() };
  const registration = registerAgentsUI(pi);
  const dispose = installAgentsUI(pi, { ui: h.ui } as never, { db, sessionId: "s", registration,
    modelName: options.modelName, formatRunCost: options.formatRunCost, showFooter: options.showFooter });
  const start = async () => { void registration.open(); await h.settle(); };
  closeHarnesses.push(async () => { dispose(); await h.settle(); h.close(); });
  return { ...h, dispose, start, pi };
}

describe("installAgentsUI", () => {
  it("shortcut and command target the current install, not a stale closure", async () => {
    const db = openDb(scratchDbPath("aui-reinst")); opened.push(db); migrate(db, "project");
    db.prepare(`INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at)
                VALUES ('r1','s2','worker','running',1,0,0)`).run();
    
    // A single activation owns the registration across session_start remounts.
    const pi = { registerShortcut: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
    
    const registration = registerAgentsUI(pi);

    // First install with ui1
    const ui1 = fakeUi();
    const dispose1 = installAgentsUI(pi as never, { ui: ui1 } as never, { db, sessionId: "s1", registration });
    
    // Check if shortcut was registered
    expect(pi.registerShortcut).toHaveBeenCalledTimes(1);
    // regression guard: must use a non-conflicting chord (ctrl+g alone is pi's
    // built-in app.editor.external, which makes pi SKIP our registration).
    expect(pi.registerShortcut.mock.calls[0][0]).toBe("alt+shift+up");
    const handler = pi.registerShortcut.mock.calls[0][1].handler;
    
    // Second install with ui2 (simulating session_start re-fire with same pi)
    const ui2 = fakeUi();
    const dispose2 = installAgentsUI(pi as never, { ui: ui2 } as never, { db, sessionId: "s2", registration });
    
    // Shortcut should not be registered again
    expect(pi.registerShortcut).toHaveBeenCalledTimes(1);
    
    // After fix: handler should call current (ui2) install's openGrid, not the stale closure
    handler({});
    
    // openGrid is async but calls ui.custom synchronously at the start
    // Wait a tick for the async call to begin
    await new Promise(resolve => setImmediate(resolve));
    
    // After fix: ui2.custom should be called (current install)
    expect(ui2.custom).toHaveBeenCalled();
    expect(ui1.custom).not.toHaveBeenCalled();
    
    dispose1();
    dispose2();
  });

  it("mounts a footer widget when an agent is active and clears on dispose", () => {
    const db = openDb(scratchDbPath("aui")); opened.push(db); migrate(db, "project");
    db.prepare(`INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at)
                VALUES ('r1','s','worker','running',1,10,0)`).run();
    const ui = fakeUi();
    const pi = { registerShortcut: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
    const dispose = installAgentsUI(pi as never, { ui } as never, { db, sessionId: "s" });
    expect(ui.setWidget).toHaveBeenCalledWith("spider-agents", expect.anything(), { placement: "aboveEditor" });
    dispose();
    expect(ui.setWidget).toHaveBeenLastCalledWith("spider-agents", undefined);
  });

  it("does not mount a footer when there are zero agents", () => {
    const db = openDb(scratchDbPath("aui0")); opened.push(db); migrate(db, "project");
    const ui = fakeUi();
    const pi = { registerShortcut: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
    const dispose = installAgentsUI(pi as never, { ui } as never, { db, sessionId: "s" });
    expect(ui.widgets.has("spider-agents")).toBe(false);
    dispose();
  });


});

function tableRows(h: ReturnType<typeof realCustomHarness>, width = 120): string[] {
  return h.focused()?.render(width).map(stripTerminalSequences).map(row => row.trimEnd()) ?? [];
}

it.each(["fullscreen", "regular"] as const)("Option+Shift+Up covers the %s terminal and Esc restores chat", async mode => {
  const h = realCustomHarness(seededDb(`aui-cover-${mode}`, 2), { mode, documentRows: 2 });
  const [, shortcut] = h.pi.registerShortcut.mock.calls.find(([key]) => key === "alt+shift+up")!;
  void shortcut.handler({});
  await h.settle();
  const body = tableRows(h);
  expect(body[0]?.trim()).toBe("Agents · 2 running");
  expect(body).toHaveLength(40);
  expect(body.findIndex(row => row.includes("Open from chat: Option+Shift+↑"))).toBeGreaterThan(0);
  expect(body.join("\n")).toContain("↑↓ agent   Enter open   Esc close");
  const terminal = h.view.terminal.screen().join("\n");
  expect(terminal).toContain("Agents · 2 running");
  expect(terminal).not.toContain("[editor]");
  await h.send("\x1b");
  expect(h.focused()).toBe(h.view.editor);
});

it("opens the table from the compact dock but ignores a click after its text", async () => {
  const h = realCustomHarness(seededDb("aui-dock-click", 2));
  const footer = h.ui.widgets.get("spider-agents")! as Component & { handleMouse(event: TuiMouseEvent): unknown };
  footer.render(120);
  const event: TuiMouseEvent = { type: "press", button: "left", x: 80, y: 0, width: 120, height: 1,
    screenX: 80, screenY: 0, shift: false, alt: false, ctrl: false };
  expect(footer.handleMouse(event)).toBeUndefined();
  expect(footer.handleMouse({ ...event, type: "click" })).toBeUndefined();
  expect(h.stack()).toHaveLength(0);
  const press = { ...event, x: 1, screenX: 1 };
  expect(footer.handleMouse(press)).toMatchObject({ handled: true });
  expect(footer.handleMouse({ ...press, type: "click" })).toMatchObject({ handled: true });
  await h.settle();
  expect(tableRows(h)[0]?.trim()).toBe("Agents · 2 running");
});

it("aligns table columns, freezes finished time, and drops optional columns in order", async () => {
  const db = seededDb("aui-table-layout", 2);
  const now = Date.now();
  db.prepare("UPDATE runs SET role = 'reviewer', name = 'setup-review', ended_at = ?, started_at = ?, status = 'done', step_count = 22, model = 'p/claude-opus', thinking = 'high', task = ? WHERE id = 'r1'")
    .run(now - 100, now - 60_100, "Review the layout and report any long or wrapped task text. ".repeat(4));
  db.prepare("UPDATE runs SET started_at = ?, model = 'p/luna', thinking = 'low' WHERE id = 'r2'").run(now - 500);
  const h = realCustomHarness(db, { formatRunCost: () => "60 AIC", modelName: id => id === "p/claude-opus" ? "Claude Opus" : undefined });
  await h.start();
  const rows = tableRows(h);
  expect(rows[0]?.trim()).toBe("Agents · 1 running · 1 done");
  const header = rows.find(row => /^\s*role\s+name/u.test(row))!;
  expect(header.trim().split(/\s+/u)).toEqual(["role", "name", "turns", "time", "model", "thinking", "aic", "task"]);
  const finished = rows.find(row => row.includes("setup-review"))!;
  const active = rows.find(row => /\btwo\b/u.test(row))!;
  expect(rows.indexOf(active)).toBeLessThan(rows.indexOf(finished));
  expect(finished.trim()).toMatch(/^✓ +reviewer +setup-review +22 +1m0s +Claude Opus +high +60(?: AIC)? +Review.*…$/u);
  expect(finished.indexOf("setup-review")).toBe(header.indexOf("name"));
  expect(finished.indexOf("22") + 1).toBe(header.indexOf("turns") + 4);
  expect(finished.indexOf("1m0s") + 3).toBe(header.indexOf("time") + 3);
  expect(active).toMatch(/▸ ◇ +worker +two +1 +\d+s +luna +low/u);
  const seen: string[] = [];
  for (let width = 120; width >= 18; width--) {
    const screen = tableRows(h, width);
    expect(screen.every(row => visibleWidth(row) <= width)).toBe(true);
    const heading = screen.find(row => /^\s*(role|rol…)\s+nam/u.test(row));
    const optional = heading?.match(/\b(turns|model|thinking|aic|task)\b/gu)?.join(" ") ?? "";
    if (optional !== seen.at(-1)) seen.push(optional);
  }
  expect(seen).toEqual(["turns model thinking aic task", "turns model thinking aic", "turns model thinking", "turns model", "model", ""]);
});

it("hides optional columns that no agent fills", async () => {
  const db = seededDb("aui-table-blank", 2);
  db.prepare("UPDATE runs SET task = 'Cover low stock.' WHERE id = 'r1'").run();
  const h = realCustomHarness(db);
  await h.start();
  const rows = tableRows(h);
  const header = rows.find(row => /^\s*role\s+name/u.test(row))!;
  expect(header.trim().split(/\s+/u)).toEqual(["role", "name", "turns", "time", "task"]);
  expect(rows.join("\n")).not.toContain("—");
  expect(rows.find(row => row.includes("one"))).toContain("Cover low stock.");
});

it("selects a neighbour as a run vanishes", async () => {
  const db = seededDb("aui-table-vanish", 2);
  const h = realCustomHarness(db);
  await h.start();
  expect(tableRows(h).find(row => row.includes("▸"))).toContain("two");
  await h.send("\x1b[B");
  expect(tableRows(h).find(row => row.includes("▸"))).toContain("one");
  db.prepare("UPDATE runs SET status = 'done', ended_at = ? WHERE id = 'r1'").run(Date.now() - 20_000);
  bus.emit({ sessionId: "s", runId: "r1", ts: Date.now(), type: "status" });
  await h.settle();
  expect(tableRows(h).find(row => row.includes("▸"))).toContain("two");
  expect(tableRows(h).join("\n")).not.toContain(" one ");
  await h.send("\x1b");
  expect(h.focused()).toBe(h.view.editor);
});

it("has a visible empty state and no input trap after the last run disappears", async () => {
  const db = seededDb("aui-table-empty", 1);
  const h = realCustomHarness(db);
  await h.start();
  db.prepare("UPDATE runs SET status = 'done', ended_at = ? WHERE id = 'r1'").run(Date.now() - 20_000);
  bus.emit({ sessionId: "s", runId: "r1", ts: Date.now(), type: "status" });
  await h.settle();
  expect(tableRows(h)[0]?.trim()).toBe("No agents");
  await h.send("\r");
  expect(h.stack()).toHaveLength(1);
  await h.send("\x1b");
  expect(h.focused()).toBe(h.view.editor);
  await h.start();
  expect(tableRows(h)[0]?.trim()).toBe("No agents");
});

it("expires the last finished run and repaints without another run event", async () => {
  vi.useFakeTimers();
  try {
    const db = seededDb("aui-table-tick", 1);
    const h = realCustomHarness(db);
    await h.start();
    const now = Date.now();
    db.prepare("UPDATE runs SET status = 'done', ended_at = ?, started_at = ? WHERE id = 'r1'").run(now, now - 7_000);
    bus.emit({ sessionId: "s", runId: "r1", ts: now, type: "status" });
    await h.settle();
    expect(tableRows(h)[0]?.trim()).toBe("Agents · 1 done");
    expect(tableRows(h).find(row => /\bone\b/u.test(row))).toContain("7s");
    const request = vi.spyOn(h.view.tui, "requestRender");
    try {
      vi.advanceTimersByTime(10_100);
      expect(request).toHaveBeenCalled();
      await h.settle();
      expect(tableRows(h)[0]?.trim()).toBe("No agents");
    } finally { request.mockRestore(); }
  } finally { vi.useRealTimers(); }
});

it("keeps the active footer mounted while the table is open (#50)", async () => {
  const db = openDb(scratchDbPath("aui-suppress")); opened.push(db); migrate(db, "project");
  db.prepare(`INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at)
              VALUES ('r1','s','worker','running',1,0,0)`).run();
  const ui = fakeUi();
  let resolveCustom!: () => void;
  ui.custom.mockReturnValue(new Promise<void>((r) => { resolveCustom = () => r(); }));
  const pi = { registerShortcut: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
  const registration = registerAgentsUI(pi);
  const dispose = installAgentsUI(pi, { ui }, { db, sessionId: "s", registration });
  expect(ui.widgets.has("spider-agents")).toBe(true);   // footer mounted while an agent is active
  const p = registration.open();
  expect(ui.widgets.has("spider-agents")).toBe(true);   // STILL mounted while the selector is open (static)
  resolveCustom();
  await p;
  expect(ui.widgets.has("spider-agents")).toBe(true);   // and after it closes
  dispose();
});

it("repeated entry commands cannot stack Agents covers", async () => {
  const h = realCustomHarness(seededDb("aui-repeated", 1));
  const [, shortcut] = h.pi.registerShortcut.mock.calls.find(([key]) => key === "alt+shift+up")!;
  const [, command] = h.pi.registerCommand.mock.calls.find(([name]) => name === "agents")!;
  void shortcut.handler({});
  void shortcut.handler({});
  await h.settle();
  const focus = h.focused();
  void command.handler("");
  await h.settle();
  expect(h.ui.custom).toHaveBeenCalledTimes(1);
  expect(h.stack()).toHaveLength(1);
  expect(h.focused()).toBe(focus);
  await h.send("\x1b");
  expect(h.stack()).toHaveLength(0);
  expect(h.focused()).toBe(h.view.editor);
});

it("opens the table from /agents with the dock disabled", async () => {
  const h = realCustomHarness(seededDb("aui-table-without-dock", 1), { showFooter: false });
  const [, command] = h.pi.registerCommand.mock.calls.find(([name]) => name === "agents")!;
  expect(h.ui.widgets.has("spider-agents")).toBe(false);
  void command.handler();
  await h.settle();
  expect(tableRows(h)[0]?.trim()).toBe("Agents · 1 running");
  await h.send("\u001b");
  expect(h.focused()).toBe(h.view.editor);
});

function dockFixtureCwd() {
  const root = dirname(scratchDbPath("dock-config-root"));
  const cwd = mkdtempSync(join(root, "dock-"));
  execFileSync("git", ["init", "-q"], { cwd });
  return cwd;
}

function dockHost() {
  const lifecycle = new EventEmitter();
  const pi = {
    events: createEventBus(),
    on: lifecycle.on.bind(lifecycle) as unknown as ExtensionAPI["on"],
    registerShortcut: vi.fn(), registerCommand: vi.fn(),
  };
  const dockItems = registerDockItems(pi);
  if (!dockItems) throw new Error("Dock events did not register");
  return { pi, lifecycle, dockItems };
}

it("keeps the dock bridge harmless when the event bus throws", () => {
  const lifecycle = new EventEmitter();
  const fail = () => { throw new Error("fixture bus failed"); };
  const pi = { events: { on: fail, emit: fail }, on: lifecycle.on.bind(lifecycle) as unknown as ExtensionAPI["on"] };
  try {
    expect(registerDockItems(pi as never)).toBeDefined();
    expect(() => lifecycle.emit("session_start", { reason: "startup" })).not.toThrow();
  } finally { lifecycle.emit("session_shutdown", { reason: "quit" }); }
});

it("syncs publishers at session_start and mounts their items without active agents", () => {
  const { pi, lifecycle, dockItems } = dockHost();
  const db = seededDb("aui-dock-events", 0);
  const h = agentsHostFixture();
  const cwd = dockFixtureCwd();
  const dispose = mountAgentsUI(pi, { ui: h.ui } as never, { db, sessionId: "s", cwd, dockItems });
  try {
    expect(h.ui.widgets.has("spider-agents")).toBe(false);
    const synced = vi.fn((_payload: unknown) => {
      pi.events.emit("spider:dock-item", { key: "mail", text: "mail · 3 unread" });
    });
    pi.events.on("spider:dock-sync", synced);
    lifecycle.emit("session_start", { reason: "startup" });
    expect(synced).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(h.ui.widgets.get("spider-agents")?.render(120).map(stripTerminalSequences)).toEqual(["mail · 3 unread"]);

    const repaint = vi.spyOn(h.view.tui, "requestRender");
    pi.events.emit("spider:dock-item", "mail");
    pi.events.emit("spider:dock-item", { key: "mail", text: " mail ·  3 unread " });
    try {
      expect(repaint).not.toHaveBeenCalled();
      expect(h.ui.widgets.get("spider-agents")?.render(120).map(stripTerminalSequences)).toEqual(["mail · 3 unread"]);
      pi.events.emit("spider:dock-item", { key: "mail", text: "mail · 4 unread" });
      expect(repaint).toHaveBeenCalledTimes(1);
    } finally { repaint.mockRestore(); }
    expect(h.ui.widgets.get("spider-agents")?.render(120).map(stripTerminalSequences)).toEqual(["mail · 4 unread"]);
    pi.events.emit("spider:dock-item", { key: "mail", text: null });
    expect(h.ui.widgets.has("spider-agents")).toBe(false);
  } finally {
    dispose(); lifecycle.emit("session_shutdown", { reason: "quit" }); h.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("preserves items across replacement sessions but clears them on reload", () => {
  const first = dockHost();
  first.lifecycle.emit("session_start", { reason: "startup" });
  first.pi.events.emit("spider:dock-item", { key: "mail", text: "pending mail" });
  first.lifecycle.emit("session_shutdown", { reason: "new" });
  first.pi.events.emit("spider:dock-item", { key: "mail", text: "stale event" });

  const db = seededDb("aui-dock-replacement", 0);
  const second = dockHost();
  const h = agentsHostFixture();
  const cwd = dockFixtureCwd();
  const dispose = mountAgentsUI(second.pi, { ui: h.ui } as never, {
    db, sessionId: "s2", cwd, dockItems: second.dockItems,
  });
  try {
    const sync = vi.fn();
    second.pi.events.on("spider:dock-sync", sync);
    second.lifecycle.emit("session_start", { reason: "new" });
    expect(sync).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(h.ui.widgets.get("spider-agents")?.render(120).map(stripTerminalSequences)).toEqual(["pending mail"]);
  } finally {
    dispose(); second.lifecycle.emit("session_shutdown", { reason: "reload" }); h.close();
    rmSync(cwd, { recursive: true, force: true });
  }

  const reloaded = dockHost();
  try {
    reloaded.lifecycle.emit("session_start", { reason: "reload" });
    expect(reloaded.dockItems.snapshot()).toEqual([]);
  } finally { reloaded.lifecycle.emit("session_shutdown", { reason: "quit" }); }
});

it("production mount suppresses the agents and items when ui.footer is false", () => {
  const cwd = dockFixtureCwd();
  const db = openDb(scratchDbPath("footer-config")); opened.push(db); migrate(db, "project");
  db.prepare(`INSERT INTO runs (id, session_id, agent, status, step_count, token_count, started_at)
              VALUES ('r1','footer','worker','running',1,0,0)`).run();
  try {
    controlConfig("set", cwd, "ui.footer", false);
    const { pi, lifecycle, dockItems } = dockHost();
    lifecycle.emit("session_start", { reason: "startup" });
    const ui = fakeUi();
    const dispose = mountAgentsUI(pi, { ui }, { db, sessionId: "footer", cwd, dockItems });
    pi.events.emit("spider:dock-item", { key: "mail", text: "unread mail" });
    lifecycle.emit("session_shutdown", { reason: "quit" });
    expect(ui.widgets.has("spider-agents")).toBe(false);
    dispose();
    controlConfig("set", cwd, "ui.footer", true);
    const enabledUi = fakeUi();
    const enabled = mountAgentsUI(pi, { ui: enabledUi }, { db, sessionId: "footer", cwd });
    expect(enabledUi.widgets.has("spider-agents")).toBe(true);
    enabled();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it("counts waiting agents separately and keeps their static mark in the list", async () => {
  const db = seededDb("aui-wait-list");
  db.prepare("UPDATE runs SET status='waiting' WHERE id='r2'").run();
  const h = realCustomHarness(db);
  await h.start();
  const rows = tableRows(h);
  expect(rows[0]?.trim()).toBe("Agents · 1 running · 1 waiting");
  expect(rows.find(row => /\bone\b/.test(row))).toMatch(/◇ +worker +one/);
  expect(rows.find(row => /\btwo\b/.test(row))).toMatch(/\? +worker +two/);
  const dock = h.ui.widgets.get("spider-agents")! as Component;
  expect(dock.render(120).map(stripTerminalSequences).join("\n")).toContain("1 waiting");
});
