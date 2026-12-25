import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";

it("moves a box-born session between group-writable session folders, one with a file without a header", async () => {
  const { f, id, file } = await boxBorn({});
  const agent = join(f.f.root, OTHER, "agent"), directory = join(agent, "sessions", "other-project");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "2026-01-01_x.jsonl"), "");
  // Pi creates its session folders with the user's umask, which is 0002 on many Linux systems.
  for (const folder of [directory, dirname(file), dirname(dirname(file))]) chmodSync(folder, 0o775);
  // The group could move a transcript out of sight unless the agent folder keeps it out.
  chmodSync(agent, 0o755);
  expect(await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB })).toMatchObject({ ok: false, step: "check", home: null });
  expect(f.stops).toEqual([]);
  chmodSync(agent, 0o700);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
}, 90_000);

it.each([["a blank first line", (header: object) => "\n" + JSON.stringify(header)], ["no folder", (header: object) => JSON.stringify({ ...header, cwd: undefined })]] as const)(
  "refuses a renamed hub copy of the transcript with %s", async (_name, write) => {
  const { f, id, project } = await boxBorn({});
  const directory = join(f.f.root, "sessions", "renamed");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "copy.jsonl"), write({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: project }) + "\n");
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null });
  expect(f.stops).toEqual([]);
}, 90_000);

it("checks and moves a session whose Pi restarted after a lost first attempt", async () => {
  const { f, id } = await boxBorn({});
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  let dropped = false;
  f.onReply(kind => { if (!dropped && kind === "source") { dropped = true; throw new Error("lost"); } });
  await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB }); f.onReply(() => {});
  const db = f.hub.options.globalDb, saved = readLocal<{ candidate: object }>(db, "relocate-box-origin", id)!;
  // A Pi restart changes only the saved attempt's process.
  db.raw.transaction(() => writeLocal(db, "relocate-box-origin", id,
    { ...saved, candidate: { ...saved.candidate, owner: { pid: 4242, startIdentity: "former" } } })).immediate();
  expect(await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: HUB })).toMatchObject({ ok: true });
  // The landing remembers which folder it reserved, not just its path.
  const reserved = readLocal<{ candidate: object; parked: { nativeOrigin: { folder: object } } }>(db, "relocate-box-origin", id)!, { parked } = reserved;
  const save = (value: unknown) => db.raw.transaction(() => writeLocal(db, "relocate-box-origin", id, value)).immediate();
  save({ ...reserved, parked: { ...parked, nativeOrigin: { ...parked.nativeOrigin, folder: { ...parked.nativeOrigin.folder, ino: "1" } } } });
  expect(await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: HUB })).toMatchObject({ ok: false });
  save(reserved);
  expect(await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB })).toMatchObject({ ok: true });
}, 90_000);
