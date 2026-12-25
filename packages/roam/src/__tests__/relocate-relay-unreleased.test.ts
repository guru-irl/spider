import { join } from "node:path";
import { expect, it } from "vitest";
import { readPlan, readRelease } from "@spider/db-core/roam/upgrade-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, convertedFixture, sessionData } from "./relocate-converted-fixture";

it("relays an unreleased agent between original holders without starting it on the hub", async () => {
  const f = await convertedFixture({ liveHub: true, threeHolders: true });
  f.addOldWork();
  expect(readPlan(f.hub.options.globalDb).holders.filter(pin => pin.key === WORK_KEY).map(pin => pin.machine).sort())
    .toEqual([HUB, BOX, OTHER].sort());
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
  const first = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
  const expected = sessionData(f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY).raw.name, OLD);
  const before = f.launches.length;
  f.onStop(id => { if (id === OLD) expect((f.owners.get(id) ?? []).length).toBeLessThanOrEqual(1); });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" } } });
  expect(f.launches.slice(before).filter(item => item.id === OLD).map(item => item.machine)).toEqual([OTHER]);
  expect(f.owners.get(OLD)?.map(owner => owner.machine)).toEqual([OTHER]);
  expect(sessionData(f.runtimes.get(OTHER)!.options.ledger!.open(WORK_KEY).raw.name, OLD)).toEqual(expected);
  expect(readRelease(f.hub.options.globalDb, WORK_KEY, OLD)).toBeUndefined();
}, 90_000);
