import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { OTHER } from "./relocate-converted-fixture";
import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";

it("names a disabled box and refuses discovery without stopping the live owner", async () => {
  const { f, id } = await boxBorn();
  const config = join(f.runtimes.get(OTHER)!.options.root, "roam", "config.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), enabled: false }));
  const result = await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result).toMatchObject({ ok: false, step: "check", home: null, refusal: {
    code: "replication-disabled", message: "Roaming is disabled on box2.invalid. Enable it there or forget the box, then retry." } });
  expect(await f.hub.homes.read(id)).toBeNull();
  expect(f.owners.get(id)?.map(owner => owner.machine)).toEqual([BOX]);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
