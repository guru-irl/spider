import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync, existsSync, statSync, writeFileSync, chmodSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { openDb, openDbAt, openDbReadOnlyAt, openGlobal, bindSession, setGlobalDbPathForTests, SCHEMA_VERSION } from "@spider/db-core";
import { V10, V13 } from "../../../db-core/src/__tests__/fixtures/historical-schemas";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { registerHooks } from "../hooks";
import spiderExtension from "../extension";
import { controlConfig } from "../control";
import { addMemory, approvePending, getMemory, listActive, listPending, searchMemoryFts, setStatus } from "@spider/memory";
import { controlBind, controlUnbind } from "../control-bind";
import * as organism from "@spider/organism";
import * as routing from "../routing/index";

// Upgrade diagnosis is covered by doctor-roam; these tests exercise memory
// reporting before the other lane installs fresh store proofs.
vi.mock("@spider/db-core/roam/upgrade-diagnostic", () => ({ upgradeDiagnostic: () => [] }));

const scratch = join(process.cwd(), ".spider", "scratch");
let root: string;
beforeEach(() => {
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, "memory-hook-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  setGlobalDbPathForTests(null);
  rmSync(root, { recursive: true, force: true });
});
function fixture(name: string) {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd });
  const repoPath = join(cwd, ".git", "spider", "repo.db");
  const globalPath = join(root, `global-${name}.db`);
  setGlobalDbPathForTests(globalPath);
  const handlers: Record<string, (...args: any[]) => any> = {};
  registerHooks({ on(name, fn) { handlers[name] = fn; } });
  const inject = (sessionId?: string, sessionFile?: string, customPrompt = "base") => {
    const systemPromptOptions = { customPrompt, sections: {} as Record<string, string> };
    expect(handlers.before_agent_start(
      { systemPromptOptions }, { cwd, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile } },
    )).toBeUndefined();
    return systemPromptOptions;
  };
  return { cwd, repoPath, globalPath, inject };
}

type CompactHook = (event: unknown, ctx: unknown) => unknown;

// Only intercept the organism's Pi registration. Keep its real error reporter
// and avoid depending on the order of unrelated compaction hooks.
function organismDoctor(onCompact: (handler: CompactHook) => void) {
  let tool: any;
  const commands: Record<string, any> = {};
  const messages: any[] = [];
  const register = organism.registerOrganism;
  const spy = vi.spyOn(organism, "registerOrganism").mockImplementationOnce((host, pi, ...args) =>
    register(host, {
      on(name: string, handler: CompactHook) {
        if (name === "session_before_compact") onCompact(handler);
        return pi.on(name, handler);
      },
    }, ...args));
  try {
    spiderExtension(withPiEvents({
      registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {},
      registerCommand(name: string, command: any) { commands[name] = command; },
      sendMessage(message: any) { messages.push(message); }, registerMessageRenderer() {},
    } as any), hostUnitPorts);
  } finally { spy.mockRestore(); }
  return { tool, commands, messages };
}

