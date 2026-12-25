import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openForWrite, openProjectReadOnly, openRepoReadOnly, paths, resolveProject, resolveProjectReadOnlyIn, setGlobalDbPathForTests } from "@spider/db-core";
import { prepareBoxFolder, readBoxBirth } from "@spider/db-core/roam/repo-map";
import { listStoreKeys } from "../store-inventory";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { statSync } from "node:fs";
import { convertedFixture } from "./relocate-converted-fixture";
import { BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";

const interruption = vi.hoisted(() => ({ remaining: 0, afterFence: undefined as (() => void) | undefined }));
vi.mock("@spider/db-core/roam/store-links", async load => {
  const links = await load<typeof import("@spider/db-core/roam/store-links")>();
  return { ...links, withStoreLinkFence<T>(catalog: Parameters<typeof links.withStoreLinkFence>[0], run: () => T): T {
    const result = links.withStoreLinkFence(catalog, run);
    const next = interruption.afterFence;
    if (next) { interruption.afterFence = undefined; next(); }
    return result;
  } };
});
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, linkSync(...args: Parameters<typeof fs.linkSync>) {
    if (interruption.remaining > 0 && --interruption.remaining === 0) throw new Error("interrupted");
    return fs.linkSync(...args);
  } };
});

it("returns the same pair when another prepare completes the reservation first", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "competing"); mkdirSync(folder, { mode: 0o700 });
  let other: ReturnType<typeof prepareBoxFolder> | undefined;
  interruption.afterFence = () => { other = prepareBoxFolder(global, folder, "second-root", BOX); };
  const first = prepareBoxFolder(global, folder, "first-root", BOX);
  expect(other?.storage).toBe("private");
  expect(first.storeKeys).toEqual(other?.storeKeys);
  expect(first.dbPath).toBe(other?.dbPath);
});

it("reuses a local reservation and keeps its stores out of replication", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "brand-new");
  mkdirSync(folder, { mode: 0o700 });
  const first = prepareBoxFolder(global, folder, "new-root", BOX);
  const second = prepareBoxFolder(global, folder, "new-root", BOX);
  expect(first.storage).toBe("private");
  expect(second.storeKeys).toEqual(first.storeKeys);
  expect(existsSync(join(folder, ".spider", "project.db"))).toBe(false);
  for (const key of [first.storeKeys!.worktree, first.storeKeys!.repo]) {
    expect(readBoxBirth(global, key)).toMatchObject({ machine: BOX, key, file: replicaPath(global, key) });
    expect(listStoreKeys(global)).not.toContain(key);
    expect(() => box.options.ledger!.open(key)).toThrow();
  }
  const birth = readBoxBirth(global, first.storeKeys!.worktree)!;
  writeLocal(global, "box-birth", birth.key, { ...birth, nonce: "00000000-0000-4000-8000-000000000999" });
  expect(() => readBoxBirth(global, birth.key)).toThrow();
  writeLocal(global, "box-birth", birth.key, birth);
});

it("finishes an interrupted publication with the original reserved stores", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "interrupted");
  mkdirSync(folder, { mode: 0o700 });
  interruption.remaining = 2;
  expect(() => prepareBoxFolder(global, folder, "interrupted-root", BOX)).toThrow(/interrupted/);
  const reservation = readLocal<{ keys: { worktree: `worktree:${string}:${string}`; repo: `repo:${string}` } }>(global, "box-folder-create", folder)!;
  const repoFile = replicaPath(global, reservation.keys.repo), repoInode = statSync(repoFile).ino;
  expect(listStoreKeys(global)).not.toContain(reservation.keys.repo);
  expect(() => box.options.ledger!.open(reservation.keys.repo)).toThrow();
  const result = prepareBoxFolder(global, folder, "interrupted-root", BOX);
  expect(result.storeKeys).toEqual(reservation.keys);
  expect(statSync(repoFile).ino).toBe(repoInode);
  expect(readLocal(global, "box-folder-create", folder)).toBeUndefined();
});

