import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { handleRelocateAgent } from "../relocate/remote";
import * as origin from "../relocate/box-origin";

it("does not adopt a box source with an unresolved global cutover", async () => {
  const { f, id, box } = await boxBorn();
  process.env.HOME = join(f.f.root, BOX); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const request = { version: 1, kind: "origin-find", hubMachineId: HUB, sessionId: id };
  const inspect = vi.spyOn(origin, "inspectBoxOrigin").mockResolvedValue(null);
  const baseline = await handleRelocateAgent(request, box.options);
  expect(baseline, JSON.stringify(baseline)).toMatchObject({ ok: true, value: { candidate: null } });
  box.options.cutover = { ...box.options.cutover, globalBlockers: ["fixture-unknown-origin"], sessionBlockers: {} } as typeof box.options.cutover;
  const result = await handleRelocateAgent(request, box.options);
  expect(result).toMatchObject({ ok: false, refusal: { code: "legacy-record-unconverted" } });
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
