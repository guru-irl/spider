import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@spider/db-core";
import { pathToFileURL } from "node:url";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionCommandContextActions, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { registerAutoReload } from "../auto-reload.js";
import { boxReloadFiles, publishFile } from "./fixtures/box-reload.js";

const initial = { sha: "aaaaaaa", dirty: false, builtAt: "2026-01-01T00:00:00.000Z", version: "0.1.0" };
const updated = { sha: "bbbbbbb", dirty: false, builtAt: "2026-01-02T00:00:00.000Z", version: "0.1.0" };
const emptySqliteMaps = "01000-02000 r--p 00000000 00:00 0 [heap]\n";
const reloadBridge = Symbol.for("spider.test.box-reload");
let root: string;
let session: AgentSession | undefined;
let reloading: Promise<void> | undefined;
let agentDirBeforeTest: string | undefined;
let agentDirBeforeBox: string | undefined;

beforeEach(() => {
  agentDirBeforeTest = process.env.PI_CODING_AGENT_DIR;
  const parent = join(paths.scratch("worktree", process.cwd()), "auto-reload-pi");
  mkdirSync(parent, { recursive: true });
  root = mkdtempSync(join(realpathSync(parent), "session-"));
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
});

afterEach(async () => {
  await reloading?.catch(() => {});
  reloading = undefined;
  if (session) {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose(); session = undefined;
  }
  vi.useRealTimers();
  vi.unstubAllEnvs();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("spider.auto-reload.v1")];
  delete (globalThis as Record<symbol, unknown>)[reloadBridge];
  rmSync(root, { recursive: true, force: true });
});

it("sets the agent directory for a box case", () => {
  agentDirBeforeBox = agentDirBeforeTest;
  const box = boxReloadFiles(root);
  expect(process.env.PI_CODING_AGENT_DIR).toBe(box.agentDir);
});

it("restores the agent directory after the box case", () => {
  expect(agentDirBeforeTest).toBe(agentDirBeforeBox);
});

it("runs the registered command through pi and reloads without input or model turns", async () => {
  const file = join(root, "extension.js");
  const marker = (identity: typeof initial) => `// SPIDER_BUILD_ID=${identity.sha}@${identity.builtAt} v${identity.version}\n`;
  publishFile(file, marker(initial));
  publishFile(`${file}.ready`, marker(initial));
  const provider = fauxProvider({ models: [{ id: "fixture" }], tokensPerSecond: 0 });
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  models.registerNativeProvider(provider.provider);
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  let loaded = initial;
  let inputs = 0, turns = 0, reloads = 0;
  const notices: Array<[string, string | undefined]> = [];
  const errors: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: join(root, "agent"), settingsManager: settings,
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    systemPromptOverride: () => "Local reload test.",
    extensionFactories: [pi => {
      registerAutoReload(pi, { identity: loaded, url: `${pathToFileURL(file).href}?build=fixture` }, () => true, () => true, () => false);
      pi.on("input", () => { inputs++; });
      pi.on("agent_start", () => { turns++; });
    }],
  });
  await loader.reload();
  ({ session } = await createAgentSession({ cwd: root, agentDir: join(root, "agent"), resourceLoader: loader,
    modelRuntime: models, model: provider.getModel(), settingsManager: settings,
    sessionManager: SessionManager.inMemory(), noTools: "all" }));
  const ui = { notify: (message: string, type?: string) => notices.push([message, type]),
    getEditorText: () => "", onTerminalInput: () => () => {} } as unknown as ExtensionUIContext;
  const actions = { reload: () => { reloads++; loaded = updated; reloading = session!.reload(); return reloading; } } as ExtensionCommandContextActions;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
  await session.bindExtensions({ mode: "tui", uiContext: ui, commandContextActions: actions,
    onError: error => errors.push(error.error) });
  const before = session.sessionManager.getEntries().length;
  publishFile(file, marker(updated));
  publishFile(`${file}.ready`, marker(updated));

  await vi.advanceTimersByTimeAsync(30_000);
  expect(reloads).toBe(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reloads).toBe(1);
  await reloading;
  expect(notices).toEqual([["Spider updated to bbbbbbb.", "info"]]);
  expect(inputs).toBe(0);
  expect(turns).toBe(0);
  expect(provider.state.callCount).toBe(0);
  expect(session.sessionManager.getEntries()).toHaveLength(before);
  expect(errors).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reloads).toBe(1);
}, 5000);