it("rechecks a reserved key against new catalog locations before creating a file", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "key-collision"); mkdirSync(folder, { mode: 0o700 });
  interruption.remaining = 1;
  expect(() => prepareBoxFolder(global, folder, "collision-root", BOX)).toThrow(/interrupted/);
  const pending = readLocal<{ keys: { worktree: string } }>(global, "box-folder-create", folder)!;
  global.prepare("INSERT INTO roam_locations(session_id,stores_json) VALUES (?,?)").run("unrelated-location", JSON.stringify([pending.keys.worktree]));
  expect(() => prepareBoxFolder(global, folder, "collision-root", BOX)).toThrow();
  expect(global.prepare("SELECT 1 FROM roam_folder_associations WHERE path=?").get(folder)).toBeUndefined();
});

it("does not finish an interrupted replica that gained an unrelated catalog location", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "replica-collision"); mkdirSync(folder, { mode: 0o700 });
  interruption.remaining = 2;
  expect(() => prepareBoxFolder(global, folder, "collision-root", BOX)).toThrow(/interrupted/);
  const pending = readLocal<{ keys: { repo: `repo:${string}` } }>(global, "box-folder-create", folder)!;
  const file = replicaPath(global, pending.keys.repo), before = readFileSync(file);
  global.prepare("INSERT INTO roam_locations(session_id,stores_json) VALUES (?,?)").run("unrelated-location", JSON.stringify([pending.keys.repo]));
  expect(() => prepareBoxFolder(global, folder, "collision-root", BOX)).toThrow();
  expect(readFileSync(file)).toEqual(before);
  expect(global.prepare("SELECT 1 FROM roam_folder_associations WHERE path=?").get(folder)).toBeUndefined();
});

it("does not create stores when Git metadata is present but unreadable", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "broken-git");
  mkdirSync(join(folder, ".git"), { recursive: true, mode: 0o700 });
  expect(() => prepareBoxFolder(global, folder, "broken-git-root", BOX)).toThrow();
  expect(global.prepare("SELECT 1 FROM roam_folder_associations WHERE path=?").get(folder)).toBeUndefined();
  expect(readLocal(global, "box-folder-create", folder)).toBeUndefined();
});

it("does not finish a reservation when the folder becomes a Git repository", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "changed-git"); mkdirSync(folder, { mode: 0o700 });
  interruption.remaining = 2;
  expect(() => prepareBoxFolder(global, folder, "changed-git-root", BOX)).toThrow(/interrupted/);
  execFileSync("git", ["init", "-q", folder]);
  expect(() => prepareBoxFolder(global, folder, "changed-git-root", BOX)).toThrow();
  expect(global.prepare("SELECT 1 FROM roam_folder_associations WHERE path=?").get(folder)).toBeUndefined();
});

it("does not adopt a replacement for an interrupted private inode", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "replaced-pending"); mkdirSync(folder, { mode: 0o700 });
  interruption.remaining = 2;
  expect(() => prepareBoxFolder(global, folder, "replacement-root", BOX)).toThrow(/interrupted/);
  const reservation = readLocal<{ keys: { repo: `repo:${string}` } }>(global, "box-folder-create", folder)!;
  const file = replicaPath(global, reservation.keys.repo), saved = `${file}.original`;
  renameSync(file, saved); copyFileSync(saved, file);
  const before = readFileSync(file);
  expect(() => prepareBoxFolder(global, folder, "replacement-root", BOX)).toThrow();
  expect(readFileSync(file)).toEqual(before);
  expect(global.prepare("SELECT 1 FROM roam_folder_associations WHERE path=?").get(folder)).toBeUndefined();
});

it("refuses an unsafe sidecar on an interrupted private store", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "pending-sidecar"); mkdirSync(folder, { mode: 0o700 });
  interruption.remaining = 2;
  expect(() => prepareBoxFolder(global, folder, "sidecar-root", BOX)).toThrow(/interrupted/);
  const reservation = readLocal<{ keys: { repo: `repo:${string}` } }>(global, "box-folder-create", folder)!;
  const file = replicaPath(global, reservation.keys.repo), target = join(f.f.root, "sidecar-target");
  writeFileSync(target, "do not touch"); symlinkSync(target, `${file}-journal`);
  expect(() => prepareBoxFolder(global, folder, "sidecar-root", BOX)).toThrow();
  expect(readFileSync(target, "utf8")).toBe("do not touch");
  expect(global.prepare("SELECT 1 FROM roam_folder_associations WHERE path=?").get(folder)).toBeUndefined();
});

