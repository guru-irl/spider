import { execFileSync } from "node:child_process";
import fs, { type PathLike } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { openDbAt, openRoamStoreReadOnly, resolveProject, setGlobalDbPathForTests } from "../registry";
import { paths } from "../paths";
import * as migration from "../migrate";
import { openDb } from "../db";
import { assertPlannedStore, readUpgrade } from "../roam/upgrade-state";
import { scopedFileIdentity } from "../roam/scoped-prefix";
import { claimMachineIdentity } from "../roam/machine";
import { writeRoamMachineRole } from "../roam/machine-role";
import { linkVerifiedStore, readFolderAssociation, readStoreLink, verifyAssociatedFolder, verifyStoreLink } from "../roam/store-links";
import { registerLinkedFolder, repoKey as fixtureRepoKey, storeFixture } from "./fixtures/store-links";
import { repoRoot } from "../paths";
import { catalogReplica, replicaPath, resolveSessionReplica } from "../roam/catalog";
import { mappingRedirect, roamStorePath } from "../roam/reads";
import { applyBatch, fenceReplicaForMapping } from "../roam/apply";
import { validateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { createExportPolicy } from "../roam/event-policy";
import { exportBatch } from "../roam/export";
import { assignStoreKey } from "../roam/ledger-seed";
import { seedSession } from "../roam/seed";
import { cancelMapping, discoverRepository, ensureNativeStoreLinks, ensurePrivateStoreLink, mapLegacyRepositoryCheckout, mapRepository, mapWorkspace, resolveRepositoryKey, resumePendingMappings } from "../roam/repo-map";
import { localEntries, readLocal, writeLocal } from "../roam/local-state";

function savedLegacyPath(db: ReturnType<typeof createReplica>["db"], repoKey: string, workspaceId: string): string | null {
  const row = db.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?")
    .get(repoKey, workspaceId) as { path: string } | undefined;
  return row?.path ?? null;
}

const local = "11111111-1111-4111-8111-111111111111";
const remote = "22222222-2222-4222-8222-222222222222";
const key = "worktree:fixture-repo:fixture-workspace" as const;
const fixtures: ReturnType<typeof createReplica>[] = [];

function gitFixture(root: string, name: string) {
  const dir = join(root, name);
  mkdirSync(dir);
  const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  const git = (args: string[], input?: string) => execFileSync("git", args, { cwd: dir, env, input, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  const tree = git(["mktree"], "");
  const rootCommit = (ref: string) => {
    const commit = git(["commit-tree", tree], `${ref}\n`);
    git(["update-ref", `refs/heads/${ref}`, commit]);
    return commit;
  };
  return { dir, git, rootCommit };
}

it("fallback roots cache until explicit refresh", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const repo = gitFixture(global.root, "roots");
  const first = repo.rootCommit("first");
  let walks = 0;
  const readRoots = () => { walks++; return repo.git(["rev-list", "--max-parents=0", "--all"]).split(/\r?\n/); };
  const keyBefore = resolveRepositoryKey(global.db, repo.dir, { readRoots });
  expect(resolveRepositoryKey(global.db, repo.dir, { readRoots })).toBe(keyBefore);
  const second = repo.rootCommit("second");
  expect(resolveRepositoryKey(global.db, repo.dir, { readRoots })).toBe(keyBefore);
  expect(walks).toBe(1);
  await mapLegacyRepositoryCheckout(global.db, { repoKey: keyBefore, path: repo.dir });
  const expected = `root:${createHash("sha256").update([first, second].sort().join("\n")).digest("hex")}`;
  expect(global.db.prepare("SELECT root_fingerprint FROM roam_repo_maps WHERE repo_key = ?").get(keyBefore)).toEqual({ root_fingerprint: expected });
  expect(resolveRepositoryKey(global.db, repo.dir, { readRoots })).toBe(keyBefore);
}, 5000);

it("fallback roots cache survives restart until explicit refresh", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const repo = gitFixture(global.root, "persistent-roots"); repo.rootCommit("first");
  let walks = 0;
  const readRoots = () => { walks++; return repo.git(["rev-list", "--max-parents=0", "--all"]).split(/\r?\n/); };
  const keyBefore = resolveRepositoryKey(global.db, repo.dir, { readRoots });
  repo.rootCommit("second");
  vi.resetModules();
  const restarted = await import("../roam/repo-map");
  expect(restarted.resolveRepositoryKey(global.db, repo.dir, { readRoots })).toBe(keyBefore);
  expect(walks).toBe(1);
}, 5000);

it("mapping uses existing schema 15 without adding tables", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const workspace = join(global.root, "schema-workspace"); mkdirSync(workspace);
  const tables = () => global.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  const before = tables();
  await mapWorkspace(global.db, { repoKey: "fixture-repo", workspaceId: "fixture-workspace", path: workspace });
  expect(tables()).toEqual(before);
}, 5000);

it("origin change requires explicit map", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const repo = gitFixture(global.root, "origin"); repo.rootCommit("first");
  repo.git(["config", "remote.origin.url", "https://example.invalid/team/one.git"]);
  const keyBefore = resolveRepositoryKey(global.db, repo.dir);
  repo.git(["config", "remote.origin.url", "https://example.invalid/team/two.git"]);
  expect(() => resolveRepositoryKey(global.db, repo.dir)).toThrow(/explicit map/i);
  await mapLegacyRepositoryCheckout(global.db, { repoKey: keyBefore, path: repo.dir });
  expect(resolveRepositoryKey(global.db, repo.dir)).toBe(keyBefore);
}, 5000);

it("repository replacement requires explicit map", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const repo = gitFixture(global.root, "replacement"); repo.rootCommit("first");
  const keyBefore = resolveRepositoryKey(global.db, repo.dir);
  await mapLegacyRepositoryCheckout(global.db, { repoKey: keyBefore, path: repo.dir });
  renameSync(join(repo.dir, ".git"), join(repo.dir, "old-git"));
  repo.git(["init", "-q"]);
  expect(() => resolveRepositoryKey(global.db, repo.dir)).toThrow(/explicit map/i);
  await mapLegacyRepositoryCheckout(global.db, { repoKey: keyBefore, path: repo.dir });
  expect(resolveRepositoryKey(global.db, repo.dir)).toBe(keyBefore);
}, 5000);

it("ambiguous discovery refuses transfer", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const a = gitFixture(global.root, "one"), b = gitFixture(global.root, "two");
  for (const repo of [a, b]) { repo.rootCommit("first"); repo.git(["config", "remote.origin.url", "https://example.invalid/team/repo.git"]); }
  const key = resolveRepositoryKey(global.db, a.dir);
  expect(() => discoverRepository(global.db, key, [global.root])).toThrow(/ambiguous/i);
  expect(global.db.prepare("SELECT count(*) AS n FROM roam_repo_maps").get()).toEqual({ n: 0 });
}, 5000);

it("discovery ignores unborn repositories without an automatic key", () => {
  const global = createReplica("global", local); fixtures.push(global);
  const repo = gitFixture(global.root, "identified"); repo.rootCommit("first");
  repo.git(["config", "remote.origin.url", "https://example.invalid/team/repo.git"]);
  gitFixture(global.root, "unborn");
  const key = resolveRepositoryKey(global.db, repo.dir);
  expect(discoverRepository(global.db, key, [global.root])).toBe(repo.dir);
}, 5000);

