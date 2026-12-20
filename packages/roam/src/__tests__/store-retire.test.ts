import { createHash } from "node:crypto";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openSqliteRaw } from "@spider/db-core";
import { canonicalJson } from "../deploy-wire";
import { setAdmission } from "../deploy-admission";
import { collectOffline } from "../ledger-upgrade-inventory";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { retireStores } from "../store-retire";
import { main } from "../cli";

const machine = "11111111-1111-4111-8111-111111111111";
const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function fixture(kind: "absent-registration" | "stub-store" = "absent-registration", privateStore = false) {
  const global = createReplica("global", machine);
  const anchor = join(global.root, "anchor");
  mkdirSync(anchor);
  const project = join(anchor, "deleted");
  const dbPath = privateStore ? join(global.root, "roam", "stores", "stub.db") : join(project, ".spider", "project.db");
  if (kind === "stub-store") {
    mkdirSync(project, { recursive: true });
    mkdirSync(privateStore ? join(global.root, "roam", "stores") : join(project, ".spider"), { recursive: true });
    const stub = openSqliteRaw(dbPath);
    stub.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); CREATE TABLE todos(id INTEGER PRIMARY KEY, done INTEGER NOT NULL); PRAGMA user_version=13");
    stub.close();
  }
  mkdirSync(join(global.root, "roam"), { recursive: true, mode: 0o700 });
  writeFileSync(join(global.root, "roam", "config.json"), "{}", { mode: 0o600 });
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
    .run(project, project, dbPath);
  const row = global.db.prepare("SELECT * FROM projects WHERE project_key=?").get(project);
  const rowDigest = createHash("sha256").update(canonicalJson(row)).digest("hex");
  const entry = { kind, projectKey: project, dbPath, realPath: project, rowDigest };
  global.db.close();
  renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const expectFile = join(global.root, "expect.json");
  writeFileSync(expectFile, canonicalJson([entry]), { mode: 0o600 });
  const catalog = join(global.root, "spider.db");
  const edit = (sql: string, ...args: unknown[]) => {
    const db = openSqliteRaw(catalog, { fileMustExist: true });
    try { db.prepare(sql).run(...args); } finally { db.close(); }
  };
  const rows = (sql: string, ...args: unknown[]) => {
    const db = openSqliteRaw(catalog, { fileMustExist: true });
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  };
  return { root: global.root, anchor, project, dbPath, expectFile, entry, edit, rows };
}

