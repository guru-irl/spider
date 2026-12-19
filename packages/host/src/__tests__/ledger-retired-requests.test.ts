const processAttempt = vi.hoisted(() => vi.fn((): never => { throw Error("Unexpected external operation"); }));
vi.mock("../../../subagents/src/kill-process.js", () => ({
  isProcessAlive: processAttempt, killProcessGroup: processAttempt,
  isProcessGroupAlive: processAttempt, isProcessOrGroupAlive: processAttempt,
}));

import * as native from "../../../db-core/src/native-paths";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { bindSession, getBinding, openGlobal, paths, resolveProjectReadOnlyIn, setGlobalDbPathForTests } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import * as sqlite from "../../../db-core/src/sqlite-native";
import * as control from "../control";
import { clearActions, type SpiderArgs } from "../dispatch";
import spiderExtension from "../extension";
import * as admission from "../roam/admission";
import { UsageAccounting } from "../usage-accounting";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events";

afterAll(() => { expect(processAttempt).not.toHaveBeenCalled(); });

function fixture(bound = false) {
  const root = realpathSync(mkdtempSync(scratchDbPath("retired-requests")));
  const previous = paths.globalRoot;
  const handles: ReturnType<typeof sqlite.openSqliteRaw>[] = [];
  onTestFinished(() => {
    clearActions();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setGlobalDbPathForTests(null);
    paths.globalRoot = previous;
    for (const db of handles.reverse()) if (db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  vi.stubGlobal("fetch", processAttempt);
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const cwd = join(root, "caller"), target = join(root, "bound");
  paths.globalRoot = join(root, "global");
  for (const dir of [paths.globalRoot, cwd, target]) mkdirSync(dir);
  setGlobalDbPathForTests(join(paths.globalRoot, "spider.db"));
  vi.spyOn(native, "discoverGit").mockReturnValue({ checkedAt: 0, fingerprint: "" });
  const open = sqlite.openSqliteRaw;
  const opens = vi.spyOn(sqlite, "openSqliteRaw").mockImplementation((file, options) => {
    if (typeof file !== "string" || !file.startsWith(root + sep)) return processAttempt();
    const handle = open(file, options);
    handles.push(handle);
    return handle;
  });
  const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
  vi.spyOn(admission, "registerAdmission").mockReturnValue({
    inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
    close: async () => {}, freeze: async () => {}, unfreeze: async () => {},
  });
  const sessionId = "parent";
  const { pi, ctx } = createHostSessionFixture({ cwd, sessionId, hasUI: false });
  spiderExtension(pi, hostUnitPorts);
  type Tool = Parameters<Parameters<typeof spiderExtension>[0]["registerTool"]>[0];
  const tool = (pi as typeof pi & { getAllTools(): Tool[] }).getAllTools().find(t => t.name === "spider")!;
  const catalog = openGlobal();
  if (bound) bindSession(catalog, sessionId, target);
  const owner = resolveProjectReadOnlyIn(catalog, cwd, sessionId);
  expect(owner.projectKey).toBe(bound ? target : cwd);
  const files = [cwd, target].map(dir => resolveProjectReadOnlyIn(catalog, dir).dbPath);
  const activate = vi.spyOn(UsageAccounting.prototype, "activate");
  const fallback = vi.spyOn(UsageAccounting.prototype, "takeFallback");
  const settings = vi.spyOn(control, "configValues");
  opens.mockClear();
  function state() {
    return {
      projects: catalog.prepare("SELECT project_key, db_path FROM projects ORDER BY project_key").all(),
      binding: getBinding(catalog, sessionId), files: files.filter(file => existsSync(file)),
      opens: opens.mock.calls.length, settings: settings.mock.calls.length,
      activations: activate.mock.calls.length, fallbacks: fallback.mock.calls.length,
    };
  }
  function validate(args: ToolCall["arguments"]) {
    return validateToolArguments(tool as Parameters<typeof validateToolArguments>[0], {
      type: "toolCall", id: "validate", name: tool.name, arguments: tool.prepareArguments!(args) as ToolCall["arguments"],
    });
  }
  function execute(args: ToolCall["arguments"], context: unknown = ctx) {
    return tool.execute("call", args as SpiderArgs, undefined, undefined, context);
  }
  return { target, owner, gate, state, validate, execute };
}

const retired: ToolCall["arguments"][] = [{ action: "todo", op: "list" }, { action: "import", sourceMode: "todos-db" }];

it("keeps neighboring import modes in the Pi schema but rejects retired requests", () => {
  const { validate } = fixture();
  for (const sourceMode of ["pi", "hermes-db", "context-db"]) {
    const args = { action: "import", sourceMode };
    expect(validate(args)).toEqual(args);
  }
  for (const args of retired) expect(() => validate(args), JSON.stringify(args)).toThrow(/Validation failed/);
});

const directRequests: ToolCall["arguments"][] = [...retired, { action: ["todo"], op: "list" }, { action: "import", sourceMode: ["todos-db"] }];

for (const request of directRequests) {
  for (const mode of ["explicit", "implicit", "bound"]) {
    it(`refuses retired ${JSON.stringify(request)} before adopting the ${mode} project`, async () => {
      const { state, execute, target } = fixture(mode === "bound");
      const before = state();
      expect(before).toMatchObject({ projects: [], files: [], opens: 0, settings: 0, activations: 0, fallbacks: 0 });
      const reply = execute(mode === "explicit" ? { ...request, cwd: target } : request);
      if (request.action !== "import") {
        const result = await reply;
        expect(result).toMatchObject({ isError: true, details: { error: "unknown action: todo" } });
        expect.soft(result).toMatchObject({ content: [{ type: "text", text: expect.stringContaining("ledger") }] });
      } else {
        await expect(reply).rejects.toThrow(/^source mode 'todos-db' not yet implemented$/);
      }
      expect(state()).toEqual(before);
    });
  }
}

it("does not even read the caller cwd for a retired request", async () => {
  const { execute } = fixture();
  const caller = { get cwd(): never { throw Error("unexpected cwd access"); } };
  await expect.soft(execute(retired[0], caller)).resolves.toMatchObject({ details: { error: "unknown action: todo" } });
  await expect(execute(retired[1], caller)).rejects.toThrow(/^source mode 'todos-db' not yet implemented$/);
});

it("keeps ownership ahead of both refusals and preserves the three early exceptions", async () => {
  const { gate, execute } = fixture();
  gate.kind = "blocked";
  for (const request of directRequests) await expect(execute(request)).rejects.toThrow(/^Session ownership is not available; run \/spider roam doctor\.$/);
  await expect(execute({ action: "notify" })).resolves.toMatchObject({ details: { error: expect.stringContaining("notify is retired") } });
  await expect(execute({ action: "context" }, { getContextUsage: () => ({ tokens: 7 }) })).resolves.toMatchObject({ details: { tokens: 7 } });
  await expect(execute({ action: "control", command: "move-self" })).resolves.toMatchObject({ details: { code: "not-active-session" } });
});

it("leaves unrelated unknown actions on the ordinary dispatch path", async () => {
  const { execute, state } = fixture();
  await expect(execute({ action: "other", sourceMode: "todos-db" })).resolves.toMatchObject({
    isError: true, details: { error: "unknown action: other" },
  });
  expect(state().fallbacks).toBe(1);
});

it("does not turn an array action into an import", async () => {
  const { execute } = fixture();
  await expect(execute({ action: ["import"], sourceMode: "todos-db" })).resolves.toMatchObject({
    isError: true, details: { error: "unknown action: import" },
  });
});

for (const sourceMode of ["hermes-db", "context-db"]) {
  it(`keeps the direct ${sourceMode} import error`, async () => {
    const { execute } = fixture();
    await expect(execute({ action: "import", sourceMode })).rejects.toThrow(new Error(`source mode '${sourceMode}' not yet implemented`));
  });
}

it("still registers the bound owner and accounts for a permitted Pi import", async () => {
  const { execute, state, owner } = fixture(true);
  expect(state().projects).toEqual([]);
  await expect(execute({ action: "import", sourceMode: "pi", sessions: [] })).resolves.toMatchObject({
    isError: false, details: { imported: 0, skipped: 0, perSession: [] },
  });
  const after = state();
  expect(after.projects).toEqual([{ project_key: owner.projectKey, db_path: owner.dbPath }]);
  expect(after.files).toEqual([owner.dbPath]);
  expect(after.opens).toBeGreaterThan(0);
  expect(after.settings).toBeGreaterThan(0);
  expect(after).toMatchObject({ activations: 1, fallbacks: 1 });
});