it("linked worktrees retain distinct workspace IDs and share repo memory", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const repo = gitFixture(global.root, "main-tree");
  const commit = repo.rootCommit("first");
  const linked = join(global.root, "linked-tree");
  repo.git(["worktree", "add", "--quiet", "--detach", linked, commit]);
  const key = resolveRepositoryKey(global.db, repo.dir);
  expect(resolveRepositoryKey(global.db, linked)).toBe(key);
  await mapLegacyRepositoryCheckout(global.db, { repoKey: key, path: repo.dir });
  const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await mapWorkspace(global.db, { repoKey: key, workspaceId: first, path: repo.dir });
  await mapWorkspace(global.db, { repoKey: key, workspaceId: second, path: linked });
  await expect(mapWorkspace(global.db, { repoKey: key, workspaceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", path: linked })).rejects.toThrow(/already mapped/i);
  await expect(mapLegacyRepositoryCheckout(global.db, { repoKey: "different-repo", path: linked })).rejects.toThrow(/already mapped/i);
  await expect(resumePendingMappings(global.db)).resolves.toBeUndefined();
  expect(savedLegacyPath(global.db, key, first)).toBe(repo.dir);
  expect(savedLegacyPath(global.db, key, second)).toBe(linked);
  const repoDb = openDbAt(join(repoRoot(repo.dir)!, "repo.db"), "repo");
  try { repoDb.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('shared','insight','shared note','active','user',1)"); }
  finally { repoDb.close(); }
  const read = openRoamStoreReadOnly(global.db, `repo:${key}`);
  try {
    expect(read?.raw.readonly).toBe(true);
    expect(read?.prepare("SELECT content FROM memory WHERE uuid = 'shared'").get()).toEqual({ content: "shared note" });
  } finally { read?.close(); }
}, 5000);

it("mapped reads refuse a symlink to another store", async () => {
  const global = createReplica("global", local), other = createReplica("repo", remote);
  fixtures.push(global, other);
  const repo = gitFixture(global.root, "mapped"); repo.rootCommit("first");
  await mapLegacyRepositoryCheckout(global.db, { repoKey: "fixture-repo", path: repo.dir });
  const directory = repoRoot(repo.dir)!;
  mkdirSync(directory, { recursive: true });
  symlinkSync(other.db.raw.name, join(directory, "repo.db"));
  expect(() => openRoamStoreReadOnly(global.db, "repo:fixture-repo")).toThrow(/unsafe|symlink/i);
}, 5000);

it("repeated map refreshes a changed root fingerprint without merging", async () => {
  const global = createReplica("global", local);
  fixtures.push(global);
  const repo = join(global.root, "repo");
  mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  const git = (args: string[], input?: string) => execFileSync("git", args, { cwd: repo, env, input, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  const tree = git(["mktree"], "");
  const root1 = git(["commit-tree", tree], "first root\n");
  git(["update-ref", "refs/heads/first", root1]);
  const input = { repoKey: "fixture-repo", path: repo };
  const rootHash = (roots: string[]) => `root:${createHash("sha256").update(roots.sort().join("\n")).digest("hex")}`;
  await mapLegacyRepositoryCheckout(global.db, input);
  expect(global.db.prepare("SELECT root_fingerprint FROM roam_repo_maps WHERE repo_key = ?").get(input.repoKey)).toEqual({ root_fingerprint: rootHash([root1]) });
  const redirect = mappingRedirect(global.db, `repo:${input.repoKey}`);
  const root2 = git(["commit-tree", tree], "second root\n");
  git(["update-ref", "refs/heads/second", root2]);
  await mapLegacyRepositoryCheckout(global.db, input);
  expect(global.db.prepare("SELECT root_fingerprint FROM roam_repo_maps WHERE repo_key = ?").get(input.repoKey)).toEqual({ root_fingerprint: rootHash([root1, root2]) });
  expect(mappingRedirect(global.db, `repo:${input.repoKey}`)).toEqual(redirect);
  const changes = global.db.prepare("SELECT total_changes() AS n").get();
  await mapLegacyRepositoryCheckout(global.db, input);
  expect(global.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
}, 5000);
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.close(); });

function worktree(file: string, globalRoot: string, machineId = local) {
  mkdirSync(dirname(file), { recursive: true });
  const db = openDb(file);
  migration.migrate(db, "worktree", { machineId, globalRoot });
  return db;
}

// The replica is a local file. Remote writers contribute envelopes through
// import, never by replacing a migrated database's machine identity.
async function receiveReplica(global: ReturnType<typeof createReplica>, tombstone = false) {
  const peer = createReplica("worktree", remote);
  fixtures.push(peer);
  peer.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('remote-session',1,?)").run(remote);
  expect(seedSession(peer.db, "remote-session", 1, key, 1024 * 1024).complete).toBe(true);
  peer.db.exec("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES ('task-one','remote-session',1,'keep','worker','done')");
  if (tombstone) {
    peer.db.exec("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES ('task-two','remote-session',2,'delete','worker','done')");
    peer.db.exec("DELETE FROM runs WHERE id = 'task-two'");
  }
  const source = worktree(replicaPath(global.db, key), global.root);
  assignStoreKey(source, key);
  const artifact = await exportBatch(peer.db, { after: 0, targetBytes: 1024 * 1024, batchId: "receive-replica" },
    createExportPolicy((_path, origin) => ({ machineId: origin, reference: "unavailable" })));
  const now = Date.now();
  const batch = await validateBatch(artifact, { storeKey: key, senderMachine: remote, senderStream: artifact.header.senderStream, now });
  applyBatch(source, batch, { hubMachine: local, effects: createReplicaEffects(() => {}), now, sessionHome: () => null });
  catalogReplica(global.db, key, source);
  return { source, peer: peer.db };
}

it("mapping merges versions tombstones and retains redirect", async () => {
  const global = createReplica("global", local);
  fixtures.push(global);
  mkdirSync(join(global.root, "roam", "stores"), { recursive: true, mode: 0o700 });
  const { source: replica } = await receiveReplica(global, true);
  const workspace = join(global.root, "checkout");
  mkdirSync(workspace);
  try {
    const versions = replica.prepare("SELECT * FROM roam_versions ORDER BY entity,row_key").all();
    await mapWorkspace(global.db, { repoKey: "fixture-repo", workspaceId: "fixture-workspace", path: workspace });
    expect(savedLegacyPath(global.db, "fixture-repo", "fixture-workspace")).toBe(workspace);
    const resolved = resolveSessionReplica(global.db, "remote-session");
    expect(resolved?.db.raw.readonly).toBe(true);
    expect(resolved?.db.prepare("SELECT * FROM roam_versions ORDER BY entity,row_key").all()).toEqual(versions);
    expect(resolved?.db.prepare("SELECT task AS text FROM runs").all()).toEqual([{ text: "keep" }]);
    expect(replica.prepare("SELECT deleted FROM roam_versions WHERE row_key = 'task-two'").get()).toEqual({ deleted: 1 });
    expect(mappingRedirect(global.db, key)).toEqual(join(workspace, ".spider", "project.db"));
    resolved?.db.close();
  } finally { replica.close(); }
}, 5000);

async function interruptedFixture() {
  const global = createReplica("global", local);
  fixtures.push(global);
  mkdirSync(join(global.root, "roam", "stores"), { recursive: true, mode: 0o700 });
  const { source, peer } = await receiveReplica(global);
  const workspace = join(global.root, "checkout");
  mkdirSync(workspace);
  const input = { repoKey: "fixture-repo", workspaceId: "fixture-workspace", path: workspace };
  global.db.exec("CREATE TRIGGER fail_mapping BEFORE INSERT ON roam_workspace_maps BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  return { global, source, peer, workspace, input };
}

async function incomingBatch() {
  const peer = createReplica("worktree", "33333333-3333-4333-8333-333333333333");
  fixtures.push(peer);
  peer.db.exec("UPDATE roam_meta SET capture_enabled = 1; INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('incoming-session',1,'active')");
  peer.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('incoming-session',1,?)").run(peer.machineId);
  const artifact = await exportBatch(peer.db, { after: 0, targetBytes: 1024 * 1024, batchId: "incoming-batch" }, createExportPolicy((_path, origin) => ({ machineId: origin, reference: "unavailable" })));
  const now = Date.now();
  return validateBatch(artifact, { storeKey: key, senderMachine: peer.machineId, senderStream: artifact.header.senderStream, now });
}

it.each(["duplicate diagnosis", "other store key", "import in progress", "foreign machine", "trigger drift", "native Ledger"] as const)("rejects %s before recording an intent or fencing", async problem => {
  const f = await interruptedFixture();
  f.global.db.exec("DROP TRIGGER fail_mapping");
  mkdirSync(join(f.workspace, ".spider"), { recursive: true });
  const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root, problem === "foreign machine" ? remote : local);
  try {
    if (problem === "native Ledger") target.prepare("INSERT INTO ledger_owners VALUES (?,'local',1,2)").run(f.workspace);
    if (problem === "duplicate diagnosis") target.exec("UPDATE roam_meta SET roamable=0, problem='Duplicate todo sequence for row IDs 17,29'");
    if (problem === "other store key") target.exec("UPDATE roam_meta SET store_key='worktree:other:workspace'");
    if (problem === "import in progress") target.exec("UPDATE roam_meta SET importing=1");
    if (problem === "trigger drift") target.exec("CREATE TRIGGER foreign_guard BEFORE INSERT ON runs BEGIN SELECT 1; END");
    if (process.platform !== "win32") { chmodSync(join(f.workspace, ".spider"), 0o755); chmodSync(target.raw.name, 0o644); }
    const before = target.prepare("SELECT store_key,roamable,problem,importing FROM roam_meta").get();
    const modes = [statSync(join(f.workspace, ".spider")).mode & 0o777, statSync(target.raw.name).mode & 0o777];
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow(problem === "native Ledger" ? /native Ledger/i : /ready|roamable|duplicate|another store/i);
    expect(target.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
    expect(target.prepare("SELECT store_key,roamable,problem,importing FROM roam_meta").get()).toEqual(before);
    expect([statSync(join(f.workspace, ".spider")).mode & 0o777, statSync(target.raw.name).mode & 0o777]).toEqual(modes);
    expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
    const incoming = await incomingBatch();
    expect(() => applyBatch(f.source, incoming, { hubMachine: local, effects: createReplicaEffects(() => {}), now: Date.now(), sessionHome: () => null })).not.toThrow();
  } finally { target.close(); f.source.close(); }
}, 5000);

it("resumes after the target commit but before the global publication commit", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try {
      expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
      expect(target.prepare("SELECT task AS text FROM runs").all()).toEqual([{ text: "keep" }]);
    } finally { target.close(); }
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
    expect(localEntries(f.global.db, "mapping-intent")).toHaveLength(1);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await resumePendingMappings(f.global.db);
    const published = openDbAt(join(f.workspace, ".spider", "project.db"), "worktree");
    try {
      expect(published.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
      expect(published.prepare("SELECT task AS text FROM runs").all()).toEqual([{ text: "keep" }]);
    } finally { published.close(); }
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(f.workspace);
  } finally { f.source.close(); }
}, 5000);

it("rolls back the global mapping if redirect publication fails", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    f.global.db.exec("CREATE TRIGGER fail_redirect BEFORE INSERT ON roam_cursors WHEN NEW.peer_stream LIKE 'spider-local:mapping-redirect:%' BEGIN SELECT RAISE(ABORT, 'redirect failed'); END");
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("redirect failed");
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
    expect(mappingRedirect(f.global.db, key)).toBeNull();
    expect(localEntries(f.global.db, "mapping-intent")).toHaveLength(1);
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try { expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key }); }
    finally { target.close(); }
    f.global.db.exec("DROP TRIGGER fail_redirect");
    await resumePendingMappings(f.global.db);
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(f.workspace);
    expect(mappingRedirect(f.global.db, key)).toBe(join(f.workspace, ".spider", "project.db"));
    expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
  } finally { f.source.close(); }
}, 5000);