it("previews an absent project without changing the catalog", async () => {
  const f = fixture(), catalog = join(f.root, "spider.db");
  const before = readFileSync(catalog);
  const plan = await retireStores({ root: f.root, expectFile: f.expectFile });
  expect(plan.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(plan.entries).toHaveLength(1);
  expect(readFileSync(catalog)).toEqual(before);
  expect(existsSync(`${catalog}-wal`)).toBe(false);
  expect(existsSync(`${catalog}-shm`)).toBe(false);
});

it("refuses an absent registration when its root is still present", async () => {
  const f = fixture(); mkdirSync(f.project);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it.each(["binding", "route"] as const)("refuses a %s reference without deleting it", async reference => {
  const f = fixture();
  if (reference === "binding") f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "s", f.project);
  else f.edit("INSERT INTO run_routes VALUES (?,?,?)", "r", "s", f.dbPath);
  await expect(retireStores(f)).rejects.toThrow(reference);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses the whole set when a path is protected", async () => {
  const f = fixture(), protectFile = join(f.root, "protect.txt");
  writeFileSync(protectFile, `# protected root\n${f.root}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).rejects.toThrow("protected-path");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses a changed row or an incorrect plan digest at confirmation", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, confirm: "0".repeat(64) })).rejects.toThrow("plan-drift");
  f.edit("UPDATE projects SET name='changed' WHERE project_key=?", f.project);
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("requires closed enrolled admission before confirmation", async () => {
  const f = fixture(), preview = await retireStores(f);
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("admission");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(result.audit).toBeTruthy();
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
});

it("retires an empty stub without removing the file or rediscovering it", async () => {
  const f = fixture("stub-store"), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(existsSync(f.dbPath)).toBe(true);
  expect(result.audit).toBeTruthy();
  expect(statSync(result.audit!).mode & 0o777).toBe(0o600);
  const audit = JSON.parse(readFileSync(result.audit!, "utf8"));
  expect(JSON.stringify(audit)).toContain(f.project);
  const scratch = mkdtempSync(join(dirname(f.root), "collector-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const collected = collectOffline({ version: 1, machine, globalRoot: f.root, projects: [], repos: [], transcriptRoots: [], additional: [] },
    { cohort: "fixture", scratchRoot: scratch, format: 2 });
  expect(collected.files.some(file => file.path === f.dbPath)).toBe(false);
  const relevant = [...collected.errors, ...collected.files.flatMap(file => file.errors.map(error => ({ ...error, path: file.path })))];
  expect(relevant.filter(issue => ["not-declared", "missing"].includes(issue.code) &&
    (issue.path === f.dbPath || issue.path === f.project))).toEqual([]);
  expect(collected.errors.filter(issue => issue.code === "unverified-session-binding")).toEqual([]);
  expect(readdirSync(join(f.root, "roam"))).toContain("store-retire-audit");
});

it("holds an absence proof when an ancestor crosses a device boundary", async () => {
  const f = fixture();
  const original = fs.lstatSync;
  vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
    const result = original(path, options as never);
    if (path !== f.anchor) return result;
    return Object.assign(Object.create(Object.getPrototypeOf(result)), result, { dev: Number(result.dev) + 1 });
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores(f)).rejects.toThrow("mount-boundary");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses an ancestor replaced after preview", async () => {
  const f = fixture(), preview = await retireStores(f);
  renameSync(f.anchor, `${f.anchor}-old`);
  mkdirSync(f.anchor);
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses stubs inside the collector's private scan without deleting the file", async () => {
  const f = fixture("stub-store", true);
  await expect(retireStores(f)).rejects.toThrow("private");
  expect(existsSync(f.dbPath)).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it.each([
  ["sessions", "INSERT INTO sessions VALUES ('session')"],
  ["open todos", "INSERT INTO todos VALUES (1,0)"],
  ["unknown todo states", "INSERT INTO todos VALUES (1,2)"],
  ["ledger rows", "CREATE TABLE ledger_events (id TEXT); INSERT INTO ledger_events VALUES ('event')"],
  ["captured ledger changes", "CREATE TABLE roam_changes (entity TEXT); INSERT INTO roam_changes VALUES ('ledger_events')"],
])("refuses a stub with %s", async (_label, sql) => {
  const f = fixture("stub-store");
  await retireStores(f);
  const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec(sql); } finally { db.close(); }
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("retires the selected linked rows but preserves unrelated links", async () => {
  const f = fixture();
  const work = "worktree:fixture:workspace", repo = "repo:fixture";
  const repoFile = join(f.root, "kept-repo.db");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", work, f.dbPath, "native", machine, run, "1", "11");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", repo, repoFile, "native", machine, run, "1", "12");
  f.edit("INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)", f.project, "1", "11", null, work, repo);
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "fixture", "workspace", f.project);
  const redirect = `spider-local:mapping-redirect:${JSON.stringify([work, f.dbPath])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", redirect);
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
  expect(f.rows("SELECT path FROM roam_workspace_maps")).toEqual([]);
  expect(f.rows("SELECT path FROM roam_folder_associations")).toEqual([]);
  expect(f.rows("SELECT store_key FROM roam_store_links")).toEqual([{ store_key: repo }]);
  expect(f.rows("SELECT peer_stream FROM roam_cursors WHERE peer_machine='' ")).toEqual([]);
  const audit = readFileSync(result.audit!, "utf8");
  expect(audit).toContain(redirect.replaceAll('"', '\\"'));
  expect(audit).toContain(work);
  expect(audit).toContain(f.project);
});

it("syncs a full audit while the deletion is still uncommitted", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  let observed = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (existsSync(auditDir)) {
      for (const name of readdirSync(auditDir)) {
        const bytes = readFileSync(join(auditDir, name), "utf8");
        if (!bytes) continue;
        const audit = JSON.parse(bytes);
        expect(JSON.stringify(audit)).toContain(f.project);
        expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
        observed = true;
      }
    }
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(observed).toBe(true);
  expect(result.audit).toBeTruthy();
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
});

it("rolls back if the audit file is replaced during sync", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  let replaced = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (!replaced && existsSync(auditDir)) {
      const files = readdirSync(auditDir);
      if (files.length) {
        const file = join(auditDir, files[0]);
        renameSync(file, `${file}.old`);
        writeFileSync(file, "{}", { mode: 0o600 });
        replaced = true;
      }
    }
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("audit-changed");
  expect(replaced).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("rolls back if the audit bytes change in place during sync", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  let changed = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (!changed && existsSync(auditDir)) {
      const files = readdirSync(auditDir);
      if (files.length) {
        const file = join(auditDir, files[0]), size = statSync(file).size;
        writeFileSync(file, Buffer.alloc(size, 0x78));
        changed = true;
      }
    }
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("audit-changed");
  expect(changed).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("rolls back every deletion if the audit cannot be synced", async () => {
  const f = fixture(), second = join(f.anchor, "second"), secondDb = join(second, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", second, second, secondDb);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", second)[0];
  const entry = { kind: "absent-registration", projectKey: second, realPath: second, dbPath: secondDb,
    rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") };
  writeFileSync(f.expectFile, canonicalJson([f.entry, entry]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (existsSync(auditDir) && readdirSync(auditDir).length) throw Error("fixture-audit-fsync");
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("fixture-audit-fsync");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(2);
});

it("retires exactly two selected registrations and preserves an unrelated one", async () => {
  const f = fixture(), second = join(f.anchor, "second"), other = join(f.anchor, "other");
  const secondDb = join(second, ".spider", "project.db"), otherDb = join(other, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", second, second, secondDb);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", other, other, otherDb);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", second)[0];
  const entry = { kind: "absent-registration", projectKey: second, realPath: second, dbPath: secondDb,
    rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") };
  writeFileSync(f.expectFile, canonicalJson([f.entry, entry]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT project_key FROM projects")).toEqual([{ project_key: other }]);
  const audit = readFileSync(result.audit!, "utf8");
  expect(audit).toContain(f.project);
  expect(audit).toContain(second);
  expect(audit).not.toContain(other);
});

it("removes a missing registration from real collector discovery", async () => {
  const f = fixture();
  mkdirSync(join(f.root, "roam", "stores"), { recursive: true });
  const scratch = mkdtempSync(join(dirname(f.root), "collector-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const sources = { version: 1 as const, machine, globalRoot: f.root, projects: [], repos: [], transcriptRoots: [], additional: [] };
  const collect = () => collectOffline(sources, { cohort: "fixture", scratchRoot: scratch, format: 2 });
  const before = collect();
  expect(before.files.find(file => file.path === f.dbPath)?.errors.map(error => error.code)).toContain("missing");
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  const after = collect();
  expect(after.files.some(file => file.path === f.dbPath || file.path === join(f.project, ".spider", "repo.db"))).toBe(false);
  expect(after.errors.filter(error => ["missing", "not-declared"].includes(error.code) && error.path === f.project)).toEqual([]);
  expect(after.errors.filter(error => error.code === "unverified-session-binding")).toEqual([]);
});

it("refuses a nested workspace mapping that still references the removed root", async () => {
  const f = fixture();
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "repo", "other", join(f.project, "nested"));
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses an independent store link under a removed project", async () => {
  const f = fixture(), other = join(f.project, "nested", ".spider", "project.db");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:other:workspace", other, "native", machine, run, "1", "12");
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT store_key FROM roam_store_links")).toHaveLength(1);
});

it("refuses a managed placement referencing a selected worktree key", async () => {
  const f = fixture(), key = "worktree:fixture:workspace";
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "fixture", "workspace", f.project);
  const stream = `spider-local:relocate-managed:${JSON.stringify(["session", { version: 1, cwd: f.project, stores: [key, "repo:fixture"] }])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", stream);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("binds a preview to the actual catalog, not just equivalent rows", async () => {
  const first = fixture(), second = fixture();
  copyFileSync(join(first.root, "spider.db"), join(second.root, "spider.db"));
  const a = await retireStores(first);
  const b = await retireStores({ root: second.root, expectFile: first.expectFile });
  expect(b.digest).not.toBe(a.digest);
  await setAdmission(second.root, run, "closed");
  await expect(retireStores({ root: second.root, expectFile: first.expectFile, confirm: a.digest })).rejects.toThrow();
  expect(second.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("does not remove an unrelated redirect under a selected project", async () => {
  const f = fixture();
  const other = join(f.project, "another", ".spider", "project.db");
  const redirect = `spider-local:mapping-redirect:${JSON.stringify(["worktree:other:workspace", other])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", redirect);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT peer_stream FROM roam_cursors WHERE peer_machine='' ")).toEqual([{ peer_stream: redirect }]);
});

it.each(["binding", "route"] as const)("refuses a noncanonical %s reference to the selected path", async reference => {
  const f = fixture();
  if (reference === "binding") f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "s", `${f.project}/.`);
  else f.edit("INSERT INTO run_routes VALUES (?,?,?)", "r", "s", `${f.dbPath}/../project.db`);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("does not silently cascade into an unobserved table", async () => {
  const f = fixture();
  f.edit("CREATE TABLE extra_refs(project_key TEXT REFERENCES projects(project_key) ON DELETE CASCADE)");
  f.edit("INSERT INTO extra_refs VALUES (?)", f.project);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM extra_refs")).toEqual([{ project_key: f.project }]);
});

it("preserves a repo independently discovered by a surviving project", async () => {
  const f = fixture(), common = join(f.root, "common"), other = join(f.anchor, "other");
  mkdirSync(join(common, "spider"), { recursive: true });
  const repoPath = join(common, "spider", "repo.db"), repo = openSqliteRaw(repoPath);
  try { repo.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('history')"); } finally { repo.close(); }
  f.edit("UPDATE projects SET git_common_dir=? WHERE project_key=?", common, f.project);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES (?,?,?,?,1,1)", other, other, join(other, ".spider", "project.db"), common);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") }]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  expect(existsSync(repoPath)).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toEqual([{ project_key: other }]);
});

it("does not count a private-pair project as native repo discovery", async () => {
  const f = fixture(), common = join(f.root, "common"), other = join(f.anchor, "other"), otherDb = join(other, ".spider", "project.db");
  mkdirSync(join(common, "spider"), { recursive: true });
  const repo = openSqliteRaw(join(common, "spider", "repo.db"));
  try { repo.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('history')"); } finally { repo.close(); }
  f.edit("UPDATE projects SET git_common_dir=? WHERE project_key=?", common, f.project);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,repo_key,git_common_dir,created_at,last_seen_at) VALUES (?,?,?,'shared',?,1,1)", other, other, otherDb, common);
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:shared:workspace", otherDb, "private", machine, run, "1", "11");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "repo:shared", join(f.root, "private-repo.db"), "private", machine, run, "1", "12");
  f.edit("INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)", other, "1", "11", common, "worktree:shared:workspace", "repo:shared");
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(2);
});

it("does not hide a present repository store when retiring an empty stub", async () => {
  const f = fixture("stub-store"), repoPath = join(f.project, ".spider", "repo.db");
  const repo = openSqliteRaw(repoPath);
  try { repo.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('history')"); } finally { repo.close(); }
  await expect(retireStores(f)).rejects.toThrow();
  expect(existsSync(repoPath)).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it.each(["location", "redirect", "intent"] as const)("refuses a %s reference to a selected repository map", async kind => {
  const f = fixture(), key = "repo:shared", target = join(f.root, "other-repo.db");
  f.edit("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)", "shared", f.project);
  if (kind === "location") f.edit("INSERT INTO roam_locations(session_id,stores_json) VALUES (?,?)", "s", JSON.stringify([key]));
  else {
    const value = kind === "redirect" ? target : { store_key: key, target_path: target };
    const stream = `spider-local:mapping-${kind === "redirect" ? "redirect" : "intent"}:${JSON.stringify([key, value])}`;
    f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", stream);
  }
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT repo_key FROM roam_repo_maps")).toHaveLength(1);
});

it("does not delete a repository map shared with another registration", async () => {
  const f = fixture(), other = join(f.anchor, "other"), otherDb = join(other, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,repo_key,created_at,last_seen_at) VALUES (?,?,?,'shared',1,1)", other, other, otherDb);
  f.edit("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)", "shared", f.project);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT repo_key FROM roam_repo_maps")).toEqual([{ repo_key: "shared" }]);
});

it("refuses a WAL write that races the catalog snapshot and transaction", async () => {
  const f = fixture(), catalog = join(f.root, "spider.db");
  f.edit("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('memory','test','before',1)");
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const original = fs.lstatSync;
  let calls = 0, writer: ReturnType<typeof openSqliteRaw> | undefined;
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    const result = original(name, options as never);
    if (name === catalog && ++calls === 5) {
      writer = openSqliteRaw(catalog, { fileMustExist: true });
      writer.prepare("UPDATE global_memory SET content='after' WHERE uuid='memory'").run();
    }
    return result;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { writer?.close(); vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("catalog-changed");
  expect(writer).toBeDefined();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses a reference added after preview", async () => {
  const f = fixture(), preview = await retireStores(f);
  f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("binding");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("binds the protection file contents between preview and confirmation", async () => {
  const f = fixture(), protectFile = join(f.root, "protect.txt");
  writeFileSync(protectFile, "# no protected entries\n", { mode: 0o600 });
  const preview = await retireStores({ ...f, protectFile });
  writeFileSync(protectFile, "# a different reviewed list\n", { mode: 0o600 });
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, protectFile, confirm: preview.digest })).rejects.toThrow("plan-drift");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("retains an optional external evidence digest in the audit", async () => {
  const f = fixture(), evidenceDigest = "d".repeat(64);
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, evidenceDigest }]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(readFileSync(result.audit!, "utf8")).toContain(evidenceDigest);
});

it("refuses the whole selected set if any member is protected", async () => {
  const f = fixture(), second = join(f.anchor, "second"), secondDb = join(second, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", second, second, secondDb);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", second)[0];
  const entry = { kind: "absent-registration", projectKey: second, realPath: second, dbPath: secondDb,
    rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") };
  writeFileSync(f.expectFile, canonicalJson([f.entry, entry]), { mode: 0o600 });
  const protectFile = join(f.root, "protect.txt");
  writeFileSync(protectFile, `${second}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).rejects.toThrow("protected-path");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(2);
});

it("dispatches retire through the CLI and rejects duplicate flags", async () => {
  const f = fixture();
  const prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  const args = ["roam", "stores", "retire", "--expect", f.expectFile];
  expect(await main(args, io)).toBe(0);
  const preview = JSON.parse(out);
  expect(preview.entries[0].projectKey).toBe(f.project);
  expect(preview.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(await main([...args, "--expect", f.expectFile], io)).toBe(2);
  await setAdmission(f.root, run, "closed");
  out = ""; err = "";
  expect(await main([...args, "--confirm", preview.digest], io)).toBe(0);
  expect(JSON.parse(out).audit).toBeTruthy();
  expect(err).toBe("");
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
});