it("does not replace a missing known link with a fresh store", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "missing-link"); mkdirSync(folder, { mode: 0o700 });
  const project = prepareBoxFolder(global, folder, "linked-root", BOX);
  const file = project.dbPath, before = readFileSync(file);
  global.pragma("foreign_keys = OFF");
  try { global.prepare("DELETE FROM roam_store_links WHERE store_key=?").run(project.storeKeys!.worktree); }
  finally { global.pragma("foreign_keys = ON"); }
  expect(() => prepareBoxFolder(global, folder, "linked-root", BOX)).toThrow();
  expect(readFileSync(file)).toEqual(before);
  expect(global.prepare("SELECT worktree_key FROM roam_folder_associations WHERE path=?").pluck().get(folder)).toBe(project.storeKeys!.worktree);
});

it("finishes an interrupted repository reservation before creating its sibling", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const parent = join(f.f.root, BOX, "workspaces"), main = join(parent, "pending-main"), sibling = join(parent, "pending-sibling");
  mkdirSync(main, { mode: 0o700 });
  execFileSync("git", ["init", "-q", main]);
  execFileSync("git", ["-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial"]);
  execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", "pending-sibling", sibling]);
  interruption.remaining = 2;
  expect(() => prepareBoxFolder(global, main, "pending-main-root", BOX)).toThrow(/interrupted/);
  const reservation = readLocal<{ keys: { worktree: string; repo: string } }>(global, "box-folder-create", main)!;
  const siblingProject = prepareBoxFolder(global, sibling, "pending-sibling-root", BOX);
  expect(siblingProject.storeKeys!.repo).toBe(reservation.keys.repo);
  const original = prepareBoxFolder(global, main, "pending-main-root", BOX);
  expect(original.storeKeys).toEqual(reservation.keys);
  expect(original.storeKeys!.worktree).not.toBe(siblingProject.storeKeys!.worktree);
});

it("keeps a Git sibling usable when private preparation fails", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const parent = join(f.f.root, BOX, "workspaces"), main = join(parent, "failure-main"), sibling = join(parent, "failure-sibling");
  mkdirSync(main, { mode: 0o700 });
  execFileSync("git", ["init", "-q", main]);
  execFileSync("git", ["-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial"]);
  execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", "sibling-failure", sibling]);
  const first = prepareBoxFolder(global, main, "failure-main-root", BOX);
  interruption.remaining = 1;
  expect(() => prepareBoxFolder(global, sibling, "failure-sibling-root", BOX)).toThrow(/interrupted/);
  const previous = paths.globalRoot;
  paths.globalRoot = box.options.root;
  setGlobalDbPathForTests(join(box.options.root, "spider.db"));
  vi.stubEnv("SPIDER_GLOBAL_ROOT", box.options.root);
  try {
    const selected = resolveProject(sibling, { sessionId: "failure-sibling-root", explicitCwd: false, mode: "read-only" });
    const work = openForWrite(selected, "worktree", "failure-sibling-root");
    try { work.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('native-write','failure-sibling-root','worker','running')").run(); }
    finally { work.close(); }
    const read = openProjectReadOnly(selected)!;
    try { expect(read.prepare("SELECT id FROM runs WHERE session_id='failure-sibling-root'").pluck().all()).toEqual(["native-write"]); }
    finally { read.close(); }
    expect(selected.repoDbPath).toBe(first.repoDbPath);
    expect(selected.storage).toBe("native");
    prepareBoxFolder(global, sibling, "failure-sibling-root", BOX);
    expect(resolveProject(sibling, { mode: "read-only" }).storage).toBe("native");
  } finally { setGlobalDbPathForTests(null); paths.globalRoot = previous; }
});