it("cancels a pending mapping and its fence, allowing imports and a different target", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    expect(localEntries(f.global.db, "mapping-intent")).toHaveLength(1);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try {
      expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
      cancelMapping(f.global.db, key);
      expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
    } finally { target.close(); }
    expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
    const incoming = await incomingBatch();
    expect(() => applyBatch(f.source, incoming, { hubMachine: local, effects: createReplicaEffects(() => {}), now: Date.now(), sessionHome: () => null })).not.toThrow();
    cancelMapping(f.global.db, key); // Cancellation is idempotent before publication.
    const other = join(f.global.root, "alternate"); mkdirSync(other);
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await mapWorkspace(f.global.db, { ...f.input, path: other });
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(other);
    expect(() => cancelMapping(f.global.db, key)).toThrow(/published|redirect/i);
    await resumePendingMappings(f.global.db);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
  } finally { f.source.close(); }
}, 5000);

it("does not publish an in-flight mapping after cancellation and remapping", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    const old = mapWorkspace(f.global.db, f.input).then(() => null, error => String(error));
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
    cancelMapping(f.global.db, key);
    const other = join(f.global.root, "alternate"); mkdirSync(other);
    const next = mapWorkspace(f.global.db, { ...f.input, path: other });
    const oldError = await old;
    await next;
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(other);
    const previous = openDbAt(join(f.workspace, ".spider", "project.db"), "worktree");
    try { expect(previous.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null }); }
    finally { previous.close(); }
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
    expect(oldError).toMatch(/pending mapping disappeared or changed/i);
  } finally { f.source.close(); }
}, 5000);

it("does not publish an older attempt after cancellation and a same-path retry", async () => {
  const f = await interruptedFixture();
  mkdirSync(join(f.workspace, ".spider"), { recursive: true });
  const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
  const originalPrepare = f.global.db.prepare.bind(f.global.db);
  let replaced = false;
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    f.global.db.prepare = sql => {
      const statement = originalPrepare(sql);
      if (!sql.includes("SELECT peer_stream FROM roam_cursors")) return statement;
      return new Proxy(statement, { get(real, property) {
        if (property === "all") return (...args: unknown[]) => {
          const meta = target.prepare("SELECT store_key FROM roam_meta").get() as { store_key: string | null };
          if (!replaced && args[2] === "spider-local:mapping-intent:" && meta.store_key === key) {
            replaced = true;
            const pending = localEntries<Record<string, unknown>>(f.global.db, "mapping-intent")[0];
            writeLocal(f.global.db, "mapping-intent", pending.key, { ...pending.value, attempt_id: "replacement-attempt" });
          }
          return real.all(...args);
        };
        const value = Reflect.get(real, property, real);
        return typeof value === "function" ? value.bind(real) : value;
      } });
    };
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow(/pending mapping.*changed|conflicting pending/i);
    expect(replaced).toBe(true);
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
    expect(localEntries(f.global.db, "mapping-intent")).toHaveLength(1);
  } finally { f.global.db.prepare = originalPrepare; target.close(); f.source.close(); }
}, 5000);

it("cancels when opening the source failed before fencing", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    f.source.exec("UPDATE roam_meta SET store_key=NULL; PRAGMA user_version=16");
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow(/future core schema/i);
    expect(localEntries(f.global.db, "mapping-intent")).toHaveLength(1);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
    cancelMapping(f.global.db, key);
    expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
    expect(f.source.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
  } finally { f.source.close(); }
}, 5000);

