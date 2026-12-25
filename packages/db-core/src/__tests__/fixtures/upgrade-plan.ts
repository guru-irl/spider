import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { openDb } from "../../db";
import { replicaPath } from "../../roam/catalog";
import { writeLocal } from "../../roam/local-state";
import { createReplica } from "../roam-v14-replica";
import { openJournal } from "../../../../roam/src/journal";
import type { SourceList } from "../../../../roam/src/ledger-upgrade-inventory";

export const HUB = "11111111-1111-4111-8111-111111111111";
export const BOX = "22222222-2222-4222-8222-222222222222";
export const WORK_KEY = "worktree:fixture-repo:fixture-workspace";
const REPO_KEY = "repo:fixture-repo";
const session = "parent";
const fixtureScript = fileURLToPath(new URL("./ledger-v14-process.mjs", import.meta.url));

export type ArchiveFile = { mode: string; scope: string; machineId: string; file: string; version: number; through?: number; throughs?: number[] };
export type FixtureInput = { control: string; sources: SourceList[]; workFiles: string[]; root: string; departures?: (number | undefined)[] };

function caseDirectory(): string {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "upgrade-plan-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function writeSession(root: string, project: string): string {
  const directory = join(root, "sessions", "project");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "2026-01-01T00-00-00-000Z_parent.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: session, timestamp: "2026-01-01T00:00:00.000Z", cwd: project })}\n`);
  return file;
}
function originalMachine(root: string, machine: string): void {
  const roam = join(root, "roam"); mkdirSync(roam, { recursive: true });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: machine }), { mode: 0o600 });
}
function addRegistration(globalFile: string, project: string, work: string): void {
  const db = openDb(globalFile, { fileMustExist: true });
  db.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
    .run(project, project, work);
  db.close();
}
function putRepo(project: string, machine: string, path = join(project, ".spider", "repo.db")): string {
  const repo = createReplica("repo", machine);
  repo.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  repo.db.close();
  renameSync(join(repo.root, "store.db"), path);
  return path;
}

/** Only constructs input files and lists; decisions come from inspection. */
export function nativeInput(hasTodo: boolean): FixtureInput {
  const root = caseDirectory(), control = join(root, "control"); mkdirSync(control);
  const work = createReplica("worktree", HUB), global = createReplica("global", HUB);
  const project = work.root, state = join(project, ".spider"); mkdirSync(state);
  const workFile = join(state, "project.db"), globalFile = join(global.root, "spider.db");
  work.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  work.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(session, HUB);
  if (hasTodo) work.db.prepare("INSERT INTO todos(id,uuid,session_id,seq,text,created_at,done) VALUES (1,?,?,1,'local work',1,0)")
    .run("a".repeat(32), session);
  work.db.close(); global.db.close();
  renameSync(join(project, "store.db"), workFile);
  renameSync(join(global.root, "store.db"), globalFile);
  const repoFile = putRepo(project, HUB);
  addRegistration(globalFile, project, workFile);
  originalMachine(global.root, HUB);
  writeSession(root, project);
  return { control, root, workFiles: [workFile], sources: [{ version: 1, machine: HUB, globalRoot: global.root,
    projects: [{ path: workFile, project }], repos: [{ path: repoFile, project }], transcriptRoots: [join(root, "sessions")], additional: [] }] };
}

/** Generate a reusable v14 input. Each caller still gets its own files and conversion. */
export function archivedGlobalOnlySeed(exchange: string): readonly ArchiveFile[] {
  const archive = process.env.LEDGER_V14_SOURCE;
  if (!archive) throw new Error("LEDGER_V14_SOURCE is required for the archived fixture");
  const child = spawnSync(process.execPath, [fixtureScript, archive, exchange, "globalOnlySynced", "presync"], { encoding: "utf8" });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as ArchiveFile[];
}

