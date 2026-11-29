import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  CustomEditor, InteractiveMode, SessionManager, getSelectListTheme, initTheme,
  type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Text, TuiAltScreen, VStack, getKeybindings, matchesKey, stripTerminalSequences, visibleWidth, type Component, type KeyId, type Terminal } from "@earendil-works/pi-tui";
import { paths } from "@spider/db-core";
import { AgentFooter, AgentStore, type DockLink, type RunRow, type ThemeAdapter } from "@spider/ui";
import { afterEach, expect, it, vi } from "vitest";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme";
import { createHostSessionFixture, hostUnitPorts } from "../__tests__/fixtures/pi-events";
import { configValues, controlConfig } from "../control";
import spiderExtension from "../extension";
import { trackReloadActivity } from "../reload-activity";
import { registerDecisionScreens } from "./screens";

const identity = (text: string) => text;
const post = {
  action: "ask", op: "post", title: "Cache strategy", why: "Stock queries are slow and caching changes what buyers see.",
  question: "Which cache strategy?", options: [
    { label: "Write-through", effect: "Always fresh, with more database writes.", preview: "`await db.save(stock)`" },
    { label: "No cache", effect: "Reads stay on the current slow path." },
  ],
};
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop();
  vi.unstubAllEnvs();
});
function fixtureFolder(): string {
  const dir = mkdtempSync(join(paths.globalRoot, "decisions-ui-"));
  execFileSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, ".spider"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Tool = { name: string; description: string; execute(id: string, args: Record<string, unknown>, signal: undefined, update: undefined, ctx: unknown): Promise<{ details: unknown; isError: boolean }> };
async function mount(options: { mode?: "rpc" | "tui"; showFooter?: boolean; shortcut?: string } = {}) {
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  const cwd = fixtureFolder();
  writeFileSync(join(cwd, ".spider", "config.json"), JSON.stringify({ "organism.enabled": false, "reload.auto": false, "ui.footer": options.showFooter ?? true, "ui.icons": "nerd", "decisions.openKey": options.shortcut }));
  const session = SessionManager.inMemory(cwd);
  const fixture = createHostSessionFixture({ cwd, sessionId: session.getSessionId(), sessionManager: session, sessionName: "stock" });
  const keys = new Map<KeyId, () => unknown>();
  const commands = new Map<string, () => unknown>();
  const overlays: unknown[] = [];
  const widget = new VStack([]);
  type Widget = Component & { dispose?(): void };
  let currentWidget: Widget | undefined;
  let input: (data: string) => void = () => {};
  let columns = 80;
  const terminal: Terminal = {
    get columns() { return columns; }, rows: 34, kittyProtocolActive: false,
    start: handler => { input = handler; }, stop() {}, write() {}, hideCursor() {}, showCursor() {},
    moveBy() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, drainInput: async () => {},
  };
  const tui = new TuiAltScreen(terminal, false);
  initTheme("dark", false);
  const theme = accentFixtureTheme();
  const editor = new CustomEditor(tui, { borderColor: identity, selectList: getSelectListTheme() }, getKeybindings() as ConstructorParameters<typeof CustomEditor>[2]);
  editor.onExtensionShortcut = data => {
    // Mirror InteractiveMode's dispatch against the shortcuts captured by the fixture.
    for (const [key, handler] of keys) {
      if (matchesKey(data, key)) { void handler(); return true; }
    }
    return false;
  };
  editor.setText("unfinished reply");
  editor.handleInput("\x1b[H");
  for (let column = 0; column < 4; column++) editor.handleInput("\x1b[C");
  tui.setLayoutRoot(new VStack([
    { component: new Text("Transcript", 0, 0), basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: widget, basis: "auto", grow: 0, shrink: 1, minSize: 0 },
    { component: editor, basis: "auto", grow: 0, shrink: 1, minSize: 3 },
  ]));
  tui.setFocus(editor);
  tui.start();
  cleanups.push(() => tui.stop({ preserveScreen: true }));
  // Use Pi's real promise, overlay handle and editor restore implementation, but no app or provider.
  const interactive = Object.assign(Object.create(InteractiveMode.prototype) as { showExtensionCustom: ExtensionUIContext["custom"] }, {
    editor, ui: tui, extensionOverlays: new Map(),
  });
  const custom: ExtensionUIContext["custom"] = (factory, opts) => {
    overlays.push(opts);
    return interactive.showExtensionCustom(factory, opts);
  };
  const ctx = {
    ...fixture.ctx, mode: options.mode ?? "tui", model: undefined, getContextUsage: () => undefined,
    sessionManager: { ...fixture.ctx.sessionManager, getCwd: () => cwd },
    ui: { ...fixture.ctx.ui, custom, theme, setTheme: () => ({ success: true }), setFooter() {}, getEditorText: () => editor.getText(),
      setWidget(key: string, factory?: (tui: TuiAltScreen, theme: unknown) => Widget, widgetOptions?: { placement: string }) {
        if (key !== "spider-agents") return;
        if (factory) expect(widgetOptions?.placement).toBe("aboveEditor");
        currentWidget?.dispose?.();
        widget.clear();
        currentWidget = factory?.(tui, theme);
        if (currentWidget) widget.addChild(currentWidget);
        tui.requestRender();
      },
    },
  };
  let tool!: Tool;
  fixture.pi.registerTool = ((definition: Tool) => { if (definition.name === "spider") tool = definition; }) as typeof fixture.pi.registerTool;
  fixture.pi.registerShortcut = ((key: KeyId, def: { handler(ctx: unknown): unknown }) => { keys.set(key, () => def.handler(ctx)); }) as typeof fixture.pi.registerShortcut;
  fixture.pi.registerCommand = ((name: string, def: { handler(args: string, ctx: unknown): unknown }) => { commands.set(name, () => def.handler("", ctx)); }) as typeof fixture.pi.registerCommand;
  const startupCwd = vi.spyOn(process, "cwd").mockReturnValue(cwd);
  try { spiderExtension(fixture.pi as never, hostUnitPorts); }
  finally { startupCwd.mockRestore(); }
  const emit = async (type: string, reason: string) => {
    for (const handler of fixture.hooks.get(type) ?? []) await handler({ type, reason }, ctx);
  };
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await emit("session_shutdown", "quit"); } };
  cleanups.push(stop);
  await emit("session_start", "startup");
  return {
    overlays, keys, commands, editor, fixture, tool, stop, send: (data: string) => input(data),
    run: (args: Record<string, unknown>) => tool.execute("decision-fixture", args, undefined, undefined, ctx),
    rawScreen(width = 80) { columns = width; tui.renderNow(); return tui.getScreenLines(); },
    screen() { tui.renderNow(); return tui.getScreenLines().map(stripTerminalSequences); },
    mouse(x: number, y: number, release = false, code = 0) { input(`\x1b[<${code};${x + 1};${y + 1}${release ? "m" : "M"}`); },
    offTarget() { return currentWidget?.handleMouse?.({ type: "press", button: "left", x: 2, y: 0, screenX: 2, screenY: 0, width: 80, height: 1, shift: false, alt: false, ctrl: false }); },
  };
}

