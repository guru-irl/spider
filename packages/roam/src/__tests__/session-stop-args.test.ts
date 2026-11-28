import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { migrate, openDb, paths } from "@spider/db-core";
import { main } from "../cli";
import { parsePublicControl } from "../commands";
import { serveV0Control } from "../relocate/service";
import { HUB_ID, writeEnabledConfig } from "./fixtures/enabled-config";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it.each([
  ["stop", "session with spaces", "--json", "--now"],
  ["stop", "session with spaces", "--now", "--json"],
  ["stop", "--json", "session with spaces", "--now"],
  ["stop", "--now", "session with spaces", "--json"],
  ["stop", "--json", "--now", "session with spaces"],
  ["stop", "--now", "--json", "session with spaces"],
])("accepts stop flags in any order: %j %j %j %j", (...args) => {
  expect(parsePublicControl(["roam", ...args])).toEqual({ kind: "stop", session: "session with spaces", mode: "hard" });
});

it.each([
  ["start", "session with spaces", "--json"],
  ["start", "--json", "session with spaces"],
])("accepts start JSON in either position: %j %j %j", (...args) => {
  expect(parsePublicControl(["roam", ...args])).toEqual({ kind: "start", session: "session with spaces" });
});

it("uses -- to treat a dash-prefixed session name as a target, not a flag", () => {
  expect(parsePublicControl(["roam", "stop", "--json", "--now", "--", "-daily"])).toEqual({ kind: "stop", session: "-daily", mode: "hard" });
  expect(parsePublicControl(["roam", "stop", "--", "--now"])).toEqual({ kind: "stop", session: "--now", mode: "graceful" });
  expect(parsePublicControl(["roam", "start", "--", "--json"])).toEqual({ kind: "start", session: "--json" });
});

it.each([
  ["roam", "stop", "s", "--json", "--json"],
  ["roam", "stop", "--now", "s", "--now"],
  ["roam", "start", "--json", "s", "--now"],
  ["roam", "stop", "-daily"],
  ["roam", "stop", "--", "s", "--json"],
  ["roam", "start", "--json", "--"],
])("rejects duplicate, unknown, and extra flags or targets: %j", (...args) => {
  expect(parsePublicControl(args)).toBeNull();
});

it("dispatches literal names and treats JSON as a flag only before --", async () => {
  const root = mkdtempSync(join(paths.scratch("project", process.cwd()), "args-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); writeEnabledConfig(root);
  const db = openDb(join(root, "spider.db")), project = openDb(join(root, "project.db"));
  migrate(db, "global", { machineId: HUB_ID, globalRoot: root });
  migrate(project, "worktree", { machineId: HUB_ID, globalRoot: root });
  const id = "session-abcdef", box = "00000000-0000-4000-8000-000000000002";
  db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('p',?,?,1,1)").run(root, project.raw.name);
  project.prepare("INSERT INTO sessions(id,name,started_at) VALUES (?, '-daily', 1)").run(id);
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,7,NULL,100,'running',NULL)").run(id, box);
  const calls: unknown[] = [];
  const unexpected = async () => { throw new Error("unexpected placement request"); };
  const server = await serveV0Control(root, { sync: unexpected, relocate: unexpected, setHome: unexpected, sessionStatus: unexpected,
    stop: async request => { calls.push(request); return { sessionId: id as never, operationId: request.operationId, machineId: box, homeEpoch: 8, homeState: "stopped", status: "stopped", outcome: "complete", reason: null, observedAt: 123 }; },
    start: async request => { calls.push(request); return { sessionId: id as never, operationId: request.operationId, machineId: box, homeEpoch: 9, homeState: "running", status: "running", outcome: "complete", reason: null, observedAt: 124 }; },
  });
  const out: string[] = [], err: string[] = [], io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
  try {
    expect(await main(["roam", "stop", "--json", "--now", "--", "-daily"], io)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ sessionId: id, outcome: "complete", code: 0 });
    expect(calls.at(-1)).toMatchObject({ sessionId: id, mode: "hard" });
    out.length = 0;
    expect(await main(["roam", "start", "--json", "--", "-daily"], io)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ sessionId: id, outcome: "complete", code: 0 });
    expect(calls.at(-1)).toMatchObject({ sessionId: id });
    out.length = 0; err.length = 0;
    expect(await main(["roam", "stop", "--", "--json"], io)).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toMatch(/session.*not found/i);
  } finally { await server.close(); project.close(); db.close(); }
});

it("keeps JSON output when --json precedes --now", async () => {
  const root = mkdtempSync(join(paths.scratch("project", process.cwd()), "args-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); writeEnabledConfig(root, { enabled: false });
  const out: string[] = [], err: string[] = [], io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
  expect(await main(["roam", "stop", "session", "--json", "--now"], io)).toBe(1);
  expect(JSON.parse(out.join(""))).toMatchObject({ code: 1, reason: "roaming-disabled" });
  expect(err).toEqual([]);
});

it("documents JSON and literal session names in help", async () => {
  const out: string[] = [];
  expect(await main(["roam", "--help"], { out: s => out.push(s), err: s => out.push(s) })).toBe(0);
  expect(out.join("")).toContain("spider roam stop <session> [--now] [--json]");
  expect(out.join("")).toContain("spider roam start <session> [--json]");
  expect(out.join("")).toMatch(/-- .*session name.*dash/i);
});
