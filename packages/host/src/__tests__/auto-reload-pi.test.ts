import { afterEach, beforeEach, expect, it, onTestFinished, vi as vitest } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { paths } from "@spider/db-core";
import { pathToFileURL } from "node:url";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionCommandContextActions, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { registerAutoReload } from "../auto-reload.js";
import { boxReloadFiles, publishFile } from "./fixtures/box-reload.js";
import { boxNativeShim, macNativeShim } from "./fixtures/mac-native-shim";

// The Pi runtime returns before its queued command finishes; await that command, not a timer.
const reloadSends = new Set<Promise<void>>();
const vi = { ...vitest, async advanceTimersByTimeAsync(ms: number) {
  const result = await vitest.advanceTimersByTimeAsync(ms);
  await Promise.all([...reloadSends]);
  return result;
} };
function trackSends(target: AgentSession) {
  const send = target.sendUserMessage.bind(target);
  vitest.spyOn(target, "sendUserMessage").mockImplementation((...args) => {
    const result = send(...args);
    reloadSends.add(result);
    void result.then(() => reloadSends.delete(result), () => reloadSends.delete(result));
    return result;
  });
}

const initial = { sha: "aaaaaaa", dirty: false, builtAt: "2026-01-01T00:00:00.000Z", version: "0.1.0" };
const updated = { sha: "bbbbbbb", dirty: false, builtAt: "2026-01-02T00:00:00.000Z", version: "0.1.0" };
const reloadBridge = Symbol.for("spider.test.box-reload");
let root: string;
let session: AgentSession | undefined;
let reloading: Promise<void> | undefined;
let agentDirBeforeTest: string | undefined;
let agentDirBeforeBox: string | undefined;

beforeEach(() => {
  mkdirSync(join(paths.globalRoot, "roam"), { recursive: true, mode: 0o700 });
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
  vi.restoreAllMocks();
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
      registerAutoReload(pi, { identity: loaded, url: `${pathToFileURL(file).href}?build=fixture` }, () => true, () => true, () => false, undefined, undefined, () => ({ kind: "ok" }));
      pi.on("input", () => { inputs++; });
      pi.on("agent_start", () => { turns++; });
    }],
  });
  await loader.reload();
  ({ session } = await createAgentSession({ cwd: root, agentDir: join(root, "agent"), resourceLoader: loader,
    modelRuntime: models, model: provider.getModel(), settingsManager: settings,
    sessionManager: SessionManager.inMemory(), noTools: "all" }));
  trackSends(session);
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


