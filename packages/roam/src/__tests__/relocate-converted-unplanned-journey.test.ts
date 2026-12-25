import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL, convertedFixture, held, sessionData } from "./relocate-converted-fixture";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { commitChange } from "@spider/ledger";
import { moveRows } from "../relocate/ledger-gate";

it("moves an old Mac agent in an unplanned folder out and back", async () => {
  const f = await convertedFixture();
  const heldBefore = held(f.nativeHub.projectFile), text = readFileSync(f.nativeHub.transcript, "utf8");
  const before = sessionData(f.nativeHub.projectFile, LOCAL);
  const out = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!out.ok || !("placement" in out.value)) throw new Error("Old agent did not move");
  const key = out.value.placement.stores[0], target = f.runtimes.get(BOX)!.options.ledger!.open(key);
  expect(sessionData(target.raw.name, LOCAL)).toEqual(before);
  commitChange(target, { project: key, sessionId: LOCAL }, { op: "add", operationId: "unplanned-destination-work",
    goal: "Work in unplanned folder", doneWhen: "Verified", next: "Check" });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: LOCAL, destinationMachine: HUB });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const source = f.hub.options.ledger!.open(key);
  expect(moveRows(source, key, LOCAL)).toEqual(moveRows(target, key, LOCAL));
  expect(source.prepare("SELECT goal FROM ledger_work WHERE session_id=? AND goal='Work in unplanned folder'").get(LOCAL)).toBeDefined();
  expect(held(f.nativeHub.projectFile)).toEqual(heldBefore);
  const returnedText = readFileSync(f.nativeHub.transcript, "utf8");
  expect(returnedText.startsWith(text)).toBe(true);
  const notes = returnedText.slice(text.length).trim().split("\n").map(line => JSON.parse(line));
  expect(notes.map(note => note.customType)).toEqual(["spider-roam-arrival", "spider-roam-arrival"]);
  expect(notes[0].parentId).toBe("reply");
  expect(notes[1].parentId).toBe(notes[0].id);
  expect(f.owners.get(LOCAL)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);