it("cleans an orphan fence at startup after target cleanup committed", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try {
      f.source.exec("CREATE TRIGGER fail_unfence BEFORE DELETE ON roam_cursors WHEN OLD.peer_machine='' AND OLD.peer_stream='mapping-fence' BEGIN SELECT RAISE(ABORT, 'unfence failed'); END");
      expect(() => cancelMapping(f.global.db, key)).toThrow("unfence failed");
      expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
      expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
      expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
      f.source.exec("DROP TRIGGER fail_unfence");
      const startup = openDbAt(f.global.db.raw.name, "global");
      try {
        await resumePendingMappings(startup);
        expect(localEntries(startup, "mapping-intent")).toEqual([]);
        expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
        await resumePendingMappings(startup);
      } finally { startup.close(); }
      const incoming = await incomingBatch();
      expect(() => applyBatch(f.source, incoming, { hubMachine: local, effects: createReplicaEffects(() => {}), now: Date.now(), sessionHome: () => null })).not.toThrow();
    } finally { target.close(); }
  } finally { f.source.close(); }
}, 5000);

it("cleans an orphan target identity and fence at startup after the cancellation commit", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try {
      target.exec("CREATE TRIGGER fail_unstamp BEFORE UPDATE OF store_key ON roam_meta WHEN NEW.store_key IS NULL BEGIN SELECT RAISE(ABORT, 'unstamp failed'); END");
      expect(() => cancelMapping(f.global.db, key)).toThrow("unstamp failed");
      expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
      expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
      expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
      expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
      target.exec("DROP TRIGGER fail_unstamp");
      const startup = openDbAt(f.global.db.raw.name, "global");
      try {
        await resumePendingMappings(startup);
        expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
        expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
      } finally { startup.close(); }
    } finally { target.close(); }
  } finally { f.source.close(); }
}, 5000);

it("cleans an orphan fence without a target locator on startup", async () => {
  const f = await interruptedFixture();
  try {
    f.source.exec("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES ('','mapping-fence',0)");
    expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
    await resumePendingMappings(f.global.db);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
    await resumePendingMappings(f.global.db);
    const incoming = await incomingBatch();
    expect(() => applyBatch(f.source, incoming, { hubMachine: local, effects: createReplicaEffects(() => {}), now: Date.now(), sessionHome: () => null })).not.toThrow();
  } finally { f.source.close(); }
}, 5000);

it("records one failed orphan cleanup and continues cleaning another", async () => {
  const f = await interruptedFixture();
  const secondKey = "worktree:fixture-repo:second" as const;
  const secondSource = worktree(replicaPath(f.global.db, secondKey), f.global.root);
  try {
    assignStoreKey(secondSource, secondKey);
    const second = join(f.global.root, "second-checkout"); mkdirSync(second);
    const other = { repoKey: "fixture-repo", workspaceId: "second", path: second };
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    await expect(mapWorkspace(f.global.db, other)).rejects.toThrow("interrupted");
    const firstTarget = openDbAt(join(f.workspace, ".spider", "project.db"), "worktree");
    const secondTarget = openDbAt(join(second, ".spider", "project.db"), "worktree");
    try {
      firstTarget.exec("CREATE TRIGGER fail_unstamp BEFORE UPDATE OF store_key ON roam_meta WHEN NEW.store_key IS NULL BEGIN SELECT RAISE(ABORT, 'unstamp failed'); END");
      secondTarget.exec("CREATE TRIGGER fail_unstamp BEFORE UPDATE OF store_key ON roam_meta WHEN NEW.store_key IS NULL BEGIN SELECT RAISE(ABORT, 'unstamp failed'); END");
      expect(() => cancelMapping(f.global.db, key)).toThrow("unstamp failed");
      expect(() => cancelMapping(f.global.db, secondKey)).toThrow("unstamp failed");
      secondTarget.exec("DROP TRIGGER fail_unstamp");
      await expect(resumePendingMappings(f.global.db)).resolves.toBeUndefined();
      expect(firstTarget.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
      expect(secondTarget.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
      expect(secondSource.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
      const failures = localEntries<{ storeKey: string; error: string }>(f.global.db, "mapping-failure");
      expect(failures).toHaveLength(1);
      expect(failures[0].value).toMatchObject({ storeKey: key, error: "unstamp failed" });
      firstTarget.exec("DROP TRIGGER fail_unstamp");
      await resumePendingMappings(f.global.db);
      expect(firstTarget.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
      expect(localEntries(f.global.db, "mapping-failure")).toEqual([]);
    } finally { firstTarget.close(); secondTarget.close(); }
  } finally { secondSource.close(); f.source.close(); }
}, 5000);

it("recovers an interrupted target identity when no replica existed before mapping", async () => {
  const global = createReplica("global", local); fixtures.push(global);
  const workspace = join(global.root, "checkout"); mkdirSync(join(workspace, ".spider"), { recursive: true });
  const target = worktree(join(workspace, ".spider", "project.db"), global.root);
  const input = { repoKey: "fixture-repo", workspaceId: "fixture-workspace", path: workspace };
  try {
    expect(existsSync(replicaPath(global.db, key))).toBe(false);
    global.db.exec("CREATE TRIGGER fail_mapping BEFORE INSERT ON roam_workspace_maps BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    await expect(mapWorkspace(global.db, input)).rejects.toThrow("interrupted");
    expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
    expect(savedLegacyPath(global.db, input.repoKey, input.workspaceId)).toBeNull();
    target.exec("CREATE TRIGGER fail_unstamp BEFORE UPDATE OF store_key ON roam_meta WHEN NEW.store_key IS NULL BEGIN SELECT RAISE(ABORT, 'unstamp failed'); END");
    expect(() => cancelMapping(global.db, key)).toThrow("unstamp failed");
    expect(localEntries(global.db, "mapping-intent")).toEqual([]);
    target.exec("DROP TRIGGER fail_unstamp");
    await resumePendingMappings(global.db);
    expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
    const source = openDbAt(replicaPath(global.db, key), "worktree");
    try { expect(source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined(); }
    finally { source.close(); }
  } finally { target.close(); }
}, 5000);

it.each(["outside the workspace layout", "to a different workspace database"] as const)("refuses an orphan locator %s", async variant => {
  const f = await interruptedFixture();
  const otherFile = variant === "outside the workspace layout" ? join(f.global.root, "unrelated.db") : join(f.global.root, "other", ".spider", "project.db");
  const unrelated = worktree(otherFile, f.global.root);
  try {
    assignStoreKey(unrelated, key);
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const original = readLocal<{ file: string; clearOnCancel: boolean }>(f.source, "mapping-fence-target", key)!;
    writeLocal(f.source, "mapping-fence-target", key, { ...original, file: unrelated.raw.name });
    expect(() => cancelMapping(f.global.db, key)).toThrow(/invalid|changed mapping fence target/i);
    expect(unrelated.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
    writeLocal(f.source, "mapping-fence-target", key, original);
    await resumePendingMappings(f.global.db);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
  } finally { unrelated.close(); f.source.close(); }
}, 5000);

it("retains an orphan fence when its target locator is malformed", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const original = readLocal(f.source, "mapping-fence-target", key);
    writeLocal(f.source, "mapping-fence-target", key, null);
    expect(() => cancelMapping(f.global.db, key)).toThrow(/invalid mapping fence target/i);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
    writeLocal(f.source, "mapping-fence-target", key, original);
    await resumePendingMappings(f.global.db);
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try { expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null }); }
    finally { target.close(); }
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
  } finally { f.source.close(); }
}, 5000);

it("keeps the fence when the target database is replaced before recovery", async () => {
  const f = await interruptedFixture();
  const file = join(f.workspace, ".spider", "project.db"), original = `${file}.original`, replacement = `${file}.replacement`;
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    renameSync(file, original);
    const other = worktree(file, f.global.root);
    try {
      f.global.db.exec("DROP TRIGGER fail_mapping");
      await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow(/mapping fence target/i);
      expect(() => cancelMapping(f.global.db, key)).toThrow(/changed mapping fence target/i);
      expect(other.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
      expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
    } finally { other.close(); }
    renameSync(file, replacement); renameSync(original, file);
    await resumePendingMappings(f.global.db);
    const restored = openDbAt(file, "worktree");
    try { expect(restored.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null }); }
    finally { restored.close(); }
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
  } finally { f.source.close(); }
}, 5000);

it("does not remove a target identity that already existed before mapping", async () => {
  const f = await interruptedFixture();
  mkdirSync(join(f.workspace, ".spider"), { recursive: true });
  const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
  try {
    assignStoreKey(target, key);
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    cancelMapping(f.global.db, key);
    expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
    expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
    expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
  } finally { target.close(); f.source.close(); }
}, 5000);

it("preserves a target identity claimed by a local session before cancellation", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try {
      target.exec("INSERT INTO sessions(id,started_at) VALUES ('local-session',1)");
      expect(seedSession(target, "local-session", 1, key, 1024 * 1024).complete).toBe(true);
      cancelMapping(f.global.db, key);
      expect(target.prepare("SELECT store_key,capture_enabled FROM roam_meta").get()).toEqual({ store_key: key, capture_enabled: 1 });
      expect(target.prepare("SELECT id FROM sessions WHERE id='local-session'").get()).toEqual({ id: "local-session" });
      expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
    } finally { target.close(); }
  } finally { f.source.close(); }
}, 5000);

