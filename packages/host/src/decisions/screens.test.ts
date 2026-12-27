import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  CustomEditor, InteractiveMode, SessionManager, getSelectListTheme, initTheme,
  type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, TuiAltScreen, TuiMainScreen, VStack, getCapabilities, getKeybindings, matchesKey, setCapabilities, stripTerminalSequences, visibleWidth, type Component, type KeyId } from "@earendil-works/pi-tui";
import {
  installLedgerSchema,
  openProject,
  parsePullRequest,
  paths,
  resolveProject,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { AgentFooter, AgentStore, coverTranscript, type DockLink, type RunRow, type ThemeAdapter } from "@spider/ui";
import { afterEach, expect, it, vi } from "vitest";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme";
import { FakeTerminal, transcriptTestImage } from "../__tests__/fixtures/agents-tui";
import { createHostSessionFixture, hostUnitPorts } from "../__tests__/fixtures/pi-events";
import { windowedHistory } from "../__tests__/fixtures/windowed-session.js";
import { configValues, controlConfig } from "../control";
import spiderExtension from "../extension";
import { previous, previousRow, publishReport, unresolved, requestReport, leaseSnapshot, submitDraft, commitChange } from "@spider/ledger";
import { createLedgerAuthority } from "../ledger/authority";
import * as human from "../ledger/human";
import { trackReloadActivity } from "../reload-activity";
import { registerDecisionScreens } from "./screens";
import { openDecisionStore } from "./store";
import type { PullRequestFetcher } from "./pull-request-fetch";
import type { PullRequestResult } from "./pull-requests";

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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
function fixtureFolder(): string {
  const dir = mkdtempSync(join(paths.globalRoot, "decisions-ui-"));
  execFileSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, ".spider"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The default opener requires a switched layout. Supply the human registration
// with a native authority over the fixture project, without starting a reporter.
function screenLedger(cwd: string, sessionId: string) {
  const projectInfo = resolveProject(cwd, { explicitCwd: true });
  const project = projectInfo.projectKey;
  const db = openProject(project);
  cleanups.push(() => db.close());
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  const addSession = db.prepare(`INSERT OR IGNORE INTO sessions(id,started_at,origin_machine)
    SELECT ?,?,machine_id FROM roam_meta WHERE id=1`);
  addSession.run(sessionId, Date.now());
  const register = human.registerHumanLedger;
  let reconcile = () => {};
  const registration = vi.spyOn(human, "registerHumanLedger").mockImplementation((pi, _, active, icons) => {
    const current = createLedgerAuthority(() => {
      const native = active();
      if (native?.sessionId === sessionId) return { kind: "parent", ctx: native.ctx, db, project: projectInfo };
    });
    const registered = register(pi, ctx => ctx.cwd === cwd && ctx.sessionManager.getSessionId() === sessionId ? current() : undefined, active, icons);
    reconcile = registered.reconcile;
    return registered;
  });
  function publish(version = 1, headline = report.headline, ownerId = sessionId) {
    if (ownerId !== sessionId) addSession.run(ownerId, Date.now());
    const owner = { project, sessionId: ownerId } as const;
    // Replaying this operation keeps one workstream across publications and reloads.
    const work = commitChange(db, owner, { op: "add", operationId: "stock", goal: "Verify stock counts",
      doneWhen: "Verified", next: report.next[0] });
    const eventId = `batch-${version}`;
    const request = requestReport(db, owner, { eventId, ready: true });
    const snapshot = leaseSnapshot(db, owner, request, eventId, { previous, previousRow, unresolved,
      isCurrentRun: (who, group, run) => who.sessionId === ownerId && group === request && run === eventId });
    submitDraft(snapshot, { kind: "overview", text: headline, unresolvedReviewCount: 0 });
    submitDraft(snapshot, { kind: "section", id: work.id, sourceRevision: work.revision, text: report.risks[0], referenceIds: [] });
    const publication = publishReport(db, owner, { snapshot });
    expect(publication.version).toBe(version);
    return publication;
  }
  return { db, registration, publish, reconcile: () => reconcile(), store: openDecisionStore(db, sessionId) };
}

type Tool = { name: string; description: string; execute(id: string, args: Record<string, unknown>, signal: undefined, update: undefined, ctx: unknown): Promise<{ content: { text: string }[]; details: unknown; isError: boolean }> };
async function mount(
  options: { mode?: "rpc" | "tui"; showFooter?: boolean; shortcut?: string; statusKey?: string; images?: "kitty" | null } = {},
  previous?: { cwd: string; session: SessionManager },
  withLedger = false,
) {
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  const cwd = previous?.cwd ?? fixtureFolder();
  if (!previous) writeFileSync(join(cwd, ".spider", "config.json"), JSON.stringify({ "organism.enabled": false, "reload.auto": false, "ui.footer": options.showFooter ?? true, "ui.icons": "nerd", "decisions.openKey": options.shortcut, "decisions.statusKey": options.statusKey }));
  const session = previous?.session ?? SessionManager.inMemory(cwd);
  const notices: string[] = [];
  const fixture = createHostSessionFixture({ cwd, sessionId: session.getSessionId(), sessionManager: session, sessionName: "stock", notify: message => notices.push(message) });
  fixture.pi.appendEntry = (type, data) => { session.appendCustomEntry(type, data); };
  const keys = new Map<KeyId, () => unknown>();
  const commands = new Map<string, () => unknown>();
  const overlays: unknown[] = [];
  const widget = new VStack([]);
  type Widget = Component & { dispose?(): void };
  let currentWidget: Widget | undefined;
  if (options.images !== undefined) {
    const caps = getCapabilities();
    setCapabilities({ ...caps, images: options.images });
    cleanups.push(() => setCapabilities(caps));
  }
  const terminal = new FakeTerminal(80, 34);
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
  const transcript = new Container();
  transcript.addChild(new Text("Transcript", 0, 0));
  if (options.images !== undefined) {
    transcript.addChild(new Text("\n\n\nA pasted image:", 0, 0));
    transcript.addChild(transcriptTestImage());
  }
  tui.setLayoutRoot(new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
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
  const ledger = withLedger ? screenLedger(cwd, session.getSessionId()) : undefined;
  const fetchPullRequest = vi.fn<PullRequestFetcher>(async () => ({ kind: "unavailable" }));
  const startupCwd = vi.spyOn(process, "cwd").mockReturnValue(cwd);
  try {
    spiderExtension(fixture.pi as never, { ...hostUnitPorts, decisions: { fetchPullRequest },
      ledger: ledger ? { open: () => undefined } : undefined });
  }
  finally { startupCwd.mockRestore(); ledger?.registration.mockRestore(); }
  const emit = async (type: string, reason: string) => {
    for (const handler of fixture.hooks.get(type) ?? []) await handler({ type, reason }, ctx);
  };
  let stopped = false;
  const stop = async (reason = "quit") => { if (!stopped) { stopped = true; await emit("session_shutdown", reason); } };
  cleanups.push(stop);
  await emit("session_start", previous ? "reload" : "startup");
  return {
    ledger, fetchPullRequest, manager: ctx.sessionManager,
    overlays, keys, commands, editor, fixture, tool, stop, notices, cwd, session, terminal, tui, transcript, send: (data: string) => terminal.send(data),
    run: (args: Record<string, unknown>) => tool.execute("decision-fixture", args, undefined, undefined, ctx),
    rawScreen(width = 80) { if (terminal.columns !== width) terminal.resize(width, terminal.rows); tui.renderNow(); return tui.getScreenLines(); },
    screen() { tui.renderNow(); return tui.getScreenLines().map(stripTerminalSequences); },
    mouse(x: number, y: number, release = false, code = 0) { terminal.send(`\x1b[<${code};${x + 1};${y + 1}${release ? "m" : "M"}`); },
    offTarget() { return currentWidget?.handleMouse?.({ type: "press", button: "left", x: 2, y: 0, screenX: 2, screenY: 0, width: 80, height: 1, shift: false, alt: false, ctrl: false }); },
  };
}

async function mountStatus(options?: Parameters<typeof mount>[0], previous?: Parameters<typeof mount>[1]) {
  const app = await mount(options, previous, true);
  if (!app.ledger) throw Error("Missing screen Ledger fixture");
  const { db, store, publish } = app.ledger;
  return { ...app, db, store, publish };
}

it.each([["status", "Status"], ["decisions", "Decisions"]] as const)(
  "hides a transcript image while /%s covers it and restores it on close", async (command, title) => {
    const app = await mountStatus({ images: "kitty" });
    const { terminal } = app;
    if (command === "status") app.publish();
    app.rawScreen();
    const originalPlacement = terminal.kittyPlacements.get(42);
    expect(originalPlacement).toMatchObject({ col: 0, rows: 7 });
    void app.commands.get(command)!();
    await Promise.resolve();
    const rows = app.rawScreen();
    const openPlacements = [...terminal.kittyPlacements.values()];
    if (command === "status" && process.env.SPIDER_SCREEN_IMAGE_FRAMES) {
      writeFileSync(process.env.SPIDER_SCREEN_IMAGE_FRAMES, JSON.stringify({ rows, placements: openPlacements, width: terminal.columns }));
    }
    expect(openPlacements).toEqual([]);
    expect(terminal.screen().join("\n")).toContain(title);
    app.send("\x1b");
    app.rawScreen();
    expect(terminal.kittyPlacements.get(42)).toEqual(originalPlacement);
    expect(terminal.screen().join("\n")).toContain("A pasted image:");
  },
);

it("keeps new images hidden until the last visible cover is gone", async () => {
  const app = await mount({ images: "kitty" });
  const panel = () => coverTranscript(app.tui, { render: () => ["A covering view"], invalidate() {} });
  const first = app.tui.showOverlay(panel());
  const second = app.tui.showOverlay(panel());
  app.rawScreen();
  expect(app.terminal.kittyPlacements.size).toBe(0);

  first.setHidden(true);
  app.transcript.addChild(transcriptTestImage(43, 2));
  app.rawScreen();
  expect(app.terminal.kittyPlacements.size).toBe(0);

  second.hide();
  app.rawScreen();
  expect([...app.terminal.kittyPlacements.keys()]).toEqual([42, 43]);
  first.setHidden(false);
  app.rawScreen();
  expect(app.terminal.kittyPlacements.size).toBe(0);
  first.hide();
  app.rawScreen();
  expect([...app.terminal.kittyPlacements.keys()]).toEqual([42, 43]);
});

it("hides images that extend down into the regular viewport from scrollback", () => {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: "kitty" });
  cleanups.push(() => setCapabilities(caps));
  const terminal = new FakeTerminal(80, 10);
  const tui = new TuiMainScreen(terminal);
  tui.addChild(transcriptTestImage(41, 2));
  tui.addChild(transcriptTestImage(42));
  tui.addChild(new Text("1\n2\n3\n4\n5", 0, 0));
  tui.start();
  cleanups.push(() => tui.stop({ preserveScreen: true }));
  tui.renderNow();
  const original = { ...terminal.kittyPlacements.get(42) };
  expect(original).toMatchObject({ row: -2, rows: 7 });
  expect(terminal.kittyPlacements.has(41)).toBe(false);

  const handle = tui.showOverlay(coverTranscript(tui, { render: () => ["A covering view"], invalidate() {} }));
  tui.renderNow();
  expect(terminal.kittyPlacements.size).toBe(0);
  expect(terminal.screen().join("\n")).toContain("A covering view");
  handle.hide();
  tui.renderNow();
  expect(terminal.kittyPlacements.get(42)).toEqual(original);
});

it("opens and closes covering views without sending image commands to a text-only terminal", async () => {
  const app = await mountStatus({ images: null });
  expect(app.screen().join("\n")).toContain("image/png");
  for (const command of ["status", "decisions"]) {
    void app.commands.get(command)!();
    await Promise.resolve();
    expect(app.screen().join("\n")).toContain(command === "status" ? "No published report" : "Decisions");
    app.send("\x1b");
    expect(app.screen().join("\n")).toContain("image/png");
  }
  expect(app.terminal.writes.join("")).not.toMatch(/\x1b(?:_G|\]1337;File=)/u);
});

