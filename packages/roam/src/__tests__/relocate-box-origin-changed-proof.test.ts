import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it.each(["transcript", "folder"] as const)("refuses a replaced %s after the first-home reply is lost", async changed => {
  const { f, id, file, project } = await boxBorn();
  let dropped = false;
  f.onReply(kind => { if (!dropped && kind === "source") { dropped = true; throw new Error("Source reply lost"); } });
  expect(await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB })).toMatchObject({ ok: false, home: null });
  expect(dropped).toBe(true);
  if (changed === "transcript") {
    const replacement = `${file}.replacement`;
    writeFileSync(replacement, readFileSync(file), { mode: 0o600 });
    renameSync(replacement, file);
  } else {
    renameSync(project, `${project}.saved`);
    mkdirSync(project, { mode: 0o700 });
  }
  f.onReply(() => {});
  const retry = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(retry).toMatchObject({ ok: false, step: "check", home: null });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
}, 90_000);