const alt = process.platform === "darwin" ? "Option" : "Alt";

it("opens the same Decisions overlay from CSI-u and the dock link", async () => {
  const app = await mount();
  const hint = `${alt}+Shift+D`;
  expect((await app.run(post)).isError).toBe(false);
  expect(app.keys.has("alt+shift+d")).toBe(true);
  expect(app.keys.has("alt+shift+s")).toBe(false);
  app.send("\x1bD"); // Pi does not match the legacy escape-prefixed capital D.
  app.send("\x1b[115:83;4u"); // Status is not wired in this phase.
  expect(app.overlays).toHaveLength(0);
  const dock = app.screen();
  const y = dock.findIndex(row => row.includes("1 open decision"));
  const narrowDock = app.rawScreen(28).map(stripTerminalSequences).join("\n");
  expect(narrowDock).toContain("1 open decision");
  expect(narrowDock).not.toContain(hint);
  app.rawScreen();
  app.send("\x1b[100:68;4u");
  await Promise.resolve();
  const overlay = app.screen();
  expect(overlay.join("\n")).toContain("Decisions · 1 open");
  expect(overlay.join("\n")).toContain("Write-through");
  app.send("\x1b");
  await Promise.resolve();
  app.screen();
  const x = dock[y]!.indexOf("open decision");
  app.mouse(x, y); app.mouse(x, y, true);
  await Promise.resolve();
  expect(app.screen()).toEqual(overlay);
  expect(app.overlays).toHaveLength(2);
  expect(dock[y]?.trimEnd()).toContain(`1 open decision (${hint})`);
  expect(overlay.at(-2)?.trimEnd()).toContain(`Open from chat: ${hint}`);
});

