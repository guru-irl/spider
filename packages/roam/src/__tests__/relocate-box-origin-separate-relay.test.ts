import { join } from "node:path";
import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB, WORK_KEY, sessionData } from "./relocate-box-origin-linked-fixture";

it("relays a separately named box origin and returns to the verified hub folder", async () => {
  const { f, id, work, before } = await boxBorn({ liveHub: true, separate: true });
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const checked = await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: OTHER });
  expect(checked, JSON.stringify(checked)).toMatchObject({ ok: true });
  const onward = await f.hub.services.relocate({ sessionId: id, destinationMachine: OTHER });
  expect(onward, JSON.stringify(onward)).toMatchObject({ ok: true, value: { home: { machineId: OTHER, state: "running" },
    placement: { cwd: checked.ok ? checked.value.folder : null } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([OTHER]);
  expect(f.launches.filter(launch => launch.id === id && launch.machine === HUB)).toEqual([]);
  const back = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  const hubProject = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" }, placement: { cwd: hubProject } } });
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([HUB]);
  for (const machine of [BOX, OTHER]) expect((await f.hub.sync.sync(machine)).filter(row => row.code !== 0)).toEqual([]);
  expect(sessionData(f.hub.options.ledger!.open(WORK_KEY).raw.name, id)).toEqual(before);
  expect(sessionData(work.raw.name, id)).toEqual(before);
}, 90_000);