it.each(["unchanged", "changed addon"] as const)("reports a box update on A and preflights a %s same-release rebind", async native => {
  const box = boxReloadFiles(root);
  const banner = (identity: typeof initial) => `// SPIDER_BUILD_ID=${identity.sha}@${identity.builtAt} v${identity.version}\n`;
  box.install("a", banner(initial));
  box.install("b", banner(updated));
  box.activate("a");
  const pinned = boxNativeShim(box);
  const provider = fauxProvider({ models: [{ id: "fixture" }], tokensPerSecond: 0 });
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  models.registerNativeProvider(provider.provider);
  const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  let inputs = 0, turns = 0, reloads = 0, shutdowns = 0;
  const starts: string[] = [], errors: string[] = [];
  const notices: Array<{ message: string; type?: string; runner: AgentSession["extensionRunner"] }> = [];
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: box.agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    systemPromptOverride: () => "Local reload test.",
    extensionFactories: [async pi => { await pinned.activate(pi, async url => ({ default() {
      registerAutoReload(pi, { identity: initial, url }, () => true, () => true, () => false, undefined, undefined, pinned.preflight);
      pi.on("session_start", event => { starts.push(event.reason); });
      pi.on("session_shutdown", () => { shutdowns++; });
      pi.on("input", () => { inputs++; });
      pi.on("agent_start", () => { turns++; });
      pi.registerTool({ name: "fixture_box", label: "Fixture", description: "Report the launch release",
        parameters: { type: "object", properties: {} } as never, execute: async () => ({ content: [], details: initial.sha }) });
    } })); }],
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toEqual([]);
  ({ session } = await createAgentSession({ cwd: root, agentDir: box.agentDir, resourceLoader: loader,
    modelRuntime: models, model: provider.getModel(), settingsManager: settings,
    sessionManager: SessionManager.inMemory(), noTools: "all" }));
  trackSends(session);
  const ui = { notify(message: string, type?: string) { notices.push({ message, type, runner: session!.extensionRunner }); },
    getEditorText: () => "", onTerminalInput: () => () => {},
  } as unknown as ExtensionUIContext;
  const actions = { reload: () => { reloads++; reloading = session!.reload(); return reloading; } } as ExtensionCommandContextActions;
  vi.useFakeTimers();
  await session.bindExtensions({ mode: "tui", uiContext: ui, commandContextActions: actions,
    onError: error => errors.push(error.error) });
  const before = session.sessionManager.getEntries().length;
  const runnerA = session.extensionRunner;
  const initialStarts = [...starts];
  expect(initialStarts).toHaveLength(1);

  box.activate("b");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(notices).toEqual([]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reloads).toBe(0);
  expect(shutdowns).toBe(0);
  expect(session.extensionRunner).toBe(runnerA);
  expect(notices).toEqual([{ message: "Spider update ready. Restart required.", type: "info", runner: runnerA }]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(notices).toHaveLength(1);
  expect(starts).toEqual(initialStarts);

  box.activate("a");
  if (native === "changed addon") publishFile(pinned.addon, Buffer.concat([readFileSync(pinned.addon), Buffer.from("changed")]));
  const command = runnerA.getCommand("spider-reload");
  expect(command).toBeDefined();
  await command!.handler("", runnerA.createCommandContext());
  if (native === "changed addon") {
    expect(reloads).toBe(0);
    expect(shutdowns).toBe(0);
    expect(starts).toEqual(initialStarts);
    expect(session.extensionRunner).toBe(runnerA);
    expect(notices.slice(1)).toEqual([{ message: "Spider could not verify its SQLite library. Restart Pi.", type: "info", runner: runnerA }]);
    const answer = await runnerA.getToolDefinition("fixture_box")!.execute("fixture", {}, undefined, undefined, runnerA.createToolContext("fixture", undefined));
    expect(answer.details).toBe(initial.sha);
  } else {
    expect(reloads).toBe(1);
    expect(shutdowns).toBe(1);
    expect(starts).toEqual([...initialStarts, "reload"]);
    expect(session.extensionRunner).not.toBe(runnerA);
  }
  expect(session.extensionRunner.getCommand("spider-reload")).toBeDefined();
  expect(inputs).toBe(0);
  expect(turns).toBe(0);
  expect(provider.state.callCount).toBe(0);
  expect(session.sessionManager.getEntries()).toHaveLength(before);
  expect(errors).toEqual([]);
}, 5000);


it.each(["reload", "startup"] as const)("shows the SQLite refusal notice through Pi on %s", async phase => {
  const box = boxReloadFiles(root, { testSqliteMaps: true });
  const maps = join(root, "sqlite-maps.txt");
  const mappedImage = "01000-02000 r-xp 00000000 08:01 123 /old release/better_sqlite3.node (deleted)\n";
  publishFile(maps, "unreadable maps\n");
  const handoff = "spider.sqlite-native-pin.v1";
  const key = Symbol.for(handoff);
  const host = process as typeof process & { [key]?: unknown };
  const prior = Object.getOwnPropertyDescriptor(host, key), inherited = getEnvironmentData(handoff);
  onTestFinished(() => {
    if (prior) Object.defineProperty(host, key, prior); else delete host[key];
    setEnvironmentData(handoff, inherited);
  });
  vi.stubEnv("SPIDER_TEST_SQLITE_MAPS", maps);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", box.globalRoot);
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
  box.activate("b");
  // A legacy runner has no proof. It must not be adopted even if it used the same addon.
  if (phase === "reload") publishFile(box.shim, `export { default } from ${JSON.stringify(box.bundle("a"))};`);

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
    expect(events).toEqual(["shutdown", "Spider update not loaded: this Pi started before Spider's SQLite guard. Restart Pi to load this Spider release."]);
    expect(readFileSync(join(box.globalRoot, "logs", "sqlite-guard.log"), "utf8")).toContain("this Pi started before Spider's SQLite guard");
    expect(noticeRunner).not.toBe(oldRunner);
  } else {
    expect(events).toEqual(["Spider could not verify its database library; see the log. Restart Pi to load this Spider release."]);
    expect(readFileSync(join(box.globalRoot, "logs", "sqlite-guard.log"), "utf8")).toContain("could not verify mapped SQLite images");
  }
  expect(noticeRunner).toBe(session.extensionRunner);
  expect(getEnvironmentData(handoff)).toMatchObject({ kind: "refused" });
  expect(warnings).toEqual(["warning"]);
  expect(errors).toEqual([]);
  expect(loader.getExtensions().errors).toEqual([]);
  expect(session.getAllTools().map(tool => tool.name)).not.toContain("spider_fixture");
  expect(provider.state.callCount).toBe(0);
});

