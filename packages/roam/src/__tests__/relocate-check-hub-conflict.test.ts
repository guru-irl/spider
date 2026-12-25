import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { HUB, BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, convertedFixture } from "./relocate-converted-fixture";
import { readManagedPlacementValue, writeLocalRecord } from "../relocate/local-records";
import { parsePlacementV1 } from "../relocate/journal";

it("reports a changed hub placement before attempting a return", async () => {
  const f = await convertedFixture({ liveHub: true });
  const first = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
  const parked = parsePlacementV1(readManagedPlacementValue(f.hub.options.globalDb, OLD));
  if (!parked.nativeOrigin) throw new Error("Expected a native return proof");
  const file = join(dirname(parked.file), "different.jsonl");
  writeLocalRecord(f.hub.options.globalDb, "relocate-managed", OLD,
    { ...parked, file, nativeOrigin: { ...parked.nativeOrigin, file } });
  const home = await f.hub.homes.read(OLD), stops = [...f.stops], launches = [...f.launches];
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocateCheck!({ sessionId: OLD, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
  expect(await f.hub.homes.read(OLD)).toEqual(home);
  expect(f.stops).toEqual(stops); expect(f.launches).toEqual(launches);
}, 90_000);
