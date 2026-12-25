import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("refuses a replaced hub landing after first-home preparation", async () => {
  const { f, id } = await boxBorn();
  let dropped = false;
  f.onReply(kind => { if (!dropped && kind === "source") { dropped = true; throw new Error("Source reply lost"); } });
  expect(await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB })).toMatchObject({ ok: false, home: null });
  expect(dropped).toBe(true);
  const hubProject = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  renameSync(hubProject, `${hubProject}.saved`);
  mkdirSync(hubProject, { mode: 0o700 });
  renameSync(join(`${hubProject}.saved`, ".spider"), join(hubProject, ".spider"));
  const stat = lstatSync(hubProject, { bigint: true });
  f.hub.options.globalDb.prepare("UPDATE roam_folder_associations SET dev=?,ino=? WHERE path=?")
    .run(String(stat.dev), String(stat.ino), hubProject);
  f.onReply(() => {});
  const retry = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(retry).toMatchObject({ ok: false, step: "check", home: null });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]);
}, 90_000);
