import { expect, it, onTestFinished } from "vitest";
import { createReplica } from "../testutil";
import { writeLocal } from "../roam/local-state";
import { readBoxBirth } from "../roam/repo-map";

it("reads a local birth only for the recorded store", () => {
  const catalog = createReplica("global", "22222222-2222-4222-8222-222222222222");
  onTestFinished(() => catalog.close());
  const birth = { machine: "22222222-2222-4222-8222-222222222222", key: "repo:birth" as const,
    stream: "stream", instance: "instance", file: "/private/store.db", nonce: "nonce" };
  writeLocal(catalog.db, "box-birth", birth.key, birth);
  expect(readBoxBirth(catalog.db, birth.key)).toEqual(birth);
  expect(readBoxBirth(catalog.db, "repo:other")).toBeUndefined();
});
