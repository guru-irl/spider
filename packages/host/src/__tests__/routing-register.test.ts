import { describe, it, expect, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDbAt, listEvents } from "@spider/db-core";
import { testScratchPath } from "./testutil.js";
import { registerRouting, DEFAULT_ROUTING_CONFIG } from "../routing/index";

let dbPath: string;
afterEach(() => {
  for (const s of ["", "-wal", "-shm"]) rmSync(`${dbPath}${s}`, { force: true });
});
function mkdb() {
  dbPath = join(testScratchPath(".spider-test"), `reg-${randomUUID()}.db`);
  return openDbAt(dbPath, "project");
}
function fakePi() {
  const hooks: Record<string, Function> = {};
  const tools: Record<string, any> = {};
  return {
    on: (n: string, f: Function) => {
      hooks[n] = f;
    },
    registerTool: (t: any) => {
      tools[t.name] = t;
    },
    _hooks: hooks,
    _tools: tools,
  };
}

describe("registerRouting", () => {
  it("checks indexed tool output even when display scrubbing is disabled", () => {
    const db = mkdb();
    const pi = fakePi();
    const secret = "ghp_" + "r".repeat(20);
    registerRouting(pi as any, {
      db, getSessionId: () => "s1", getCwd: () => process.cwd(),
      config: { ...DEFAULT_ROUTING_CONFIG, secretScrub: false, autoIndexThreshold: 10 },
    });
    pi._hooks.tool_result({ toolName: "bash", content: [{ type: "text", text: `output ${secret}` }] });
    const rows = {
      content: db.prepare("SELECT * FROM content").all(),
      fts: db.prepare("SELECT * FROM content_fts").all(),
      queue: db.prepare("SELECT * FROM embed_queue").all(),
    };
    expect(rows.content).toHaveLength(1);
    expect(rows.queue).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows)).toContain("[REDACTED:");
    db.close();
  });

  it("uses the current database after a rebind", () => {
    const first = mkdb();
    const otherPath = join(testScratchPath(".spider-test"), `reg-${randomUUID()}.db`);
    const second = openDbAt(otherPath, "project");
    try {
      let current = first;
      const pi = fakePi();
      registerRouting(pi as any, {
        get db() { return current; }, getSessionId: () => "s1", getCwd: () => process.cwd(),
        config: { ...DEFAULT_ROUTING_CONFIG, autoIndexThreshold: 1 },
      });
      current = second;
      pi._hooks.tool_result({ toolName: "bash", content: [{ type: "text", text: "routed output" }] });
      expect((first.prepare("SELECT COUNT(*) AS n FROM content").get() as any).n).toBe(0);
      expect((second.prepare("SELECT COUNT(*) AS n FROM embed_queue WHERE owner_kind = 'content'").get() as any).n).toBe(1);
    } finally {
      first.close(); second.close();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${otherPath}${suffix}`, { force: true });
    }
  });

  it("skips short output and treats indexing failures as best effort", () => {
    const db = mkdb();
    const pi = fakePi();
    registerRouting(pi as any, {
      db, getSessionId: () => "s1", getCwd: () => process.cwd(),
      config: { ...DEFAULT_ROUTING_CONFIG, autoIndexThreshold: 10 },
    });
    pi._hooks.tool_result({ toolName: "bash", content: [{ type: "text", text: "short" }] });
    expect((db.prepare("SELECT COUNT(*) AS n FROM content").get() as any).n).toBe(0);
    db.prepare("CREATE TRIGGER fail_queue BEFORE INSERT ON embed_queue BEGIN SELECT RAISE(ABORT, 'queue failure'); END").run();
    expect(() => pi._hooks.tool_result({ toolName: "bash", content: [{ type: "text", text: "long enough output" }] })).not.toThrow();
    expect((db.prepare("SELECT COUNT(*) AS n FROM content").get() as any).n).toBe(0);
    db.close();
  });

  it("records intent on tool_call and never blocks", async () => {
    const db = mkdb();
    const pi = fakePi();
    registerRouting(pi as any, { db, getSessionId: () => "s1", getCwd: () => process.cwd(), config: DEFAULT_ROUTING_CONFIG });
    const ret = await pi._hooks.tool_call({ toolName: "bash", input: { command: "ls" } }, {});
    expect(ret == null || (ret as any).block !== true).toBe(true);
    expect(listEvents(db, { phase: "before" })[0].tool).toBe("bash");
    db.close();
  });

  it("registers edit + write overrides and tool_call/tool_result hooks", () => {
    const db = mkdb();
    const pi = fakePi();
    registerRouting(pi as any, { db, getSessionId: () => "s1", getCwd: () => process.cwd(), config: DEFAULT_ROUTING_CONFIG });
    expect(pi._tools.edit).toBeTruthy();
    expect(pi._tools.write).toBeTruthy();
    expect(typeof pi._hooks.tool_call).toBe("function");
    expect(typeof pi._hooks.tool_result).toBe("function");
    db.close();
  });

});
