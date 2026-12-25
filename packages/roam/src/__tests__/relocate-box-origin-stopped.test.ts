import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDbReadOnly } from "@spider/db-core";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";
import * as local from "../relocate/local";

function rows(file: string): unknown {
  const db = openDbReadOnly(file);
  if (!db) throw new Error("Missing fixture database");
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[];
    return tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all().map(row => JSON.stringify(row)).sort()]);
  } finally { db.close(); }
}

it("tells a stopped box-born session to start there without changing its state", async () => {
  const { f, id, box, work } = await boxBorn({ stopped: true, liveHub: true });
  const io = local.createLocalIO;
  vi.spyOn(local, "createLocalIO").mockImplementation((...args) => ({ ...io(...args), async writerBlockers() { return []; } }));
  const files = [f.hub.options.globalDb.raw.name, box.options.globalDb.raw.name, work.raw.name,
    f.f.sources[0].projects[0].path, join(f.hub.options.root, "roam", "journal.db"), join(box.options.root, "roam", "journal.db")];
  const before = files.map(rows);
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null,
    refusal: { message: "This session is stopped on box1.invalid.", nextStep: "Start it on box1.invalid first, then retry the move." } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)).toEqual([]); expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(files.map(rows)).toEqual(before);
}, 90_000);