it.each(["alt+k", "off"])("keeps dock and screen hints in sync with %s", async shortcut => {
  const app = await mount({ shortcut });
  expect((await app.run(post)).isError).toBe(false);
  const dock = app.screen().find(row => row.includes("1 open decision"));
  expect(dock).toBeDefined();
  expect(app.commands.get("decisions")).toBeDefined();
  if (shortcut === "off") void app.commands.get("decisions")?.();
  else app.send("\x1b[107;3u");
  await Promise.resolve();
  const screen = app.screen();
  expect(screen.join("\n")).toContain("Decisions · 1 open");
  expect(dock).not.toContain(`${alt}+Shift+D`);
  expect(screen.join("\n")).not.toContain(`${alt}+Shift+D`);
  if (shortcut === "off") {
    expect(dock?.trimEnd()).toMatch(/1 open decision$/u);
    expect(screen.join("\n")).not.toContain("Open from chat:");
  } else {
    expect(dock).toContain(`1 open decision (${alt}+K)`);
    expect(screen.at(-2)?.trimEnd()).toContain(`Open from chat: ${alt}+K`);
  }
});

it("clicks only the right-aligned link and keeps the editor", async () => {
  const app = await mount();
  expect(app.screen().join("\n")).not.toMatch(/open decisions?/u);
  expect(app.keys.has("alt+shift+d")).toBe(true);
  expect(app.keys.has("alt+d")).toBe(false);
  expect(app.tool.description).toMatch(/Post a decision instead of asking the same question in chat/u);
  expect((await app.run(post)).details).toMatchObject({ id: "D1" });
  expect(app.screen().find(row => row.includes("1 open decision"))).toContain(`1 open decision (${alt}+Shift+D)`);
  expect((await app.run({ ...post, title: "Release timing" })).details).toMatchObject({ id: "D2" });
  let rows = app.screen();
  const y = rows.findIndex(row => row.includes("2 open decisions"));
  expect(y).toBeGreaterThan(0);
  expect(visibleWidth(rows[y]!.trimEnd())).toBe(80);
  const x = rows[y]!.indexOf("open decisions");
  expect(app.offTarget()).toBeUndefined();
  app.mouse(2, y); app.mouse(2, y, true);
  expect(app.overlays).toHaveLength(0);
  app.mouse(x, y, false, 4); app.mouse(x, y, true, 4); // Shift+left must not open it.
  expect(app.overlays).toHaveLength(0);
  app.mouse(x, y);
  expect(app.overlays).toHaveLength(0); // Pi synthesizes click only on release.
  app.mouse(x, y, true);
  await Promise.resolve();
  rows = app.screen();
  expect(rows.join("\n")).toContain("Decisions · 2 open");
  expect(rows.join("\n")).toContain("await db.save(stock)");
  expect(app.overlays).toEqual([{ overlay: true, overlayOptions: expect.any(Object) }]);
  app.send("1");
  app.send("\x1b");
  expect({ text: app.editor.getText(), cursor: app.editor.getCursor().col }).toEqual({ text: "unfinished reply", cursor: 4 });
  expect(app.screen().join("\n")).not.toContain("Decisions · 2 open");
  void app.commands.get("decisions")?.();
  await Promise.resolve();
  app.screen();
  app.send("\r"); // Draft survives closing, so Enter answers the first decision.
  await setImmediate();
  expect(app.screen().join("\n")).toMatch(/Decisions · 1 open/u);
  expect(app.fixture.sent.find(row => row.customType === "spider.decision")?.details).toMatchObject({ id: "D1", answer: { labels: ["Write-through"] } });
  await app.stop();
  expect(app.screen().join("\n")).not.toContain("Decisions ·");
});