it("creates a worktree beside a previously linked converted repository", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const main = f.f.sources.find(source => source.machine === BOX)!.projects[0].project;
  const sibling = join(f.f.root, BOX, "workspaces", "existing-sibling");
  execFileSync("git", ["init", "-q", main]);
  execFileSync("git", ["-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial"]);
  execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", "existing-sibling", sibling]);
  const existing = resolveProjectReadOnlyIn(global, main);
  const added = prepareBoxFolder(global, sibling, "existing-sibling-root", BOX);
  expect(added.storeKeys!.repo).toBe(existing.storeKeys!.repo);
  expect(added.storeKeys!.worktree).not.toBe(existing.storeKeys!.worktree);
  expect(added.repoDbPath).toBe(existing.repoDbPath);
  expect(readBoxBirth(global, added.storeKeys!.repo)).toBeUndefined();
  expect(readBoxBirth(global, added.storeKeys!.worktree)).toMatchObject({ machine: BOX });
  const previous = paths.globalRoot;
  paths.globalRoot = box.options.root; setGlobalDbPathForTests(join(box.options.root, "spider.db"));
  vi.stubEnv("SPIDER_GLOBAL_ROOT", box.options.root);
  try {
    const selected = resolveProject(sibling, { sessionId: "existing-sibling-root", explicitCwd: false, mode: "read-only" });
    const work = openForWrite(selected, "worktree", "existing-sibling-root");
    try { work.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('linked-sibling','existing-sibling-root','worker','running')").run(); }
    finally { work.close(); }
    const read = openProjectReadOnly(selected)!;
    try { expect(read.prepare("SELECT id FROM runs WHERE session_id='existing-sibling-root'").pluck().all()).toEqual(["linked-sibling"]); }
    finally { read.close(); }
    const repo = openForWrite(selected, "repo", "existing-sibling-root");
    try { repo.prepare("INSERT INTO memory(uuid,category,content,created_at) VALUES ('sibling-memory','insight','shared note',1)").run(); }
    finally { repo.close(); }
    const originalRepo = openRepoReadOnly(existing)!;
    try { expect(originalRepo.prepare("SELECT content FROM memory WHERE uuid='sibling-memory'").pluck().get()).toBe("shared note"); }
    finally { originalRepo.close(); }
  } finally { setGlobalDbPathForTests(null); paths.globalRoot = previous; }
});

it("gives a Git sibling its own writable project and the same private repository", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!, global = box.options.globalDb;
  const parent = join(f.f.root, BOX, "workspaces"), main = join(parent, "main-git"), sibling = join(parent, "sibling-git");
  mkdirSync(main, { mode: 0o700 });
  execFileSync("git", ["init", "-q", main]);
  execFileSync("git", ["-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial"]);
  execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", "sibling", sibling]);
  const first = prepareBoxFolder(global, main, "main-root", BOX);
  // Older arrival associations can omit this field; the common directory is
  // inside the proved checkout and Git still identifies it exactly.
  global.prepare("UPDATE roam_folder_associations SET git_common_dir=NULL WHERE path=?").run(main);
  const second = prepareBoxFolder(global, sibling, "sibling-root", BOX);
  expect(second.storeKeys!.repo).toBe(first.storeKeys!.repo);
  expect(second.storeKeys!.worktree).not.toBe(first.storeKeys!.worktree);
  expect(second.repoDbPath).toBe(first.repoDbPath);
  expect(second.dbPath).not.toBe(first.dbPath);
  const previous = paths.globalRoot;
  paths.globalRoot = box.options.root;
  setGlobalDbPathForTests(join(box.options.root, "spider.db"));
  vi.stubEnv("SPIDER_GLOBAL_ROOT", box.options.root);
  try {
    const selected = resolveProject(sibling, { sessionId: "sibling-root", explicitCwd: false, mode: "read-only" });
    const work = openForWrite(selected, "worktree", "sibling-root");
    try { work.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('sibling-write','sibling-root','worker','running')").run(); }
    finally { work.close(); }
    const read = openProjectReadOnly(selected)!;
    try { expect(read.prepare("SELECT id FROM runs WHERE session_id='sibling-root'").pluck().all()).toEqual(["sibling-write"]); }
    finally { read.close(); }
  } finally { setGlobalDbPathForTests(null); paths.globalRoot = previous; }
});
