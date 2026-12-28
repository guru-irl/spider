import { installLedgerDb } from "./fixtures/ledger-db";
import { createHostSessionFixture, withPiEvents, hostUnitPorts } from './fixtures/pi-events';
// packages/host/src/__tests__/extension.test.ts
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { SessionManager, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import {
  bindSession,
  openDb,
  paths,
  REPO_SCHEMA,
  resolveProjectReadOnlyIn,
  setGlobalDbPathForTests,
  type Db,
} from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { ToolReply } from "@spider/ledger";
import { buildSpiderBlock } from "@spider/superpowers";
import * as admission from "../roam/admission";
import * as history from "../session-run-db";
import { INTERCOM_EXTENSION_REGISTER_EVENT, INTERCOM_EXTENSION_REGISTRY_READY_EVENT, type IntercomExtensionRegistration } from "@spider/intercom/extension-api";
import { controlConfig } from "../control";
import { makeRunHandler } from "@spider/subagents";
import spiderExtension, { buildActionCtx, sessionIdOf, cwdOf } from "../extension";
import { HostEmbeddingRuntime } from "../embedding-runtime";
import { clearActions, getAction, type SpiderArgs } from "../dispatch";
import { HOOK_NAMES, registerHooks } from "../hooks";
import { assertPostOpenIsolation, assertPreflightIsolation, gitInit, isPathInside, type ExpectedRoots } from "./fixture-safety";

let scratch: string;
let EXPECTED: ExpectedRoots;
let previousRoot: string;
let stopLedger: (() => Promise<void>) | undefined;
const probeHandles: Db[] = [];
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(dirname(scratchDbPath("host")), "extension-")));
  EXPECTED = { worktree: scratch, repo: scratch, global: scratch };
  previousRoot = paths.globalRoot;
  paths.globalRoot = join(scratch, "global");
  setGlobalDbPathForTests(join(scratch, "registry.db"));
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
});
afterEach(async () => {
  try { await stopLedger?.(); }
  finally {
    stopLedger = undefined;
    clearActions();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const db of probeHandles.splice(0)) { try { if (db.raw.open) db.close(); } catch { /* best-effort */ } }
    setGlobalDbPathForTests(null);
    paths.globalRoot = previousRoot;
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Permanent isolation guard (do not remove; shared with organism-wiring.test.ts via
 *  fixture-safety.ts). The 'skill' test below drives the real organism runtime with a
 *  valid session id + real SessionManager, which INSERTs a `sessions` row into
 *  whatever worktree DB `resolveProject` resolves to. Two layers:
 *  1. DB-free preflight, BEFORE any DB is opened (a missing `git init` on `dir`/`
 *     scratch` must fail HERE, not migrate the real checkout's DB).
 *  2. Post-open: builds ONE probe ActionCtx (the global-db override is already
 *     installed by every call site before this runs), tracks its handles for cleanup
 *     BEFORE asserting, then checks the REAL projectKey/repoKey and the actual
 *     on-disk file of all three SQLite handles — no invented properties. */
function assertFixtureIsolation(dir: string): void {
  assertPreflightIsolation(dir, scratch);
  const probe = buildActionCtx({} as never, { action: "control", cwd: dir } as never, "s-isolation-probe", dir);
  probeHandles.push(probe.db, probe.repoDb, probe.globalDb);
  probe.db.openForWrite?.();
  probe.repoDb.openForWrite?.();
  assertPostOpenIsolation(probe, EXPECTED, { requireRepoKey: true });
}

/** Create (or reuse) the fixture root and `git init` it BEFORE any project resolver
 *  ever runs against a subdirectory of it. Protecting the whole root (rather than each
 *  test's own `proj-*` subdir individually) covers every test in this file with one
 *  line each: resolveProject's `git rev-parse --show-toplevel` walk now terminates at
 *  `scratch` and can never climb out into this real checkout. */
function gitInitScratch(): void {
  gitInit(scratch);
  // DB-free: safe to run here regardless of setGlobalDbPathForTests ordering (unlike
  // the post-open guard, which opens DBs and would hit the real global db if run
  // before the override is installed). Covers every fixture-building call site in
  // this file with one line, not just the one test that also runs the post-open
  // guard below.
  assertPreflightIsolation(scratch, scratch);
}

/** Pre-action probe for the tool.execute/command.handler call sites below that do NOT
 *  already hold a real ActionCtx (control doctor/migrate and generic dispatch). Builds
 *  ONE probe ActionCtx using the EXACT SAME resolution inputs (args.cwd presence —
 *  which drives explicitCwd — sessionId, and the ctx cwd hint) the real call just
 *  below it will use, so the probe follows the SAME explicit-cwd-vs-binding path the
 *  action follows. An explicit-cwd shortcut (like assertFixtureIsolation's probe,
 *  correct for sites where the real call also passes an explicit args.cwd) would
 *  bypass session-binding resolution entirely for a site that doesn't use one —
 *  exactly the gap I1 flagged. Caller must install setGlobalDbPathForTests BEFORE
 *  calling this (every call site below already does, ahead of `dir`'s creation). */
function assertPreActionIsolation(args: SpiderArgs, sessionId: string, ctxCwd?: string): void {
  const probe = buildActionCtx({} as never, args, sessionId, ctxCwd);
  probeHandles.push(probe.db, probe.repoDb, probe.globalDb);
  probe.db.openForWrite?.();
  probe.repoDb.openForWrite?.();
  assertPostOpenIsolation(probe, EXPECTED, { requireRepoKey: true });
}

function fakePi() {
  const tools: Record<string, unknown> = {};
  const hooks: Record<string, unknown> = {};
  const commands: Record<string, unknown> = {};
  return {
    registerTool: (t: { name: string }) => { tools[t.name] = t; },
    registerCommand: (name: string, def: unknown) => { commands[name] = def; },
    on: (name: string, fn: unknown) => { hooks[name] = fn; },
    _tools: tools, _hooks: hooks, _commands: commands,
  };
}

it("tells parents when to complete steps", () => {
  const pi = fakePi();
  spiderExtension(withPiEvents(pi as never), hostUnitPorts);
  const spider = pi._tools.spider as { description: string };
  expect(spider.description).toMatch(/As each step finishes.*dispositions.*record or update/);
  expect(spider.description).toMatch(/pause.*resumeWhen.*schedule/);
  const guidance = buildSpiderBlock();
  expect(guidance).toMatch(/As (?:each step finishes|steps finish).*`dispositions`.*`record` or `update`/);
  expect(guidance).toMatch(/date-only wait.*`pause`.*offset.*`resumeWhen`.*one named `schedule`.*`resume` when due/);
});

const addPlan = { action: "ledger", op: "add", goal: "Write plan", doneWhen: "Plan approved", next: "Draft plan" } as const;
const listWork = { action: "ledger", op: "list" } as const;
const viewStatus = { action: "status", op: "view" } as const;
const unavailable = { isError: true, details: { rows: [] } };

/** Keep generic actions on the cwd's native store. The admitted parent is bound
 * to a different worktree, so falling back to generic dispatch cannot pass. */
function ledgerFixture(cwd: string, malformedLocal?: string) {
  const sessionId = "s-fresh";
  const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  assertPreflightIsolation(cwd, scratch);
  // Probe the fallback with the caller's session and no explicit cwd before binding.
  assertPreActionIsolation(listWork, sessionId, cwd);
  const bound = join(scratch, "bound");
  gitInit(bound);
  assertPreflightIsolation(bound, bound);
  function open(file: string) {
    expect(isPathInside(scratch, file)).toBe(true);
    const db = openDb(file);
    probeHandles.push(db);
    return db;
  }
  const globalDb = open(join(scratch, "catalog.db"));
  installLedgerDb(globalDb, machine, "global");
  bindSession(globalDb, sessionId, bound);
  const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  expect(project.projectKey).toBe(bound);
  const db = open(project.dbPath);
  const repoDb = open(project.repoDbPath);
  assertPostOpenIsolation({ project, db, repoDb, globalDb },
    { worktree: bound, repo: bound, global: scratch }, { requireRepoKey: true });
  if (malformedLocal) writeFileSync(join(project.stateRoot, "config.json"), malformedLocal);
  repoDb.exec(REPO_SCHEMA);
  installLedgerDb(db, machine);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);

  const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
  vi.spyOn(admission, "registerAdmission").mockImplementation((pi, ports) => {
    pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
    pi.on("session_shutdown", () => ports.setContext?.(undefined));
    return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  });
  vi.spyOn(history, "openSessionHistoryDb").mockImplementation(() => ({ db: open(project.dbPath), dbPath: project.dbPath }));
  const notify = vi.fn();
  const { pi, hooks, ctx } = createHostSessionFixture({ cwd, sessionId, notify });
  type Command = { description: string; handler(args: string, caller: unknown): Promise<void> | void };
  const commands = new Map<string, Command>();
  Object.assign(pi, { registerCommand(name: string, command: Command) { commands.set(name, command); } });
  const opened: Db[] = [];
  spiderExtension(pi, { ...hostUnitPorts, ledger: {
    open(dir, id) {
      if (dir !== cwd || id !== sessionId) throw Error("Unexpected Ledger owner");
      const handle = open(project.dbPath);
      opened.push(handle);
      return { db: handle, globalDb: open(globalDb.raw.name), project };
    },
    schedule: queueMicrotask,
  } });
  // Run admission and Ledger only, without starting the other host producers.
  async function lifecycle(name: "session_start" | "session_shutdown") {
    const event = { type: name, reason: name === "session_start" ? "startup" : "reload" };
    const handlers = hooks.get(name)!;
    for (const handler of [handlers[0], handlers[2]]) await handler(event, ctx);
  }
  const stop = async () => { stopLedger = undefined; await lifecycle("session_shutdown"); };
  stopLedger = stop;
  type Tool = Parameters<Parameters<typeof spiderExtension>[0]["registerTool"]>[0];
  const tool = (pi as typeof pi & { getAllTools(): Tool[] }).getAllTools().find(t => t.name === "spider")!;
  const execute = (args: SpiderArgs, id = "read", caller: unknown = ctx) =>
    tool.execute(id, args, undefined, undefined, caller) as Promise<ToolReply>;
  return { ctx, tool, commands, gate, notify, db, opened, bound, sessionId, execute, start: () => lifecycle("session_start"), stop };
}

it("unregisters the intercom session lookup when embedding shutdown rejects", async () => {
  gitInitScratch();
  setGlobalDbPathForTests(join(scratch, "g-shutdown.db"));
  const { pi, ctx, hooks } = createHostSessionFixture({ cwd: scratch, sessionId: "shutdown-fixture", hasUI: false });
  const registrations: string[] = [];
  const off = pi.events.on<IntercomExtensionRegistration>(INTERCOM_EXTENSION_REGISTER_EVENT,
    registration => registrations.push(registration.namespace));
  const failure = new Error("embedding shutdown failed");
  const stop = vi.spyOn(HostEmbeddingRuntime.prototype, "stop").mockRejectedValueOnce(failure);
  const registryReady = () => pi.events.emit(INTERCOM_EXTENSION_REGISTRY_READY_EVENT, { version: 1 });
  try {
    spiderExtension(pi as never, hostUnitPorts);
    registryReady();
    expect(registrations.splice(0)).toContain("spider/card-session-names");

    const errors: unknown[] = [];
    for (const handler of [...hooks.get("session_shutdown") ?? []]) {
      try { await handler({ reason: "quit" }, ctx); }
      catch (error) { errors.push(error); }
    }
    expect(errors).toEqual([failure]);
    registryReady();
    expect(registrations).not.toContain("spider/card-session-names");
  } finally { stop.mockRestore(); off(); }
});

describe("control config scoped edits", () => {
  let previousGlobalRoot: string;
  let globalFile: string;
  let localFile: string;
  let run: (args: Record<string, unknown>) => Promise<any>;
  const globalConfig = { "ui.footer": true, "compaction.summaryModel": "provider/global", "memory.snapshotCharCap": 1000 };
  const localConfig = { "ui.footer": false, "compaction.summaryModel": "provider/local", "memory.snapshotCharCap": 500 };
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

  beforeEach(() => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, "g-config-scope.db"));
    previousGlobalRoot = paths.globalRoot;
    paths.globalRoot = join(scratch, "global");
    globalFile = join(paths.globalRoot, "config.json");
    localFile = join(scratch, ".spider", "config.json");
    for (const [file, config] of [[globalFile, globalConfig], [localFile, localConfig]] as const) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(config));
    }
    const pi = fakePi(); spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const tool = pi._tools.spider as { execute: (...args: any[]) => Promise<any> };
    run = (args) => {
      const params = { action: "control", command: "config", cwd: scratch, ...args } as SpiderArgs;
      assertPreActionIsolation(params, "", scratch);
      return tool.execute("config-scope", params, undefined, undefined, { cwd: scratch });
    };
  });
  afterEach(() => { paths.globalRoot = previousGlobalRoot; });

  it("writes a global set only to the global fixture and reports the local shadow", async () => {
    const localBefore = readFileSync(localFile, "utf8");
    const result = await run({ op: "set", key: "compaction.summaryModel", value: "provider/new", scope: "global" });
    expect(read(globalFile)).toEqual({ ...globalConfig, "compaction.summaryModel": "provider/new" });
    expect(readFileSync(localFile, "utf8")).toBe(localBefore);
    expect(result.details).toMatchObject({ ok: true, scope: "global", file: globalFile, shadowedBy: "local" });
  });

  it("does not report a shadow when the local layer lacks the globally set key", async () => {
    writeFileSync(localFile, JSON.stringify({ "ui.footer": false }));
    const result = await run({ op: "set", key: "compaction.summaryModel", value: "provider/new", scope: "global" });
    expect(result.details).toMatchObject({ ok: true, scope: "global", file: globalFile });
    expect(result.details.shadowedBy).toBeUndefined();
    expect((await run({ op: "get", key: "compaction.summaryModel" })).details).toMatchObject({ value: "provider/new", source: "global" });
  });

  it.each([undefined, "repo"])("keeps scope %s sets local and reports the destination", async (scope) => {
    const globalBefore = readFileSync(globalFile, "utf8");
    const result = await run({ op: "set", key: "ui.footer", value: true, scope });
    expect(read(localFile)).toEqual({ ...localConfig, "ui.footer": true });
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    expect(result.details).toMatchObject({ ok: true, scope: "local", file: localFile });
    expect(result.details.shadowedBy).toBeUndefined();
  });

  it.each(["set", "unset"])("rejects unsupported scopes for %s without changing either fixture", async (op) => {
    const before = [readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")];
    for (const scope of ["worktree", "project", "local", "globla", "", null]) {
      const result = await run({ op, key: "ui.footer", value: true, scope });
      expect(result.isError, String(scope)).toBe(true);
      expect(JSON.stringify(result)).toMatch(/scope.*global.*repo/i);
      expect([readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")]).toEqual(before);
    }
  });

  it("removes a non-limit key from global without changing local and reports the shadow", async () => {
    const localBefore = readFileSync(localFile, "utf8");
    const result = await run({ op: "unset", key: "compaction.summaryModel", scope: "global" });
    expect(read(globalFile)).toEqual({ "ui.footer": true, "memory.snapshotCharCap": 1000 });
    expect(readFileSync(localFile, "utf8")).toBe(localBefore);
    expect(result.details).toMatchObject({ ok: true, op: "unset", scope: "global", file: globalFile, shadowedBy: "local" });
  });

  it.each([undefined, "repo"])("removes a non-limit key locally with scope %s instead of storing unlimited", async (scope) => {
    const globalBefore = readFileSync(globalFile, "utf8");
    const result = await run({ op: "unset", key: "compaction.summaryModel", scope });
    expect(read(localFile)).toEqual({ "ui.footer": false, "memory.snapshotCharCap": 500 });
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    expect(result.details).toMatchObject({ ok: true, op: "unset", scope: "local", file: localFile });
    expect((await run({ op: "get", key: "compaction.summaryModel" })).details).toMatchObject({ value: "provider/global", source: "global" });
  });

  it("removes numeric keys that do not accept unlimited", async () => {
    writeFileSync(globalFile, JSON.stringify({ "compaction.fileListCap": 20000 }));
    writeFileSync(localFile, JSON.stringify({ "compaction.fileListCap": 30000 }));
    const result = await run({ op: "unset", key: "compaction.fileListCap" });
    expect(result.details.ok).toBe(true);
    expect(read(localFile)).toEqual({});
    expect((await run({ key: "compaction.fileListCap" })).details).toMatchObject({ value: 20000, source: "global" });
  });

  it.each([undefined, "repo", "global"])("preserves unlimited snapshot-cap unset behaviour with scope %s", async (scope) => {
    const result = await run({ op: "unset", key: "memory.snapshotCharCap", scope });
    const target = scope === "global" ? globalFile : localFile;
    const untouched = scope === "global" ? localFile : globalFile;
    expect(read(target)["memory.snapshotCharCap"]).toBe("unlimited");
    expect(read(untouched)).toEqual(scope === "global" ? localConfig : globalConfig);
    expect(result.details).toMatchObject({ ok: true, op: "unset", file: target, value: "unlimited" });
  });

  it("forwards global scope when set unlimited becomes an unset", async () => {
    const localBefore = readFileSync(localFile, "utf8");
    const result = await run({ op: "set", key: "memory.snapshotCharCap", value: "unlimited", scope: "global" });
    expect(read(globalFile)["memory.snapshotCharCap"]).toBe("unlimited");
    expect(readFileSync(localFile, "utf8")).toBe(localBefore);
    expect(result.details).toMatchObject({ ok: true, scope: "global", file: globalFile, shadowedBy: "local" });
  });

  it.each(["global", "repo"])("keeps exec.enforce protected from unset with scope %s", async (scope) => {
    const before = [readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")];
    const result = await run({ op: "unset", key: "exec.enforce", scope });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("protected");
    expect([readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")]).toEqual(before);
  });

  it.each(["set", "unset"])("rejects missing keys for %s", async (op) => {
    const before = [readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")];
    const result = await run({ op, scope: "global", value: true });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/key required/i);
    expect([readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")]).toEqual(before);
  });

  it.each(["clear", "list", "add", "unknown", ""])("rejects unsupported config op %s without changing either fixture", async (op) => {
    const before = [readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")];
    const result = await run({ op, key: "ui.footer", value: true });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/op.*get.*set.*unset/i);
    expect([readFileSync(globalFile, "utf8"), readFileSync(localFile, "utf8")]).toEqual(before);
  });

  it.each(["routing.tracking", "organism.enabled"])("reports an explicit unset source for absent schema key %s", async (key) => {
    const result = await run({ op: "get", key });
    expect(result.details).toHaveProperty("value", undefined);
    expect(result.details.source).toBe("unset");
    expect(result.isError).not.toBe(true);
  });

  it("reports local, global, and default sources alongside effective values", async () => {
    expect((await run({ key: "ui.footer" })).details).toMatchObject({ value: false, source: "local" });
    expect((await run({ key: "memory.reviewer.enabled" })).details).toMatchObject({ value: true, source: "default" });
    const all = (await run({ op: "get" })).details;
    expect(all.config["ui.footer"]).toBe(false);
    expect(all.sources).toMatchObject({ "ui.footer": "local", "memory.reviewer.enabled": "default" });
  });

  it("reports per-role config sources consistently with control models", async () => {
    writeFileSync(globalFile, JSON.stringify({ "models.defaults": { worker: "provider/global", reviewer: "provider/review" } }));
    writeFileSync(localFile, JSON.stringify({ "models.defaults": { worker: "provider/local" } }));
    const result = await run({ key: "models.defaults" });
    expect(result.details.value).toEqual({ worker: "provider/local", reviewer: "provider/review" });
    expect(result.details.source).toEqual({ worker: "local", reviewer: "global" });
    const all = (await run({})).details;
    expect(all.sources["models.defaults"]).toEqual({ worker: "local", reviewer: "global" });
    expect((await run({ command: "models" })).details.sources).toEqual(result.details.source);
  });
});

describe("spider extension entry", () => {
  for (const layer of ["global", "worktree"] as const) {
    it(`keeps actions and bash enforcement available with malformed ${layer} config and reports its path`, async () => {
      gitInitScratch();
      setGlobalDbPathForTests(join(scratch, `g-bad-${layer}.db`));
      const priorRoot = paths.globalRoot;
      paths.globalRoot = join(scratch, "global");
      const cwd = join(scratch, `bad-${layer}`);
      mkdirSync(cwd, { recursive: true });
      const file = layer === "global" ? join(paths.globalRoot, "config.json") : join(scratch, ".spider", "config.json");
      mkdirSync(dirname(file), { recursive: true });
      const bad = '{"ui.footer": true, }';
      writeFileSync(file, bad);
      try {
        const f = ledgerFixture(cwd, layer === "worktree" ? bad : undefined);
        await f.start();
        const list = await f.execute(listWork);
        expect(list.isError).not.toBe(true);
        expect(list.details).toEqual({ rows: [] });
        assertPreActionIsolation({ action: "control", command: "config", cwd }, "", cwd);
        const run = (args: SpiderArgs) => f.tool.execute("bad-config", { ...args, cwd }, undefined, undefined, { cwd }) as Promise<any>;
        const memory = await run({ action: "remember", category: "insight", content: "fixture note", justification: "Reusable by future agents; fixture-specific; repo scope." });
        expect(memory.details.content).toBe("fixture note");
        const config = await run({ action: "control", command: "config", op: "get" });
        expect(config.details.config["ui.footer"]).toBe(true);
        expect(config.details.errors.join(" ")).toContain(file);
        const single = await run({ action: "control", command: "config", op: "get", key: "ui.footer" });
        expect(single.details.errors.join(" ")).toContain(file);
        const models = await run({ action: "control", command: "models" });
        expect(models.details.errors.join(" ")).toContain(file);
        const doctor = await run({ action: "control", command: "doctor" });
        expect(doctor.details.lines.join("\n")).toContain(file);
        const hooks: Record<string, Function> = {};
        registerHooks({ on: (name, fn) => { hooks[name] = fn; } });
        expect(hooks.tool_call({ toolName: "bash", cwd, input: { command: "echo fixture" } })).toMatchObject({ block: true });
        expect(() => controlConfig("set", cwd, "ui.footer", false, layer === "global" ? "global" : "local")).toThrow(/cannot parse config file/);
        expect(readFileSync(file, "utf8")).toBe(bad);
      } finally { paths.globalRoot = priorRoot; }
    });
  }
  it("reports invalid models.defaults in config, models and doctor reads", async () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, "g-invalid-defaults.db"));
    const priorRoot = paths.globalRoot;
    paths.globalRoot = join(scratch, "global");
    try {
      const file = join(paths.globalRoot, "config.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"models.defaults": []}');
      const pi = fakePi(); spiderExtension(withPiEvents(pi as never), hostUnitPorts);
      const tool = pi._tools.spider as { execute: (...args: any[]) => Promise<any> };
      const run = (command: string) => tool.execute("invalid-defaults", { action: "control", command, op: "get", cwd: scratch }, undefined, undefined, { cwd: scratch });
      const config = await run("config");
      const models = await run("models");
      const doctor = await run("doctor");
      for (const text of [config.details.errors.join(" "), models.details.errors.join(" "), doctor.details.lines.join(" ")]) {
        expect(text).toContain(`invalid models.defaults in ${file}`);
      }
    } finally { paths.globalRoot = priorRoot; }
  });

  it("reports effective ON and the malformed file when /exec-enforce status or off cannot permit bash", async () => {
    gitInitScratch();
    const priorRoot = paths.globalRoot;
    paths.globalRoot = join(scratch, "global");
    try {
      const file = join(paths.globalRoot, "config.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"exec.enforce": false, }');
      const messages: string[] = [];
      const pi = { ...fakePi(), sendMessage: (message: { content: string }) => messages.push(message.content) };
      spiderExtension(withPiEvents(pi as never), hostUnitPorts);
      const command = pi._commands["exec-enforce"] as { handler: (arg: string, ctx: unknown) => Promise<void> };
      await command.handler("off", { cwd: scratch });
      await command.handler("", { cwd: scratch });
      expect(messages).toHaveLength(2);
      for (const text of messages) {
        expect(text).toContain("ON");
        expect(text).not.toContain("OFF");
        expect(text).toContain(file);
        expect(text).toMatch(/unreadable|does not parse/);
        expect(text).not.toContain("invalid value for");
      }
    } finally { paths.globalRoot = priorRoot; }
  });

  it("labels a config read failure unreadable rather than claiming its JSON does not parse", async () => {
    gitInitScratch();
    const priorRoot = paths.globalRoot;
    paths.globalRoot = join(scratch, "global");
    try {
      const file = join(paths.globalRoot, "config.json");
      mkdirSync(file, { recursive: true });
      const messages: string[] = [];
      const pi = { ...fakePi(), sendMessage: (message: { content: string }) => messages.push(message.content) };
      spiderExtension(withPiEvents(pi as never), hostUnitPorts);
      const command = pi._commands["exec-enforce"] as { handler: (arg: string, ctx: unknown) => Promise<void> };
      await command.handler("", { cwd: scratch });
      expect(messages[0]).toContain("ON");
      expect(messages[0]).toContain(`unreadable config file ${file}`);
      expect(messages[0]).not.toContain("does not parse");
    } finally { paths.globalRoot = priorRoot; }
  });

  for (const invalid of ["x", null] as const) {
    it(`reports invalid models.defaults ${String(invalid)} without calling parsed config unreadable or forcing ON`, async () => {
      gitInitScratch();
      setGlobalDbPathForTests(join(scratch, "g-slash-invalid.db"));
      const priorRoot = paths.globalRoot;
      paths.globalRoot = join(scratch, "global");
      try {
        const file = join(paths.globalRoot, "config.json");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ "exec.enforce": false, "models.defaults": invalid }));
        const messages: string[] = [];
        const pi = { ...fakePi(), sendMessage: (message: { content: string }) => messages.push(message.content) };
        spiderExtension(withPiEvents(pi as never), hostUnitPorts);
        const tool = pi._tools.spider as { execute: (...args: any[]) => Promise<any> };
        const run = (command: string) => tool.execute("invalid-defaults", { action: "control", command, op: "get", cwd: scratch }, undefined, undefined, { cwd: scratch });
        for (const text of [(await run("config")).details.errors.join(" "), (await run("models")).details.errors.join(" "), (await run("doctor")).details.lines.join(" ")]) {
          expect(text).toContain(`invalid models.defaults in ${file}`);
        }
        const command = pi._commands["exec-enforce"] as { handler: (arg: string, ctx: unknown) => Promise<void> };
        await command.handler("", { cwd: scratch });
        await command.handler("off", { cwd: scratch });
        expect(messages).toHaveLength(2);
        for (const text of messages) {
          expect(text).toContain("OFF");
          expect(text).not.toContain("remains ON");
          expect(text).toContain(`invalid value for models.defaults in ${file}`);
          expect(text).not.toMatch(/unreadable|does not parse/);
        }
      } finally { paths.globalRoot = priorRoot; }
    });
  }

  it("reports non-boolean exec.enforce as an invalid value and keeps bash blocked", async () => {
    gitInitScratch();
    const priorRoot = paths.globalRoot;
    paths.globalRoot = join(scratch, "global");
    try {
      const file = join(paths.globalRoot, "config.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{"exec.enforce": "false"}');
      const messages: string[] = [];
      const pi = { ...fakePi(), sendMessage: (message: { content: string }) => messages.push(message.content) };
      spiderExtension(withPiEvents(pi as never), hostUnitPorts);
      const command = pi._commands["exec-enforce"] as { handler: (arg: string, ctx: unknown) => Promise<void> };
      await command.handler("", { cwd: scratch });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("ON");
      expect(messages[0]).toContain(`invalid value for exec.enforce in ${file}`);
      expect(messages[0]).not.toMatch(/unreadable|does not parse/);
      const handlers: Record<string, Function> = {};
      registerHooks({ on: (name, fn) => { handlers[name] = fn; } });
      expect(handlers.tool_call({ toolName: "bash", cwd: scratch, input: { command: "echo test" } })).toMatchObject({ block: true });
    } finally { paths.globalRoot = priorRoot; }
  });

  it("advertises run/query params in the tool schema so the model passes them (regression: empty tasks/0 tool calls)", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const props = (pi._tools.spider as { parameters: { properties: Record<string, any> } }).parameters.properties;
    for (const k of ["agent", "task", "tasks", "chain", "query", "content"]) {
      expect(props[k], `schema must advertise '${k}'`).toBeTruthy();
    }
    // async-only: there is NO synchronous option, so the schema must NOT advertise `async`.
    expect(props.async).toBeUndefined();
    expect(props.action.enum).toContain("ledger");
    expect(props.action.enum).not.toContain("todo");
    expect(props.tasks.items.required).toEqual(expect.arrayContaining(["agent", "task"]));
  });

  it("guides subagent names in every registered run mode", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const props = (pi._tools.spider as { parameters: { properties: Record<string, any> } }).parameters.properties;
    const guidance = "Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).";
    expect(props.name.description).toContain(guidance);
    for (const [field, description] of [
      ["tasks[].name", props.tasks.items.properties.name.description],
      ["chain[].name", props.chain.items.properties.name.description],
      ["pipeline[].name", props.pipeline.items.properties.name.description],
    ]) {
      expect(description, field).toMatch(/one or two clear words.*not cryptic abbreviations/i);
    }
    expect(props.tasks.description).toContain("`name`");
    expect(props.name.description).toContain("loop/schedule: case-sensitive trigger name (1 to 40 letters, digits, dots, underscores or hyphens; start with a letter or digit). Defaults: loop and wakeup. Replaces only that independent name; also the skill name for action='skill' (op add/view/approve/reject).");
  });

  it("advertises accepted thinking levels in the registered spider run schema for every mode", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const props = (pi._tools.spider as { parameters: { properties: Record<string, any> } }).parameters.properties;
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    for (const thinking of [props.thinking, props.tasks.items.properties.thinking, props.chain.items.properties.thinking, props.pipeline.items.properties.thinking]) {
      expect(thinking.enum).toEqual(levels);
      expect(thinking.description).toMatch(/thinking|reasoning/i);
    }
    expect(props.pipeline.items.properties.task.description).toContain("{previous}");
  });

  it("describes top-level run overrides as single-only and every multi-run item as per-item", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const props = (pi._tools.spider as { parameters: { properties: Record<string, any> } }).parameters.properties;
    for (const key of ["model", "thinking"]) {
      expect(props[key].description).toMatch(/SINGLE/i);
      expect(props[key].description).toMatch(/tasks|chain|pipeline/i);
      for (const mode of ["tasks", "chain", "pipeline"]) {
        expect(props[mode].items.properties[key].description).toMatch(/per-item|item|stage/i);
      }
    }
  });

  it("tells report authors which ended work to leave out in both tool descriptions", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const tool = pi._tools.spider as { description: string; parameters: { properties: Record<string, any> } };
    const guidance = "Leave out abandoned work and all but the ten newest deliveries since the last report.";
    expect(tool.description).toContain(guidance);
    expect(tool.parameters.properties.op.description).toContain(guidance);
  });

  it("registers the 'spider' tool with a plain label alongside the file tool overrides", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    expect(new Set(Object.keys(pi._tools))).toEqual(new Set(["spider", "read", "edit", "write"]));
    const spider = pi._tools["spider"] as { label: string; description: string };
    expect(spider.label).toBe("spider");
    expect(spider.description).toContain("unified memory");
    expect(spider.description).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("registers a handler for every contract hook", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    // tool_call is now in HOOK_NAMES for exec enforcement.
    // tool_result remains routing-only.
    expect(HOOK_NAMES).toContain("tool_call");
    expect(HOOK_NAMES).not.toContain("tool_result");
    for (const name of HOOK_NAMES) expect(pi._hooks[name]).toBeTypeOf("function");
  });

  it("wires routing at load: tool_call/tool_result hooks + edit/write tool overrides", () => {
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    expect(pi._hooks["tool_call"]).toBeTypeOf("function");
    expect(pi._hooks["tool_result"]).toBeTypeOf("function");
    expect(pi._tools["edit"]).toBeTruthy();
    expect(pi._tools["write"]).toBeTruthy();
  });

  it("the spider tool routes control doctor", async () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, `g-${Date.now()}.db`));
    const dir = join(scratch, "proj"); mkdirSync(dir, { recursive: true });
    // Pre-action probe mirrors the real call's resolution shape EXACTLY: args.cwd is
    // set below (`cwd: dir`), so the production buildActionCtx sees explicitCwd=true
    // regardless of session — sessionId="" matches sessionIdOf({}) for the bare `{}`
    // ctx object passed to tool.execute two lines down.
    assertPreActionIsolation({ action: "control", command: "doctor", cwd: dir } as SpiderArgs, "", undefined);
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const tool = pi._tools["spider"] as {
      execute(id: string, args: unknown, ctx: unknown): Promise<unknown>;
    };
    const res = await tool.execute("c1", { action: "control", command: "doctor", cwd: dir }, {}) as { content: { text: string }[]; details: { lines?: string[] } };
    // execute() now normalizes to pi's AgentToolResult: model-facing text in content[0].text.
    expect(res.content[0].text).toMatch(/spider doctor/);
  });

  // A-M3 (branch-review A-architecture.md): `registerRouting`'s failure used to be
  // fully swallowed ("routing registration must not break extension load") with NOTHING
  // anywhere reporting it — markToolCallError kept adding to result.ts's erroredCalls Set
  // with no consumer ever draining it, and `spider control doctor` said nothing at all.
  // Mirrors the EXISTING, already-correct pattern for `registerOrganism`'s own setup
  // failures (`- organism: NOT WIRED (registration failed)`).
  it("A-M3: a registerRouting failure is surfaced by doctor (NOT WIRED) instead of being fully swallowed", async () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, `g-am3-${Date.now()}.db`));
    const dir = join(scratch, "proj-am3"); mkdirSync(dir, { recursive: true });
    assertPreActionIsolation({ action: "control", command: "doctor", cwd: dir } as SpiderArgs, "", undefined);

    const base = fakePi();
    // registerEditWriteOverrides (the FIRST thing registerRouting does) registers "edit"
    // before "write" — throwing there makes registerRouting itself throw, exactly like a
    // real pi.registerTool failure would, WITHOUT touching any other wiring in
    // spiderExtension (nothing else registers a tool named "edit").
    const pi = { ...base, registerTool: (t: { name: string }) => {
      if (t.name === "edit") throw new Error("boom: edit tool registration failed");
      return base.registerTool(t);
    } };
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);

    // Extension load itself must not throw, and the spider tool must still be usable.
    expect(pi._tools["spider"]).toBeTruthy();
    expect(pi._tools["edit"]).toBeUndefined();
    expect(pi._tools["write"]).toBeUndefined();

    const tool = pi._tools["spider"] as { execute(id: string, args: unknown, ctx: unknown): Promise<unknown> };
    const res = await tool.execute("c-am3", { action: "control", command: "doctor", cwd: dir }, {}) as { details: { ok?: boolean; lines?: string[] } };
    expect(res.details.ok).toBe(false);
    expect(res.details.lines?.some((l) => /routing/i.test(l) && /NOT WIRED/i.test(l))).toBe(true);
  });

  it("control migrate performs DB tiering migration", async () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, `g-mig-${Date.now()}.db`));
    const dir = join(scratch, "proj-mig"); mkdirSync(dir, { recursive: true });
    // Same shape as the doctor test above: args.cwd is explicit, so the probe mirrors
    // that (sessionId="" for the bare `{}` ctx tool.execute receives below).
    assertPreActionIsolation({ action: "control", command: "migrate", cwd: dir } as SpiderArgs, "", undefined);
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const tool = pi._tools["spider"] as { execute(id: string, args: unknown, ctx: unknown): Promise<unknown> };
    const res = await tool.execute("cm", { action: "control", command: "migrate", cwd: dir }, {}) as { content: { text: string }[]; details: { dryRun?: boolean; applied?: boolean } };
    // Should return dry-run result by default
    expect(res.details.dryRun).toBe(true);
    expect(res.details.applied).toBe(false);
  });

  it("buildActionCtx passes a global-only role default to subagent dispatch", async () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, "g-global-model.db"));
    const previous = paths.globalRoot;
    paths.globalRoot = join(scratch, "global");
    const dir = join(scratch, "global-model-project"); mkdirSync(dir, { recursive: true });
    try {
      controlConfig("set", dir, "models.defaults", { reviewer: "provider/review" }, "global");
      const ctx = buildActionCtx(fakePi() as never, { action: "run", cwd: dir }, "s-global-model", dir);
      probeHandles.push(ctx.db, ctx.repoDb, ctx.globalDb);
      expect(ctx.modelDefaults).toEqual({ reviewer: "provider/review" });
      expect(controlConfig("get", dir, "models.defaults")).toEqual(ctx.modelDefaults);
      const seen: any[] = [];
      const run = makeRunHandler({ getCoordinators: () => ({ tailer: {}, pipelines: [], children: new Map() }) as any, makeRunner: () => ({ runAsync: (options: any) => {
        seen.push(options);
        return { id: "fixture-run", name: "reviewer", agent: "reviewer", status: "running" };
      } }) as any });
      await run({ agent: "reviewer", task: "check" }, { ...ctx, model: { id: "provider/parent" }, pi: { events: { on: () => () => {}, emit: () => {} } } });
      expect(seen[0].model).toBe("provider/review");
    } finally { paths.globalRoot = previous; }
  });

  it("builds an ActionCtx that carries the models router", () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, `g-ctx-${Date.now()}.db`));
    const dir = join(scratch, "proj-ctx"); mkdirSync(dir, { recursive: true });
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const ctx = buildActionCtx(pi as never, { action: "recall", cwd: dir }, "s-1");
    // Track BEFORE asserting so a thrown assertion still leaves all three handles
    // registered for afterEach cleanup, then verify this real ctx's projectKey/repoKey
    // and the actual on-disk file of all three SQLite handles (I1: this site already
    // holds a real ActionCtx, so the post-open guard costs zero extra DB opens/probes).
    probeHandles.push(ctx.db, ctx.repoDb, ctx.globalDb);
    ctx.db.openForWrite?.();
    ctx.repoDb.openForWrite?.();
    assertPostOpenIsolation(ctx, EXPECTED, { requireRepoKey: true });
    expect(typeof ctx.models.catalog).toBe("function");
    expect(typeof ctx.models.pick).toBe("function");
    expect(typeof ctx.models.complete).toBe("function");
    expect(ctx.sessionId).toBe("s-1");
  });

  it("sessionIdOf reads ExtensionContext.sessionManager.getSessionId() (real pi tool-ctx shape)", () => {
    expect(sessionIdOf({ sessionManager: { getSessionId: () => "sess-42" } })).toBe("sess-42");
    expect(sessionIdOf(undefined)).toBe("");
    expect(sessionIdOf({})).toBe("");
  });

  it("cwdOf reads ExtensionContext.cwd (string only)", () => {
    expect(cwdOf({ cwd: "/x" })).toBe("/x");
    expect(cwdOf(undefined)).toBeUndefined();
    expect(cwdOf({})).toBeUndefined();
  });

  it("buildActionCtx prefers args.cwd, else the ExtensionContext cwd hint", () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, `g-cwd-${Date.now()}.db`));
    const dirA = join(scratch, "cwd-a"); mkdirSync(dirA, { recursive: true });
    const dirB = join(scratch, "cwd-b"); mkdirSync(dirB, { recursive: true });
    const pi = fakePi(); spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const c1 = buildActionCtx(pi as never, { action: "recall", cwd: dirA }, "s", dirB);
    probeHandles.push(c1.db, c1.repoDb, c1.globalDb);
    c1.db.openForWrite?.();
    c1.repoDb.openForWrite?.();
    assertPostOpenIsolation(c1, EXPECTED, { requireRepoKey: true });
    expect(c1.cwd).toBe(dirA);
    const c2 = buildActionCtx(pi as never, { action: "recall" }, "s", dirB);
    probeHandles.push(c2.db, c2.repoDb, c2.globalDb);
    c2.db.openForWrite?.();
    c2.repoDb.openForWrite?.();
    assertPostOpenIsolation(c2, EXPECTED, { requireRepoKey: true });
    expect(c2.cwd).toBe(dirB);
  });

  it("round-trips Ledger work through the registered parent tool only in the bound project", async () => {
    gitInitScratch();
    const f = ledgerFixture(scratch);
    expect(getAction("todo")).toBeUndefined();
    expect(await f.execute(addPlan, "early")).toMatchObject(unavailable);
    await f.start();
    const receipt = await f.execute(addPlan, "write");
    expect(receipt.details.rows).toMatchObject([{ info: { displayNumber: 1, revision: 1 } }]);
    expect(await f.execute(addPlan, "write")).toEqual(receipt);
    const list = await f.execute(listWork);
    expect(list.details.rows).toMatchObject([{ id: receipt.details.rows[0].id, text: "Write plan", info: { state: "next" } }]);
    expect(list.content[0].text).toContain("Write plan");
    expect(await f.execute({ ...listWork, sessionId: f.sessionId })).toEqual(list);
    expect(await f.execute({ ...listWork, sessionId: "other" })).toMatchObject(unavailable);
    expect(await f.execute({ ...addPlan, cwd: scratch }, "override")).toMatchObject(unavailable);
    expect(await f.execute(addPlan, "foreign", { ...f.ctx, cwd: f.bound })).toMatchObject(unavailable);
    expect(await f.execute(listWork, "other", { ...f.ctx, sessionManager: { getSessionId: () => "other" } })).toMatchObject(unavailable);
    expect(await f.execute(listWork, "retired", { ...f.ctx, sessionManager: { getSessionId() { throw Error("retired"); } } })).toMatchObject(unavailable);
    await f.stop();
    expect(f.opened).toHaveLength(1);
    expect(f.opened[0].raw.open).toBe(false);
    expect(await f.execute(addPlan, "late")).toMatchObject(unavailable);
    expect(f.db.prepare("SELECT project, session_id, goal FROM ledger_work").all()).toEqual([
      { project: f.bound, session_id: f.sessionId, goal: "Write plan" },
    ]);
  });

  it("rejects the retired action even when a caller bypasses the advertised schema", async () => {
    gitInitScratch();
    const f = ledgerFixture(scratch);
    await f.start();
    assertPreActionIsolation({ action: "control", cwd: scratch }, "", scratch);
    const old = await f.tool.execute("old", { action: "todo", op: "list", cwd: scratch } as unknown as SpiderArgs,
      undefined, undefined, { cwd: scratch });
    expect(old).toMatchObject({ isError: true, details: { error: "unknown action: todo" } });
  });

  it("publishes a parent report and refuses stale status reads or legacy bullet writes", async () => {
    gitInitScratch();
    const f = ledgerFixture(scratch);
    await f.start();
    const added = await f.execute(addPlan, "plan");
    expect(await f.execute({ action: "status", op: "set", headline: "Old", done: [], now: ["Draft"], next: ["Check"] }, "old"))
      .toMatchObject(unavailable);
    expect(await f.execute(viewStatus)).toMatchObject({ isError: false, details: { rows: [] } });
    const report = { action: "status", op: "set", ownerRevision: 1, parts: [
      { kind: "overview", text: "Approval pending", unresolvedReviewCount: 0 },
      { kind: "section", id: added.details.rows[0].id, sourceRevision: 1, text: "Draft plan", referenceIds: [] },
    ] } as const;
    expect(await f.execute(report, "publish")).toMatchObject({ details: { requested: true } });
    expect((await f.execute(viewStatus)).content[0].text).toContain("Approval pending");
    expect((await f.execute({ action: "status", op: "history" })).details.rows)
      .toMatchObject([{ text: "Approval pending", info: { version: 1 } }]);
    expect(await f.execute(viewStatus, "foreign", { ...f.ctx, cwd: f.bound })).toMatchObject(unavailable);
    await f.stop();
    expect(await f.execute(viewStatus)).toMatchObject(unavailable);
  });

  it("opens the protected /ledger command for the active caller only, without a /todos alias", async () => {
    gitInitScratch();
    const dir = join(scratch, "proj-cmd"); mkdirSync(dir);
    const f = ledgerFixture(dir);
    await f.start();
    expect(f.commands.has("todos")).toBe(false);
    expect(f.commands.has("status")).toBe(true);
    const cmd = f.commands.get("ledger")!;
    expect(cmd.description).toBeTypeOf("string");
    expect(cmd.description).toContain("Ledger");
    expect(cmd.handler).toBeTypeOf("function");
    expect(cmd).not.toHaveProperty("openWork");
    const screens: string[] = [];
    const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
      const tui = { terminal: { rows: 40, columns: 120 }, requestRender() {} } as unknown as TUI;
      const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
      const overlay = factory(tui, theme, {} as never, resolve) as Component;
      screens.push(stripTerminalSequences(overlay.render(120).join("\n")));
      overlay.handleInput?.("\x1b");
    });
    Object.assign(f.ctx.ui, { custom });
    await cmd.handler("", { ...f.ctx, cwd: f.bound });
    expect(screens).toHaveLength(0);
    await cmd.handler("", f.ctx);
    expect(screens[0]).toContain("No active items.");
    await f.execute(addPlan, "create");
    await cmd.handler("", f.ctx);
    expect(screens[1]).toContain("Write plan");
    expect(f.notify).not.toHaveBeenCalled();
    f.gate.kind = "blocked";
    await cmd.handler("", f.ctx);
    expect(f.notify).toHaveBeenCalledWith(expect.any(String), "warning");
    f.gate.kind = "ordinary";
    await f.stop();
    await cmd.handler("", f.ctx);
    expect(screens).toHaveLength(2);
  });

  it("routes the now-wired 'skill' action at the tool boundary (no Phase-0 stub)", async () => {
    gitInitScratch();
    setGlobalDbPathForTests(join(scratch, `g-skill-${Date.now()}.db`));
    const dir = join(scratch, "proj-skill"); mkdirSync(dir, { recursive: true });
    assertFixtureIsolation(dir);
    const pi = fakePi();
    spiderExtension(withPiEvents(pi as never), hostUnitPorts);
    const tool = pi._tools["spider"] as {
      execute(id: string, args: unknown, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<unknown>;
    };
    // The production execute contract is FIVE positional args (toolCallId, args, signal,
    // onUpdate, ctx) — calling it with a bare `{}` in place of `ctx` (the 5th arg) starves
    // sessionIdOf(ctx), which is a real requirement (organism needs an active session), not
    // a bug to paper over. Supply a structurally accurate ExtensionContext instead: a real
    // pi SessionManager, isolated to this test's own in-memory session.
    const session = SessionManager.inMemory(dir);
    const ctx = { cwd: dir, sessionManager: session };
    const res = await tool.execute("c2", { action: "skill", op: "list", cwd: dir }, undefined, undefined, ctx) as { content: { text: string }[]; details: unknown };
    // The organism skill action is mounted now: `list` returns a rendered panel
    // + an array of skill rows, NOT the "not yet implemented (Phase 0 stub)".
    expect(res.content[0].text).not.toMatch(/not.*implemented/i);
    expect(Array.isArray(res.details)).toBe(true);
  });
});
