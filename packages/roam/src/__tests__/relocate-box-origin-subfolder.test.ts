import { join } from "node:path";
import { expect, it } from "vitest";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("moves a box-born session started in a linked project's subfolder", async () => {
  const { f, id, work, before } = await boxBorn({ subfolder: true });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" },
    placement: { cwd: join(f.f.sources.find(source => source.machine === HUB)!.projects[0].project, "packages") } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (let round = 0; round < 2; round++) expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
