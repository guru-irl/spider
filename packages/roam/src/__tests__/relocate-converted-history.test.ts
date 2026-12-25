// The converted fixture is shared; each case converts independent physical stores.
import { PARENT, OLD, body, convertedFixture, held, sessionData } from "./relocate-converted-fixture";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { commitChange } from "@spider/ledger";
import { seedSession } from "@spider/db-core/roam/seed";
import { readRelease } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";

it("refuses a failed catch-up for a lagging receiver before stopping the source", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  let seeded;
  do { seeded = seedSession(source, OLD, 1, WORK_KEY, 65_536, f.hub.options.globalDb); } while (!seeded.complete && !seeded.retryable);
  expect(seeded.complete).toBe(true);
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
  const through = source.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const cursor = target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, stream) as number;
  expect(cursor).toBeLessThan(through);
  let blockedImport = false;
  f.onCall((kind, operation) => {
    if (kind === "data" && operation?.kind === "import" && operation.args.storeKey === WORK_KEY) {
      blockedImport = true;
      throw new Error("Fixture refused worktree import");
    }
  });
  const before = await f.hub.homes.read(PARENT);
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: false, step: "check", refusal: { code: "home-unavailable" } });
  expect(blockedImport).toBe(true);
  expect(await f.hub.homes.read(PARENT)).toEqual(before);
  expect(target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, stream)).toBe(cursor);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 60_000);

// The real hello advertises sparse startup rows. The last source write at Stop
// leaves the receiver's full-sync cursor behind unless the move catches it up.
it("a converted agent moves to a lagging planned holder and straight back", async () => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const expected = sessionData(source.raw.name, PARENT), sourceHeld = held(source.raw.name), targetHeld = held(target.raw.name);
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  if (!result.ok || !("placement" in result.value)) throw new Error("The running agent was not relocated");
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(readFileSync(result.value.placement.file, "utf8")).toContain(body);
  expect(sessionData(target.raw.name, PARENT)).toEqual(expected);
  // The fake transport shares process.env across machines; real peers do not.
  process.env.HOME = join(f.f.root, HUB);
  const returned = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(source.raw.name, PARENT)).toEqual(expected);
  expect(held(source.raw.name)).toEqual(sourceHeld); expect(held(target.raw.name)).toEqual(targetHeld);
  expect(f.calls.every(machine => machine === BOX)).toBe(true);
}, 90_000);

it("B: moves an unseeded old session to a planned box and returns its new work", async () => {
  const f = await convertedFixture();
  f.addOldWork();
  const source = f.hub.options.ledger!.open(WORK_KEY), target = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const original = sessionData(source.raw.name, OLD);
  const heldSource = held(source.raw.name), heldTarget = held(target.raw.name);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
  expect(sessionData(target.raw.name, OLD).session).toEqual([]);
  let syncedWhileRunning = false;
  f.onCall(() => { if (!f.stops.length && f.owners.get(OLD)?.[0]?.machine === HUB) syncedWhileRunning = true; });
  const outward = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(outward, JSON.stringify(outward)).toMatchObject({ ok: true, value: { disposition: "relocated", home: { machineId: BOX, state: "running" } } });
  if (!outward.ok || !("placement" in outward.value)) throw new Error("Agent did not move to box");
  expect(syncedWhileRunning).toBe(true);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(readFileSync(outward.value.placement.file, "utf8")).toContain(body);
  expect(sessionData(target.raw.name, OLD)).toEqual(original);
  commitChange(target, { project: WORK_KEY, sessionId: OLD }, { op: "add", operationId: "work-on-box",
    goal: "work on box", doneWhen: "Verified", next: "Check" });
  const withBoxWork = sessionData(target.raw.name, OLD);
  expect(withBoxWork.ledger.ledger_work).toHaveLength(original.ledger.ledger_work.length + 1);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const returned = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: HUB });
  expect(returned, JSON.stringify(returned)).toMatchObject({ ok: true, value: { disposition: "relocated", home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([HUB]);
  expect(sessionData(source.raw.name, OLD)).toEqual(withBoxWork);
  expect(held(source.raw.name)).toEqual(heldSource); expect(held(target.raw.name)).toEqual(heldTarget);
}, 90_000);
