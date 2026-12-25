import { expect, it, vi } from "vitest";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";
import * as placement from "../relocate/context-placement";
import { isUnprovedSeed, readRelease, readUpgrade } from "@spider/db-core/roam/upgrade-state";

it("retries after the first home is written but before the box is stopped", async () => {
  const { f, id, work, before } = await boxBorn();
  const initialize = f.hub.homes.initialize.bind(f.hub.homes);
  vi.spyOn(f.hub.homes, "initialize").mockImplementationOnce(async (...args) => {
    await initialize(...args);
    throw new Error("First home reply lost");
  });
  const interrupted = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(interrupted).toMatchObject({ ok: false, step: "check" });
  expect(await f.hub.homes.read(id)).toMatchObject({ machineId: BOX, epoch: 1, state: "running", moveId: null });
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  const upgrade = () => work.prepare("SELECT * FROM roam_ledger_upgrade WHERE k LIKE ? ORDER BY k").all(`%${id}%`);
  const beforeRetryUpgrade = { rows: upgrade(), proof: readUpgrade(work), unproved: isUnprovedSeed(work, WORK_KEY, id) };
  let atCapture: unknown, captureUpgrade: unknown;
  const withPlacement = placement.withLocalMovePlacement;
  vi.spyOn(placement, "withLocalMovePlacement").mockImplementation((async (...args: Parameters<typeof withPlacement>) => {
    try { return await withPlacement(...args); } catch (error) { console.error("fixture placement diagnostic", error); throw error; }
  }) as typeof withPlacement);
  f.onCall(kind => { if (kind === "capture") { atCapture = work.prepare("SELECT * FROM roam_sessions WHERE session_id=?").get(id); captureUpgrade = { rows: upgrade(), proof: readUpgrade(work), unproved: isUnprovedSeed(work, WORK_KEY, id), hubRelease: readRelease(f.hub.options.globalDb, WORK_KEY, id), boxRelease: readRelease(f.runtimes.get(BOX)!.options.globalDb, WORK_KEY, id) }; } });
  const retry = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  const diagnostics = { retry, atCapture, beforeRetryUpgrade, captureUpgrade, sourceHome: await f.runtimes.get(BOX)!.homes.read(id),
    membership: work.prepare("SELECT * FROM roam_sessions WHERE session_id=?").get(id),
    sourceJournal: !retry.ok && retry.moveId ? f.runtimes.get(BOX)!.options.journal.read(retry.moveId) : [] };
  expect(retry, JSON.stringify(diagnostics)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
