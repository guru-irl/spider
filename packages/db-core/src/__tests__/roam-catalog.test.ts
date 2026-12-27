import { createHash } from "node:crypto";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import * as core from "../index";
import { fenceReplicaForMapping } from "../roam/apply";
import { identity, registerLinkedFolder, repoKey, storeFixture, worktreeKey } from "./fixtures/store-links";
import { openDbAt, openDbReadOnlyAt } from "../registry";
import { openLinkedStore, StoreProofError } from "../roam/store-links";
import { mapRepository } from "../roam/repo-map";
import { catalogReplica, parseLocationStores, recordLocation, resolveSessionReplica } from "../roam/catalog";
import type { StoreKey } from "../roam/types";

const local = "11111111-1111-4111-8111-111111111111";
const remote = "22222222-2222-4222-8222-222222222222";
const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });

const mixedStores = ["global", "repo:fixture-repo", "worktree:fixture-repo:fixture-workspace"] as const;

it("publishes one proved locator per key, including on an existing v14 catalog", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const db = global.db;
  // Existing v14 catalogs have neither of these tables.
  db.exec("DROP TABLE IF EXISTS roam_folder_associations; DROP TABLE IF EXISTS roam_store_links");
  const native = storeFixture(db, worktreeKey, join(global.root, "native", ".spider", "project.db"));
  const replica = storeFixture(db, worktreeKey);
  expect(core.readStoreLink(db, worktreeKey)).toBeUndefined();
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='roam_store_links'").get()).toBeUndefined();
  core.linkVerifiedStore(db, native);
  core.linkVerifiedStore(db, native);
  expect(core.readStoreLink(db, worktreeKey)).toEqual(native);
  expect(() => core.linkVerifiedStore(db, replica)).toThrow(/store link conflict/i);
  expect(core.verifyStoreLink(db, worktreeKey)).toEqual(native);
  expect(db.pragma("user_version")).toBe(15);
  expect(db.prepare("SELECT * FROM roam_changes").all()).toEqual([]);
});

function setPlatform(platform: NodeJS.Platform) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  onTestFinished(() => { Object.defineProperty(process, "platform", descriptor); });
  Object.defineProperty(process, "platform", { value: platform });
}

it("opens session history read-only after macOS renumbers the linked file's device", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, worktreeKey, join(global.root, "checkout", ".spider", "project.db"));
  core.linkVerifiedStore(global.db, link);
  recordLocation(global.db, { sessionId: "linked", stores: [worktreeKey], home: null });
  const oldDevice = String(BigInt(link.dev) + 1n);
  global.db.prepare("UPDATE roam_store_links SET dev=? WHERE store_key=?").run(oldDevice, worktreeKey);
  setPlatform("darwin");

  const replica = resolveSessionReplica(global.db, "linked");
  try {
    expect(replica?.db.raw.readonly).toBe(true);
    expect(replica?.db.prepare("SELECT id FROM sessions WHERE id=?").pluck().get("linked")).toBe("linked");
    core.linkVerifiedStore(global.db, link);
    expect(core.readStoreLink(global.db, worktreeKey)?.dev).toBe(oldDevice);
  } finally { replica?.db.close(); }
});

it.each([["darwin", true], ["linux", false]] as const)("refuses an unproved link on %s", (platform, changeInode) => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, worktreeKey);
  core.linkVerifiedStore(global.db, link);
  const current = BigInt(link.dev), major = current & 0xfffff000000fff00n;
  const linuxOld = (major | 1n) === current ? major | 2n : major | 1n;
  global.db.prepare("UPDATE roam_store_links SET dev=?,ino=? WHERE store_key=?")
    .run(String(platform === "linux" ? linuxOld : current + 1n), changeInode ? String(BigInt(link.ino) + 1n) : link.ino, worktreeKey);
  setPlatform(platform);
  if (platform === "linux") {
    expect(() => core.verifyStoreLink(global.db, worktreeKey)).not.toThrow();
    const store = core.openDb(link.file, { fileMustExist: true });
    try { store.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run('["store"]'); }
    finally { store.close(); }
  }
  expect(() => core.verifyStoreLink(global.db, worktreeKey)).toThrow(StoreProofError);
});

it("does not replace a native repo link when only its macOS device number changed", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, repoKey, join(global.root, "checkout", ".spider", "repo.db"));
  core.linkVerifiedStore(global.db, link);
  const oldDevice = String(BigInt(link.dev) + 1n);
  global.db.prepare("UPDATE roam_store_links SET dev=? WHERE store_key=?").run(oldDevice, repoKey);
  setPlatform("darwin");
  await mapRepository(global.db, { repoKey: repoKey.slice(5), dbFile: link.file, role: "hub" });
  expect(core.readStoreLink(global.db, repoKey)).toEqual({ ...link, dev: oldDevice });
});

