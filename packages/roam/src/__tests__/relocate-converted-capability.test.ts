import { expect, it } from "vitest";
import { HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { convertedFixture, OTHER, PARENT } from "./relocate-converted-fixture";
import { localEntries } from "@spider/db-core/roam/local-state";

it("refuses an older destination before joining or preparing the session", async () => {
  const f = await convertedFixture();
  const source = f.hub.options.ledger!.open(WORK_KEY), global = f.hub.options.globalDb;
  const head = () => source.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get();
  const pairs = () => localEntries(global, "unplanned-pair");
  const before = { head: head(), pairs: pairs(), home: await f.hub.homes.read(PARENT) };
  f.onReply((kind, value) => {
    if (kind !== "hello" || !value || typeof value !== "object" || !("value" in value)) return;
    const reply = (value as { value: Record<string, unknown> }).value;
    delete reply.sessionFilterV1;
  });
  const result = await f.hub.services.relocate({ sessionId: PARENT, destinationMachine: OTHER });
  expect(result).toMatchObject({ ok: false, step: "check", refusal: { message: "box2.invalid has to be updated first" } });
  expect(head()).toEqual(before.head); expect(pairs()).toEqual(before.pairs);
  expect(await f.hub.homes.read(PARENT)).toEqual(before.home);
  expect(f.joinCalls).toEqual([]); expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
  expect(f.owners.get(PARENT)?.map(owner => owner.machine)).toEqual([HUB]);
}, 90_000);