it.each(["Mac preflight keeps the old runner", "Mac stock reload refuses unproved identity", "Mac JS-only preflight rebinds"] as const)(
  "%s", async scenario => {
    const file = join(root, "extension.js");
    const marker = (identity: typeof initial) => `// SPIDER_BUILD_ID=${identity.sha}@${identity.builtAt} v${identity.version}\n`;
    publishFile(file, marker(initial)); publishFile(`${file}.ready`, marker(initial));
    const mac = macNativeShim(root, file);
    const provider = fauxProvider({ models: [{ id: "fixture" }], tokensPerSecond: 0 });
    const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
      modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    models.registerNativeProvider(provider.provider);
    const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const events: string[] = [], errors: string[] = [], notices: string[] = [];
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: join(root, "agent"), settingsManager: settings,
      noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
      systemPromptOverride: () => "Local reload test.",
      extensionFactories: [async pi => { await mac.activate(pi, async url => {
        const identity = readFileSync(file, "utf8") === marker(initial) ? initial : updated;
        return { default() {
          registerAutoReload(pi, { identity, url }, () => true, () => true, () => false, undefined, undefined, mac.preflight);
          pi.on("session_shutdown", () => { events.push("shutdown"); });
          pi.on("input", () => { events.push("input"); });
          pi.on("agent_start", () => { events.push("model turn"); });
          pi.registerTool({ name: "fixture_native", label: "Fixture", description: "Read fixture build identity",
            parameters: { type: "object", properties: {} } as never, execute: async () => ({ content: [], details: identity.sha }) });
        } };
      }); }],
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    ({ session } = await createAgentSession({ cwd: root, agentDir: join(root, "agent"), resourceLoader: loader,
      modelRuntime: models, model: provider.getModel(), settingsManager: settings, sessionManager: SessionManager.inMemory(), noTools: "builtin" }));
    trackSends(session);
    const actions = { reload: () => { reloading = session!.reload(); return reloading; } } as ExtensionCommandContextActions;
    const ui = { notify: (message: string) => notices.push(message), getEditorText: () => "", onTerminalInput: () => () => {} } as unknown as ExtensionUIContext;
    vi.useFakeTimers();
    await session.bindExtensions({ mode: "tui", uiContext: ui, commandContextActions: actions, onError: error => errors.push(error.error) });
    const old = session.extensionRunner;
    const answer = async () => (await session!.extensionRunner.getToolDefinition("fixture_native")?.execute("fixture", {}, undefined, undefined,
      session!.extensionRunner.createToolContext("fixture", undefined)))?.details;
    expect(await answer()).toBe(initial.sha);
    publishFile(file, marker(updated)); publishFile(`${file}.ready`, marker(updated));
    if (scenario === "Mac stock reload refuses unproved identity") {
      mac.raw.sharedObjects = undefined;
      await session.reload();
      expect(session.extensionRunner).not.toBe(old);
      expect(await answer()).toBeUndefined();
      expect(session.extensionRunner.getAllRegisteredTools()).toEqual([]);
      expect(events).toEqual(["shutdown"]);
      expect(notices).toEqual([expect.stringMatching(/^Spider update not loaded: .*Restart Pi/)]);
    } else {
      if (scenario === "Mac preflight keeps the old runner") publishFile(mac.wrapper, readFileSync(mac.wrapper, "utf8") + "\n// changed\n");
      await vi.advanceTimersByTimeAsync(60_000);
      await reloading;
      if (scenario === "Mac preflight keeps the old runner") {
        expect(session.extensionRunner).toBe(old);
        expect(await answer()).toBe(initial.sha);
        expect(events).toEqual([]);
        expect(notices).toEqual(["Spider update ready. Restart required."]);
        await old.getCommand("spider-reload")!.handler("", old.createCommandContext());
        expect(session.extensionRunner).toBe(old);
        expect(notices).toEqual(Array(2).fill("Spider update ready. Restart required."));
      } else {
        expect(session.extensionRunner).not.toBe(old);
        expect(await answer()).toBe(updated.sha);
        expect(events).toEqual(["shutdown"]);
        expect(notices).toEqual(["Spider updated to bbbbbbb."]);
      }
    }
    expect(errors).toEqual([]);
    expect(loader.getExtensions().errors).toEqual([]);
    expect(provider.state.callCount).toBe(0);
  }, 5000,
);
