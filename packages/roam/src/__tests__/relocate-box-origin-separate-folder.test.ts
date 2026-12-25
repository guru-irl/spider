import { lstatSync, mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("uses the unique linked hub folder when the box folder has a separate name", async () => {
  const { f, id, work, before } = await boxBorn({ separate: true });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  const hubProject = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" },
    placement: { cwd: hubProject } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);

it("names the missing folder and refuses when multiple linked hub folders qualify", async () => {
  const { f, id, project } = await boxBorn({ separate: true });
  const hubProject = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  const other = `${hubProject}-other`;
  mkdirSync(other);
  const stat = lstatSync(other, { bigint: true });
  f.hub.options.globalDb.prepare(`INSERT INTO roam_folder_associations(path,dev,ino,git_common_dir,worktree_key,repo_key)
    SELECT ?,?,?,git_common_dir,worktree_key,repo_key FROM roam_folder_associations WHERE path=?`)
    .run(other, String(stat.dev), String(stat.ino), hubProject);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { code: "source-binding-unproved", message: expect.stringContaining(project.split("/").at(-1)!), nextStep: expect.any(String) } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);