const alt = process.platform === "darwin" ? "Option" : "Alt";

it("opens the same Decisions overlay from CSI-u and the dock link", async () => {
  const app = await mount();
  const hint = `${alt}+Shift+D`;
  expect((await app.run(post)).isError).toBe(false);
  expect(app.keys.has("alt+shift+d")).toBe(true);
  app.send("\x1bD"); // Pi does not match the legacy escape-prefixed capital D.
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
  expect(dock[y]?.trimEnd()).toMatch(/1 open decision$/u);
  const footer = overlay.findIndex(row => row.includes("Esc close"));
  expect(overlay[footer]?.trimEnd().endsWith(`Esc close   ${hint} open from chat`)).toBe(true);
  expect(overlay[footer - 1]?.trim()).toBe("");
  expect(overlay[footer - 2]?.trim()).not.toBe("");
});

it.each(["alt+k", "off"])("shows the configured Decisions hint only inside the screen (%s)", async shortcut => {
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
  expect(dock?.trimEnd()).toMatch(/1 open decision$/u);
  expect(screen.join("\n")).not.toContain(`${alt}+Shift+D`);
  const footer = screen.find(row => row.includes("Esc close"))?.trimEnd();
  expect(footer?.endsWith(shortcut === "off" ? "Esc close" : `Esc close   ${alt}+K open from chat`)).toBe(true);
  if (shortcut === "off") expect(screen.join("\n")).not.toContain("open from chat");
});

