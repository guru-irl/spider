import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, paths, setGlobalDbPathForTests } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import * as native from "../../../db-core/src/native-paths";
import { verifyV14Archive } from "../../../db-core/src/__tests__/fixtures/v14-archive";
import type { ToolReply } from "@spider/ledger";
import * as admission from "../roam/admission";
import { clearActions, type SpiderArgs } from "../dispatch";
import spiderExtension from "../extension";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events";

const archive = process.env.ROAM_V14_SOURCE;
verifyV14Archive(archive, "ROAM_V14_SOURCE", 86, "625fc49d7c362db15208b14ebe7579c4001efa10ec748bdae53306cb55d014a6");
const opener = fileURLToPath(new URL("../../../db-core/src/__tests__/fixtures/roam-v14-open.mjs", import.meta.url));
const machine = "11111111-1111-4111-8111-111111111111";
type Tool = Parameters<Parameters<typeof spiderExtension>[0]["registerTool"]>[0];

it("automatically converts archived native work at host start and keeps new work on restart", async () => {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "native-host-")));
  const previous = paths.globalRoot;
  let stop: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try { await stop?.(); }
    finally {
      clearActions();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      setGlobalDbPathForTests(null);
      paths.globalRoot = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
  const globalRoot = join(root, "global"), cwd = join(root, "project");
  const state = join(cwd, ".spider"), roam = join(globalRoot, "roam");
  mkdirSync(state, { recursive: true });
  mkdirSync(roam, { recursive: true, mode: 0o700 });
  chmodSync(roam, 0o700);
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: machine }), { mode: 0o600 });
  const globalFile = join(globalRoot, "spider.db"), workFile = join(state, "project.db"), repoFile = join(state, "repo.db");
  for (const [file, scope] of [[globalFile, "global"], [repoFile, "repo"], [workFile, "worktree"]]) {
    const child = spawnSync(process.execPath, [opener, archive!, file, scope, globalRoot], { encoding: "utf8" });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({ version: 14 });
  }
  const catalog = openDb(globalFile);
  try {
    catalog.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
      .run(cwd, cwd, workFile);
  } finally { catalog.close(); }
  const work = openDb(workFile);
  try {
    work.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
    work.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,'parent',1,'Calibrate',1,0)").run("a".repeat(32));
    expect(work.pragma("user_version")).toBe(14);
  } finally { work.close(); }
  const sessionDir = join(root, "sessions", "project");
  mkdirSync(sessionDir, { recursive: true });
  const transcript = join(sessionDir, "2026-01-01T00-00-00-000Z_parent.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`);
  expect(existsSync(join(roam, "config.json"))).toBe(false);
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  paths.globalRoot = globalRoot;
  setGlobalDbPathForTests(globalFile);
  vi.spyOn(native, "discoverGit").mockReturnValue({ checkedAt: 0, fingerprint: "" });
  vi.spyOn(admission, "registerAdmission").mockImplementation((pi, ports) => {
    pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
    pi.on("session_shutdown", () => ports.setContext?.(undefined));
    pi.on("before_agent_start", () => {});
    const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
    return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  });
  const { pi, hooks, ctx } = createHostSessionFixture({ cwd, sessionId: "parent", sessionFile: transcript, hasUI: false });
  spiderExtension(pi, hostUnitPorts);
  const lifecycle = async (name: string) => {
    const handlers = hooks.get(name)!;
    for (const handler of [handlers[0], handlers[2]]) await handler({ type: name, reason: "startup" }, ctx);
  };
  stop = () => lifecycle("session_shutdown");
  const tool = (pi as typeof pi & { getAllTools(): Tool[] }).getAllTools().find(tool => tool.name === "spider")!;
  const execute = (args: SpiderArgs, id: string) => tool.execute(id, args, undefined, undefined, ctx) as Promise<ToolReply>;
  const list = () => execute({ action: "ledger", op: "list" }, "list");
  await lifecycle("session_start");
  expect(await list()).toMatchObject({ details: { rows: [{ text: "Calibrate" }] } });
  const created = await execute({ action: "ledger", op: "add", goal: "Ship", doneWhen: "Verified", next: "Check" }, "add");
  expect(created).toMatchObject({ details: { rows: [{ id: expect.any(String),
    text: expect.stringMatching(/^L2, revision 1(?:\.|$)/), info: { displayNumber: 2, revision: 1 } }] } });
  const before = await list();
  expect(before.details.rows.map((row: { text: string }) => row.text).sort()).toEqual(["Calibrate", "Ship"]);
  expect(before.details.rows.find((row: { text: string }) => row.text === "Ship")?.id).toBe(created.details.rows[0].id);
  await lifecycle("session_start");
  const after = await list();
  expect(after.details.rows.map((row: { text: string }) => row.text).sort()).toEqual(["Calibrate", "Ship"]);
  expect(after.details.rows.find((row: { text: string }) => row.text === "Ship")?.id).toBe(created.details.rows[0].id);
  const reopened = openDb(workFile, { fileMustExist: true });
  try { expect(reopened.pragma("user_version")).toBe(15); } finally { reopened.close(); }
});
