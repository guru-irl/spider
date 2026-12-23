import { describe, it, expect, beforeAll, afterAll, afterEach, onTestFinished, vi } from "vitest";
afterEach(() => vi.unstubAllEnvs());
import { paths } from "@spider/db-core";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildChildSpawnSpec,
  SPIDER_DB_PATH_ENV,
  SUBAGENT_CHILD_ENV,
  SUBAGENT_RUN_ID_ENV,
  SUBAGENT_ORCHESTRATOR_TARGET_ENV,
  SUBAGENT_CHILD_AGENT_ENV,
  SUBAGENT_CHILD_INDEX_ENV,
} from "../pi-args";

let scratchRoot: string;

beforeAll(() => {
  scratchRoot = path.join(process.env.SPIDER_TEST_FIXTURE_CHECKOUT!, ".spider", "scratch", "child-extensions", `pi-args-${process.pid}`);
  fs.mkdirSync(scratchRoot, { recursive: true });
});

afterAll(() => {
  // Clean up test scratch
  if (scratchRoot) {
    try {
      fs.rmSync(scratchRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

const base = {
  runId: "r1",
  sessionId: "s1",
  agent: "worker",
  task: "do it",
  context: "fresh" as const,
  parentSessionId: "s1",
  childIndex: 0,
  dbPath: "", // Will be set in tests
  scratchRoot: "", // Will be set in tests
};

describe("buildChildSpawnSpec", () => {
  it('threads top-level session and terminal identity through children and grandchildren', () => {
    vi.stubEnv('PI_SUBAGENT_CHILD', ''); vi.stubEnv('HC_TERMINAL_ID', 't-owner');
    const child = buildChildSpawnSpec({ ...base, name: 'first worker', scratchRoot });
    expect(child.env.PI_SUBAGENT_RUN_NAME).toBe('first worker');
    expect(child.env.PI_SPIDER_TOP_SESSION_ID).toBe('s1');
    expect(child.env.HC_TERMINAL_ID).toBe('t-owner');
    vi.stubEnv('PI_SUBAGENT_CHILD', '1'); vi.stubEnv('PI_SPIDER_TOP_SESSION_ID', child.env.PI_SPIDER_TOP_SESSION_ID);
    vi.stubEnv('PI_SPIDER_SESSION_ID', 'child-session');
    const grandchild = buildChildSpawnSpec({ ...base, sessionId: 'child-session', runId: 'r2', name: 'nested worker', scratchRoot });
    expect(grandchild.env.PI_SUBAGENT_RUN_NAME).toBe('nested worker');
    expect(grandchild.env.PI_SPIDER_TOP_SESSION_ID).toBe('s1');
    expect(grandchild.env.PI_SUBAGENT_RUN_ID).toBe('r2');
    expect(grandchild.env.HC_TERMINAL_ID).toBe('t-owner');
  });
  it('upgrades an inherited legacy parent session id for a grandchild', () => {
    vi.stubEnv('PI_SUBAGENT_CHILD', '1'); vi.stubEnv('PI_SPIDER_TOP_SESSION_ID', ''); vi.stubEnv('PI_SPIDER_SESSION_ID', 's-owner');
    expect(buildChildSpawnSpec({ ...base, scratchRoot, sessionId: 'child-session' }).env.PI_SPIDER_TOP_SESSION_ID).toBe('s-owner');
  });
  it("marks the child and threads the shared DB path + run id through env", () => {
    const dbPath = path.join(scratchRoot, "test.db");
    const spec = buildChildSpawnSpec({ ...base, scratchRoot, dbPath });
    expect(spec.env[SUBAGENT_CHILD_ENV]).toBe("1");
    expect(spec.env[SPIDER_DB_PATH_ENV]).toBe(dbPath);
    expect(spec.env[SUBAGENT_RUN_ID_ENV]).toBe("r1");
  });

  it("uses the parent's resolved global root independently of its run DB", () => {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", "");
    const dbPath = path.join(scratchRoot, "bookkeeping.db");
    const spec = buildChildSpawnSpec({ ...base, scratchRoot, dbPath });
    expect(spec.env.SPIDER_GLOBAL_ROOT).toBe(paths.globalRoot);
    expect(spec.env[SPIDER_DB_PATH_ENV]).toBe(dbPath);
  });

  it("places the session file under the scratch root as a .jsonl, never in /tmp", () => {
    const spec = buildChildSpawnSpec({ ...base, scratchRoot });
    expect(spec.sessionFile!.startsWith(scratchRoot)).toBe(true);
    expect(spec.sessionFile!.endsWith(".jsonl")).toBe(true);
    expect(spec.sessionFile!.includes("/tmp")).toBe(false);
  });

  it.each(["rpc", "print"] as const)("planner receives a child-only boundary in %s mode", childMode => {
    const caseRoot = fs.mkdtempSync(path.join(scratchRoot, "planner-"));
    onTestFinished(() => fs.rmSync(caseRoot, { recursive: true, force: true }));
    vi.stubEnv("PI_SUBAGENT_PI_BINARY", path.join(caseRoot, "missing-pi"));
    const skill = "/skill/SKILL.md";
    const planner = buildChildSpawnSpec({ ...base, agent: "planner", task: "Plan the migration", skill, scratchRoot: caseRoot, childMode, supervise: true });
    expect(planner.childMode).toBe(childMode);
    const deliveredTask = childMode === "rpc" ? planner.prompt : planner.argv.find(arg => arg.startsWith("Task: "));
    expect(deliveredTask).toContain(`read and follow the skill at ${JSON.stringify(skill)}`);
    expect(deliveredTask).toContain("Plan the migration");
    expect(planner.argv).not.toContain("--fork");
    const exclusions = planner.argv.indexOf("--exclude-tools");
    const excluded = exclusions < 0 ? [] : planner.argv[exclusions + 1].split(",");
    expect(excluded).not.toContain("edit");
    expect(excluded).not.toContain("write");
    const prompt = fs.readFileSync(planner.argv[planner.argv.indexOf("--append-system-prompt") + 1], "utf8");
    expect(prompt).toMatch(/planner/i);
    expect(prompt).toMatch(/work inline/i);
    expect(prompt).toMatch(/no delegation/i);
    expect(prompt).toMatch(/planning (?:stage|artifacts)/i);
    expect(prompt).toMatch(/decisions.*risks.*next checks/i);
    expect(prompt).toMatch(/stop/i);
    expect(prompt).toMatch(/ESCALATION\[severity\]/);
    if (childMode === "rpc") expect(prompt).toMatch(/end your turn and wait/i);
    const worker = buildChildSpawnSpec({ ...base, role: "planner", skill, scratchRoot: caseRoot, childMode });
    const workerPrompt = fs.readFileSync(worker.argv[worker.argv.indexOf("--append-system-prompt") + 1], "utf8");
    expect(workerPrompt).not.toMatch(/planning artifacts/i);
  });

  it.each(["rpc", "print"] as const)("defaults reviewer exclusions without a host list in %s mode", childMode => {
    const spec = buildChildSpawnSpec({ ...base, scratchRoot, agent: "reviewer", childMode });
    const index = spec.argv.indexOf("--exclude-tools");
    expect(index).toBeGreaterThan(-1);
    expect(spec.argv[index + 1].split(",")).toEqual(childMode === "rpc"
      ? ["intercom", "contact_supervisor", "edit", "write"] : ["edit", "write"]);
  });

  it("references the parent's actual file and reserves the fork's own ID and directory", () => {
    const parentSessionFile = path.join(scratchRoot, "parent.jsonl");
    const spec = buildChildSpawnSpec({ ...base, scratchRoot, context: "fork", parentSessionFile });
    expect(spec.argv[spec.argv.indexOf("--fork") + 1]).toBe(parentSessionFile);
    expect(spec.argv[spec.argv.indexOf("--session-id") + 1]).toBe("r1");
    expect(spec.argv[spec.argv.indexOf("--session-dir") + 1]).toBe(path.join(scratchRoot, "subagent-sessions", "r1"));
    expect(spec.argv).not.toContain("--session");
    expect(spec.sessionFile).toBeUndefined();
  });

  it("refuses to build a fork for a parent with no session file", () => {
    expect(() => buildChildSpawnSpec({ ...base, scratchRoot, context: "fork" })).toThrow(/fork.*parent.*session file/i);
  });

  it("propagates intercom/orchestrator env when provided", () => {
    const spec = buildChildSpawnSpec({
      ...base,
      scratchRoot,
      orchestratorTarget: "orch-session",
      intercomSessionName: "child-name",
    });
    expect(spec.env[SUBAGENT_ORCHESTRATOR_TARGET_ENV]).toBe("orch-session");
    expect(spec.env.PI_SUBAGENT_INTERCOM_SESSION_NAME).toBe("child-name");
    expect(spec.env[SUBAGENT_CHILD_AGENT_ENV]).toBe("worker");
    expect(spec.env[SUBAGENT_CHILD_INDEX_ENV]).toBe("0");
  });

  it("loads the injected spider bundle as the child extension with discovery disabled", () => {
    const spec = buildChildSpawnSpec({ ...base, scratchRoot, childExtensionPath: "/abs/dist/extension.js" });
    expect(spec.argv).toContain("--no-extensions");
    const i = spec.argv.indexOf("--extension");
    expect(i).toBeGreaterThan(-1);
    expect(spec.argv[i + 1]).toBe("/abs/dist/extension.js");
  });

  it("never references the unported upstream helper extensions (regression: child failed to start)", () => {
    const spec = buildChildSpawnSpec({ ...base, scratchRoot });
    const joined = spec.argv.join(" ");
    expect(joined).not.toContain("subagent-prompt-runtime.ts");
    expect(joined).not.toContain("fanout-child.ts");
    // and it DOES load a child extension (defaulted to this module's own bundled entry)
    const i = spec.argv.indexOf("--extension");
    expect(i).toBeGreaterThan(-1);
    expect(spec.argv[i + 1]).toBeTruthy();
  });
});

import { buildPiArgs, thinkingFromModel, stripThinkingSuffix } from "../pi-args";
it("keeps direct MCP tools disabled even when an obsolete setting is passed", () => {
  const input = { baseArgs: [], task: "work", sessionEnabled: false, inheritProjectContext: true,
    inheritSkills: true, tools: ["read"], mcpDirectTools: ["old-server"] };
  const { args, env } = buildPiArgs(input);
  expect(env.MCP_DIRECT_TOOLS).toBe("__none__");
  expect(args[args.indexOf("--tools") + 1]).toBe("read");
});
it.each([undefined, ["/path/to/spider.js", "/path/to/intercom.ts"]])("appends child-only extensions after explicit extensions %j", extensions => {
  const { args } = buildPiArgs({ baseArgs: [], task: "work", sessionEnabled: false, inheritProjectContext: true, inheritSkills: true,
    extensions, subagentOnlyExtensions: ["/path/to/first.ts", "/path/to/first.ts", "/path/to/second.ts"] });
  expect(args.flatMap((arg, i) => arg === "--extension" ? [args[i + 1]] : [])).toEqual([
    ...(extensions ?? []), "/path/to/first.ts", "/path/to/second.ts",
  ]);
  expect(args.includes("--no-extensions")).toBe(extensions !== undefined);
});
function extensionAliases() {
  const spider = path.join(scratchRoot, "spider.js"), intercom = path.join(scratchRoot, "intercom.js");
  fs.writeFileSync(spider, "export default () => {};\n");
  fs.writeFileSync(intercom, "export default () => {};\n");
  const alias = path.join(scratchRoot, "spider-alias.js"), intercomAlias = path.join(scratchRoot, "intercom-alias.js");
  if (!fs.existsSync(alias)) fs.symlinkSync(spider, alias);
  if (!fs.existsSync(intercomAlias)) fs.symlinkSync(intercom, intercomAlias);
  const first = path.join(scratchRoot, "first.js");
  fs.writeFileSync(first, "export default () => {};\n");
  return { spider, intercom, first, aliases: [`${scratchRoot}/./spider.js`, `${scratchRoot}//spider.js`, alias, intercomAlias] };
}

it.each([false, true])("canonicalizes aliases in buildPiArgs with explicit extensions=%s while keeping the first spelling", explicit => {
  const { spider, intercom, first, aliases } = extensionAliases();
  const firstSpelling = `${scratchRoot}/./first.js`;
  const { args } = buildPiArgs({ baseArgs: [], task: "work", sessionEnabled: false, inheritProjectContext: true, inheritSkills: true,
    extensions: explicit ? [spider, intercom] : undefined,
    subagentOnlyExtensions: [...(explicit ? [] : [spider, intercom]), ...aliases, firstSpelling, first] });
  expect(args.flatMap((arg, i) => arg === "--extension" ? [args[i + 1]] : [])).toEqual([spider, intercom, firstSpelling]);
});

it.each(["rpc", "print"] as const)("does not load spider path aliases twice in %s spawn specs", childMode => {
  const { spider, intercom, first, aliases } = extensionAliases();
  const spec = buildChildSpawnSpec({ ...base, scratchRoot, childMode, childExtensionPath: spider,
    subagentOnlyExtensions: [...aliases.slice(0, 3), ...(childMode === "rpc" ? [intercom, aliases[3]] : []), first, `${scratchRoot}/./first.js`] });
  expect(spec.argv.flatMap((arg, i) => arg === "--extension" ? [spec.argv[i + 1]] : []))
    .toEqual([spider, ...(childMode === "rpc" ? [intercom] : []), first]);
});

describe("thinking suffix parsing", () => {
  it("thinkingFromModel extracts a whitelisted level, else undefined", () => {
    expect(thinkingFromModel("github-copilot/claude-opus-4.8:high")).toBe("high");
    expect(thinkingFromModel("prov/m:low")).toBe("low");
    expect(thinkingFromModel("github-copilot/claude-opus-4.8")).toBeUndefined();
    expect(thinkingFromModel("prov/m:notalevel")).toBeUndefined();
    expect(thinkingFromModel(undefined)).toBeUndefined();
  });
  it("stripThinkingSuffix removes only a whitelisted level suffix", () => {
    expect(stripThinkingSuffix("github-copilot/claude-opus-4.8:high")).toBe("github-copilot/claude-opus-4.8");
    expect(stripThinkingSuffix("prov/m:notalevel")).toBe("prov/m:notalevel");
    expect(stripThinkingSuffix("prov/m")).toBe("prov/m");
  });
});


it("recognizes max suffixes and passes max through the explicit pi CLI flag", () => {
  expect(thinkingFromModel("acme/model:max")).toBe("max");
  expect(stripThinkingSuffix("acme/model:max")).toBe("acme/model");
  const built = buildPiArgs({ baseArgs: [], task: "hi", sessionEnabled: false, inheritProjectContext: false, inheritSkills: false, model: "acme/model:max" });
  expect(built.args.slice(built.args.indexOf("--model"), built.args.indexOf("--model") + 2)).toEqual(["--model", "acme/model"]);
  expect(built.args.slice(built.args.indexOf("--thinking"), built.args.indexOf("--thinking") + 2)).toEqual(["--thinking", "max"]);
});

it.each(["print", "rpc"] as const)("encodes each exact worker assignment once in %s mode", childMode => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "exact-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("PI_SUBAGENT_PI_BINARY", path.join(root, "unused"));
  for (const [id, thinking] of [["gpt-6.1-terra", "xhigh"], ["gpt-6.1-terra", "max"], ["gpt-6.2-sol", "high"],
    ["gpt-6.2-sol", "xhigh"], ["gpt-6.3-astra", "medium"]]) {
    const model = `github-copilot/${id}`;
    const spec = buildChildSpawnSpec({ ...base, runId: `${id}-${thinking}`, scratchRoot: root, model, thinking, childMode });
    expect(spec.childMode).toBe(childMode);
    expect(spec.argv.flatMap((arg, i) => arg === "--model" ? [spec.argv[i + 1]] : [])).toEqual([model]);
    expect(spec.argv.flatMap((arg, i) => arg === "--thinking" ? [spec.argv[i + 1]] : [])).toEqual([thinking]);
  }
});