describe("production memory injection", () => {
  // Catch per-turn rebuilds after active-memory changes in either injected tier.
  for (const scope of ["repo", "global"] as const) {
    for (const change of ["added", "approved", "superseded"] as const) {
      it(`freezes ${scope} memory when an entry is ${change} between turns`, () => {
        const f = fixture(`freeze-${scope}-${change}`);
        const db = openDbAt(scope === "repo" ? f.repoPath : f.globalPath, scope);
        try {
          const old = addMemory(db, scope, { category: "preference", content: "Original memory fact", source: "user", status: "active" });
          const staged = change === "approved"
            ? addMemory(db, scope, { category: "convention", content: "Later memory fact", source: "user", status: "staged" })
            : undefined;
          const first = f.inject("original-session");
          expect(first.sections.spider_memory).toContain("Original memory fact");
          expect(first.sections.spider_memory).not.toContain("Later memory fact");
          if (staged) {
            expect(approvePending(db, scope, staged.uuid)?.status).toBe("active");
          } else {
            if (change === "superseded") setStatus(db, scope, old.uuid, "archived");
            addMemory(db, scope, { category: "convention", content: "Later memory fact", source: "user", status: "active" });
          }
          expect(f.inject("original-session")).toEqual(first);
          expect(f.inject("original-session")).toEqual(first);
          const next = f.inject("next-session");
          expect(next.sections.spider_memory).toContain("Later memory fact");
          if (change === "superseded") expect(next.sections.spider_memory).not.toContain("Original memory fact");
        } finally { db.close(); }
      });
    }
  }

  // Catch freezing a partial build instead of retrying the failed tier next turn.
  for (const failedScope of ["repo", "global"] as const) {
    it(`retries a transient ${failedScope} memory read failure before freezing`, () => {
      const f = fixture(`freeze-retry-${failedScope}`);
      for (const scope of ["repo", "global"] as const) {
        const db = openDbAt(scope === "repo" ? f.repoPath : f.globalPath, scope);
        try { addMemory(db, scope, { category: "preference", content: `${scope} recovery fact`, source: "user", status: "active" }); }
        finally { db.close(); }
      }
      const failedPath = failedScope === "repo" ? f.repoPath : f.globalPath;
      chmodSync(failedPath, 0o000);
      try {
        const degraded = f.inject("recovery-session");
        expect(degraded.sections.spider_memory).toContain(`${failedScope === "repo" ? "global" : "repo"} recovery fact`);
        expect(degraded.sections.spider_memory).not.toContain(`${failedScope} recovery fact`);
        expect(f.inject("recovery-session")).toEqual(degraded);
      } finally { chmodSync(failedPath, 0o600); }
      const recovered = f.inject("recovery-session");
      expect(recovered.sections.spider_memory).toContain("repo recovery fact");
      expect(recovered.sections.spider_memory).toContain("global recovery fact");
      const db = openDbAt(f.repoPath, "repo");
      try { addMemory(db, "repo", { category: "convention", content: "After recovery fact", source: "user", status: "active" }); }
      finally { db.close(); }
      expect(f.inject("recovery-session")).toEqual(recovered);
    });
  }

  // Catch replacing a bound snapshot with cwd memory on a failed binding read.
  it("keeps the bound frozen block through a transient binding lookup failure", () => {
    const a = fixture("freeze-binding-error-a");
    const b = fixture("freeze-binding-error-b");
    for (const [path, content] of [[a.repoPath, "Wrong cwd fact"], [b.repoPath, "Bound recovery fact"]]) {
      const db = openDbAt(path, "repo");
      try { addMemory(db, "repo", { category: "preference", content, source: "user", status: "active" }); }
      finally { db.close(); }
    }
    const global = openGlobal();
    try { bindSession(global, "bound-recovery-session", b.cwd); }
    finally { global.close(); }
    const file = join(root, "bound-recovery.jsonl");
    const first = a.inject("bound-recovery-session", file);
    expect(first.sections.spider_memory).toContain("Bound recovery fact");
    expect(first.sections.spider_memory).not.toContain("Wrong cwd fact");
    const boundDb = openDbAt(b.repoPath, "repo");
    try { addMemory(boundDb, "repo", { category: "convention", content: "Later bound recovery fact", source: "user", status: "active" }); }
    finally { boundDb.close(); }
    chmodSync(b.globalPath, 0o000);
    try {
      expect(a.inject("bound-recovery-session", file)).toEqual(first);
      expect(a.inject("bound-recovery-session", file)).toEqual(first);
      // A different native session must not inherit the previous bound block.
      const other = a.inject("other-recovery-session", join(root, "other.jsonl"));
      expect(other.sections.spider_memory).toContain("Wrong cwd fact");
      expect(other.sections.spider_memory).not.toContain("Bound recovery fact");
    } finally { chmodSync(b.globalPath, 0o600); }
    expect(a.inject("bound-recovery-session", file)).toEqual(first);
  });

  it("freezes an empty snapshot until the session changes", () => {
    const f = fixture("freeze-empty");
    expect(f.inject("empty-session").sections).toEqual({});
    const db = openDbAt(f.repoPath, "repo");
    try {
      addMemory(db, "repo", { category: "preference", content: "First memory fact", source: "user", status: "active" });
    } finally { db.close(); }
    expect(f.inject("empty-session").sections).toEqual({});
    expect(f.inject("new-session").sections.spider_memory).toContain("First memory fact");
  });

  it("rebuilds when the session file changes even if the id stays the same", () => {
    const f = fixture("freeze-file");
    const db = openDbAt(f.repoPath, "repo");
    try {
      addMemory(db, "repo", { category: "preference", content: "Original file fact", source: "user", status: "active" });
      const first = f.inject("same-id", join(root, "first.jsonl"));
      addMemory(db, "repo", { category: "convention", content: "New file fact", source: "user", status: "active" });
      expect(f.inject("same-id", join(root, "first.jsonl"))).toEqual(first);
      expect(f.inject("same-id", join(root, "second.jsonl")).sections.spider_memory).toContain("New file fact");
    } finally { db.close(); }
  });

  it("rebuilds after bind and unbind change the memory source", () => {
    const a = fixture("freeze-binding-a");
    const b = fixture("freeze-binding-b");
    for (const [path, content] of [[a.repoPath, "CWD frozen fact"], [b.repoPath, "Bound frozen fact"]]) {
      const db = openDbAt(path, "repo");
      try { addMemory(db, "repo", { category: "preference", content, source: "user", status: "active" }); }
      finally { db.close(); }
    }
    const first = a.inject("binding-session");
    expect(first.sections.spider_memory).toContain("CWD frozen fact");
    const global = openGlobal();
    try {
      expect(controlBind(global, "binding-session", b.cwd).ok).toBe(true);
      const bound = a.inject("binding-session");
      expect(bound.sections.spider_memory).toContain("Bound frozen fact");
      expect(bound.sections.spider_memory).not.toContain("CWD frozen fact");
      const db = openDbAt(b.repoPath, "repo");
      try { addMemory(db, "repo", { category: "convention", content: "Later bound fact", source: "user", status: "active" }); }
      finally { db.close(); }
      expect(a.inject("binding-session")).toEqual(bound);
      // Rebinding the same source must not pick up new memory in this session.
      expect(controlBind(global, "binding-session", b.cwd).ok).toBe(true);
      expect(a.inject("binding-session")).toEqual(bound);
      const cwdDb = openDbAt(a.repoPath, "repo");
      try { addMemory(cwdDb, "repo", { category: "convention", content: "Later cwd fact", source: "user", status: "active" }); }
      finally { cwdDb.close(); }
      expect(controlUnbind(global, "binding-session").ok).toBe(true);
      const unbound = a.inject("binding-session");
      expect(unbound.sections.spider_memory).toContain("CWD frozen fact");
      expect(unbound.sections.spider_memory).toContain("Later cwd fact");
      expect(unbound.sections.spider_memory).not.toContain("Bound frozen fact");
      expect(unbound.sections.spider_memory).not.toContain("Later bound fact");
      expect(a.inject("binding-session")).toEqual(unbound);
    } finally { global.close(); }
  });

  it("takes a fresh snapshot in a reloaded extension instance", () => {
    const f = fixture("freeze-reload");
    const db = openDbAt(f.repoPath, "repo");
    try {
      addMemory(db, "repo", { category: "preference", content: "Before reload fact", source: "user", status: "active" });
      const first = f.inject("reload-session");
      addMemory(db, "repo", { category: "convention", content: "After reload fact", source: "user", status: "active" });
      const handlers: Record<string, (...args: any[]) => any> = {};
      registerHooks({ on(name, fn) { handlers[name] = fn; } });
      const reloaded = { sections: {} as Record<string, string> };
      handlers.before_agent_start({ systemPromptOptions: reloaded },
        { cwd: f.cwd, sessionManager: { getSessionId: () => "reload-session" } });
      expect(reloaded.sections.spider_memory).toContain("After reload fact");
      expect(f.inject("reload-session")).toEqual(first);
    } finally { db.close(); }
  });

  it("gives subagent sessions independent frozen snapshots", () => {
    const f = fixture("freeze-child");
    const db = openDbAt(f.repoPath, "repo");
    try {
      addMemory(db, "repo", { category: "preference", content: "Parent memory fact", source: "user", status: "active" });
      const parent = f.inject("parent-session");
      addMemory(db, "repo", { category: "convention", content: "Before child fact", source: "user", status: "active" });
      vi.stubEnv("PI_SUBAGENT_CHILD", "1");
      vi.stubEnv("PI_SPIDER_DB_PATH", join(root, "child-runs.db"));
      const handlers: Record<string, (...args: any[]) => any> = {};
      registerHooks({ on(name, fn) { handlers[name] = fn; } });
      const injectChild = () => {
        const options = { sections: {} as Record<string, string> };
        handlers.before_agent_start({ systemPromptOptions: options },
          { cwd: f.cwd, sessionManager: { getSessionId: () => "child-session" } });
        return options;
      };
      const child = injectChild();
      expect(child.sections.spider_memory).toContain("Before child fact");
      addMemory(db, "repo", { category: "insight", content: "After child fact", source: "user", status: "active" });
      expect(injectChild()).toEqual(child);
      expect(f.inject("parent-session")).toEqual(parent);
    } finally { db.close(); }
  });

  it("keeps memory independent of another extension's changing prompt prefix", () => {
    const f = fixture("freeze-prefix");
    const db = openDbAt(f.repoPath, "repo");
    try {
      addMemory(db, "repo", { category: "preference", content: "Prefix memory fact", source: "user", status: "active" });
      const first = f.inject("prefix-session").sections.spider_memory;
      addMemory(db, "repo", { category: "convention", content: "Later prefix fact", source: "user", status: "active" });
      const next = f.inject("prefix-session", undefined, "changed prefix")!;
      expect(next.customPrompt).toBe("changed prefix");
      expect(next.sections.spider_memory).toBe(first);
    } finally { db.close(); }
  });

  it("injects bound repo memory instead of cwd repo memory without registry writes", () => {
    const a = fixture("binding-a");
    const b = fixture("binding-b");
    const g = openGlobal();
    bindSession(g, "bound-session", b.cwd);
    g.close();
    for (const [path, label] of [[a.repoPath, "CWD-FACT"], [b.repoPath, "BOUND-FACT"]]) {
      const db = openDbAt(path, "repo");
      db.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES (?, 'preference', ?, 'active', 'user', 1)").run(label, label);
      db.close();
    }
    const result = a.inject("bound-session");
    expect(result.sections.spider_memory).toContain("BOUND-FACT");
    expect(result.sections.spider_memory).not.toContain("CWD-FACT");
  });

  it("doctor and injection count the same bound repo, not the cwd repo", async () => {
    const a = fixture("doctor-bound-a");
    const b = fixture("doctor-bound-b");
    const g = openGlobal();
    bindSession(g, "doctor-bound", b.cwd);
    g.close();
    const repo = openDbAt(b.repoPath, "repo");
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('bound-1', 'preference', 'BOUND-DOCTOR-FACT', 'active', 'user', 1)").run();
    repo.close();
    expect((a.inject("doctor-bound")).sections.spider_memory).toContain("BOUND-DOCTOR-FACT");
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("bound-doc", { action: "control", command: "doctor" }, undefined, undefined,
      { cwd: a.cwd, sessionManager: { getSessionId: () => "doctor-bound" } });
    expect((result.details as { lines: string[] }).lines.join("\n")).toContain("memory repo: active=1 injected=1");
  });

  it("uses the bound repo config cap for injection and doctor warnings", async () => {
    const a = fixture("cap-bound-a");
    const b = fixture("cap-bound-b");
    const g = openGlobal();
    bindSession(g, "cap-bound", b.cwd);
    g.close();
    const repo = openDbAt(b.repoPath, "repo");
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('bound-large', 'insight', ?, 'active', 'user', 1)").run("B".repeat(700));
    repo.close();
    controlConfig("set", b.cwd, "memory.snapshotCharCap", 100);
    expect((a.inject("cap-bound"))?.sections.spider_memory ?? "").not.toContain("BBBB");
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("bound-cap", { action: "control", command: "doctor" }, undefined, undefined,
      { cwd: a.cwd, sessionManager: { getSessionId: () => "cap-bound" } });
    const lines = (result.details as { lines: string[] }).lines.join("\n");
    expect(lines).toContain("memory repo: active=1 injected=0");
    expect(lines).toContain("memory WARNING: 1 entry omitted");
  });

  it("injects global memory despite a repo DB with no memory table and doctor reports the repo error", async () => {
    const f = fixture("broken-repo");
    const g = openDbAt(f.globalPath, "global");
    g.prepare("INSERT INTO global_memory (uuid, category, content, scope, status, source, created_at) VALUES ('global-fact', 'preference', 'GLOBAL-FACT', 'global', 'active', 'user', 1)").run();
    g.close();
    // Partial legacy DB: valid SQLite file, but no memory table.
    const { openDb } = await import("@spider/db-core");
    openDb(f.repoPath).close();
    expect((f.inject()).sections.spider_memory).toContain("GLOBAL-FACT");
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("broken", { action: "control", command: "doctor", cwd: f.cwd }, {});
    const report = result.details as { lines: string[]; ok: boolean };
    expect(report.lines.join("\n")).toMatch(/memory global: active=1 injected=1/);
    expect(report.lines.join("\n")).toMatch(/memory repo: unreadable: .*no such table: memory/);
    expect(report.ok).toBe(false);
  });
  it("keeps global memory when the repo DB is corrupt and doctor reports the corrupt tier", async () => {
    const f = fixture("corrupt-repo");
    const g = openDbAt(f.globalPath, "global");
    g.prepare("INSERT INTO global_memory (uuid, category, content, scope, status, source, created_at) VALUES ('global-corrupt', 'preference', 'CORRUPT-FALLBACK', 'global', 'active', 'user', 1)").run();
    g.close();
    mkdirSync(join(f.cwd, ".git", "spider"), { recursive: true });
    writeFileSync(f.repoPath, "not sqlite data");
    expect((f.inject()).sections.spider_memory).toContain("CORRUPT-FALLBACK");
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("corrupt", { action: "control", command: "doctor", cwd: f.cwd }, {});
    const report = result.details as { lines: string[]; ok: boolean };
    expect(report.lines.join("\n")).toMatch(/memory global: active=1 injected=1/);
    expect(report.lines.join("\n")).toMatch(/memory repo: unreadable: .*not a database/);
    expect(report.ok).toBe(false);
  });

  it("/doctor reports a corrupt repo using the same fallback as the tool", async () => {
    const f = fixture("slash-corrupt");
    mkdirSync(join(f.cwd, ".git", "spider"), { recursive: true });
    writeFileSync(f.repoPath, "not sqlite data");
    const commands: Record<string, any> = {};
    const messages: any[] = [];
    spiderExtension(withPiEvents({ registerTool() {}, on() {}, registerCommand(name: string, command: any) { commands[name] = command; },
      sendMessage(message: any) { messages.push(message); }, registerMessageRenderer() {} } as any), hostUnitPorts);
    await commands.doctor.handler("", { cwd: f.cwd, sessionManager: { getSessionId: () => "slash-corrupt" } });
    const report = messages.at(-1).details.result as { lines: string[]; ok: boolean }; 
    expect(report.lines.join("\n")).toMatch(/memory repo: unreadable: .*not a database/);
    expect(report.lines.join("\n")).toContain("action context unavailable");
    expect(report.ok).toBe(false);
  });

  for (const entry of ["tool", "slash"] as const) {
    it(`${entry} doctor reports a missing memory table without migrating the repo DB`, async () => {
      const f = fixture(`partial-${entry}`);
      const { openDb } = await import("@spider/db-core");
      openDb(f.repoPath).close();
      let tool: any;
      const commands: Record<string, any> = {};
      const messages: any[] = [];
      spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {},
        registerCommand(name: string, command: any) { commands[name] = command; },
        sendMessage(message: any) { messages.push(message); }, registerMessageRenderer() {} } as any), hostUnitPorts);
      const report = entry === "tool"
        ? (await tool.execute("partial", { action: "control", command: "doctor" }, undefined, undefined,
            { cwd: f.cwd, sessionManager: { getSessionId: () => "partial-session" } })).details as { lines: string[]; ok: boolean }
        : (await commands.doctor.handler("", { cwd: f.cwd, sessionManager: { getSessionId: () => "partial-session" } }),
            messages.at(-1).details.result as { lines: string[]; ok: boolean });
      expect(report.lines.join("\n")).toMatch(/memory repo: unreadable: .*no such table: memory/);
      expect(report.ok).toBe(false);
      const db = openDbReadOnlyAt(f.repoPath)!;
      try {
        expect(db.pragma("user_version")).toBe(0);
        expect((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'memory'").get() as { n: number }).n).toBe(0);
      } finally { db.close(); }
    });
  }

  it("uses context cwd for doctor diagnostics when a corrupt repo prevents action context setup", async () => {
    const f = fixture("corrupt-context");
    mkdirSync(join(f.cwd, ".git", "spider"), { recursive: true });
    writeFileSync(f.repoPath, "not sqlite data");
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("context-doc", { action: "control", command: "doctor" }, undefined, undefined,
      { cwd: f.cwd, sessionManager: { getSessionId: () => "corrupt-context-session" } });
    const report = result.details as { lines: string[]; ok: boolean };
    expect(report.lines.join("\n")).toContain(`registry: project_key=${f.cwd.slice(0, 24)}`);
    expect(report.lines.join("\n")).toMatch(/memory repo: unreadable: .*not a database/);
    expect(report.ok).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports an unwritable WAL DB directory while keeping global injection", async () => {
    const f = fixture("readonly-dir");
    const g = openDbAt(f.globalPath, "global");
    g.prepare("INSERT INTO global_memory (uuid, category, content, scope, status, source, created_at) VALUES ('global-dir', 'preference', 'GLOBAL-DIR-FACT', 'global', 'active', 'user', 1)").run();
    g.close();
    const repo = openDbAt(f.repoPath, "repo");
    repo.close();
    const dir = join(f.cwd, ".git", "spider");
    chmodSync(dir, 0o500);
    try {
      expect((f.inject()).sections.spider_memory).toContain("GLOBAL-DIR-FACT");
      let tool: any;
      spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
      const result = await tool.execute("readonly", { action: "control", command: "doctor", cwd: f.cwd }, {});
      const report = result.details as { lines: string[]; ok: boolean };
      expect(report.lines.join("\n")).toMatch(/memory repo: unreadable: .*readonly database/);
      expect(report.ok).toBe(false);
    } finally { chmodSync(dir, 0o700); }
  });

  it("does not create databases when none exist", () => {
    const f = fixture("absent");
    expect(f.inject().sections).toEqual({});
    expect(existsSync(f.repoPath)).toBe(false);
    expect(existsSync(f.globalPath)).toBe(false);
  });

  for (const entry of ["tool", "slash"] as const) {
    it(`${entry} doctor reports routing failure with an absent repo DB without creating it`, async () => {
      const f = fixture(`routing-absent-${entry}`);
      let tool: any;
      const commands: Record<string, any> = {};
      const messages: any[] = [];
      const failRouting = vi.spyOn(routing, "registerRouting").mockImplementationOnce(() => { throw new Error("routing registration failed"); });
      try {
        spiderExtension(withPiEvents({
          registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {},
          registerCommand(name: string, command: any) { commands[name] = command; },
          sendMessage(message: any) { messages.push(message); }, registerMessageRenderer() {},
        } as any), hostUnitPorts);
      } finally { failRouting.mockRestore(); }
      const context = { cwd: f.cwd, sessionManager: { getSessionId: () => "absent-routing-session" } };
      const report = entry === "tool"
        ? (await tool.execute("absent-routing", { action: "control", command: "doctor" }, undefined, undefined, context)).details as { lines: string[]; ok: boolean }
        : (await commands.doctor.handler("", context), messages.at(-1).details.result as { lines: string[]; ok: boolean });
      expect(report.lines.join("\n")).toContain("routing: NOT WIRED");
      expect(report.lines.join("\n")).toContain("organism proposals awaiting review: 0 memories, 0 skills");
      expect(report.ok).toBe(false);
      expect(existsSync(f.repoPath)).toBe(false);
    });
  }

  for (const entry of ["tool", "slash"] as const) {
    it(`${entry} doctor reports organism NOT WIRED with no repo DB`, async () => {
      vi.stubEnv("PI_SUBAGENT_CHILD", "0");
      const f = fixture(`organism-absent-${entry}`);
      const { tool, commands, messages } = organismDoctor(() => { throw new Error("organism registration failed"); });
      const context = { cwd: f.cwd, sessionManager: { getSessionId: () => "absent-organism-session" } };
      const report = entry === "tool"
        ? (await tool.execute("absent-organism", { action: "control", command: "doctor" }, undefined, undefined, context)).details as { lines: string[]; ok: boolean }
        : (await commands.doctor.handler("", context), messages.at(-1).details.result as { lines: string[]; ok: boolean });
      expect(report.lines.join("\n")).toContain("organism: NOT WIRED (registration failed)");
      expect(report.ok).toBe(false);
      expect(existsSync(f.repoPath)).toBe(false);
    });

    it(`${entry} doctor reports a setup failure and a last drain after its first durable write`, async () => {
      vi.stubEnv("PI_SUBAGENT_CHILD", "0");
      const f = fixture(`setup-absent-${entry}`);
      const handlers: CompactHook[] = [];
      const { tool, commands, messages } = organismDoctor(handler => handlers.push(handler));
      expect(handlers).toHaveLength(1);
      const badContext = { cwd: f.cwd, sessionManager: { getSessionId: () => "setup-session", getBranch() { throw new Error("capture failed"); } } };
      expect(existsSync(f.repoPath)).toBe(false);
      await handlers[0]!({}, badContext);
      expect(existsSync(f.repoPath)).toBe(true);
      const check = async (sessionId: string) => {
        const context = { cwd: f.cwd, sessionManager: { getSessionId: () => sessionId } };
        return entry === "tool"
          ? (await tool.execute("absent-setup", { action: "control", command: "doctor" }, undefined, undefined, context)).details as { lines: string[]; ok: boolean }
          : (await commands.doctor.handler("", context), messages.at(-1).details.result as { lines: string[]; ok: boolean });
      };
      const current = await check("setup-session");
      expect(current.lines.join("\n")).toContain("organism setup: (resolve) capture failed");
      expect(current.ok).toBe(false);
      const other = await check("other-session");
      expect(other.lines.join("\n")).toContain("organism: last drain in this worktree (session setup-session,");
      expect(other.lines.join("\n")).toContain(": failed");
      expect(other.ok).toBe(false);
      expect(existsSync(f.repoPath)).toBe(true);
    });
  }

  it.each([10, SCHEMA_VERSION - 1])("injects and diagnoses active memory from pre-v11 tables without migrating them (version=%s)", async oldVersion => {
    const f = fixture("pre-v11-memory");
    const repo = openDb(f.repoPath);
    repo.exec(V10.repo);
    repo.raw.pragma(`user_version = ${oldVersion}`);
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('r-old', 'convention', 'REPO-LEGACY-FACT', 'active', 'user', 1)").run();
    repo.prepare("INSERT INTO memory_fts (uuid, category, content) VALUES ('r-old', 'convention', 'REPO-LEGACY-FACT')").run();
    repo.close();
    const global = openDb(f.globalPath);
    global.exec(V10.global);
    global.raw.pragma(`user_version = ${oldVersion}`);
    global.prepare("INSERT INTO global_memory (uuid, category, content, scope, status, source, created_at) VALUES ('g-old', 'preference', 'GLOBAL-LEGACY-FACT', 'global', 'active', 'user', 1)").run();
    global.close();

    const prompt = (f.inject()).sections.spider_memory;
    expect(prompt).toContain("REPO-LEGACY-FACT");
    expect(prompt).toContain("GLOBAL-LEGACY-FACT");
    for (const [path, scope, uuid, content] of [
      [f.repoPath, "repo", "r-old", "REPO-LEGACY-FACT"],
      [f.globalPath, "global", "g-old", "GLOBAL-LEGACY-FACT"],
    ] as const) {
      const unchanged = openDbReadOnlyAt(path)!;
      try {
        expect(unchanged.pragma("user_version")).toBe(oldVersion);
        expect((unchanged.prepare(`PRAGMA table_info(${scope === "repo" ? "memory" : "global_memory"})`).all() as { name: string }[]).map(col => col.name)).not.toContain("justification");
        expect(listActive(unchanged, scope)[0].content).toBe(content);
        expect(getMemory(unchanged, scope, uuid)?.content).toBe(content);
        expect(searchMemoryFts(unchanged, scope, "LEGACY")[0].content).toBe(content);
        expect(listPending(unchanged, scope)).toEqual([]);
      } finally { unchanged.close(); }
    }
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("legacy-doc", { action: "control", command: "doctor" }, undefined, undefined,
      { cwd: f.cwd, sessionManager: { getSessionId: () => "legacy-session" } });
    const lines = (result.details as { lines: string[] }).lines.join("\n");
    expect(lines).toContain("memory repo: active=1 injected=1");
    expect(lines).toContain("memory global: active=1 injected=1");
    expect(lines).not.toContain("unreadable");
    const repoAfter = openDbReadOnlyAt(f.repoPath)!;
    try { expect(repoAfter.pragma("user_version")).toBe(oldVersion); } finally { repoAfter.close(); }
  }, 5000);

  it("doctor reports an older repo schema with migration guidance and leaves it unchanged", async () => {
    const f = fixture("old-schema");
    const db = openDbAt(f.repoPath, "repo");
    db.exec("DROP TABLE skills; PRAGMA user_version = 3");
    db.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('older-staged', 'insight', 'pending review', 'staged', 'auto', 1)").run();
    db.close();
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("old-schema", { action: "control", command: "doctor" }, undefined, undefined,
      { cwd: f.cwd, sessionManager: { getSessionId: () => "old-schema-session" } });
    const report = result.details as { lines: string[]; ok: boolean };
    expect(report.lines.join("\n")).toMatch(/repo DB schema v3 < v\d+; run spider control migrate/);
    expect(report.lines.join("\n")).not.toContain("no such table: skills");
    expect(report.lines.join("\n")).toContain("proposal counts unavailable until migrated");
    expect(report.lines.join("\n")).not.toContain("organism proposals awaiting review: 0 memories, 0 skills");
    expect(report.ok).toBe(false);
    const unchanged = openDbReadOnlyAt(f.repoPath)!;
    try {
      expect(unchanged.pragma("user_version")).toBe(3);
      expect((unchanged.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'skills'").get() as { n: number }).n).toBe(0);
    } finally { unchanged.close(); }
  });

  it("the migrate tool reports a v14 hold without upgrading the repo", async () => {
    const f = fixture("tool-migrate-schema");
    mkdirSync(join(f.cwd, ".git", "spider"), { recursive: true });
    const db = openDb(f.repoPath);
    db.exec(V13.repo);
    addRoamSchema(db, "repo", "11111111-1111-4111-8111-111111111111");
    db.exec("PRAGMA user_version = 14");
    db.close();
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const context = { cwd: f.cwd, sessionManager: { getSessionId: () => "migrate-session" } };
    const dry = await tool.execute("dry", { action: "control", command: "migrate" }, undefined, undefined, context);
    expect(dry.details.message).toBe("repository: Collect and inspect the legacy store before migration. Use the offline migration CLI.");
    const ro = openDbReadOnlyAt(f.repoPath)!;
    try { expect(ro.pragma("user_version")).toBe(14); } finally { ro.close(); }
    const applied = await tool.execute("apply", { action: "control", command: "migrate", apply: true }, undefined, undefined, context);
    expect(applied.details.message).toMatch(/migration|required|inspect/i);
    expect(applied.details.applied).toBe(false);
    const held = openDbReadOnlyAt(f.repoPath)!;
    try { expect(held.pragma("user_version")).toBe(14); } finally { held.close(); }
  });

  for (const entry of ["tool", "slash"] as const) {
    it(`${entry} doctor rejects a newer repo schema without claiming zero pending proposals`, async () => {
      const f = fixture(`newer-schema-${entry}`);
      const db = openDbAt(f.repoPath, "repo");
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      db.close();
      let tool: any;
      const commands: Record<string, any> = {};
      const messages: any[] = [];
      spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {},
        registerCommand(name: string, command: any) { commands[name] = command; },
        sendMessage(message: any) { messages.push(message); }, registerMessageRenderer() {} } as any), hostUnitPorts);
      const context = { cwd: f.cwd, sessionManager: { getSessionId: () => "newer-session" } };
      const report = entry === "tool"
        ? (await tool.execute("newer", { action: "control", command: "doctor" }, undefined, undefined, context)).details as { lines: string[]; ok: boolean }
        : (await commands.doctor.handler("", context), messages.at(-1).details.result as { lines: string[]; ok: boolean });
      expect(report.lines.join("\n")).toContain(`repo DB schema v${SCHEMA_VERSION + 1} is newer than this build (v${SCHEMA_VERSION})`);
      expect(report.lines.join("\n")).not.toContain("organism proposals awaiting review: 0 memories, 0 skills");
      expect(report.ok).toBe(false);
      const unchanged = openDbReadOnlyAt(f.repoPath)!;
      try { expect(unchanged.pragma("user_version")).toBe(SCHEMA_VERSION + 1); } finally { unchanged.close(); }
    });
  }

  it("doctor reports an absent repo as empty without creating or migrating it", async () => {
    const f = fixture("doctor-absent-repo");
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("absent-doctor", { action: "control", command: "doctor" }, undefined, undefined,
      { cwd: f.cwd, sessionManager: { getSessionId: () => "absent-session" } });
    const report = result.details as { lines: string[]; ok: boolean };
    expect(report.lines.join("\n")).toContain("memory repo: active=0 injected=0");
    expect(report.lines.join("\n")).not.toContain("action context unavailable");
    expect(report.ok).toBe(true);
    expect(existsSync(f.repoPath)).toBe(false);
  });

  it("doctor reports active versus injected counts and warns about configured omissions", async () => {
    const f = fixture("doctor");
    const global = openDbAt(f.globalPath, "global");
    global.prepare("INSERT INTO global_memory (uuid, category, content, scope, status, source, created_at) VALUES ('g-doc', 'preference', 'global directive', 'global', 'active', 'user', 1)").run();
    global.close();
    const repo = openDbAt(f.repoPath, "repo");
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('r-doc', 'insight', ?, 'active', 'user', 2)").run("Z".repeat(500));
    repo.close();
    controlConfig("set", f.cwd, "memory.snapshotCharCap", 100);
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("doc", { action: "control", command: "doctor", cwd: f.cwd }, {});
    expect(result.details).toBeDefined();
    const report = result.details as { lines: string[]; ok: boolean };
    expect(report.lines.join("\n")).toMatch(/global.*active=1.*injected=1/);
    expect(report.lines.join("\n")).toMatch(/repo.*active=1.*injected=0/);
    expect(report.lines.join("\n")).toMatch(/memory.*WARNING.*1.*omitted/i);
    // No native session in this fixture: organism runtime diagnostics may fail independently.
    expect(report.lines.some(line => line.includes("memory WARNING"))).toBe(true);
  });

  it("doctor treats deliberate omissions as a warning for a valid session", async () => {
    const f = fixture("warning-only");
    const repo = openDbAt(f.repoPath, "repo");
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('large', 'insight', ?, 'active', 'user', 1)").run("L".repeat(600));
    repo.close();
    controlConfig("set", f.cwd, "memory.snapshotCharCap", 100);
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    const result = await tool.execute("warn", { action: "control", command: "doctor", cwd: f.cwd }, undefined, undefined,
      { cwd: f.cwd, sessionManager: { getSessionId: () => "warning-session" } });
    const report = result.details as { lines: string[]; ok: boolean };
    expect(report.lines.join("\n")).toContain("memory WARNING: 1 entry omitted");
    expect(report.ok).toBe(true);
  });

  it("coerces a numeric string cap for both hook and doctor, and diagnoses an invalid cap", async () => {
    const f = fixture("numeric-string");
    const repo = openDbAt(f.repoPath, "repo");
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('large', 'insight', ?, 'active', 'user', 1)").run("L".repeat(600));
    repo.close();
    let tool: any;
    spiderExtension(withPiEvents({ registerTool(t: any) { if (t.name === "spider") tool = t; }, on() {}, registerCommand() {}, registerMessageRenderer() {} } as any), hostUnitPorts);
    controlConfig("set", f.cwd, "memory.snapshotCharCap", "100");
    expect((f.inject()).sections.spider_memory).not.toContain("LLLL");
    const capped = await tool.execute("string", { action: "control", command: "doctor", cwd: f.cwd }, {});
    expect((capped.details as { lines: string[] }).lines.join("\n")).toContain("memory repo: active=1 injected=0");
    controlConfig("set", f.cwd, "memory.snapshotCharCap", "not-a-number");
    const invalid = await tool.execute("invalid", { action: "control", command: "doctor", cwd: f.cwd }, {});
    expect((invalid.details as { lines: string[] }).lines.join("\n")).toContain("memory.snapshotCharCap invalid (not-a-number), ignored");
    expect((invalid.details as { lines: string[] }).lines.join("\n")).toContain("memory repo: active=1 injected=1");
  });

  it("uses the configured cap, labels both scopes, and leaves DB files unchanged", () => {
    const f = fixture("capped");
    const global = openDbAt(f.globalPath, "global");
    global.prepare("INSERT INTO global_memory (uuid, category, content, scope, status, source, created_at) VALUES ('global-1', 'preference', 'global directive', 'global', 'active', 'user', 1)").run();
    global.close();
    const repo = openDbAt(f.repoPath, "repo");
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('repo-1', 'correction', 'repo correction', 'active', 'user', 2)").run();
    repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('repo-2', 'insight', ?, 'active', 'user', 3)").run("H".repeat(500));
    repo.close();
    controlConfig("set", f.cwd, "memory.snapshotCharCap", 160);
    const before = [statSync(f.repoPath).mtimeMs, statSync(f.globalPath).mtimeMs];
    const result = f.inject();
    expect(result.sections.spider_memory).toContain("## global");
    expect(result.sections.spider_memory).toContain("global directive");
    expect(result.sections.spider_memory).toContain("## repo");
    expect(result.sections.spider_memory).toContain("repo correction");
    expect(result.sections.spider_memory).toContain("1 entry omitted");
    expect(result.sections.spider_memory).not.toContain("HHHH");
    expect([statSync(f.repoPath).mtimeMs, statSync(f.globalPath).mtimeMs]).toEqual(before);
  });
});
