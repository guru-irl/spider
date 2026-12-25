import { expect, it, onTestFinished } from "vitest";
import { createReplica } from "../testutil";
import { writeLocal } from "../roam/local-state";
import { readBoxBirth } from "../roam/repo-map";
import { assertUnusedLocalKey, putPlan } from "../roam/upgrade-state";
import type { Sha } from "../roam/upgrade-contracts";

it("rejects a birth record without a verified matching store", () => {
  const catalog = createReplica("global", "22222222-2222-4222-8222-222222222222");
  onTestFinished(() => catalog.close());
  const birth = { machine: "22222222-2222-4222-8222-222222222222", key: "repo:birth" as const,
    stream: "stream", instance: "instance", file: "/private/store.db", nonce: "nonce" };
  writeLocal(catalog.db, "box-birth", birth.key, birth);
  expect(readBoxBirth(catalog.db, "repo:other")).toBeUndefined();
  expect(() => readBoxBirth(catalog.db, birth.key)).toThrow();
});

it("does not treat a store pinned for another machine as an unused local key", () => {
  const machine = "11111111-1111-4111-8111-111111111111";
  const catalog = createReplica("global", machine);
  onTestFinished(() => catalog.close());
  const key = "repo:pinned" as const;
  catalog.db.raw.transaction(() => putPlan(catalog.db, { digest: "a".repeat(64) as Sha, hub: machine, holders: [{
    machine: "22222222-2222-4222-8222-222222222222", key, instance: "b".repeat(64), stream: "33333333-3333-4333-8333-333333333333",
  }] })).immediate();
  expect(() => assertUnusedLocalKey(catalog.db, key)).toThrow();
});
