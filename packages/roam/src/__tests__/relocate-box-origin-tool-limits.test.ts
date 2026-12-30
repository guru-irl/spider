import { expect, it, vi } from "vitest";
import { localEntries } from "@spider/db-core/roam/local-state";
import * as launch from "../relocate/launch-environment";
import { MoveRefusal } from "../relocate/logical-path";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("a first move refused for tool limits saves nothing on the box", async () => {
  const { f, id, box, file } = await boxBorn();
  const limits = vi.spyOn(launch, "assertMovableToolLimits").mockImplementation(async (root, session, source) => {
    if (root === box.options.root && session === id && source === file) throw new MoveRefusal("unsupported-workspace", "This session has tool limits.");
  });
  const saved = () => ["relocate-managed", "relocate-box-origin"].flatMap(kind =>
    localEntries(box.options.globalDb, kind).filter(row => row.key === id));
  const refused = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(refused).toMatchObject({ ok: false, step: "check", home: null, refusal: { message: "This session has tool limits." } });
  expect(saved()).toEqual([]);
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.stops).toEqual([]); expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);

  limits.mockResolvedValue(undefined);
  const moved = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: HUB, state: "running" } } });
}, 90_000);