it("keeps the target and fence intact when the global cancellation commit fails", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try {
      f.global.db.exec("CREATE TRIGGER fail_cancel BEFORE DELETE ON roam_cursors WHEN OLD.peer_stream LIKE 'spider-local:mapping-intent:%' BEGIN SELECT RAISE(ABORT, 'cancel commit failed'); END");
      expect(() => cancelMapping(f.global.db, key)).toThrow("cancel commit failed");
      expect(localEntries(f.global.db, "mapping-intent")).toHaveLength(1);
      expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: key });
      expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeDefined();
      f.global.db.exec("DROP TRIGGER fail_cancel");
      cancelMapping(f.global.db, key);
      expect(target.prepare("SELECT store_key FROM roam_meta").get()).toEqual({ store_key: null });
      expect(f.source.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get()).toBeUndefined();
    } finally { target.close(); }
  } finally { f.source.close(); }
}, 5000);

it("records a failed resume and continues resuming other pending mappings", async () => {
  const f = await interruptedFixture();
  const secondKey = "worktree:fixture-repo:second" as const;
  const secondSource = worktree(replicaPath(f.global.db, secondKey), f.global.root);
  try {
    secondSource.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('second-session',1,?)").run(local);
    expect(seedSession(secondSource, "second-session", 1, secondKey, 1024 * 1024).complete).toBe(true);
    const second = join(f.global.root, "second-checkout"); mkdirSync(second);
    const other = { repoKey: "fixture-repo", workspaceId: "second", path: second };
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    await expect(mapWorkspace(f.global.db, other)).rejects.toThrow("interrupted");
    renameSync(f.workspace, join(f.global.root, "missing-checkout"));
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await expect(resumePendingMappings(f.global.db)).resolves.toBeUndefined();
    expect(savedLegacyPath(f.global.db, other.repoKey, other.workspaceId)).toBe(second);
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
    const failures = localEntries<{ storeKey: string; error: string }>(f.global.db, "mapping-failure");
    expect(failures).toHaveLength(1);
    expect(failures[0].value.storeKey).toBe(key);
    expect(failures[0].value.error).toMatch(/ENOENT|no such file/i);
    expect(localEntries(f.global.db, "mapping-intent")).toHaveLength(1);
    renameSync(join(f.global.root, "missing-checkout"), f.workspace);
    await resumePendingMappings(f.global.db);
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(f.workspace);
    expect(localEntries(f.global.db, "mapping-failure")).toEqual([]);
    expect(localEntries(f.global.db, "mapping-intent")).toEqual([]);
  } finally { secondSource.close(); f.source.close(); }
}, 5000);

it("skips a malformed pending intent while resuming a healthy one", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    writeLocal(f.global.db, "mapping-intent", "invalid", null);
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await expect(resumePendingMappings(f.global.db)).resolves.toBeUndefined();
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(f.workspace);
    const failures = localEntries<{ error: string }>(f.global.db, "mapping-failure");
    expect(failures).toHaveLength(1);
    expect(failures[0].value.error).toMatch(/invalid pending mapping/i);
  } finally { f.source.close(); }
}, 5000);

it("import after verification is refused by the mapping fence", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    const batch = await incomingBatch();
    let attempted = false;
    let refusal: unknown;
    f.global.db.raw.function("attempt_incoming", () => {
      attempted = true;
      try { applyBatch(f.source, batch, { hubMachine: local, effects: createReplicaEffects(() => {}), now: Date.now(), sessionHome: () => null }); }
      catch (error) { refusal = error; }
      return 0;
    });
    f.global.db.exec("CREATE TRIGGER inject_import BEFORE INSERT ON roam_workspace_maps BEGIN SELECT attempt_incoming(); END");
    await mapWorkspace(f.global.db, f.input);
    expect(attempted).toBe(true);
    expect(refusal).toMatchObject({ retryable: true, storeKey: key });
    expect(f.source.prepare("SELECT id FROM sessions WHERE id = 'incoming-session'").get()).toBeUndefined();
  } finally { f.source.close(); }
}, 5000);

it("fenced replica refusal is retryable and names the store", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await mapWorkspace(f.global.db, f.input);
    const batch = await incomingBatch();
    let refusal: unknown;
    try { applyBatch(f.source, batch, { hubMachine: local, effects: createReplicaEffects(() => {}), now: Date.now(), sessionHome: () => null }); }
    catch (error) { refusal = error; }
    expect(refusal).toMatchObject({ code: "ROAM_MAPPING_FENCED", retryable: true, storeKey: key });
    expect(String(refusal)).toContain(key);
  } finally { f.source.close(); }
}, 5000);

it("local writes during mapping keep verification valid", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    mkdirSync(join(f.workspace, ".spider"), { recursive: true });
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try {
      assignStoreKey(target, key);
      const artifact = await exportBatch(f.peer, { after: 0, targetBytes: 1024 * 1024, batchId: "initial-copy" }, createExportPolicy((_path, origin) => ({ machineId: origin, reference: "unavailable" })));
      const now = Date.now();
      const batch = await validateBatch(artifact, { storeKey: key, senderMachine: remote, senderStream: artifact.header.senderStream, now });
      applyBatch(target, batch, { hubMachine: local, effects: createReplicaEffects(() => {}), now, sessionHome: () => null });
      target.exec("UPDATE roam_sessions SET state = 'active' WHERE session_id = 'remote-session'; UPDATE roam_meta SET capture_enabled = 1");
      const pending = mapWorkspace(f.global.db, f.input);
      target.exec("UPDATE sessions SET summary = 'local update' WHERE id = 'remote-session'");
      target.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('local-session',1,'active'); INSERT INTO sessions(id,started_at) VALUES ('local-session',2)");
      await pending;
      expect(target.prepare("SELECT summary FROM sessions WHERE id = 'remote-session'").get()).toEqual({ summary: "local update" });
      expect(target.prepare("SELECT id FROM sessions WHERE id = 'local-session'").get()).toEqual({ id: "local-session" });
      const replicaVersion = f.source.prepare("SELECT change_id FROM roam_versions WHERE entity = 'sessions' AND row_key = 'remote-session'").get();
      expect(target.prepare("SELECT change_id FROM roam_versions WHERE entity = 'sessions' AND row_key = 'remote-session'").get()).not.toEqual(replicaVersion);
      expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(f.workspace);
    } finally { target.close(); }
  } finally { f.source.close(); }
}, 5000);

