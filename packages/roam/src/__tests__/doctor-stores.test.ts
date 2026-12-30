import { expect, it, onTestFinished, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { migrate, openDb } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { scratchDbPath } from "@spider/db-core/testutil";
import { main } from "../cli";
import * as diagnostics from "../diagnostics";
import * as hubService from "../hub-service-diagnostics";
import { HUB_ID, writeEnabledConfig } from "./fixtures/enabled-config";

const worktreeKey = "worktree:fixture-repo:fixture-workspace";
const gitAnswers = vi.hoisted(() => new Map<string, () => string>());
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync(binary: string, args: string[], options?: { cwd?: string }) {
    const answer = options?.cwd && gitAnswers.get(options.cwd);
    if (answer && binary === "git" && args[0] === "rev-parse") return args[1] === "--git-common-dir" ? answer() : options.cwd;
    return Reflect.apply(actual.execFileSync, undefined, [binary, args, options]);
  } };
});

it.each([
  { kind: "unlinked worktree", label: "project fixture", version: 9, severity: "warning", registered: true },
  { kind: "unlinked repository", label: "repository fixture", version: 9, severity: "warning", registered: true },
  { kind: "linked worktree", label: worktreeKey, version: 9, severity: "block", registered: false },
  { kind: "mapped worktree", label: worktreeKey, version: 9, severity: "block", registered: false },
  { kind: "mapped registered worktree", label: "project fixture", version: 9, severity: "block", registered: true },
  { kind: "redirected registered worktree", label: "project fixture", version: 9, severity: "block", registered: true },
  { kind: "redirected registered repository", label: "repository fixture", version: 9, severity: "block", registered: true },
  { kind: "mapped repository with pending snapshot", label: "repository fixture", version: 9, severity: "block", registered: true },
  { kind: "mapped repository with failed rev-parse", label: "repository fixture", version: 9, severity: "block", registered: true },
  { kind: "linked worktree with another pathname", label: "project fixture", version: 9, severity: "block", registered: true },
  { kind: "mapped worktree with another pathname", label: "project fixture", version: 9, severity: "block", registered: true },
  { kind: "registration with a relative link", label: "project fixture", version: 9, severity: "block", registered: true },
  { kind: "global store", label: "global", version: 13, severity: "block", registered: false },
  { kind: "future unlinked worktree", label: "project fixture", version: 16, severity: "block", registered: true },
])("doctor reports $kind schema $version as a $severity", async ({ kind, label, version, severity, registered }) => {
  const root = mkdtempSync(join(dirname(scratchDbPath("roam-doctor-stores")), "roam-doctor-stores-"));
  onTestFinished(() => { gitAnswers.clear(); vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { force: true, recursive: true }); });
  vi.stubEnv("HOME", root);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  vi.spyOn(hubService, "inspectHubService").mockResolvedValue({ running: true, socketAvailable: true, lastExitCode: null });
  vi.spyOn(diagnostics, "doctorLocal").mockResolvedValue([]);
  writeEnabledConfig(root);
  const checkout = join(root, "checkout"), common = join(checkout, ".git");
  const projectFile = join(checkout, ".spider", "project.db"), repoFile = join(common, "spider", "repo.db");
  const repo = label === "repository fixture";
  const file = repo ? repoFile : kind === "redirected registered worktree" ? join(root, "redirected.db") : projectFile;
  const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB_ID, globalRoot: root });
    if (kind === "global store") global.pragma(`user_version = ${version}`);
    else {
      mkdirSync(dirname(file), { recursive: true });
      const old = openDb(file);
      try { old.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY)"); old.pragma(`user_version = ${version}`); }
      finally { old.close(); }
      if (registered) global.prepare("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES ('fixture',?,?,?,1,1)")
        .run(checkout, repo ? projectFile : file, repo ? common : null);
      if (kind === "linked worktree" || kind === "linked worktree with another pathname" || kind === "registration with a relative link") {
        const relative = kind === "registration with a relative link";
        const linked = relative ? "unknown.db" : kind === "linked worktree with another pathname" ? join(dirname(file), "linked.db") : file;
        if (!relative && linked !== file) linkSync(file, linked);
        const { dev, ino } = statSync(file, { bigint: true });
        global.prepare("INSERT INTO roam_store_links(store_key,file,storage,machine_id,stream_id,dev,ino) VALUES (?,?,'native',?,'old-stream',?,?)")
          .run(worktreeKey, linked, HUB_ID, relative ? "0" : String(dev), relative ? "1" : String(ino));
      }
      if (kind === "redirected registered repository") {
        global.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES ('fixture-repo',?)").run(checkout);
        writeLocal(global, "mapping-redirect", "repo:fixture-repo", file);
      }
      if (kind === "mapped repository with pending snapshot" || kind === "mapped repository with failed rev-parse") {
        gitAnswers.set(checkout, () => {
          if (kind === "mapped repository with failed rev-parse") throw Object.assign(new Error("git unavailable"), { status: 128 });
          return common;
        });
        global.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES ('fixture-repo',?)").run(checkout);
        if (kind === "mapped repository with pending snapshot") {
          writeLocal(global, "mapping-intent", JSON.stringify(["repo-file", "fixture-repo"]),
            { kind: "repo-file", store_key: "repo:fixture-repo", target_path: join(root, "pending.db") });
        }
      }
      if (kind === "mapped worktree" || kind === "mapped registered worktree" || kind === "redirected registered worktree" || kind === "mapped worktree with another pathname") {
        global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(checkout);
        if (kind === "redirected registered worktree") writeLocal(global, "mapping-redirect", worktreeKey, file);
        if (kind === "mapped worktree with another pathname") {
          const alias = join(dirname(file), "mapped.db");
          linkSync(file, alias);
          writeLocal(global, "mapping-redirect", worktreeKey, alias);
        }
      }
    }
  } finally { global.close(); }
  const invoke = async (command: string) => {
    const out: string[] = [], err: string[] = [];
    const code = await main(["roam", command, "--json"], { out: text => out.push(text), err: text => err.push(text) });
    expect(err).toEqual([]);
    return { code, report: JSON.parse(out.join("")) };
  };
  const result = await invoke("doctor");
  expect(result).toMatchObject({ code: severity === "block" ? 1 : 0,
    report: { reason: severity === "block" ? "doctor-blocked" : "doctor-complete" } });
  expect(result.report.value.diagnostics).toContainEqual({ severity, repairCommand: null,
    reason: `${label}: core schema ${version} is ${version > 15 ? "newer than" : "older than"} this build's schema 15.` });
  if (registered) {
    const status = await invoke("status");
    expect(status.code).toBe(0);
    expect(status.report.diagnostics).toEqual([{ severity: "info", repairCommand: "spider roam doctor",
      reason: expect.stringMatching(/project stores are not checked here/i) }]);
    expect(status.report.complete).toBe(false);
  }
});
