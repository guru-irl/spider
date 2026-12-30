import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { bindSession, migrate, openDb } from "@spider/db-core";
import * as roamReads from "@spider/db-core/roam/reads";
import { scratchDbPath } from "@spider/db-core/testutil";
import { writeLocal } from "@spider/db-core/roam/local-state";
import * as snapshots from "../diagnostic-snapshot-process";
import { main } from "../cli";
import { writeEnabledConfig } from "./fixtures/enabled-config";

const HUB = "00000000-0000-4000-8000-000000000001";
const PEER = "00000000-0000-4000-8000-000000000002";
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("reports partial cached status without opening project stores, while doctor checks them", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("quick-status")), "quick-status-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PATH", root);
  writeEnabledConfig(root, { peers: [{ machineId: PEER, alias: "peer.invalid", node: "/fixture/node", pi: "/fixture/pi",
    cli: "/fixture/spider", core: "/fixture/core", globalRoot: "/fixture/global" }] });
  const global = openDb(join(root, "spider.db"));
  const projectFiles = [join(root, "first.db"), join(root, "second.db")];
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    const stream = (global.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id;
    writeLocal(global, "sync-peer", PEER, { observation: { machineId: PEER, observedAt: Date.now() - 10,
      connected: true, lastSyncAt: null, cursors: [{ storeKey: "global", stream, through: 0 }] } });
    global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('session-a',?,3,NULL,100)").run(PEER);
    for (const [index, file] of projectFiles.entries()) {
      const project = openDb(file);
      try {
        migrate(project, "worktree", { machineId: HUB, globalRoot: root });
        project.exec("DROP TRIGGER roam_sessions_capture_ai");
      } finally { project.close(); }
      global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
        .run(`project-${index}`, root, file);
    }
  } finally { global.close(); }
  const requests = vi.spyOn(snapshots, "snapshotFileRequest");
  const directReads = vi.spyOn(roamReads, "openRoamPathReadOnly");
  const invoke = async (...args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await main(["roam", ...args], { out: text => out.push(text), err: text => err.push(text) });
    return { code, out: out.join(""), err: err.join("") };
  };
  const text = await invoke("status"), json = await invoke("status", "--json");
  expect(text.code).toBe(0); expect(json.code).toBe(0); expect(text.err + json.err).toBe("");
  expect(requests.mock.calls.filter(([request]) => projectFiles.includes(request.file))).toEqual([]);
  expect(directReads.mock.calls.filter(([file]) => projectFiles.includes(file))).toEqual([]);
  const result = JSON.parse(json.out);
  expect(result).toMatchObject({ cached: true, available: true, complete: false, reason: "status-incomplete",
    peers: [{ machineId: PEER, connected: true, backlog: null }],
    homes: [{ sessionId: "session-a", machineId: PEER, epoch: 3 }],
    diagnostics: [expect.objectContaining({ reason: expect.stringMatching(/project stores.*doctor/i) })] });
  expect(result.stores.map((row: { key: string }) => row.key)).toEqual(["global"]);
  expect(text.out).toMatch(/project stores.*doctor/i);
  expect(text.out).toContain("Status is cached.\n");
  requests.mockClear();
  const doctor = await invoke("doctor");
  expect(doctor.code).toBe(1); expect(doctor.err).toBe("");
  expect(doctor.out.match(/roam_sessions_capture_ai/g)).toHaveLength(2);
  expect(projectFiles.every(file => requests.mock.calls.some(([request]) => request.file === file))).toBe(true);
});

it("does not send people to doctor for project stores while roaming is off", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("quick-off")), "quick-off-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PATH", root);
  const global = openDb(join(root, "spider.db"));
  try { migrate(global, "global", { machineId: HUB, globalRoot: root }); } finally { global.close(); }
  const out: string[] = [];
  expect(await main(["roam", "status"], { out: text => out.push(text), err: () => {} })).toBe(0);
  expect(out.join("")).toContain("Roaming is disabled.");
  expect(out.join("")).not.toMatch(/project stores/i);
});

it("scoped status reads only the requested session's bound project", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("quick-scoped")), "quick-scoped-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PATH", root);
  writeEnabledConfig(root);
  const global = openDb(join(root, "spider.db"));
  const files = [join(root, "first.db"), join(root, "second.db")];
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    for (const [index, file] of files.entries()) {
      const project = openDb(file);
      try {
        migrate(project, "worktree", { machineId: HUB, globalRoot: root });
        project.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(`session-${index}`, HUB);
      } finally { project.close(); }
      global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
        .run(`project-${index}`, root, file);
      bindSession(global, `session-${index}`, `project-${index}`);
    }
  } finally { global.close(); }
  const reads = vi.spyOn(roamReads, "openRoamPathReadOnly");
  const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "status", "session-1", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
  expect(err).toEqual([]);
  expect(JSON.parse(out.join("")).sessions).toEqual([expect.objectContaining({ sessionId: "session-1", machineId: HUB,
    homeEpoch: 1, homeState: "running", status: null })]);
  expect(reads.mock.calls.map(([file]) => file)).toEqual([files[1]]);
});

it.each([["session home", true], ["peer observation", true], ["broken warning list", true], ["valid warning", false]] as const)("cached status with a %s: read failed = %s", async (kind, failed) => {
  const root = mkdtempSync(join(dirname(scratchDbPath("quick-status")), "quick-status-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PATH", root);
  writeEnabledConfig(root, { peers: [{ machineId: PEER, alias: "peer.invalid", node: "/fixture/node", pi: "/fixture/pi",
    cli: "/fixture/spider", core: "/fixture/core", globalRoot: "/fixture/global" }] });
  const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    if (kind === "peer observation") writeLocal(global, "sync-peer", PEER, { observation: { machineId: PEER, observedAt: "broken" } });
    else if (kind === "broken warning list") writeLocal(global, "peer-hosting-warnings", PEER, "broken");
    else if (kind === "valid warning") writeLocal(global, "peer-hosting-warnings", PEER,
      [{ sessionId: "session-a", code: "supervisor-hosting-error", check: "restart", since: 1, count: 3 }]);
    else global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES ('session-a',?,3,NULL,100,'moving',?)").run(PEER, HUB);
  } finally { global.close(); }
  const out: string[] = [];
  expect(await main(["roam", "status"], { out: text => out.push(text), err: text => out.push(text) })).toBe(0);
  expect(out.join("")).toContain(`Status is cached${failed ? " and incomplete or unavailable" : ""}.\n`);
  if (kind === "valid warning") expect(out.join("")).toContain("supervisor-hosting-error");
});