it("mapping refuses publication if target no longer contains a replica version", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    try { target.prepare("DELETE FROM roam_versions WHERE entity = 'runs' AND row_key = 'task-one'").run(); }
    finally { target.close(); }
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow(/not contained/i);
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
  } finally { f.source.close(); }
}, 5000);

it("pending mappings resume after reopening the global store", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    f.global.db.exec("DROP TRIGGER fail_mapping");
    const reopened = openDbAt(f.global.db.raw.name, "global");
    try {
      await resumePendingMappings(reopened);
      expect(savedLegacyPath(reopened, f.input.repoKey, f.input.workspaceId)).toBe(f.workspace);
      const resolved = resolveSessionReplica(reopened, "remote-session")!;
      try { expect(resolved.db.prepare("SELECT task AS text FROM runs").all()).toEqual([{ text: "keep" }]); }
      finally { resolved.db.close(); }
    } finally { reopened.close(); }
  } finally { f.source.close(); }
}, 5000);

it("concurrent retries of the same mapping converge without duplicate changes", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    const outcomes = await Promise.allSettled([mapWorkspace(f.global.db, f.input), mapWorkspace(f.global.db, f.input)]);
    expect(outcomes.flatMap(outcome => outcome.status === "rejected" ? [String(outcome.reason)] : [])).toEqual([]);
    const resolved = resolveSessionReplica(f.global.db, "remote-session")!;
    try {
      expect(resolved.db.prepare("SELECT count(*) AS n FROM roam_changes").get()).toEqual(f.source.prepare("SELECT count(*) AS n FROM roam_changes").get());
      expect(resolved.db.prepare("SELECT task AS text FROM runs").all()).toEqual([{ text: "keep" }]);
    } finally { resolved.db.close(); }
  } finally { f.source.close(); }
}, 5000);

it("interrupted mapping resumes without duplicate changes", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const target = worktree(join(f.workspace, ".spider", "project.db"), f.global.root);
    target.prepare("INSERT INTO sessions(id, started_at, origin_machine) VALUES ('target-session', 1, ?)").run(local);
    const before = target.prepare("SELECT change_id FROM roam_changes ORDER BY change_id").all();
    target.close();
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await mapWorkspace(f.global.db, f.input);
    const targetSession = resolveSessionReplica(f.global.db, "target-session");
    expect(targetSession?.db.raw.name).toBe(join(f.workspace, ".spider", "project.db"));
    targetSession?.db.close();
    const resolved = resolveSessionReplica(f.global.db, "remote-session")!;
    try {
      expect(statSync(join(f.workspace, ".spider")).mode & 0o777).toBe(0o700);
      expect(statSync(resolved.db.raw.name).mode & 0o777).toBe(0o600);
      expect(resolved.db.prepare("SELECT change_id FROM roam_changes ORDER BY change_id").all()).toEqual(before);
      expect(resolved.db.prepare("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 1 });
    } finally { resolved.db.close(); }
  } finally { f.source.close(); }
}, 5000);

it("mapping is invisible until verification commits", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
    const resolved = resolveSessionReplica(f.global.db, "remote-session")!;
    try { expect(resolved.db.raw.name).toBe(replicaPath(f.global.db, key)); }
    finally { resolved.db.close(); }
  } finally { f.source.close(); }
}, 5000);

it("conflicting pending mapping is refused", async () => {
  const f = await interruptedFixture();
  try {
    await expect(mapWorkspace(f.global.db, f.input)).rejects.toThrow("interrupted");
    const other = join(f.global.root, "other");
    mkdirSync(other);
    await expect(mapWorkspace(f.global.db, { ...f.input, path: other })).rejects.toThrow(/pending/i);
    expect(existsSync(join(other, ".spider", "project.db"))).toBe(false);
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBeNull();
  } finally { f.source.close(); }
}, 5000);

