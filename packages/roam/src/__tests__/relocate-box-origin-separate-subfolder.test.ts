import { join } from "node:path";
import { expect, it } from "vitest";
import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";

it("retains the subfolder when landing a separately named box folder", async () => {
  const { f, id } = await boxBorn({ separate: true, subfolder: true });
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  const hubProject = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" },
    placement: { cwd: join(hubProject, "packages") } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);
