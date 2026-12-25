import { convertedFixture } from "./relocate-converted-fixture";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb } from "@spider/db-core";
import { prepareBoxFolder, readBoxBirth } from "@spider/db-core/roam/repo-map";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { listStoreLinks, openLinkedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { readBinding, readUpgrade, recordHubUnplanned } from "@spider/db-core/roam/upgrade-state";
import type { StoreKey } from "@spider/db-core/roam/types";
import { BOX, HUB } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { listStoreKeys } from "../store-inventory";
import { createStorePort } from "../stores";

it("exposes each birth only for its own exact hub grant and receipt", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "birth-grants");
  mkdirSync(folder, { mode: 0o700 });
  const keys = prepareBoxFolder(global, folder, "chosen-root", BOX).storeKeys!;
  const storePort = createStorePort(box.options.config, global);
  onTestFinished(() => storePort.close());
  for (const key of [keys.worktree, keys.repo]) {
    expect(listStoreKeys(global)).not.toContain(key);
    expect(() => storePort.openStore(key)).toThrow();
  }
  const binding = readBinding(global)!, proof = readUpgrade(global);
  if (!("manifest" in proof)) throw new Error("Fixture has no manifest");
  const manifest = proof.manifest;
  const hubStream = "7842bb6e-bfc2-4c03-9026-cdd3ef2e6e98";
  function grant(key: StoreKey, id: string) {
    const source = readBoxBirth(global, key)!;
    const birth = { root: "chosen-root", stream: source.stream, instance: source.instance, nonce: source.nonce };
    const join = { storeKey: key, sourceMachine: HUB, stream: hubStream, instance: "a".repeat(64), through: 0,
      generation: binding.generation, manifest };
    const receipt = { id, join: { ...join, birth } };
    const db = openLinkedStore(global, readStoreLink(global, key)!, file => openDb(file, { fileMustExist: true }));
    try {
      db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,0)").run(HUB, hubStream);
      writeLocal(db, "unplanned-join", key, receipt);
    } finally { db.close(); }
    const permission = { hub: HUB, generation: binding.generation, manifest, id, birth };
    global.raw.transaction(() => {
      recordHubUnplanned(global, key, { hub: HUB, instance: source.instance, stream: source.stream, file: source.file });
      writeLocal(global, "unplanned-join", key, receipt);
      writeLocal(global, "box-birth-grant", key, permission);
    }).immediate();
    return permission;
  }
  const permission = grant(keys.worktree, "v0-permission-work");
  expect(listStoreKeys(global)).toContain(keys.worktree);
  expect(listStoreKeys(global)).not.toContain(keys.repo);
  expect(storePort.openStore(keys.worktree).db.raw.name).toBe(readBoxBirth(global, keys.worktree)!.file);
  expect(() => storePort.openStore(keys.repo)).toThrow();
  for (const altered of [
    { ...permission, birth: { ...permission.birth, root: "another-root" } },
    { ...permission, birth: { ...permission.birth, nonce: "00000000-0000-4000-8000-000000000123" } },
    { ...permission, birth: { ...permission.birth, stream: "00000000-0000-4000-8000-000000000456" } },
  ]) {
    writeLocal(global, "box-birth-grant", keys.worktree, altered);
    expect(listStoreKeys(global)).not.toContain(keys.worktree);
    expect(() => storePort.openStore(keys.worktree)).toThrow();
  }
  writeLocal(global, "box-birth-grant", keys.worktree, permission);
  const receipt = readLocal<{ id: string; join: Record<string, unknown> }>(global, "unplanned-join", keys.worktree)!;
  for (const altered of [undefined, { ...receipt, join: { ...receipt.join, birth: { ...permission.birth, root: "another-root" } } }]) {
    writeLocal(global, "unplanned-join", keys.worktree, altered);
    expect(listStoreKeys(global)).not.toContain(keys.worktree);
    expect(() => storePort.openStore(keys.worktree)).toThrow();
  }
  writeLocal(global, "unplanned-join", keys.worktree, receipt);
  const file = join(dirname(global.raw.name), "roam", "config.json"), config = readFileSync(file, "utf8");
  try {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(config), hubMachineId: "77777777-7777-4777-8777-777777777777" }));
    expect(listStoreKeys(global)).not.toContain(keys.worktree);
    expect(() => storePort.openStore(keys.worktree)).toThrow();
  } finally { writeFileSync(file, config); }
  expect(readLocal(global, "box-birth-grant", keys.repo)).toBeUndefined();
  grant(keys.repo, "v0-permission-repo");
  writeLocal(global, "box-folder-create", folder, { keys, reusedRepo: false });
  expect(listStoreKeys(global)).toEqual(expect.arrayContaining([keys.worktree, keys.repo]));
  expect(() => storePort.openStore(keys.worktree)).not.toThrow();
  expect(() => storePort.openStore(keys.repo)).not.toThrow();
  const snapshot = { globalPath: global.raw.name, machine: BOX, projects: [], repos: [], worktrees: [],
    links: listStoreLinks(global), redirects: [] };
  expect(listStoreKeys(snapshot)).not.toContain(keys.worktree);
  expect(listStoreKeys(snapshot)).not.toContain(keys.repo);
}, 90_000);
