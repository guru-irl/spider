import { expect, it } from "vitest";
import { join } from "node:path";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { PARENT, convertedFixture } from "./relocate-converted-fixture";

it("moves a session home while its box still has an interrupted hub batch", async () => {
  const f = await convertedFixture({ liveHub: true });
  const out = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: BOX });
  expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
  const box = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  const stream = f.hub.options.ledger!.open(WORK_KEY).prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  writeLocal(box, "bulk-apply", JSON.stringify([HUB, stream]),
    { batchId: "b", after: 1, through: 9, sha256: "a".repeat(64), rawSha256: "b".repeat(64), appliedThrough: 4 });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const back = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: HUB });
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);