it("repeated completed mapping is a no-op", async () => {
  const f = await interruptedFixture();
  try {
    f.global.db.exec("DROP TRIGGER fail_mapping");
    await mapWorkspace(f.global.db, f.input);
    const changes = f.global.db.prepare("SELECT total_changes() AS n").get();
    await mapWorkspace(f.global.db, f.input);
    expect(f.global.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(savedLegacyPath(f.global.db, f.input.repoKey, f.input.workspaceId)).toBe(f.workspace);
  } finally { f.source.close(); }
}, 5000);

const defaultGlobalRoot = paths.globalRoot;
function locatorFixture() {
  const global = createReplica("global", local); fixtures.push(global);
  claimMachineIdentity(global.root, local);
  paths.globalRoot = global.root;
  setGlobalDbPathForTests(global.db.raw.name);
  return global;
}
afterEach(() => { paths.globalRoot = defaultGlobalRoot; setGlobalDbPathForTests(null); vi.restoreAllMocks(); });

function nativeStore(file: string, scope: "repo" | "worktree") {
  return openDbAt(file, scope);
}

it("links existing native files and rejects a conflicting writable locator", async () => {
  const global = locatorFixture();
  const repo = gitFixture(global.root, "native");
  const commit = repo.rootCommit("first");
  const linked = join(global.root, "linked");
  repo.git(["worktree", "add", "--quiet", "--detach", linked, commit]);
  const first = resolveProject(repo.dir, { mode: "read-only" });
  const second = resolveProject(linked, { mode: "read-only" });
  nativeStore(first.dbPath, "worktree").close();
  nativeStore(second.dbPath, "worktree").close();
  const original = nativeStore(first.repoDbPath, "repo");
  try {
    const streamId = original.prepare("SELECT stream_id FROM roam_meta").pluck().get();
    const a = ensureNativeStoreLinks(global.db, first, local);
    const b = ensureNativeStoreLinks(global.db, second, local);
    expect(b.repo).toBe(a.repo);
    expect(b.worktree).not.toBe(a.worktree);
    expect(verifyStoreLink(global.db, a.repo)).toMatchObject({ file: first.repoDbPath, streamId });
    expect(resolveProject(linked, { mode: "read-only" }).storeKeys).toEqual(b);
    const reopened = openDbAt(global.db.raw.name, "global");
    try { expect(ensureNativeStoreLinks(reopened, first, local)).toEqual(a); }
    finally { reopened.close(); }
    const alternate = nativeStore(join(global.root, "alternate.db"), "repo");
    try { alternate.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(a.repo); }
    finally { alternate.close(); }
    await expect(mapRepository(global.db, { repoKey: a.repo.slice(5), dbFile: join(global.root, "alternate.db"), role: "hub" }))
      .rejects.toThrow(/different locator/);
    expect(roamStorePath(global.db, a.repo)).toBe(first.repoDbPath);
    const read = openRoamStoreReadOnly(global.db, a.repo);
    try { expect(read?.raw.name).toBe(first.repoDbPath); }
    finally { read?.close(); }
  } finally { original.close(); }
});

it.skipIf(process.platform === "win32").each([
  ["directory", 0o775], ["directory", 0o757], ["file", 0o664], ["file", 0o646],
  ["-wal", 0o664], ["-wal", 0o646], ["-shm", 0o664], ["-shm", 0o646],
  ["-journal", 0o664], ["-journal", 0o646],
] as const)("refuses a linked store with a writable %s (mode %i)", (part, mode) => {
  const global = locatorFixture(), directory = join(global.root, "native-store"), file = join(directory, "repo.db");
  const link = storeFixture(global.db, fixtureRepoKey, file);
  chmodSync(directory, 0o755); chmodSync(file, 0o644);
  const target = part === "directory" ? directory : part === "file" ? file : file + part;
  if (part.startsWith("-")) writeFileSync(target, "");
  chmodSync(target, mode);
  expect(() => linkVerifiedStore(global.db, link)).toThrow(/restrict.*permissions.*retry/i);
  expect(readStoreLink(global.db, fixtureRepoKey)).toBeUndefined();
});

it.skipIf(process.platform === "win32")("links a store with a 0755 parent and 0644 file", () => {
  const global = locatorFixture(), directory = join(global.root, "native-store"), file = join(directory, "repo.db");
  const link = storeFixture(global.db, fixtureRepoKey, file);
  chmodSync(directory, 0o755); chmodSync(file, 0o644);
  linkVerifiedStore(global.db, link);
  expect(verifyStoreLink(global.db, fixtureRepoKey)).toEqual(link);
});

it.skipIf(process.platform === "win32")("refuses an existing link after its file becomes writable by others", () => {
  const global = locatorFixture(), file = join(global.root, "native-store", "repo.db");
  const link = storeFixture(global.db, fixtureRepoKey, file);
  linkVerifiedStore(global.db, link);
  chmodSync(file, 0o666);
  expect(() => openRoamStoreReadOnly(global.db, fixtureRepoKey)?.close()).toThrow(/restrict.*permissions.*retry/i);
});

it("refuses zero inode values in a new or persisted store link", () => {
  const global = locatorFixture(), file = join(global.root, "native-store", "repo.db");
  const link = storeFixture(global.db, fixtureRepoKey, file);
  expect(() => linkVerifiedStore(global.db, { ...link, ino: "0" })).toThrow(/invalid roaming store link/i);
  linkVerifiedStore(global.db, link);
  global.db.prepare("UPDATE roam_store_links SET ino='0' WHERE store_key=?").run(fixtureRepoKey);
  expect(() => readStoreLink(global.db, fixtureRepoKey)).toThrow(/invalid roaming store link/i);
});

it("refuses a persisted folder association with inode zero", () => {
  const global = locatorFixture(), folder = join(global.root, "arrival"); mkdirSync(folder);
  registerLinkedFolder(global.db, folder);
  global.db.prepare("UPDATE roam_folder_associations SET ino='0' WHERE path=?").run(folder);
  expect(() => readFolderAssociation(global.db, folder)).toThrow(/invalid folder association/i);
});

it("refuses a folder proof when the filesystem reports inode zero", () => {
  const global = locatorFixture(), folder = join(global.root, "arrival"); mkdirSync(folder);
  const { association } = registerLinkedFolder(global.db, folder);
  const lstat = fs.lstatSync;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((path: PathLike, options?: unknown) => {
    const result = lstat(path, options as { bigint: true });
    if (path !== folder || !options || !(options as { bigint?: boolean }).bigint) return result;
    return new Proxy(result, { get(target, property, receiver) {
      return property === "ino" ? 0n : Reflect.get(target, property, receiver);
    } });
  }) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  expect(() => verifyAssociatedFolder({ ...association, ino: "0" })).toThrow(/folder association no longer matches/i);
});

it("refuses to publish native links on a box", async () => {
  const global = locatorFixture(), repo = gitFixture(global.root, "native");
  const project = resolveProject(repo.dir, { mode: "read-only" });
  nativeStore(project.dbPath, "worktree").close();
  nativeStore(project.repoDbPath, "repo").close();
  writeRoamMachineRole(global.db, { version: 1, role: "box", machineId: local, hubMachineId: remote });
  expect(() => ensureNativeStoreLinks(global.db, project, local)).toThrow(/box.*native/i);
  await expect(mapRepository(global.db, { repoKey: "fixture-repo", dbFile: project.repoDbPath, role: "hub" })).rejects.toThrow(/box.*native/i);
  expect(readStoreLink(global.db, "repo:fixture-repo")).toBeUndefined();
});

it("links only a private snapshot for an explicitly mapped box DB file", async () => {
  const global = locatorFixture();
  const file = join(global.root, "approved.db"), key = "repo:explicit";
  const source = nativeStore(file, "repo");
  try {
    source.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('first','insight','snapshot row','active','user',1)");
    const streamId = source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
    const original = readUpgrade(source);
    const input = { repoKey: "explicit", dbFile: file, role: "box" } as const;
    await mapRepository(global.db, input);
    const link = verifyStoreLink(global.db, key);
    expect(link).toMatchObject({ file: replicaPath(global.db, key), storage: "private", streamId });
    const installed = openDb(link.file, { fileMustExist: true });
    try {
      expect(readUpgrade(installed).instance).toBe(scopedFileIdentity(link.file).instance);
      expect(readUpgrade(installed).instance).not.toBe(original.instance);
      expect(() => assertPlannedStore(global.db, key, installed)).not.toThrow();
    } finally { installed.close(); }
    expect(readUpgrade(source)).toEqual(original);
    expect(ensurePrivateStoreLink(global.db, key, local)).toEqual(link);
    expect(source.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBeNull();
    source.exec("UPDATE memory SET content='after snapshot'");
    await mapRepository(global.db, input);
    const read = openRoamStoreReadOnly(global.db, key);
    try { expect(read?.prepare("SELECT content FROM memory").pluck().all()).toEqual(["snapshot row"]); }
    finally { read?.close(); }
    expect(global.db.prepare("SELECT count(*) FROM roam_folder_associations").pluck().get()).toBe(0);
  } finally { source.close(); }
});

it("rejects a copied source proof before authorizing a box snapshot", async () => {
  const global = locatorFixture(), file = join(global.root, "copy.db");
  const source = nativeStore(join(global.root, "original.db"), "repo");
  try { await source.raw.backup(file); }
  finally { source.close(); }
  await expect(mapRepository(global.db, { repoKey: "copied", dbFile: file, role: "box" })).rejects.toThrow(/proof/i);
  expect(readStoreLink(global.db, "repo:copied")).toBeUndefined();
});

it("retries private store creation after an interrupted migration", () => {
  const global = locatorFixture();
  const key = "repo:interrupted";
  vi.spyOn(migration, "migrate").mockImplementationOnce(() => { throw new Error("migration interrupted"); });
  expect(() => ensurePrivateStoreLink(global.db, key, local)).toThrow("migration interrupted");
  expect(readStoreLink(global.db, key)).toBeUndefined();
  const link = ensurePrivateStoreLink(global.db, key, local);
  expect(verifyStoreLink(global.db, key)).toEqual(link);
  const store = openDbAt(link.file, "repo");
  try {
    store.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('retry','insight','usable','active','user',1)");
    expect(store.prepare("SELECT content FROM memory WHERE uuid='retry'").pluck().get()).toBe("usable");
  } finally { store.close(); }
});

it("reuses an existing private replica without changing its stream", async () => {
  const global = locatorFixture();
  const key = "repo:fixture-repo", file = replicaPath(global.db, key);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const replica = openDbAt(file, "repo", { allowRoamStoreCreation: true });
  assignStoreKey(replica, key);
  const streamId = replica.prepare("SELECT stream_id FROM roam_meta").pluck().get();
  replica.close();
  expect(readStoreLink(global.db, key)).toBeUndefined();
  expect(ensurePrivateStoreLink(global.db, key, local)).toMatchObject({ file, streamId, storage: "private" });
  expect(verifyStoreLink(global.db, key)).toMatchObject({ file, streamId, storage: "private" });
});

it("refuses a directory at the DB-file map boundary", async () => {
  const global = locatorFixture();
  await expect(mapRepository(global.db, { repoKey: "explicit", dbFile: global.root, role: "hub" }))
    .rejects.toThrow("Pass a repo DB file: spider roam repo map <repo-key> <local-store>.");
});


it.each(["startup recovery", "an explicit retry"] as const)("recovers a private snapshot whose locator publication failed via %s", async recovery => {
  const global = locatorFixture();
  const file = join(global.root, "approved.db"), key = "repo:explicit";
  const source = nativeStore(file, "repo");
  source.close();
  const prepare = global.db.prepare.bind(global.db);
  const fail = vi.spyOn(global.db, "prepare").mockImplementation(sql => {
    if (sql.startsWith("INSERT INTO roam_store_links")) throw new Error("publication interrupted");
    return prepare(sql);
  });
  try {
    await expect(mapRepository(global.db, { repoKey: "explicit", dbFile: file, role: "box" }))
      .rejects.toThrow("publication interrupted");
  } finally { fail.mockRestore(); }
  expect(readStoreLink(global.db, key)).toBeUndefined();
  expect(() => openRoamStoreReadOnly(global.db, key)).toThrow(/pending private store snapshot/i);
  // The intent names the verified private snapshot, not an instruction to
  // take a second snapshot from a path which might now name different bytes.
  renameSync(file, file + ".original");
  if (recovery === "startup recovery") await resumePendingMappings(global.db);
  else await mapRepository(global.db, { repoKey: "explicit", dbFile: file, role: "box" });
  expect(verifyStoreLink(global.db, key)).toMatchObject({ file: replicaPath(global.db, key), storage: "private" });
  expect(localEntries(global.db, "mapping-intent")).toHaveLength(0);
});


it.each(["missing", "replaced"] as const)("finishes a pending box snapshot when its symlinked source is %s", async state => {
  const global = locatorFixture();
  const directory = join(global.root, "source folder"), alias = join(global.root, "source-alias");
  mkdirSync(directory);
  symlinkSync(directory, alias, process.platform === "win32" ? "junction" : "dir");
  const file = join(directory, "approved.db"), viaAlias = join(alias, "approved.db"), key = "repo:symlink-retry";
  const source = nativeStore(file, "repo");
  try { source.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('before','insight','saved snapshot','active','user',1)"); }
  finally { source.close(); }
  const prepare = global.db.prepare.bind(global.db);
  const fail = vi.spyOn(global.db, "prepare").mockImplementation(sql => {
    if (sql.startsWith("INSERT INTO roam_store_links")) throw new Error("publication interrupted");
    return prepare(sql);
  });
  try {
    await expect(mapRepository(global.db, { repoKey: "symlink-retry", dbFile: viaAlias, role: "box" })).rejects.toThrow("publication interrupted");
  } finally { fail.mockRestore(); }
  renameSync(file, file + ".original");
  if (state === "replaced") writeFileSync(file, "different file");
  await mapRepository(global.db, { repoKey: "symlink-retry", dbFile: viaAlias, role: "box" });
  expect(verifyStoreLink(global.db, key)).toMatchObject({ file: replicaPath(global.db, key), storage: "private" });
  const read = openRoamStoreReadOnly(global.db, key);
  try { expect(read?.prepare("SELECT content FROM memory WHERE uuid='before'").pluck().get()).toBe("saved snapshot"); }
  finally { read?.close(); }
  expect(localEntries(global.db, "mapping-intent")).toHaveLength(0);
});

it("tells readers the exact command to finish a pending private snapshot", async () => {
  const global = locatorFixture(), directory = join(global.root, "source folder"), file = join(directory, "approved.db");
  mkdirSync(directory);
  nativeStore(file, "repo").close();
  const prepare = global.db.prepare.bind(global.db);
  const fail = vi.spyOn(global.db, "prepare").mockImplementation(sql => {
    if (sql.startsWith("INSERT INTO roam_store_links")) throw new Error("publication interrupted");
    return prepare(sql);
  });
  try { await expect(mapRepository(global.db, { repoKey: "quoted-repo", dbFile: file, role: "box" })).rejects.toThrow("publication interrupted"); }
  finally { fail.mockRestore(); }
  const command = `spider roam repo map 'quoted-repo' '${file}'`;
  expect(() => openRoamStoreReadOnly(global.db, "repo:quoted-repo")).toThrow(command);
  expect(() => ensurePrivateStoreLink(global.db, "repo:quoted-repo", local)).toThrow(command);
  expect(() => cancelMapping(global.db, "repo:quoted-repo")).toThrow(command);
});

it("keeps established checkout-map keys that have not assigned the DBs yet", () => {
  const global = locatorFixture(), repo = gitFixture(global.root, "mapped");
  const project = resolveProject(repo.dir, { mode: "read-only" });
  const repoKey = "fixture-existing", workspaceId = "fixture-worktree";
  global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run(repoKey, repo.dir);
  global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run(repoKey, workspaceId, repo.dir);
  nativeStore(project.dbPath, "worktree").close();
  nativeStore(project.repoDbPath, "repo").close();
  expect(ensureNativeStoreLinks(global.db, project, local)).toEqual({ repo: "repo:fixture-existing", worktree: "worktree:fixture-existing:fixture-worktree" });
});


it("does not assign a repo key to a worktree DB file", async () => {
  const global = locatorFixture(), file = join(global.root, "worktree.db");
  const store = nativeStore(file, "worktree");
  try {
    await expect(mapRepository(global.db, { repoKey: "explicit", dbFile: file, role: "hub" })).rejects.toThrow(/memory/);
    expect(store.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBeNull();
  } finally { store.close(); }
});

it("does not snapshot an external repo store while it is capturing", async () => {
  const global = locatorFixture(), file = join(global.root, "approved.db"), key = "repo:explicit";
  const store = nativeStore(file, "repo");
  try {
    store.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(key);
    await expect(mapRepository(global.db, { repoKey: "explicit", dbFile: file, role: "box" })).rejects.toThrow(/stop roaming capture/i);
    expect(readStoreLink(global.db, key)).toBeUndefined();
    expect(existsSync(replicaPath(global.db, key))).toBe(false);
  } finally { store.close(); }
});


it("does not assign a key at another store's private path", async () => {
  const global = locatorFixture(), key = "repo:explicit", file = replicaPath(global.db, "repo:different");
  const store = openDbAt(file, "repo", { allowRoamStoreCreation: true });
  try {
    await expect(mapRepository(global.db, { repoKey: "explicit", dbFile: file, role: "hub" })).rejects.toThrow();
    expect(store.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBeNull();
    expect(readStoreLink(global.db, key)).toBeUndefined();
  } finally { store.close(); }
});


it.each(["original", "replaced"] as const)("keeps the legacy fence's proof of the %s destination", async mode => {
  const global = locatorFixture();
  const key = "repo:fixture-repo", checkout = join(global.root, "checkout"), file = join(checkout, ".spider", "repo.db");
  const native = nativeStore(file, "repo");
  try { native.prepare("UPDATE roam_meta SET store_key=?").run(key); }
  finally { native.close(); }
  const { dev, ino } = statSync(file, { bigint: true });
  mkdirSync(dirname(replicaPath(global.db, key)), { recursive: true, mode: 0o700 });
  const replica = openDbAt(replicaPath(global.db, key), "repo", { allowRoamStoreCreation: true });
  try {
    assignStoreKey(replica, key);
    fenceReplicaForMapping(replica, key, { file, device: String(dev), inode: String(ino), clearOnCancel: false });
  } finally { replica.close(); }
  global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("fixture-repo", checkout);
  writeLocal(global.db, "mapping-redirect", key, file);
  if (mode === "replaced") {
    renameSync(file, file + ".original");
    copyFileSync(file + ".original", file);
  }
  const mapped = mapRepository(global.db, { repoKey: "fixture-repo", dbFile: file, role: "hub" });
  if (mode === "original") {
    await mapped;
    expect(verifyStoreLink(global.db, key)).toMatchObject({ file, storage: "native", dev: String(dev), ino: String(ino) });
  } else {
    await expect(mapped).rejects.toThrow(/mapping fence target/i);
    expect(readStoreLink(global.db, key)).toBeUndefined();
  }
});
