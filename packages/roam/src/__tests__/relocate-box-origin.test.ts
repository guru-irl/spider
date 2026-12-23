import { PARENT, body, convertedFixture, sessionData } from "./relocate-converted-fixture";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { readRelease } from "@spider/db-core/roam/upgrade-state";
import { BOX, HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import type { SessionId } from "../relocate/types";

async function boxSession() {
  const f = await convertedFixture(), id = "box-after-upgrade" as SessionId;
  const site = f.f.sources.find(source => source.machine === BOX)!;
  const project = join(f.f.root, BOX, "workspaces", id), state = join(project, ".spider");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const projectFile = join(state, "project.db"), repoFile = join(state, "repo.db");
  const work = openDb(projectFile), repo = openDb(repoFile);
  try {
    migrate(work, "worktree", { machineId: BOX, globalRoot: site.globalRoot });
    migrate(repo, "repo", { machineId: BOX, globalRoot: site.globalRoot });
    work.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, BOX);
    commitChange(work, { project, sessionId: id }, { op: "add", operationId: "new-box-work", goal: "new box work",
      doneWhen: "Verified", next: "Check" });
  } finally { work.close(); repo.close(); }
  const box = f.runtimes.get(BOX)!;
  box.options.globalDb.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,NULL,NULL,?,1,1)")
    .run(project, project, projectFile);
  box.options.globalDb.prepare("INSERT INTO session_bindings VALUES (?,?,1)").run(id, project);
  const directory = join(f.f.root, BOX, "agent", "sessions", id);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: project }) + "\n" + body);
  f.owners.set(id, [{ machine: BOX, pid: 83007, cwd: project, file, epoch: 1 }]);
  // Model a box home already known to the authoritative hub.
  f.hub.options.globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')").run(id, BOX);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  return { f, id, projectFile };
}

it("refuses an unprepared box-origin folder before stopping its owner", async () => {
  const { f, id, projectFile } = await boxSession();
  const before = sessionData(projectFile, id);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: { machineId: BOX, state: "running" },
    refusal: { message: "This box session can't move yet. Nothing was stopped.",
      nextStep: "Keep the agent on the box. Moving new box folders is not supported yet." } });
  expect(f.calls).toEqual([]); expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(sessionData(projectFile, id)).toEqual(before);
}, 90_000);

it("does not preempt the gate for a released planned box session", async () => {
  const f = await convertedFixture();
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, PARENT)).toBeDefined();
  const result = await f.hub.adapters.ports.prepareFirstMove!({ sessionId: PARENT, destinationMachine: HUB },
    { sessionId: PARENT, machineId: BOX, epoch: 1, state: "running", destination: null, moveId: null, updatedAt: 0 });
  expect(result).toEqual({ ok: true, value: undefined });
  expect(f.stops).toEqual([]);
}, 90_000);