it.each(["ordinary switch", "shim replaced after the final check"] as const)(
  "loads the active box release through Pi without a model turn: %s", async scenario => {
    const box = boxReloadFiles(root, { testSqliteMaps: true });
    const maps = join(root, "sqlite-maps.txt");
    publishFile(maps, emptySqliteMaps);
    vi.stubEnv("SPIDER_TEST_SQLITE_MAPS", maps);
    // Real native ESM modules must report their own path and run their own code.
    // The bridge only supplies the detector from this test worker's source tree.
    (globalThis as Record<symbol, unknown>)[reloadBridge] = (pi: Parameters<typeof registerAutoReload>[0], url: string) => {
      registerAutoReload(pi, { identity: initial, url }, () => true, () => true, () => false);
    };
    for (const id of ["a", "b", "c"] as const) {
      box.install(id, `// SPIDER_BUILD_ID=aaaaaaa@2026-01-01T00:00:00.000Z v0.1.0\n`, `
export default function (pi) {
  globalThis[Symbol.for("spider.test.box-reload")](pi, import.meta.url);
  pi.on("session_start", (_event, ctx) => ctx.ui.notify("Running ${id}", "info"));
}
`);
    }
    box.activate("a");
    const provider = fauxProvider({ models: [{ id: "fixture" }], tokensPerSecond: 0 });
    const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
      modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    models.registerNativeProvider(provider.provider);
    const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    let inputs = 0, turns = 0, reloads = 0;
    const starts: string[] = [], notices: string[] = [], errors: string[] = [];
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: box.agentDir, settingsManager: settings, additionalExtensionPaths: [box.shim],
      noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
      systemPromptOverride: () => "Local reload test.",
      extensionFactories: [pi => {
        pi.on("input", () => { inputs++; });
        pi.on("agent_start", () => { turns++; });
      }],
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session } = await createAgentSession({ cwd: root, agentDir: box.agentDir, resourceLoader: loader,
      modelRuntime: models, model: provider.getModel(), settingsManager: settings,
      sessionManager: SessionManager.inMemory(), noTools: "all" }));
    const listeners = new Set<(data: string) => unknown>();
    const ui = { notify(message: string) {
      if (message.startsWith("Running ")) starts.push(message);
      else notices.push(message);
    }, getEditorText: () => "", onTerminalInput(listener: (data: string) => unknown) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } } as unknown as ExtensionUIContext;
    const actions = { reload: () => {
      if (++reloads === 1 && scenario === "shim replaced after the final check") box.writeShim("c");
      reloading = session!.reload();
      return reloading;
    } } as ExtensionCommandContextActions;
    vi.useFakeTimers();
    await session.bindExtensions({ mode: "tui", uiContext: ui, commandContextActions: actions,
      onError: error => errors.push(error.error) });
    const before = session.sessionManager.getEntries().length;
    const poll = () => vi.advanceTimersByTimeAsync(30_000);
    const expectSwitch = async (count: number, running: string) => {
      await poll();
      expect(reloads).toBe(count - 1);
      await poll();
      expect(reloads).toBe(count);
      await reloading;
      expect(loader.getExtensions().errors).toEqual([]);
      expect(starts.at(-1)).toBe(`Running ${running}`);
      expect(starts).toHaveLength(count + 1);
      expect(listeners.size).toBe(1);
    };
    expect(starts).toEqual(["Running a"]);
    expect(listeners.size).toBe(1);

    box.activate("b");
    if (scenario === "shim replaced after the final check") {
      await expectSwitch(1, "c");
      expect(notices).toEqual([]);
      await poll();
      await poll();
      expect(reloads).toBe(1);
      box.writeShim("b");
    }
    const first = scenario === "ordinary switch" ? 1 : 2;
    await expectSwitch(first, "b");
    box.activate("a");
    await expectSwitch(first + 1, "a");
    box.activate("b");
    await expectSwitch(first + 2, "b");
    await poll();
    await poll();
    expect(reloads).toBe(first + 2);
    expect(notices).toEqual(Array(3).fill("Spider updated to aaaaaaa."));
    expect(inputs).toBe(0);
    expect(turns).toBe(0);
    expect(provider.state.callCount).toBe(0);
    expect(session.sessionManager.getEntries()).toHaveLength(before);
    expect(errors).toEqual([]);
  }, 5000,
);