it("highlights fenced Markdown previews without printing the fences", async () => {
  const app = await mount();
  const preview = ["```ts", "await db.save(stock);", "```"].join("\n");
  expect((await app.run({ ...post, options: [{ ...post.options[0], preview }, post.options[1]] })).isError).toBe(false);
  void app.commands.get("decisions")?.();
  await Promise.resolve();
  for (const width of [120, 80]) {
    const raw = app.rawScreen(width);
    const plain = raw.map(stripTerminalSequences);
    expect(plain.join("\n")).not.toContain("```");
    const heading = plain.findIndex(row => row.includes("Preview"));
    const code = plain.findIndex(row => row.includes("await db.save(stock);"));
    expect(heading).toBeGreaterThan(0);
    expect(raw[code]).toMatch(/\x1b\[[0-9;]+mawait\x1b\[[0-9;]+m/u);
    if (width === 80) {
      expect(plain[heading]?.trim()).toBe("Preview");
      expect(code).toBe(heading + 1);
      expect(plain[code]?.indexOf("await")).toBe(plain[heading]?.indexOf("Preview"));
    }
  }
});

it("keeps Decisions available when agent rows are disabled, but refuses RPC posting", async () => {
  const tui = await mount({ showFooter: false });
  expect((await tui.run(post)).details).toMatchObject({ id: "D1" });
  expect(tui.screen().join("\n")).toContain("1 open decision");
  const rpc = await mount({ mode: "rpc" });
  expect((await rpc.run(post)).isError).toBe(true);
  expect(rpc.screen().join("\n")).not.toContain("open decision");
});

const theme: ThemeAdapter = { fg: (role, text) => role === "dim" ? `\x1b[90m${text}\x1b[39m` : text, bg: (_, text) => text, bold: identity, glyph: "*", iconStyle: "nerd" };
const agentRows = (count: number): RunRow[] => Array.from({ length: count }, (_, n) => ({
  id: `agent-${n}`, session_id: "stock", agent: "worker", name: `helper-${n + 1}`, status: "running", started_at: 0, step_count: 7, token_count: 0,
}));

it.each([0, 1, 2, 3, 5])("fits both links with %i agents and hides them while picking", count => {
  const store = new AgentStore({ listActive: () => agentRows(count), getRun: () => undefined, subscribe: () => () => {} });
  store.start();
  cleanups.push(() => store.stop());
  const links: DockLink[] = [
    { id: "decisions", label: "2 open decisions", open() {} }, { id: "status", label: "status · 12m ago", open() {} },
  ];
  const footer = new AgentFooter(store, theme, { decisionLinks: () => links, now: () => 53_000 });
  const rows = footer.render(80).map(stripTerminalSequences);
  expect(rows).toHaveLength(Math.min(3, count + 1));
  expect(rows.at(-1)).toMatch(/\u{F24E} {2}2 open decisions +\u{EDA6} {2}status · 12m ago$/u);
  if (count >= 3) expect(rows.at(-1)).toContain(`+${count - 2} more`);
  if (count) {
    store.beginSelect();
    let picked = footer.render(80).map(stripTerminalSequences).join("\n");
    expect(picked).not.toContain("open decisions");
    if (count >= 3) expect(picked).toContain("view more");
    store.endSelect();
    picked = footer.render(80).map(stripTerminalSequences).join("\n");
    expect(picked).toContain("open decisions");
  }
});

it("drops status before moving Decisions onto its own row and clicks only painted links", () => {
  const clicked: string[] = [];
  const store = new AgentStore({ listActive: () => agentRows(5), getRun: () => undefined, subscribe: () => () => {} });
  store.start();
  cleanups.push(() => store.stop());
  const links: DockLink[] = [
    { id: "decisions", label: "2 open decisions", shortcutHint: "Option+Shift+D", open: () => clicked.push("decisions") },
    { id: "status", label: "status · 12m ago", open: () => clicked.push("status") },
  ];
  const footer = new AgentFooter(store, theme, { decisionLinks: () => links });
  const rows = footer.render(80).map(stripTerminalSequences);
  expect(rows[2]).toContain("2 open decisions (Option+Shift+D)");
  const statusX = rows[2]!.indexOf("status");
  const statusPress = { type: "press" as const, button: "left" as const, x: statusX, y: 2, width: 80, height: 3, screenX: statusX, screenY: 2, shift: false, alt: false, ctrl: false };
  expect(footer.handleMouse(statusPress)?.handled).toBe(true);
  expect(clicked).toEqual([]);
  expect(footer.handleMouse({ ...statusPress, type: "click" })?.handled).toBe(true);
  expect(clicked).toEqual(["status"]);
  expect(footer.render(54).map(stripTerminalSequences).at(-1)).toMatch(/\+3 more +.*2 open decisions +.*status · 12m ago$/u);
  expect(footer.render(33).map(stripTerminalSequences).at(-1)).toMatch(/\+3 more +.*2 open decisions$/u);
  expect(footer.render(24).map(stripTerminalSequences).slice(-2)).toEqual([expect.stringMatching(/\+3 more$/u), expect.stringMatching(/2 open decisions$/u)]);
  expect(footer.handleMouse({ ...statusPress, type: "click" })).toBeUndefined();
  expect(clicked).toEqual(["status"]);
});

it.each([undefined, "ALT+SHIFT+K", "off", "reserved"])("keeps the command available with shortcut setting %s", value => {
  const keys: string[] = [];
  const commands: string[] = [];
  const hooks = new Map<string, () => void>();
  const pi = {
    on(name: string, handler: () => void) { hooks.set(name, handler); return () => { hooks.delete(name); }; },
    registerCommand(name: string) { commands.push(name); },
    registerShortcut(key: string) { if (value === "reserved") throw new Error("conflict"); keys.push(key); },
  };
  const activity = trackReloadActivity(pi as unknown as ExtensionAPI);
  const screens = registerDecisionScreens(activity.pi, () => undefined, { shortcut: value === "reserved" ? undefined : value });
  cleanups.push(() => screens.dispose());
  expect(commands).toEqual(["decisions"]);
  expect(keys).toEqual(value === "off" || value === "reserved" ? [] : [value ? "alt+shift+k" : "alt+shift+d"]);
});

it("validates stored and edited decision shortcuts with layer fallback", () => {
  const cwd = fixtureFolder();
  const global = join(cwd, "global");
  const local = join(cwd, ".spider");
  mkdirSync(global);
  writeFileSync(join(global, "config.json"), JSON.stringify({ "decisions.openKey": " ALT+K " }));
  writeFileSync(join(local, "config.json"), JSON.stringify({ "decisions.openKey": "ctrl+k" }));
  const values = configValues(cwd, local, global);
  expect(values.config["decisions.openKey"]).toBe("alt+k");
  expect(values.sources["decisions.openKey"]).toBe("global");
  expect(values.errors.join(" ")).toContain("invalid decisions.openKey");
  expect(() => controlConfig("set", cwd, "decisions.openKey", "control+j")).toThrow(/decisions.openKey.*alt/u);
  controlConfig("set", cwd, "decisions.openKey", "off");
  expect(controlConfig("get", cwd, "decisions.openKey")).toBe("off");
});