it("refuses a macOS device change at a noncanonical linked path", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const checkout = join(global.root, "checkout"), alias = join(global.root, "alias");
  const link = storeFixture(global.db, worktreeKey, join(checkout, ".spider", "project.db"));
  core.linkVerifiedStore(global.db, link);
  symlinkSync(checkout, alias, "dir");
  global.db.prepare("UPDATE roam_store_links SET file=?,dev=? WHERE store_key=?")
    .run(join(alias, ".spider", "project.db"), String(BigInt(link.dev) + 1n), worktreeKey);
  setPlatform("darwin");
  expect(() => core.verifyStoreLink(global.db, worktreeKey)).toThrow(StoreProofError);
});

it("keeps an unchanged folder's Git association after a macOS device change", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const path = join(global.root, "checkout"), gitCommonDir = join(path, ".git");
  mkdirSync(gitCommonDir, { recursive: true });
  const { association } = registerLinkedFolder(global.db, path, {
    project: join(path, ".spider", "project.db"), repo: join(gitCommonDir, "spider", "repo.db"), gitCommonDir,
  });
  const oldDevice = String(BigInt(association.dev) + 1n);
  global.db.prepare("UPDATE roam_folder_associations SET dev=? WHERE path=?").run(oldDevice, path);
  setPlatform("darwin");
  const saved = core.readFolderAssociation(global.db, path)!;
  core.associateFolder(global.db, { ...saved, gitCommonDir: undefined });
  expect(core.readFolderAssociation(global.db, path)).toEqual({ ...association, dev: oldDevice });
  core.associateFolder(global.db, { ...association, gitCommonDir: undefined });
  expect(core.readFolderAssociation(global.db, path)).toEqual(association);
});

it.each(["stream_id", "machine_id", "store_key"] as const)("refuses a linked DB whose %s changes in place", column => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, repoKey);
  core.linkVerifiedStore(global.db, link);
  const reopened = openDbAt(link.file, "repo");
  try { reopened.prepare(`UPDATE roam_meta SET ${column}=? WHERE id=1`).run(column === "store_key" ? "repo:wrong" : remote); }
  finally { reopened.close(); }
  expect(identity(link.file)).toEqual({ dev: link.dev, ino: link.ino });
  expect(() => core.verifyStoreLink(global.db, repoKey)).toThrow(/store link/i);
});

it("does not verify or publish a replica fenced by a mapping", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, repoKey);
  core.linkVerifiedStore(global.db, link);
  const replica = openDbAt(link.file, "repo");
  try { fenceReplicaForMapping(replica, repoKey); } finally { replica.close(); }
  expect(() => core.verifyStoreLink(global.db, repoKey)).toThrowError(expect.objectContaining({ code: "ROAM_MAPPING_FENCED" }));
  expect(() => core.linkVerifiedStore(global.db, link)).toThrowError(expect.objectContaining({ code: "ROAM_MAPPING_FENCED" }));
});

it("rejects a linked pathname replaced during its open and closes the opened handle", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, repoKey), other = join(global.root, "other-file");
  writeFileSync(other, "fixture", { mode: 0o600 });
  const opened: NonNullable<ReturnType<typeof openDbReadOnlyAt>>[] = [];
  try {
    expect(() => openLinkedStore(global.db, link, file => {
      const db = openDbReadOnlyAt(file)!;
      opened.push(db);
      renameSync(other, file);
      return db;
    })).toThrow(StoreProofError);
    expect(opened[0]?.raw.open).toBe(false);
  } finally { for (const db of opened) if (db.raw.open) db.close(); }
});

it("refuses an unsafe SQLite sidecar before opening a linked file", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, repoKey);
  core.linkVerifiedStore(global.db, link);
  const target = join(global.root, "foreign-sidecar");
  writeFileSync(target, "fixture");
  symlinkSync(target, `${link.file}-journal`);
  expect(() => core.verifyStoreLink(global.db, repoKey)).toThrow(/store link.*sidecar/i);
});

it("does not silently recreate one missing local catalog table", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const link = storeFixture(global.db, repoKey);
  core.linkVerifiedStore(global.db, link);
  global.db.exec("DROP TABLE roam_folder_associations");
  expect(() => core.linkVerifiedStore(global.db, link)).toThrow(/incomplete roaming store link catalog/i);
  expect(global.db.prepare("SELECT name FROM sqlite_master WHERE name='roam_folder_associations'").get()).toBeUndefined();
});

it("validates mixed location stores with opaque repository and workspace IDs", () => {
  expect(parseLocationStores(mixedStores)).toEqual(mixedStores);
});

it.each([
  ["null", null], ["object", {}], ["string", "[]"], ["empty", []], ["non-string", [1]],
  ["unknown kind", ["unknown:fixture"]], ["missing repository", ["repo:"]],
  ["missing worktree repository", ["worktree::fixture"]], ["missing workspace", ["worktree:fixture:"]],
  ["missing workspace separator", ["worktree:fixture"]], ["duplicate", ["global", "global"]],
])("refuses a %s location store list", (_kind, value) => {
  expect(() => parseLocationStores(value)).toThrow();
});

