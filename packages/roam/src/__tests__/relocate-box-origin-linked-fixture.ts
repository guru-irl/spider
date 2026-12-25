import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { openDb, resolveProjectReadOnlyIn, type Db, type ProjectInfo } from "@spider/db-core";
import { ensureNativeStoreLinks, prepareBoxFolder } from "@spider/db-core/roam/repo-map";
import { openLinkedStore, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { addMemory } from "../../../memory/src/store";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { commitChange } from "@spider/ledger";
import { seedNewParticipant } from "../session-control";
import { BOX, HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { body, convertedFixture, sessionData, type Fixture } from "./relocate-converted-fixture";
import * as local from "../relocate/local";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import type { SessionId } from "../relocate/types";

export type BoxBornFixture = { f: Fixture; id: SessionId; box: Fixture["hub"]; project: string; work: Db; file: string;
  pid: number; startIdentity: string; bootId: string; before: ReturnType<typeof sessionData> };

export async function boxBorn(options: { filenameId?: string; stopped?: boolean; liveHub?: boolean; subfolder?: boolean; separate?: boolean } = {}): Promise<BoxBornFixture> {
  const f = await convertedFixture({ liveHub: options.liveHub });
  const id = "ac14a867-7941-4717-8111-f8cfbf092ce0" as SessionId;
  const box = f.runtimes.get(BOX)!;
  const root = f.f.sources.find(source => source.machine === BOX)!.projects[0].project;
  const linkedRoot = options.separate ? `${root}-roam-f8e07abd` : root;
  if (options.separate) {
    mkdirSync(linkedRoot, { recursive: true });
    const stat = lstatSync(linkedRoot, { bigint: true });
    box.options.globalDb.prepare(`INSERT INTO roam_folder_associations(path,dev,ino,git_common_dir,worktree_key,repo_key)
      SELECT ?,?,?,git_common_dir,worktree_key,repo_key FROM roam_folder_associations WHERE path=?`)
      .run(linkedRoot, String(stat.dev), String(stat.ino), root);
  }
  const project = options.subfolder ? join(linkedRoot, "packages") : linkedRoot;
  if (options.subfolder) {
    mkdirSync(project, { recursive: true });
    mkdirSync(join(f.f.sources.find(source => source.machine === HUB)!.projects[0].project, "packages"), { recursive: true });
  }
  const work = box.options.ledger!.open(WORK_KEY);
  const dir = join(f.f.root, BOX, "agent", "sessions", "native");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `2026-01-01T00-00-00-000Z_${options.filenameId ?? id}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: project }) + "\n" + body, { mode: 0o600 });
  seedNewParticipant({ globalDb: box.options.globalDb, machineId: BOX, sessionId: id, file, cwd: project,
    stores: [{ key: WORK_KEY, db: work }], limit: 65_536 });
  commitChange(work, { project: WORK_KEY, sessionId: id }, { op: "add", operationId: "box-born-work",
    goal: "Box-born work", doneWhen: "Verified", next: "Check" });
  const pid = 83007, startIdentity = "converted-fixture-process", bootId = "00000000-0000-4000-8000-000000000003";
  writeLocal(box.options.globalDb, "participant-origin", id, { kind: "box-local", machineId: BOX, epoch: 1,
    file, cwd: project, pid, startIdentity, stopped: !!options.stopped });
  f.owners.set(id, options.stopped ? [] : [{ machine: BOX, pid, cwd: project, file, epoch: 1 }]);
  const inspect = idLock.inspectIdLock;
  vi.spyOn(idLock, "inspectIdLock").mockImplementation(async (root, session) => {
    if (session === id && (root === join(box.options.root, "herdr") || root === join(f.hub.options.root, "herdr"))) {
      const machine = root === join(box.options.root, "herdr") ? BOX : HUB;
      const owner = f.owners.get(id)?.find(row => row.machine === machine);
      return owner ? { identity: { pid: owner.pid, startIdentity }, bootId, pendingOperationId: null,
        pendingFile: null, pendingCoreId: null, operationId: null } : null;
    }
    return inspect(root, session);
  });
  vi.spyOn(local, "probeLocalProcess").mockImplementation(async p => p === process.pid ? { kind: "live", startIdentity: processStartIdentity(process.pid)!, pi: true }
    : f.owners.get(id)?.some(owner => owner.pid === p) ? { kind: "live", startIdentity, pi: true } : { kind: "absent" });
  const before = sessionData(work.raw.name, id);
  return { f, id, box, project, work, file, pid, startIdentity, bootId, before };
}
export type FreshBoxBornFixture = { f: Fixture; id: SessionId; box: Fixture["hub"]; root: string; project: string; work: Db; repo: Db;
  keys: NonNullable<ProjectInfo["storeKeys"]>; file: string; memory: ReturnType<typeof addMemory>; task: ReturnType<typeof commitChange>;
  before: ReturnType<typeof sessionData> };
export async function freshBoxBorn(options: { liveHub?: boolean; subfolder?: boolean; linkedSibling?: boolean } = {}): Promise<FreshBoxBornFixture> {
  const f = await convertedFixture({ liveHub: options.liveHub });
  const id = "ac14a867-7941-4717-8111-f8cfbf092ce0" as SessionId, box = f.runtimes.get(BOX)!;
  const root = join(f.f.root, BOX, "workspaces", options.linkedSibling ? "linked-sibling" : "box-new");
  const project = options.subfolder ? join(root, "packages") : root;
  if (options.linkedSibling) {
    const main = f.f.sources.find(source => source.machine === BOX)!.projects[0].project;
    const hubMain = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
    execFileSync("git", ["init", "-q", main]);
    execFileSync("git", ["-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial"]);
    execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", "linked-sibling", root]);
    execFileSync("git", ["init", "-q", hubMain]);
    ensureNativeStoreLinks(f.hub.options.globalDb, resolveProjectReadOnlyIn(f.hub.options.globalDb, hubMain), HUB);
  }
  mkdirSync(project, { recursive: true, mode: 0o700 });
  const previous = { home: process.env.HOME, agent: process.env.PI_CODING_AGENT_DIR };
  process.env.HOME = join(f.f.root, BOX); process.env.PI_CODING_AGENT_DIR = join(f.f.root, BOX, "agent");
  let prepared: ReturnType<typeof prepareBoxFolder>;
  try { prepared = prepareBoxFolder(box.options.globalDb, project, id, BOX); }
  finally { process.env.HOME = previous.home; process.env.PI_CODING_AGENT_DIR = previous.agent; }
  if (!prepared.storeKeys || prepared.storage !== "private") throw new Error("Fresh fixture did not prepare a private pair");
  const keys = prepared.storeKeys;
  const work = openLinkedStore(box.options.globalDb, verifyStoreLink(box.options.globalDb, keys.worktree), path => openDb(path, { fileMustExist: true }));
  const repo = openLinkedStore(box.options.globalDb, verifyStoreLink(box.options.globalDb, keys.repo), path => openDb(path, { fileMustExist: true }));
  onTestFinished(() => { work.close(); repo.close(); });
  const dir = join(f.f.root, BOX, "agent", "sessions", "native"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: project }) + "\n" + body, { mode: 0o600 });
  seedNewParticipant({ globalDb: box.options.globalDb, machineId: BOX, sessionId: id, file, cwd: project,
    stores: [{ key: keys.worktree, db: work }], limit: 65_536 });
  const task = commitChange(work, { project: keys.worktree, sessionId: id }, { op: "add", operationId: "fresh-box-work",
    goal: "Fresh box work", doneWhen: "Verified", next: "Check" });
  const memory = addMemory(repo, "repo", { category: "insight", content: "Fresh box repository memory" });
  const pid = 83007, startIdentity = "converted-fixture-process", bootId = "00000000-0000-4000-8000-000000000003";
  writeLocal(box.options.globalDb, "participant-origin", id, { kind: "box-local", machineId: BOX, epoch: 1,
    file, cwd: project, pid, startIdentity, stopped: false });
  f.owners.set(id, [{ machine: BOX, pid, cwd: project, file, epoch: 1 }]);
  const inspect = idLock.inspectIdLock;
  vi.spyOn(idLock, "inspectIdLock").mockImplementation(async (lockRoot, session) => {
    if (session === id && (lockRoot === join(box.options.root, "herdr") || lockRoot === join(f.hub.options.root, "herdr"))) {
      const machine = lockRoot === join(box.options.root, "herdr") ? BOX : HUB;
      const owner = f.owners.get(id)?.find(row => row.machine === machine);
      return owner ? { identity: { pid: owner.pid, startIdentity }, bootId, pendingOperationId: null,
        pendingFile: null, pendingCoreId: null, operationId: null } : null;
    }
    return inspect(lockRoot, session);
  });
  vi.spyOn(local, "probeLocalProcess").mockImplementation(async p => p === process.pid ? { kind: "live", startIdentity: processStartIdentity(process.pid)!, pi: true }
    : f.owners.get(id)?.some(owner => owner.pid === p) ? { kind: "live", startIdentity, pi: true } : { kind: "absent" });
  return { f, id, box, root, project, work, repo, keys, file, memory, task, before: sessionData(work.raw.name, id) };
}
export { BOX, HUB, WORK_KEY, sessionData };