it.each(["reload", "startup"] as const)("shows the SQLite refusal notice through Pi on %s", async phase => {
  const box = boxReloadFiles(root, { testSqliteMaps: true });
  const maps = join(root, "sqlite-maps.txt");
  const mappedImage = "01000-02000 r-xp 00000000 08:01 123 /old release/better_sqlite3.node (deleted)\n";
  publishFile(maps, phase === "reload" ? emptySqliteMaps : "unreadable maps\n");
  vi.stubEnv("SPIDER_TEST_SQLITE_MAPS", maps);
  const events: string[] = [];
  (globalThis as Record<symbol, unknown>)[reloadBridge] = (event: string) => events.push(event);
  const mark = 'value => globalThis[Symbol.for("spider.test.box-reload")](value)';
  box.install("a", "", `
export default pi => {
  pi.on("session_shutdown", () => (${mark})("shutdown"));
  pi.registerTool({ name: "spider_fixture", label: "Spider fixture", description: "Fixture tool",
    parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) });
};`);
  box.install("b", "", `(${mark})("candidate evaluated"); export default () => (${mark})("candidate activated");`);
  box.activate(phase === "reload" ? "a" : "b");

  const provider = fauxProvider({ models: [{ id: "fixture" }], tokensPerSecond: 0 });
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  models.registerNativeProvider(provider.provider);
  const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: box.agentDir, settingsManager: settings, additionalExtensionPaths: [box.shim],
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    systemPromptOverride: () => "Local reload test.",
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toEqual([]);
  ({ session } = await createAgentSession({ cwd: root, agentDir: box.agentDir, resourceLoader: loader,
    modelRuntime: models, model: provider.getModel(), settingsManager: settings,
    sessionManager: SessionManager.inMemory(), noTools: "builtin" }));
  const oldRunner = session.extensionRunner;
  const errors: string[] = [];
  const warnings: Array<string | undefined> = [];
  let noticeRunner: AgentSession["extensionRunner"] | undefined;
  const ui = { notify(message: string, type?: string) {
    noticeRunner = session!.extensionRunner;
    events.push(message);
    warnings.push(type);
  } } as unknown as ExtensionUIContext;
  await session.bindExtensions({ mode: "tui", uiContext: ui,
    commandContextActions: {} as ExtensionCommandContextActions, onError: error => errors.push(error.error) });
  if (phase === "reload") {
    expect(session.getAllTools().map(tool => tool.name)).toContain("spider_fixture");
    publishFile(maps, mappedImage);
    box.activate("b");
    await session.reload();
    expect(events).toEqual(["shutdown", "Spider update not loaded: candidate would use a different SQLite image. Restart Pi to load this Spider release."]);
    expect(noticeRunner).not.toBe(oldRunner);
  } else {
    expect(events).toEqual(["Spider did not start: could not verify mapped SQLite images. Restart Pi to load this Spider release."]);
  }
  expect(noticeRunner).toBe(session.extensionRunner);
  expect(warnings).toEqual(["warning"]);
  expect(errors).toEqual([]);
  expect(loader.getExtensions().errors).toEqual([]);
  expect(session.getAllTools().map(tool => tool.name)).not.toContain("spider_fixture");
  expect(provider.state.callCount).toBe(0);
});