it.each([
  ["unknown:fixture"], ["repo:"], ["worktree::fixture"], ["worktree:fixture:"], ["global", "global"],
])("refuses invalid stores before writing the location: %j", (...stores) => {
  const global = createReplica("global", local); fixtures.push(global);
  expect(() => recordLocation(global.db, { sessionId: "s-1", stores: stores as StoreKey[], home: null })).toThrow();
  expect(global.db.prepare("SELECT count(*) AS n FROM roam_locations").get()).toEqual({ n: 0 });
});

it("retains an empty catalog deletion marker without treating it as participant stores", () => {
  const global = createReplica("global", local); fixtures.push(global);
  recordLocation(global.db, { sessionId: "s-1", stores: [], home: null });
  expect(global.db.prepare("SELECT stores_json FROM roam_locations").get()).toEqual({ stores_json: "[]" });
  expect(resolveSessionReplica(global.db, "s-1")).toBeNull();
  expect(() => parseLocationStores([])).toThrow();
});

it("hub reads box-created session without a checkout", () => {
  const global = createReplica("global", local);
  fixtures.push(global);
  const key = "worktree:fixture-repo:fixture-workspace" as const;
  const directory = join(global.root, "roam", "stores");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${createHash("sha256").update(key).digest("hex")}.db`);
  const source = openDbAt(path, "worktree", { allowRoamStoreCreation: true });
  try {
    source.prepare("UPDATE roam_meta SET store_key = ? WHERE id = 1").run(key);
    source.prepare("INSERT INTO sessions(id, started_at, origin_machine) VALUES (?, ?, ?)").run("remote-session", 1, remote);
    source.prepare("INSERT INTO runs(session_id, id, task, agent, status) VALUES (?, 'remote', ?, 'worker', 'done')").run("remote-session", "remote task");
    global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES (?, ?, 2, NULL, 3)").run("remote-session", remote);
    catalogReplica(global.db, key, source);
    const before = global.db.prepare("SELECT total_changes() AS n").get();
    const resolved = resolveSessionReplica(global.db, "remote-session");
    expect(resolved?.storeKey).toBe(key);
    expect(resolved?.home).toEqual({ sessionId: "remote-session", machineId: remote, epoch: 2, moveId: null, updatedAt: 3 });
    expect(resolved?.db.raw.readonly).toBe(true);
    expect(resolved?.db.prepare("SELECT task FROM runs WHERE session_id = ?").all("remote-session")).toEqual([{ task: "remote task" }]);
    expect(global.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
    resolved?.db.close();
    global.db.prepare("UPDATE session_homes SET machine_id = ?, epoch = 3, updated_at = 4 WHERE session_id = 'remote-session'").run(local);
    catalogReplica(global.db, key, source);
    const cached = global.db.prepare("SELECT home_json FROM roam_locations WHERE session_id = 'remote-session'").get() as { home_json: string };
    expect(JSON.parse(cached.home_json)).toEqual({ sessionId: "remote-session", machineId: local, epoch: 3, moveId: null, updatedAt: 4 });
    const after = global.db.prepare("SELECT total_changes() AS n").get();
    catalogReplica(global.db, key, source);
    expect(global.db.prepare("SELECT total_changes() AS n").get()).toEqual(after);
  } finally { source.close(); }
});

it("cataloguing skips and reports a malformed location without losing other sessions", async () => {
  const { readLocal } = await import("../roam/local-state");
  const global = createReplica("global", local), replica = createReplica("worktree", local); fixtures.push(global, replica);
  const key = replica.storeKey;
  for (const id of ["bad-session", "valid-session"]) replica.db.prepare("INSERT INTO sessions(id, started_at, origin_machine) VALUES (?, 1, ?)").run(id, local);
  global.db.prepare("INSERT INTO roam_locations(session_id, stores_json, home_json) VALUES (?, ?, NULL)").run("bad-session", '["unknown:fixture"]');
  expect(() => catalogReplica(global.db, key, replica.db)).not.toThrow();
  expect(global.db.prepare("SELECT stores_json FROM roam_locations WHERE session_id='valid-session'").get()).toEqual({ stores_json: JSON.stringify([key]) });
  expect(global.db.prepare("SELECT stores_json FROM roam_locations WHERE session_id='bad-session'").get()).toEqual({ stores_json: '["unknown:fixture"]' });
  expect(readLocal(global.db, "catalog-diagnostic", "bad-session")).toEqual({ reason: "location-stores-invalid" });
  recordLocation(global.db, { sessionId: "bad-session", stores: [key], home: null });
  catalogReplica(global.db, key, replica.db);
  expect(readLocal(global.db, "catalog-diagnostic", "bad-session")).toBeUndefined();
});