/** Creates real archived v14 exchange files, then binds them to synthetic local projects. */
export function roamingInput(mode: "first" | "empty" | "unhomed" | "memory" | "globalOnly" | "globalOnlySynced" | "globalOnlyMemory" | "repoOnly" | "threeHolders" | "moved" | "mixed-runs" | "boxMove" | "returned" | "undo-return" | "late" | "lateSession" | "mixed" | "undone" | "revisit" | "revisit-return", adopted = false, legacyEpoch = 1, seed?: readonly ArchiveFile[]): FixtureInput {
  const archive = process.env.LEDGER_V14_SOURCE;
  if (!seed && !archive) throw new Error("LEDGER_V14_SOURCE is required for the archived fixture");
  if (seed && (!(["first", "unhomed", "globalOnlySynced"].includes(mode)) || adopted || legacyEpoch !== 1)) throw new Error("Unsupported archived seed");
  const root = caseDirectory(), control = join(root, "control"), exchange = join(root, "exchange");
  mkdirSync(control); mkdirSync(exchange);
  let files: readonly ArchiveFile[];
  if (seed) files = seed;
  else {
    if (!archive) throw new Error("LEDGER_V14_SOURCE is required for the archived fixture");
    const child = spawnSync(process.execPath, [fixtureScript, archive, exchange, ["first", "empty", "unhomed"].includes(mode) ? "exchange" : mode, "presync", ...(adopted ? ["adopted", String(legacyEpoch)] : [])], { encoding: "utf8" });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr);
    files = JSON.parse(child.stdout) as ArchiveFile[];
  }
  const moving = ["moved", "mixed-runs", "boxMove", "returned", "undo-return", "late", "lateSession", "mixed", "undone", "revisit", "revisit-return"].includes(mode);
  assert.equal(files.length, mode === "repoOnly" || mode === "threeHolders" ? 9 : mode === "boxMove" ? 6 : moving ? 4 : mode.startsWith("globalOnly") ? 11 : 10);
  const sources: SourceList[] = [], workFiles: string[] = [];
  for (const { machineId: machine } of files.filter(entry => entry.scope === "global")) {
    const sourceFile = (kind: string) => {
      const entry = files.find(item => item.mode === kind && item.machineId === machine);
      assert(entry && entry.version === 14);
      return entry.file;
    };
    const globalRoot = join(root, machine, "global"), project = join(root, machine, "project");
    mkdirSync(globalRoot, { recursive: true }); mkdirSync(join(project, ".spider"), { recursive: true });
    const globalFile = join(globalRoot, "spider.db");
    copyFileSync(sourceFile("global"), globalFile);
    if (seed) chmodSync(globalFile, 0o600);
    originalMachine(globalRoot, machine);
    const roam = join(globalRoot, "roam");
    writeFileSync(join(roam, "config.json"), JSON.stringify({ enabled: true, role: machine === HUB ? "hub" : "box",
      machineId: machine, hubMachineId: HUB, peers: [], coreUnit: "fixture" }), { mode: 0o600 });
    openJournal(join(roam, "journal.db"));
    if (mode.startsWith("globalOnly") && machine !== HUB && machine !== BOX) {
      sources.push({ version: 1, machine, globalRoot, projects: [], repos: [], transcriptRoots: [], additional: [] });
      continue;
    }
    const global = openDb(globalFile, { fileMustExist: true });
    const privatePair = moving && machine !== HUB;
    const workFile = privatePair ? replicaPath(global, WORK_KEY) : join(project, ".spider", "project.db");
    if (privatePair) mkdirSync(join(roam, "stores"), { mode: 0o700 });
    copyFileSync(sourceFile(mode === "empty" ? "empty" : "first"), workFile);
    if (seed) chmodSync(workFile, 0o600);
    const repoFile = mode === "repoOnly" || mode === "threeHolders" ? join(project, ".spider", "repo.db")
      : putRepo(project, machine, privatePair ? replicaPath(global, REPO_KEY) : undefined);
    if (mode === "repoOnly" || mode === "threeHolders") copyFileSync(sourceFile("repo"), repoFile);
    if (!privatePair) addRegistration(globalFile, project, workFile);
    const header = machine === HUB ? writeSession(root, project) : join(root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl");
    if (mode === "unhomed") {
      global.prepare("UPDATE roam_meta SET capture_enabled=0").run();
      global.prepare("DELETE FROM session_homes WHERE session_id=?").run(session);
      global.prepare("DELETE FROM roam_changes WHERE entity='session_homes' AND row_key=?").run(session);
      global.prepare("DELETE FROM roam_versions WHERE entity='session_homes' AND row_key=?").run(session);
      global.prepare("UPDATE roam_meta SET capture_enabled=1").run();
    }
    if (mode !== "repoOnly" || machine === HUB || machine === BOX) writeLocal(global, "relocate-managed", session, { sessionId: session, machineId: machine, historyMachine: HUB,
      repoKey: "fixture-repo", workspaceId: "fixture-workspace", repository: project, cwd: project, file: header,
      stores: ["global", REPO_KEY, WORK_KEY] });
    global.close();
    sources.push({ version: 1, machine, globalRoot, projects: [{ path: workFile, project }], repos: [{ path: repoFile, project }],
      transcriptRoots: machine === HUB ? [join(root, "sessions")] : [], additional: [] });
    workFiles.push(workFile);
  }
  const works = files.filter(f => f.mode === "first");
  const departures = mode === "revisit" || mode === "revisit-return" ? [works.find(f => f.machineId === HUB)?.throughs?.[0],
    works.find(f => f.machineId === BOX)?.throughs?.[0], works.find(f => f.machineId === HUB)?.throughs?.[1],
    ...(mode === "revisit-return" ? [works.find(f => f.machineId === BOX)?.throughs?.[1]] : [])] : works.map(f => f.through);
  return { control, root, sources, workFiles, departures };
}
