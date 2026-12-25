import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";

it("moves a box-born session while another box has an unrelated file without a header", async () => {
  const { f, id } = await boxBorn({});
  const directory = join(f.f.root, OTHER, "agent", "sessions", "other-project");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "2026-01-01_x.jsonl"), "");
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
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
  expect(await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB })).toMatchObject({ ok: true });
}, 90_000);