it("clicks only the right-aligned link and keeps the editor", async () => {
  const app = await mount();
  expect(app.screen().join("\n")).not.toMatch(/open decisions?/u);
  expect(app.keys.has("alt+shift+d")).toBe(true);
  expect(app.keys.has("alt+d")).toBe(false);
  expect(app.tool.description).toMatch(/Post a decision instead of asking the same question in chat/u);
  expect((await app.run(post)).details).toMatchObject({ id: "D1" });
  expect(app.screen().find(row => row.includes("1 open decision"))?.trimEnd()).toMatch(/1 open decision$/u);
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

const report = {
  headline: "Stock API changes are underway; release is on hold.", done: ["Profiled the endpoint."],
  now: ["Compare cache reads."], next: ["Finish stock alerts."], risks: ["Counts may be stale."],
};
function statusClock() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(Date.parse("2026-01-01T12:00:00Z"));
}
// Publish just before the dock's first minute tick so its initial age is observable.
function publishBeforeDockRefresh(app: Awaited<ReturnType<typeof mountStatus>>) {
  vi.advanceTimersByTime(59_000);
  app.publish();
  vi.advanceTimersByTime(1_000);
}
type App = Awaited<ReturnType<typeof mount>>;
const click = async (app: App, label: string) => {
  const rows = app.screen();
  const y = rows.findIndex(row => row.includes(label));
  expect(y, label).toBeGreaterThanOrEqual(0);
  const x = rows[y]!.indexOf(label);
  app.mouse(x, y); app.mouse(x, y, true);
  await Promise.resolve(); // Pi mounts custom components in a microtask.
};

it("opens identical Status frames via the dock, /status, and Option+Shift+S CSI-u", async () => {
  statusClock();
  const app = await mountStatus({ showFooter: false });
  expect(app.screen().join("\n")).not.toContain("status ·");
  expect((await app.run(post)).isError).toBe(false);
  void app.commands.get("status")?.();
  await Promise.resolve();
  expect(app.screen().join("\n")).toContain("No published report");
  expect(app.screen().join("\n")).not.toContain("Cache strategy");
  app.send("\x1b");
  app.publish();
  vi.setSystemTime(Date.now() + 11 * 60_000);
  vi.advanceTimersByTime(60_000);
  await click(app, "open decision");
  expect(app.screen().join("\n")).toContain("Decisions · 1 open");
  app.send("\x1b");
  const dock = app.screen().find(row => row.includes("status ·"));
  expect(dock?.trimEnd()).toMatch(/1 open decision +\u{EDA6} {2}status · 12m ago$/u);
  await click(app, "status ·");
  const status = app.screen();
  expect(status[1]).toMatch(/Status\s+12 minutes ago/);
  expect(status.join("\n")).not.toMatch(/Parent|unresolved at publication|2026-01-01T/);
  expect(status.join("\n")).toContain(report.headline);
  expect(status.join("\n")).toContain("Counts may be stale.");
  expect(status.join("\n")).toMatch(/Next\s+Finish stock alerts\./);
  for (const hint of ["Esc close", "h history", "b blockers", "l earlier reports", "p PRs"]) {
    expect(status.join("\n")).toContain(hint);
  }
  app.send("\x1b");
  expect(app.keys.has("alt+shift+s")).toBe(true);
  expect(matchesKey("\x1bS", "alt+shift+s")).toBe(false);
  app.send("\x1b[115:83;4u");
  await Promise.resolve();
  expect(app.screen()).toEqual(status);
  app.send("\x1b");
  void app.commands.get("status")?.();
  await Promise.resolve();
  expect(app.screen()).toEqual(status);
  app.send("\x1b");
  expect({ text: app.editor.getText(), cursor: app.editor.getCursor().col }).toEqual({ text: "unfinished reply", cursor: 4 });
});

it("refocuses the replacement Status without stacking or resetting its history", async () => {
  const app = await mountStatus();
  app.publish();
  const open = app.commands.get("status")!;
  void open();
  await Promise.resolve();
  expect(app.screen()[1]).toContain("Status");
  app.send("\x1b");
  void open();
  void open(); // The replacement is still mounting.
  await setImmediate(); // Drain the first overlay's completion after reopening.
  expect(app.screen()[1]).toContain("Status");
  app.send("h");
  const history = app.screen();
  expect(history.join("\n")).toContain("Esc back");
  app.tui.setFocus(app.editor);
  void open();
  await Promise.resolve();
  expect(app.overlays).toHaveLength(2);
  expect(app.screen()).toEqual(history);
  app.send("\x1b");
  expect(app.screen()[1]).toContain("Status");
  app.send("\x1b");
  expect(app.screen().join("\n")).toContain("unfinished reply");
});

it("opens the selected publication's work in Ledger and returns to the unfinished reply", async () => {
  const app = await mountStatus();
  app.publish();
  void app.commands.get("status")!();
  await Promise.resolve();
  expect(app.screen().join("\n")).toContain(report.headline);
  app.send("\x1b[B");
  expect(app.screen().join("\n")).toContain("Enter open");
  app.send("\r");
  await setImmediate();
  const details = app.screen().join("\n");
  expect(details).toContain("Verify stock counts");
  expect(details).toContain("Verified");
  expect(details).not.toContain(report.headline);
  await app.stop();
  expect(app.screen().join("\n")).not.toContain("Verify stock counts");
  expect({ text: app.editor.getText(), cursor: app.editor.getCursor().col }).toEqual({ text: "unfinished reply", cursor: 4 });
});

it("answers a waiting item in Decisions without changing the published report", async () => {
  const app = await mountStatus();
  expect((await app.run(post)).isError).toBe(false);
  expect((await app.run({ ...post, title: "Release timing", waiting: true })).isError).toBe(false);
  app.publish();
  app.send("\x1b[115;4u");
  await Promise.resolve();
  const status = app.screen();
  expect(status.join("\n")).toContain(report.headline);
  expect(status.join("\n")).toContain("2 decisions waiting for you");
  expect(status.join("\n")).not.toMatch(/Waiting on you|Cache strategy|Release timing/u);
  expect(app.store.list().map(row => row.seenRevision)).toEqual([0, 0]);
  void app.commands.get("decisions")!();
  await Promise.resolve();
  expect(app.screen().join("\n")).toMatch(/Decisions · 2 open[\s\S]*Cache strategy[\s\S]*Release timing/u);
  await click(app, "Release timing");
  expect(app.screen().join("\n")).toContain("▸ Release timing");
  app.send("1"); app.send("\r");
  await setImmediate();
  expect(app.fixture.sent.find(row => row.customType === "spider.decision")?.details).toMatchObject({ id: "D2" });
  expect(app.screen().join("\n")).toContain("Cache strategy");
  expect(app.screen().join("\n")).not.toContain("Release timing");
  app.send("\x1b");
  app.send("\x1b[115:83;4u");
  await Promise.resolve();
  const after = app.screen();
  expect(after.join("\n")).toContain("1 decision waiting for you");
  expect(after.filter(row => !row.includes("decision waiting for you"))).toEqual(status.filter(row => !row.includes("decisions waiting for you")));
  app.send("\x1b");
  expect({ text: app.editor.getText(), cursor: app.editor.getCursor().col }).toEqual({ text: "unfinished reply", cursor: 4 });
});

it.each(["stock", "windowed", "unreadable"])("reads published status without consulting or appending session snapshots (%s)", async mode => {
  const app = await mountStatus();
  const manager = app.session, sessionId = manager.getSessionId();
  const root = manager.appendCustomEntry("spider.status-seen", { sessionId, snapshot: { reports: [], waiting: [] } });
  const latest = manager.appendCustomEntry("spider.status-seen", { sessionId, snapshot: { reports: [{ sessionId, report }], waiting: [] } });
  manager.appendCustomEntry("spider.status-seen", { sessionId: "another-session", snapshot: { reports: [], waiting: [] } });
  manager.branch(root);
  manager.appendCustomEntry("active-branch", {});
  app.publish(1, "Fresh publication");
  const readBody = vi.fn((row: { id: string }) => {
    if (mode === "unreadable" && row.id === latest) throw Error("Cold view unreadable");
  });
  if (mode !== "stock") Object.assign(app.manager, windowedHistory(manager.getEntries.bind(manager), manager.getLeafId.bind(manager), { readBody }));
  const full = vi.spyOn(app.manager, "getEntries");
  const before = manager.getEntries().map(row => row.id);
  const append = vi.spyOn(app.fixture.pi, "appendEntry");
  void app.commands.get("status")!();
  await Promise.resolve();
  expect(app.screen().join("\n")).toContain("Fresh publication");
  expect(app.screen().join("\n")).not.toContain(report.headline);
  app.send("\x1b");
  await setImmediate();
  expect(append).not.toHaveBeenCalled();
  expect(full).not.toHaveBeenCalled();
  expect(readBody).not.toHaveBeenCalled();
  expect(manager.getEntries().map(row => row.id)).toEqual(before);
});

const stockPr = "https://github.com/example/stock/pull/123";
const nextStockPr = "https://github.com/example/stock/pull/124";

function saveStalePr(app: Awaited<ReturnType<typeof mountStatus>>) {
  const [row] = app.store.editPullRequests([parsePullRequest(stockPr)!], []);
  app.store.savePullRequestResult(row!, { kind: "open", title: "Cached stock change" }, Date.now() - 600_000);
}

function fetchGate() {
  let resolve!: (result: PullRequestResult) => void;
  const promise = new Promise<PullRequestResult>(done => { resolve = done; });
  cleanups.push(() => resolve({ kind: "unavailable" }));
  return { promise, resolve };
}

it("refreshes a merged PR on Status opening and updates the open screen", async () => {
  const app = await mountStatus();
  app.publish();
  saveStalePr(app);
  const gate = fetchGate();
  app.fetchPullRequest.mockImplementation(() => gate.promise);
  void app.commands.get("status")!();
  await setImmediate();
  app.send("p");
  expect(app.screen().join("\n")).toContain("#123 Cached stock change");
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(1);
  app.ledger!.reconcile();
  app.screen();
  app.screen();
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(1);
  gate.resolve({ kind: "closed" });
  await setImmediate();
  expect(app.screen().join("\n")).not.toContain("#123");
  expect(app.store.listPullRequests()).toEqual([]);
});

it("refreshes a merged PR on status pr but returns the cached receipt first", async () => {
  const app = await mountStatus();
  saveStalePr(app);
  const gate = fetchGate();
  app.fetchPullRequest.mockImplementation(() => gate.promise);
  const receipt = await app.run({ action: "status", op: "pr" });
  expect(receipt.content[0]!.text).toContain("#123 Cached stock change (open)");
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(1);
  gate.resolve({ kind: "closed" });
  await setImmediate();
  expect((await app.run({ action: "status", op: "pr" })).content[0]!.text).toContain("No pull requests.");
});

it("refreshes stale PRs as well as a newly added PR", async () => {
  const app = await mountStatus();
  saveStalePr(app);
  app.fetchPullRequest.mockImplementation(async ref => ref.number === 123 ? { kind: "closed" } : { kind: "unavailable" });
  const receipt = await app.run({ action: "status", op: "pr", add: [nextStockPr] });
  expect(receipt.content[0]!.text).toContain("#123 Cached stock change (open)");
  await setImmediate();
  expect(app.fetchPullRequest.mock.calls.map(([ref]) => ref.number)).toEqual([123, 124]);
  expect(app.store.listPullRequests().map(row => row.ref.number)).toEqual([124]);
});

it("keeps an unavailable PR and does not request it again on repaint or a second look", async () => {
  const app = await mountStatus();
  app.publish();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  saveStalePr(app);
  app.store.editPullRequests([parsePullRequest(nextStockPr)!], []);
  await app.run({ action: "status", op: "pr", remove: [nextStockPr] });
  await setImmediate();
  expect(app.fetchPullRequest).not.toHaveBeenCalled();
  void app.commands.get("status")!();
  await setImmediate();
  app.send("p");
  expect(app.screen().join("\n")).toContain("#123 Cached stock change");
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(1);
  app.ledger!.reconcile();
  app.screen(); app.screen();
  app.send("\x1b"); app.send("\x1b");
  void app.commands.get("status")!();
  await setImmediate();
  app.send("p");
  expect(app.screen().join("\n")).toContain("#123 Cached stock change");
  expect((await app.run({ action: "status", op: "pr" })).content[0]!.text).toContain("#123 Cached stock change (open)");
  await setImmediate();
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(now + 600_000);
  app.ledger!.reconcile();
  app.screen(); app.screen();
  await setImmediate();
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(1);
  app.send("\x1b"); app.send("\x1b");
  void app.commands.get("status")!();
  await setImmediate();
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(2);
});

it("never requests PRs for a refused session or subagent", async () => {
  const app = await mountStatus();
  app.publish();
  saveStalePr(app);
  const sessionId = vi.spyOn(app.manager, "getSessionId").mockReturnValue("another-session");
  void app.commands.get("status")!();
  await setImmediate();
  expect(app.fetchPullRequest).not.toHaveBeenCalled();
  sessionId.mockRestore();
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  void app.commands.get("status")!();
  await app.run({ action: "status", op: "pr" });
  await setImmediate();
  expect(app.fetchPullRequest).not.toHaveBeenCalled();
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  void app.commands.get("status")!();
  await setImmediate();
  expect(app.fetchPullRequest).toHaveBeenCalledTimes(1);
});

it("keeps fresh PRs and retained reports separate without writes, notices or external refresh", async () => {
  const app = await mountStatus();
  app.publish();
  // Retained rows predate Ledger and must never become current publications.
  const old = app.db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES(?,?,?,?)");
  old.run(app.session.getSessionId(), 7, JSON.stringify({ ...report, headline: "Retained release" }), 3600000);
  old.run("peer", 8, JSON.stringify({ ...report, headline: "Foreign release" }), 3600000);
  const [fresh] = app.store.editPullRequests([parsePullRequest("https://github.com/example/stock/pull/123")!], []);
  app.store.savePullRequestResult(fresh!, { kind: "unavailable" }, Date.now());
  // Count writes by the Ledger handle and commits by other connections, including Decisions.
  const writes = () => [app.db.prepare("SELECT total_changes()").pluck().get(), app.db.pragma("data_version")];
  const before = writes();
  const notices = [...app.notices];
  const messages = [...app.fixture.sent];
  void app.commands.get("status")!();
  await Promise.resolve();
  const status = app.screen();
  expect(status.join("\n")).toContain(report.headline);
  expect(status.join("\n")).not.toMatch(/#123|Retained release|Foreign release/u);
  app.send("p");
  expect(app.screen().join("\n")).toMatch(/Current pull requests[\s\S]*#123 example\/stock/u);
  app.send("\x1b"); app.send("l");
  expect(app.screen().join("\n")).toMatch(/Earlier status reports · read only[\s\S]*[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}[\s\S]*Retained release/u);
  expect(app.screen().join("\n")).not.toContain("1970-01-01T01:00:00.000Z");
  expect(app.screen().join("\n")).not.toMatch(/Foreign release|#123/u);
  app.send("\x1b");
  expect(app.screen()).toEqual(status);
  app.send("\x1b");
  await setImmediate();
  expect(writes()).toEqual(before);
  expect(app.fetchPullRequest).not.toHaveBeenCalled();
  expect(app.notices).toEqual(notices);
  expect(app.fixture.sent).toEqual(messages);
});

it("pages back to the first publication after reload and refreshes the latest view in place", async () => {
  const app = await mountStatus();
  app.publish();
  void app.commands.get("status")!();
  await Promise.resolve();
  expect(app.screen().join("\n")).toContain(report.headline);
  app.send("\x1b");
  for (let version = 2; version <= 8; version++) app.publish(version, `Review batch ${version}.`);
  app.session.appendCustomEntry("spider.status-seen", { sessionId: "another-session", snapshot: { reports: [], waiting: [] } });
  await app.stop("reload");
  const reloaded = await mountStatus({}, app);
  void reloaded.commands.get("status")!();
  await Promise.resolve();
  const lines = reloaded.screen();
  expect(lines[1]).toContain("Status");
  expect(lines.join("\n")).toContain("Review batch 8.");
  expect(lines.join("\n")).not.toContain("Review batch 7.");
  reloaded.send("h");
  expect(reloaded.screen().join("\n")).toMatch(/Milestones[\s\S]*Review batch 8\.[\s\S]*Review batch 4\./u);
  expect(reloaded.screen().join("\n")).not.toContain(report.headline);
  reloaded.send("\x1b[C"); reloaded.send("\x1b[B"); reloaded.send("\x1b[B"); reloaded.send("\r");
  expect(reloaded.screen()[1]).toMatch(/Status.*earlier report/);
  expect(reloaded.screen().join("\n")).toContain(report.headline);
  reloaded.send("\x1b"); reloaded.send("\x1b");
  expect(reloaded.screen()).toEqual(lines);
  reloaded.publish(9, "A live update after reload.");
  const prepare = vi.spyOn(reloaded.db, "prepare");
  expect(reloaded.screen().join("\n")).toContain("Review batch 8.");
  expect(prepare.mock.calls.some(([sql]) => sql.includes("substr(s.payload, CASE WHEN") || sql.includes("SELECT s.section_id AS id"))).toBe(false);
  reloaded.ledger!.reconcile();
  expect(reloaded.screen().join("\n")).toContain("A live update after reload.");
  await reloaded.stop();
  expect(reloaded.screen().join("\n")).not.toContain("A live update after reload.");
  expect(reloaded.screen().join("\n")).toContain("unfinished reply");
});

it("shows only the current session's report and age when a peer in the project has a newer report", async () => {
  statusClock();
  const app = await mountStatus();
  app.publish();
  const peerHeadline = "The peer's tests are ready.";
  vi.setSystemTime(Date.now() + 30 * 60_000);
  app.publish(1, peerHeadline, "peer-id");
  vi.setSystemTime(Date.now() + 5 * 60_000);
  await app.stop("reload");
  const reloaded = await mountStatus({}, app);
  const dock = reloaded.screen().find(row => row.includes("status ·"));
  expect(dock?.trimEnd()).toMatch(/status · 35m ago$/u);
  await click(reloaded, "status ·");
  const lines = reloaded.screen();
  expect(lines[1]).toMatch(/Status\s+35 minutes ago/);
  expect(lines.join("\n")).toContain(report.headline);
  expect(lines.join("\n")).not.toContain(peerHeadline);
  reloaded.send("h");
  expect(reloaded.screen().join("\n")).toContain(report.headline);
  expect(reloaded.screen().join("\n")).not.toContain(peerHeadline);
  expect(reloaded.session.getEntries().filter(row => row.type === "custom" && row.customType === "spider.status-seen")).toEqual([]);
});

it("ages the dock and Status report and retires the dock on shutdown", async () => {
  statusClock();
  const app = await mountStatus();
  publishBeforeDockRefresh(app);
  expect(app.screen().join("\n")).toContain("status · just now");
  void app.commands.get("status")!();
  await Promise.resolve();
  expect(app.screen()[1]).toMatch(/Status\s+just now/);
  vi.advanceTimersByTime(59_000);
  expect(app.screen()[1]).toMatch(/Status\s+1 minute ago/);
  app.send("\x1b");
  expect(app.screen().join("\n")).toContain("status · 1m ago");
  await app.stop();
  vi.advanceTimersByTime(60_000);
  expect(app.screen().join("\n")).not.toContain("status ·");
});

it("does not show a status link or overlay report when only a peer has posted", async () => {
  statusClock();
  const app = await mountStatus();
  const first = "Peer report arrived while this session was idle.";
  app.publish(1, first, "peer-id");
  vi.advanceTimersByTime(60_000);
  expect(app.screen().join("\n")).not.toContain("status ·");
  void app.commands.get("status")!();
  await Promise.resolve();
  expect(app.screen().join("\n")).toContain("No published report");
  expect(app.screen().join("\n")).not.toContain(first);
  const second = "Peer report changed while Status was open.";
  app.publish(2, second, "peer-id");
  vi.advanceTimersByTime(59_000);
  expect(app.screen().join("\n")).not.toContain(second);
  expect(app.screen().join("\n")).toContain("No published report");
  app.publish();
  vi.advanceTimersByTime(1_000);
  expect(app.screen().join("\n")).toContain(report.headline);
  app.send("\x1b");
  expect(app.screen().join("\n")).toContain("status · just now");
});

it("keeps Decisions on a colliding chord and leaves both Status fallbacks usable", async () => {
  statusClock();
  const app = await mountStatus({ statusKey: "ALT+SHIFT+D" });
  expect(app.notices.filter(text => text.includes("decisions.statusKey"))).toHaveLength(1);
  await app.run(post);
  publishBeforeDockRefresh(app);
  app.send("\x1b[100:68;4u");
  await Promise.resolve();
  expect(app.screen()[0]).toContain("Decisions · 1 open");
  app.send("\x1b");
  const dock = app.screen().find(row => row.includes("status ·"));
  expect(dock?.trimEnd()).toMatch(/status · just now$/u);
  await click(app, "status ·");
  expect(app.screen()[1]).toContain("Status");
  app.send("\x1b");
  await setImmediate();
  void app.commands.get("status")!();
  await Promise.resolve();
  expect(app.screen()[1]).toContain("Status");
});

it.each(["alt+k", "off"])("keeps Status available with decisions.statusKey set to %s", async statusKey => {
  statusClock();
  const app = await mountStatus({ statusKey });
  publishBeforeDockRefresh(app);
  expect(app.keys.has("alt+shift+s")).toBe(false);
  expect(app.keys.has("alt+k")).toBe(statusKey !== "off");
  const dock = app.screen().find(row => row.includes("status ·"));
  expect(dock?.trimEnd()).toMatch(/status · just now$/u);
  if (statusKey === "off") void app.commands.get("status")!();
  else app.send("\x1b[107;3u");
  await Promise.resolve();
  const screen = app.screen();
  expect(screen[1]).toContain("Status");
  expect(screen.join("\n")).toContain(report.headline);
  for (const hint of ["Esc close", "h history", "b blockers", "l earlier reports", "p PRs"]) {
    expect(screen.join("\n")).toContain(hint);
  }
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

it.each([0, 1, 2, 3, 5])("fits both links in one row with %i agents", count => {
  const store = new AgentStore({ listActive: () => agentRows(count), getRun: () => undefined, subscribe: () => () => {} });
  store.start();
  cleanups.push(() => store.stop());
  const links: DockLink[] = [
    { id: "decisions", label: "2 open decisions", open() {} }, { id: "status", label: "status · 12m ago", open() {} },
  ];
  const footer = new AgentFooter(store, theme, { decisionLinks: () => links, now: () => 53_000 });
  const rows = footer.render(80).map(stripTerminalSequences);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatch(/\u{F24E} {2}2 (?:open )?decisions +\u{EDA6} {2}status · 12m ago$/u);
  if (count === 0) expect(rows[0]).toContain("2 open decisions");
  if (count === 1) expect(rows[0]).toContain("helper-1");
  if (count > 1) expect(rows[0]).toContain(`${count} workers`);
});

it("opens painted status and decision links on their own row or the shared row", () => {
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
  expect(rows[0]).toContain("2 decisions (Option+Shift+D)");
  const statusX = rows[0]!.indexOf("status");
  const statusPress = { type: "press" as const, button: "left" as const, x: statusX, y: 0, width: 80, height: 1, screenX: statusX, screenY: 0, shift: false, alt: false, ctrl: false };
  expect(footer.handleMouse(statusPress)?.handled).toBe(true);
  expect(clicked).toEqual([]);
  expect(footer.handleMouse({ ...statusPress, type: "click" })?.handled).toBe(true);
  expect(clicked).toEqual(["status"]);
  const compact = footer.render(18).map(stripTerminalSequences);
  expect(compact).toEqual([expect.stringMatching(/5 workers$/u), expect.stringMatching(/\u{F24E} +2$/u)]);
  expect(footer.handleMouse({ ...statusPress, type: "click" })).toBeUndefined();
  const decisionPress = { ...statusPress, x: 17, y: 1, screenX: 17, screenY: 1, width: 18, height: 2 };
  expect(footer.handleMouse(decisionPress)?.handled).toBe(true);
  expect(footer.handleMouse({ ...decisionPress, type: "click" })?.handled).toBe(true);
  expect(clicked).toEqual(["status", "decisions"]);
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
  expect(commands).toEqual(["decisions", "status"]);
  expect(keys).toEqual(value === "reserved" ? [] : [...(value === "off" ? [] : [value ? "alt+shift+k" : "alt+shift+d"]), "alt+shift+s"]);
});

it.each(["decisions.openKey", "decisions.statusKey"])("validates stored and edited %s with layer fallback", key => {
  const cwd = fixtureFolder();
  const global = join(cwd, "global");
  const local = join(cwd, ".spider");
  mkdirSync(global);
  writeFileSync(join(global, "config.json"), JSON.stringify({ [key]: " ALT+K " }));
  writeFileSync(join(local, "config.json"), JSON.stringify({ [key]: "ctrl+k" }));
  const values = configValues(cwd, local, global);
  expect(values.config[key]).toBe("alt+k");
  expect(values.sources[key]).toBe("global");
  expect(values.errors.join(" ")).toContain(`invalid ${key}`);
  expect(() => controlConfig("set", cwd, key, "control+j")).toThrow(`${key} must be an alt`);
  controlConfig("set", cwd, key, "off");
  expect(controlConfig("get", cwd, key)).toBe("off");
});
