import { expect, it, onTestFinished } from "vitest";
import { createReplica } from "../testutil";
import { writeLocal } from "../roam/local-state";
import { readBoxLanding } from "../roam/repo-map";

it("reads only an exact landing reservation and accepts an uncreated state directory", () => {
  const catalog = createReplica("global", "11111111-1111-4111-8111-111111111111");
  onTestFinished(() => catalog.close());
  const key = "worktree:fixture:workspace" as const;
  const value = { machine: "22222222-2222-4222-8222-222222222222", session: "root", nonce: "33333333-3333-4333-8333-333333333333",
    stores: [key, "repo:fixture"], folder: { path: "/landing", dev: "1", ino: "2" }, state: null,
    files: { worktree: "/landing/.spider/project.db", repo: null } };
  expect(readBoxLanding(catalog.db, key)).toBeUndefined();
  writeLocal(catalog.db, "box-landing", key, value);
  expect(readBoxLanding(catalog.db, key)).toEqual(value);
  for (const bad of [
    { ...value, extra: true },
    { ...value, stores: [key, "repo:other"] },
    { ...value, files: { ...value.files, worktree: "/elsewhere/project.db" } },
    { ...value, state: { path: "/elsewhere", dev: "1", ino: "3" } },
  ]) {
    writeLocal(catalog.db, "box-landing", key, bad);
    expect(() => readBoxLanding(catalog.db, key)).toThrow();
  }
});
