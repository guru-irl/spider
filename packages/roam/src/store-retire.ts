import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openSqliteRaw } from "@spider/db-core";
import type Database from "better-sqlite3";
import { canonicalJson, strictFleetJson } from "./deploy-wire";
import { deployEnrolled, readAdmission } from "./deploy-admission";
import { withMaintenanceLock } from "./maintenance";
import { databaseBytes } from "./ledger-upgrade-inventory";

export type RetireOptions = { root: string; expectFile: string; protectFile: string; confirm?: string };
export type RetireEntry = { kind: "absent-registration" | "stub-store"; projectKey: string; dbPath: string; realPath: string; rowDigest: string; evidenceDigest?: string };
type Row = Record<string, unknown>;
type SavedRow = { id: number; row: Row };
type Table = { columns: string[]; rows: SavedRow[] } | null;
type CatalogSource = { path: string; dev: string; ino: string; size: number; sha256: string };
type Plan = { version: 1; source: CatalogSource; schema: string; entries: readonly RetireEntry[]; protection: { file: string; sha256: string; paths: string[] };
  observations: unknown[]; catalog: Record<string, string>; removed: Record<string, SavedRow[]> };
export type RetireResult = { digest: string; entries: readonly RetireEntry[]; plan: Plan; audit?: string };

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = (value: unknown) => hash(canonicalJson(value));
const inside = (parent: string, child: string) => {
  const part = relative(parent, child);
  return part === "" || !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
};
function path(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\u0000-\u001f\u007f]/.test(value);
}
function readInput(file: string, limit: number): Buffer {
  if (!path(file) || realpathSync(file) !== file) throw Error("input-invalid");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid?.() ?? -1) ||
        (before.mode & 0o077n) !== 0n || before.size > BigInt(limit)) throw Error("input-unsafe");
    const bytes = readFileSync(fd), after = fstatSync(fd, { bigint: true }), current = lstatSync(file, { bigint: true });
    if (BigInt(bytes.length) !== before.size || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        current.dev !== before.dev || current.ino !== before.ino || current.nlink !== 1n || current.mode !== before.mode || current.uid !== before.uid) throw Error("input-changed");
    return bytes;
  } finally { closeSync(fd); }
}
function expected(file: string): RetireEntry[] {
  const bytes = readInput(file, 4 * 1024 * 1024), input = strictFleetJson(bytes);
  if (!Array.isArray(input) || !input.length || input.length > 10000 || bytes.toString("utf8") !== canonicalJson(input)) throw Error("expect-invalid");
  const entries = input.map((item): RetireEntry => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw Error("expect-invalid");
    const fields = Object.keys(item).sort().join(",");
    if (fields !== "dbPath,kind,projectKey,realPath,rowDigest" && fields !== "dbPath,evidenceDigest,kind,projectKey,realPath,rowDigest") throw Error("expect-invalid");
    const e = item as RetireEntry;
    if (!(e.kind === "absent-registration" || e.kind === "stub-store") || !path(e.projectKey) || !path(e.realPath) || !path(e.dbPath) ||
        !inside(e.projectKey, e.realPath) || !/^[a-f0-9]{64}$/.test(e.rowDigest) ||
        e.evidenceDigest !== undefined && !/^[a-f0-9]{64}$/.test(e.evidenceDigest)) throw Error("expect-invalid");
    return e;
  });
  if (new Set(entries.map(e => e.projectKey)).size !== entries.length || new Set(entries.map(e => e.dbPath)).size !== entries.length) throw Error("expect-duplicate");
  return entries;
}
function canonicalCandidate(value: string): { canonical: string; ancestor: string } {
  let ancestor = value;
  for (;;) {
    try { lstatSync(ancestor); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw Error("protect-invalid");
      ancestor = parent;
    }
  }
  const real = realpathSync(ancestor);
  return { canonical: resolve(real, relative(ancestor, value)), ancestor: real };
}
function caseInsensitiveVolume(ancestor: string): boolean {
  let current = ancestor;
  for (;;) {
    const parent = dirname(current);
    if (parent === current || lstatSync(current).dev !== lstatSync(parent).dev) return true;
    const name = basename(current), changed = name.replace(/[A-Za-z]/, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
    if (changed !== name) {
      try {
        const original = lstatSync(current), alternate = lstatSync(join(parent, changed));
        return original.dev === alternate.dev && original.ino === alternate.ino;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
    current = parent;
  }
}
const foldPath = (value: string) => value.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
function protection(file: string, entries: readonly RetireEntry[]): Plan["protection"] {
  if (!file) throw Error("protect-required");
  const bytes = readInput(file, 4 * 1024 * 1024);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const raw = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  if (raw.some(item => !path(item))) throw Error("protect-invalid");
  const paths = raw.map(canonicalCandidate);
  const candidates = entries.flatMap(e => [e.projectKey, e.realPath, e.dbPath]).map(canonicalCandidate);
  if (candidates.some(item => paths.some(p => {
    const fold = caseInsensitiveVolume(p.ancestor) || caseInsensitiveVolume(item.ancestor);
    return inside(fold ? foldPath(p.canonical) : p.canonical, fold ? foldPath(item.canonical) : item.canonical);
  }))) throw Error("protected-path");
  return { file, sha256: hash(bytes), paths: [...new Set(paths.map(p => p.canonical))].sort() };
}
function absent(target: string): void {
  try { lstatSync(target); throw Error("path-present"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
function absenceEvidence(target: string): unknown {
  const home = realpathSync(userInfo().homedir);
  if (!inside(home, target) || target === home) throw Error("path-outside-home");
  absent(target);
  let current = dirname(target);
  while (true) {
    try { lstatSync(current); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; current = dirname(current); }
  }
  const owner = lstatSync(current);
  if (!owner.isDirectory() || owner.isSymbolicLink() || realpathSync(current) !== current || owner.uid !== process.getuid?.() || (owner.mode & 0o022) !== 0) throw Error("ancestor-unsafe");
  const device = lstatSync(home).dev, chain: Array<{ path: string; dev: number; ino: number; mode: number; uid: number }> = [];
  while (inside(home, current)) {
    const st = lstatSync(current);
    if (!st.isDirectory() || st.isSymbolicLink() || st.dev !== device) throw Error("mount-boundary");
    chain.push({ path: current, dev: st.dev, ino: st.ino, mode: st.mode, uid: st.uid });
    if (current === home) break;
    current = dirname(current);
  }
  if (current !== home) throw Error("path-outside-home");
  return chain;
}
function memoryDb(bytes: Buffer): Database.Database {
  const copy = Buffer.from(bytes);
  if (copy.length < 100 || copy.subarray(0, 16).toString("binary") !== "SQLite format 3\0") throw Error("database-invalid");
  if (copy[18] === 2 && copy[19] === 2) { copy[18] = 1; copy[19] = 1; }
  else if (copy[18] !== 1 || copy[19] !== 1) throw Error("database-invalid");
  const db = openSqliteRaw(copy, { readonly: true });
  try { if (db.pragma("quick_check", { simple: true }) !== "ok") throw Error("database-invalid"); }
  catch (error) { db.close(); throw error; }
  return db;
}
function stubEvidence(root: string, e: RetireEntry): { directories: unknown[]; file: unknown; storeKey: string | null } {
  if (inside(join(root, "roam", "stores"), e.dbPath)) throw Error("private-store");
  const directories = [...new Set([e.projectKey, e.realPath])].map(p => {
    const st = lstatSync(p);
    if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(p) !== p || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0) throw Error("stub-directory-unsafe");
    return { path: p, dev: st.dev, ino: st.ino, mode: st.mode, uid: st.uid };
  });
  const before = lstatSync(e.dbPath), bytes = databaseBytes(e.dbPath, 256 * 1024 * 1024), after = lstatSync(e.dbPath);
  if (before.dev !== after.dev || before.ino !== after.ino || (before.mode & 0o022) !== 0) throw Error("stub-changed");
  const db = memoryDb(bytes);
  let storeKey: string | null = null;
  try {
    const tables = (db.pragma("table_list") as Array<{ schema: string; name: string; type: string }>).filter(t => t.schema === "main");
    const names = new Set(tables.map(t => t.name));
    if (!names.has("sessions") || !names.has("todos")) throw Error("stub-schema-unknown");
    if (names.has("roam_meta")) {
      const meta = db.prepare("SELECT store_key FROM roam_meta LIMIT 2").all() as Array<{ store_key: unknown }>;
      if (meta.length > 1 || meta.some(row => row.store_key !== null && (typeof row.store_key !== "string" || !/^(worktree|repo):.+/.test(row.store_key)))) throw Error("stub-key-invalid");
      storeKey = (meta[0]?.store_key as string | null | undefined) ?? null;
    }
    // Only {content_fts,sessions_fts,todos_fts}_{data,idx,content,docsize,config}
    // may contain housekeeping rows; each corresponding virtual table must be empty.
    const fts = new Set(["content_fts", "sessions_fts", "todos_fts"]);
    for (const { name, type } of tables) {
      if (name.includes("\0")) throw Error("stub-schema-unknown");
      if (name.startsWith("sqlite_") || name === "roam_meta") continue;
      if (type === "shadow" && [...fts].some(base => tables.some(t => t.name === base && t.type === "virtual") &&
          ["data", "idx", "content", "docsize", "config"].some(suffix => name === `${base}_${suffix}`))) continue;
      if (db.prepare(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get()) throw Error(`stub-not-empty:${name}`);
    }
  } finally { db.close(); }
  return { directories, file: { dev: before.dev, ino: before.ino, mode: before.mode, uid: before.uid, size: before.size, sha256: hash(bytes) }, storeKey };
}
const tables = ["projects", "roam_store_links", "roam_folder_associations", "roam_workspace_maps", "roam_repo_maps", "roam_cursors", "session_bindings", "run_routes", "roam_locations"] as const;
function safeValue(v: unknown): unknown {
  if (typeof v === "bigint") { const n = Number(v); if (!Number.isSafeInteger(n)) throw Error("catalog-value-invalid"); return n; }
  if (Buffer.isBuffer(v)) return { blobBase64: v.toString("base64") };
  if (v === null || typeof v === "string" || typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0)) return v;
  throw Error("catalog-value-invalid");
}
function capture(db: Database.Database): Record<string, Table> {
  const found = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map(r => r.name));
  const result: Record<string, Table> = {};
  for (const name of tables) {
    if (!found.has(name)) { result[name] = null; continue; }
    const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(r => r.name);
    const rows = (db.prepare(`SELECT rowid AS __retire_rowid, * FROM "${name}" ORDER BY rowid`).safeIntegers().all() as Row[]).map(raw => {
      const { __retire_rowid, ...other } = raw;
      const id = safeValue(__retire_rowid);
      if (typeof id !== "number") throw Error("catalog-row-invalid");
      return { id, row: Object.fromEntries(Object.entries(other).map(([k, v]) => [k, safeValue(v)])) };
    });
    result[name] = { columns, rows };
  }
  for (const name of ["projects", "session_bindings", "run_routes"]) if (!result[name]) throw Error("catalog-schema-incomplete");
  if (!!result.roam_store_links !== !!result.roam_folder_associations) throw Error("catalog-schema-incomplete");
  return result;
}
function catalogSnapshot(file: string): { source: CatalogSource; bytes: Buffer; stat: BigIntStats } {
  const before = lstatSync(file, { bigint: true });
  const bytes = databaseBytes(file, 256 * 1024 * 1024), after = lstatSync(file, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw Error("catalog-changed");
  return { source: { path: file, dev: String(before.dev), ino: String(before.ino), size: bytes.length, sha256: hash(bytes) }, bytes, stat: before };
}
function plan(root: string, source: CatalogSource, entries: RetireEntry[], protect: Plan["protection"], db: Database.Database): Plan {
  const catalog = capture(db), get = (name: string) => catalog[name]?.rows ?? [];
  const paths = new Set(entries.flatMap(e => [e.projectKey, e.realPath, e.dbPath]));
  const projectPaths = new Set(entries.flatMap(e => [e.projectKey, e.realPath]));
  const selected = (value: unknown) => typeof value === "string" && paths.has(value);
  const inProject = (value: unknown) => typeof value === "string" && path(value) && entries.some(e => inside(e.projectKey, value) || inside(e.realPath, value) || value === e.dbPath);
  const projects = entries.map(e => {
    const matches = get("projects").filter(r => r.row.project_key === e.projectKey);
    const row = matches[0];
    if (matches.length !== 1 || row.row.real_path !== e.realPath || row.row.db_path !== e.dbPath || digest(row.row) !== e.rowDigest) throw Error("catalog-drift");
    return row;
  });
  if (get("projects").some(r => !projects.includes(r) && (selected(r.row.project_key) || selected(r.row.real_path) || selected(r.row.db_path)))) throw Error("shared-registration");
  if (get("session_bindings").some(r => !path(r.row.worktree_root))) throw Error("binding-invalid");
  if (get("run_routes").some(r => !path(r.row.db_path))) throw Error("route-invalid");
  if (get("session_bindings").some(r => inProject(r.row.worktree_root))) throw Error("binding-reference");
  if (get("run_routes").some(r => inProject(r.row.db_path))) throw Error("route-reference");
  const folders = get("roam_folder_associations").filter(r => projectPaths.has(String(r.row.path)));
  const workspaces = get("roam_workspace_maps").filter(r => projectPaths.has(String(r.row.path)));
  const repos = get("roam_repo_maps").filter(r => projectPaths.has(String(r.row.path)));
  const repoKeys = new Set(repos.map(r => {
    if (typeof r.row.repo_key !== "string" || !r.row.repo_key) throw Error("repo-map-invalid");
    return `repo:${r.row.repo_key}`;
  }));
  if ([...get("roam_folder_associations").filter(r => !folders.includes(r)), ...get("roam_workspace_maps").filter(r => !workspaces.includes(r)),
       ...get("roam_repo_maps").filter(r => !repos.includes(r))].some(r => inProject(r.row.path))) throw Error("nested-mapping-reference");
  if (get("projects").some(r => !projects.includes(r) && (inProject(r.row.project_key) || inProject(r.row.real_path) || inProject(r.row.db_path)))) throw Error("nested-registration-reference");
  const workKeys = new Set<string>();
  const stubs = new Map(entries.filter(e => e.kind === "stub-store").map(e => [e, stubEvidence(root, e)]));
  for (const stub of stubs.values()) {
    if (stub.storeKey) {
      workKeys.add(stub.storeKey);
      if (stub.storeKey.startsWith("repo:")) repoKeys.add(stub.storeKey);
    }
  }
  for (const r of folders) { if (typeof r.row.worktree_key !== "string") throw Error("association-invalid"); workKeys.add(r.row.worktree_key); }
  for (const r of workspaces) {
    if (typeof r.row.repo_key !== "string" || typeof r.row.workspace_id !== "string") throw Error("workspace-invalid");
    workKeys.add(`worktree:${r.row.repo_key}:${r.row.workspace_id}`);
  }
  const dbPaths = new Set(entries.map(e => e.dbPath));
  const redirectPrefix = "spider-local:mapping-redirect:";
  for (const r of get("roam_cursors")) {
    if (r.row.peer_machine !== "" || typeof r.row.peer_stream !== "string" || !r.row.peer_stream.startsWith(redirectPrefix)) continue;
    let value: unknown;
    try { value = JSON.parse(r.row.peer_stream.slice(redirectPrefix.length)); } catch { throw Error("mapping-invalid"); }
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" || !path(value[1])) throw Error("mapping-invalid");
    if (dbPaths.has(value[1])) workKeys.add(value[0]);
  }
  const links = get("roam_store_links").filter(r => selected(r.row.file) || typeof r.row.store_key === "string" && workKeys.has(r.row.store_key));
  for (const link of links) {
    if (!entries.some(e => e.dbPath === link.row.file) || typeof link.row.store_key !== "string") throw Error("link-ambiguous");
    workKeys.add(link.row.store_key);
  }
  if (get("roam_store_links").some(r => !links.includes(r) && inProject(r.row.file))) throw Error("nested-link-reference");
  if (get("roam_folder_associations").some(r => !folders.includes(r) && (workKeys.has(String(r.row.worktree_key)) || workKeys.has(String(r.row.repo_key))))) throw Error("shared-link");
  if (get("roam_workspace_maps").some(r => !workspaces.includes(r) && workKeys.has(`worktree:${r.row.repo_key}:${r.row.workspace_id}`)) ||
      get("roam_repo_maps").some(r => !repos.includes(r) && (workKeys.has(`repo:${r.row.repo_key}`) || repoKeys.has(`repo:${r.row.repo_key}`)))) throw Error("shared-map");
  for (const r of repos) {
    const repoKey = String(r.row.repo_key);
    if (get("projects").some(p => !projects.includes(p) && p.row.repo_key === repoKey) ||
        get("roam_workspace_maps").some(w => !workspaces.includes(w) && w.row.repo_key === repoKey) ||
        get("roam_folder_associations").some(f => !folders.includes(f) && f.row.repo_key === `repo:${repoKey}`)) throw Error("shared-repo-map");
  }
  if (get("projects").some(p => !projects.includes(p) && inProject(p.row.git_common_dir))) throw Error("shared-repo-root");
  for (const r of get("roam_locations")) {
    let stores: unknown;
    try { stores = JSON.parse(String(r.row.stores_json)); } catch { throw Error("location-invalid"); }
    if (!Array.isArray(stores) || stores.some(s => typeof s !== "string")) throw Error("location-invalid");
    if (stores.some(s => workKeys.has(s) || repoKeys.has(s)) || inProject(r.row.cwd) || inProject(r.row.file)) throw Error("location-reference");
  }
  const redirects: SavedRow[] = [];
  for (const r of get("roam_cursors")) {
    if (r.row.peer_machine !== "" || typeof r.row.peer_stream !== "string") continue;
    const stream = r.row.peer_stream, redirect = "spider-local:mapping-redirect:", intent = "spider-local:mapping-intent:", managed = "spider-local:relocate-managed:";
    if (stream.startsWith(managed)) {
      let placement: unknown;
      try { placement = JSON.parse(stream.slice(managed.length)); } catch { throw Error("placement-invalid"); }
      if (!Array.isArray(placement) || placement.length !== 2 || !placement[1] || typeof placement[1] !== "object" || Array.isArray(placement[1])) throw Error("placement-invalid");
      const value = placement[1] as Row;
      if (!Array.isArray(value.stores) || value.stores.some(s => typeof s !== "string")) throw Error("placement-invalid");
      if (value.stores.some(s => workKeys.has(s) || repoKeys.has(s)) || inProject(value.cwd) || inProject(value.file)) throw Error("placement-reference");
      continue;
    }
    if (!stream.startsWith(redirect) && !stream.startsWith(intent)) continue;
    const isRedirect = stream.startsWith(redirect);
    let parsed: unknown;
    try { parsed = JSON.parse(stream.slice((isRedirect ? redirect : intent).length)); } catch { throw Error("mapping-invalid"); }
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string") throw Error("mapping-invalid");
    if (!isRedirect) {
      const value = parsed[1];
      if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("mapping-invalid");
      const target = value as Row;
      if (workKeys.has(parsed[0]) || repoKeys.has(parsed[0]) || workKeys.has(String(target.store_key)) || repoKeys.has(String(target.store_key)) || inProject(target.target_path)) throw Error("mapping-intent-reference");
    } else {
      if (!path(parsed[1])) throw Error("mapping-invalid");
      if (repoKeys.has(parsed[0]) || (workKeys.has(parsed[0]) && !dbPaths.has(parsed[1])) || (inProject(parsed[1]) && !dbPaths.has(parsed[1]))) throw Error("redirect-ambiguous");
      if (dbPaths.has(parsed[1])) redirects.push(r);
    }
  }
  const derivedRepo = (row: Row): string | null => {
    if (!path(row.project_key) || !path(row.db_path) || row.db_path !== join(row.project_key, ".spider", "project.db")) return null;
    if (row.git_common_dir !== null && row.git_common_dir !== undefined) {
      if (!path(row.git_common_dir)) throw Error("repo-location-invalid");
      return join(row.git_common_dir, "spider", "repo.db");
    }
    return row.real_path === row.project_key ? join(row.project_key, ".spider", "repo.db") : null;
  };
  const privatePair = (row: Row, folderRows: SavedRow[], linkRows: SavedRow[]) => {
    const associated = folderRows.filter(f => f.row.path === row.project_key && typeof row.repo_key === "string" && f.row.repo_key === `repo:${row.repo_key}`);
    if (associated.length !== 1) return false;
    const work = linkRows.filter(l => l.row.store_key === associated[0].row.worktree_key);
    const repo = linkRows.filter(l => l.row.store_key === associated[0].row.repo_key);
    return work.length === 1 && repo.length === 1 && work[0].row.file === row.db_path && work[0].row.storage === "private" && repo[0].row.storage === "private";
  };
  const observations = entries.map((e, index) => {
    const row = projects[index].row;
    const pair = privatePair(row, get("roam_folder_associations"), get("roam_store_links"));
    const repo = pair ? null : derivedRepo(row);
    let repoEvidence: unknown = null;
    if (repo) {
      const independent = get("projects").some(p => !projects.includes(p) &&
        !privatePair(p.row, get("roam_folder_associations").filter(f => !folders.includes(f)), get("roam_store_links").filter(l => !links.includes(l))) && derivedRepo(p.row) === repo) ||
        get("roam_store_links").some(l => !links.includes(l) && l.row.file === repo) ||
        get("roam_cursors").some(r => {
          if (redirects.includes(r) || r.row.peer_machine !== "" || typeof r.row.peer_stream !== "string" || !r.row.peer_stream.startsWith(redirectPrefix)) return false;
          const parsed = JSON.parse(r.row.peer_stream.slice(redirectPrefix.length));
          return Array.isArray(parsed) && parsed[1] === repo;
        });
      if (independent) repoEvidence = { path: repo, independentlyRegistered: true };
      else {
        if (!inProject(repo)) throw Error("repo-registration-unaccounted");
        repoEvidence = { path: repo, absent: absenceEvidence(repo) };
      }
    }
    return e.kind === "absent-registration"
      ? { entry: e, repo: repoEvidence, project: absenceEvidence(e.projectKey), real: absenceEvidence(e.realPath), db: absenceEvidence(e.dbPath) }
      : { entry: e, repo: repoEvidence, stub: stubs.get(e) };
  });
  const removed = { projects, roam_store_links: links, roam_folder_associations: folders, roam_workspace_maps: workspaces, roam_repo_maps: repos, roam_cursors: redirects };
  const schemaRows = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as Row[];
  const targets = new Set(Object.entries(removed).filter(([, rows]) => rows.length).map(([name]) => name));
  if (schemaRows.some(r => r.type === "trigger" && targets.has(String(r.tbl_name)))) throw Error("catalog-trigger-unsafe");
  for (const table of schemaRows.filter(r => r.type === "table")) {
    const name = String(table.name), quoted = `"${name.replaceAll('"', '""')}"`;
    const foreign = db.prepare(`PRAGMA foreign_key_list(${quoted})`).all() as Array<{ table: string; on_delete: string }>;
    const relevant = foreign.filter(f => targets.has(f.table));
    if (!relevant.length) continue;
    if (name === "roam_folder_associations" && relevant.every(f => f.table === "roam_store_links" && ["NO ACTION", "RESTRICT"].includes(f.on_delete))) continue;
    if (db.prepare(`SELECT 1 FROM ${quoted} LIMIT 1`).get()) throw Error("catalog-foreign-reference");
  }
  return { version: 1, source, schema: digest(schemaRows), entries, protection: protect, observations,
    catalog: Object.fromEntries(tables.map(name => [name, digest(catalog[name])])), removed };
}
function syncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function writeRetirePlan(file: string, result: RetireResult): void {
  if (!path(file) || Buffer.byteLength(JSON.stringify(file)) > 1024) throw Error("out-invalid");
  const dir = dirname(file), parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(dir) !== dir ||
      parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) throw Error("out-directory-unsafe");
  let fd: number;
  try { fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Error("out-exists"); throw error; }
  try {
    const bytes = Buffer.from(canonicalJson(result.plan));
    if (hash(bytes) !== result.digest) throw Error("out-digest-mismatch");
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const opened = fstatSync(fd, { bigint: true });
    const unchanged = () => {
      const current = lstatSync(file, { bigint: true }), descriptor = fstatSync(fd, { bigint: true }), directory = lstatSync(dir);
      if (!descriptor.isFile() || descriptor.nlink !== 1n || descriptor.uid !== BigInt(process.getuid?.() ?? -1) || (descriptor.mode & 0o7777n) !== 0o600n ||
          descriptor.dev !== opened.dev || descriptor.ino !== opened.ino || descriptor.size !== BigInt(bytes.length) ||
          descriptor.mtimeNs !== opened.mtimeNs || descriptor.ctimeNs !== opened.ctimeNs || current.dev !== descriptor.dev || current.ino !== descriptor.ino ||
          current.mode !== descriptor.mode || current.uid !== descriptor.uid || current.nlink !== 1n || current.size !== descriptor.size ||
          current.mtimeNs !== descriptor.mtimeNs || current.ctimeNs !== descriptor.ctimeNs || directory.dev !== parent.dev || directory.ino !== parent.ino ||
          directory.uid !== parent.uid || directory.mode !== parent.mode || realpathSync(dir) !== dir) throw Error("out-changed");
    };
    const saved = Buffer.alloc(bytes.length);
    let used = 0;
    while (used < saved.length) {
      const count = readSync(fd, saved, used, saved.length - used, used);
      if (!count) throw Error("out-changed");
      used += count;
    }
    if (!saved.equals(bytes)) throw Error("out-changed");
    unchanged();
    syncDir(dir);
    unchanged();
  } finally { closeSync(fd); }
}
function audit(root: string, plan: Plan, planDigest: string, state: "prepared" | "rolled-back" = "prepared", prepared?: string, created?: (file: string) => void): string {
  const parent = join(root, "roam"), dir = join(parent, "store-retire-audit");
  try { mkdirSync(dir, { mode: 0o700 }); syncDir(parent); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(dir) !== dir || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700) throw Error("audit-directory-unsafe");
  const file = state === "rolled-back" && prepared ? prepared.replace(/\.json$/, ".rolled-back.json") : join(dir, `${randomUUID()}.json`);
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    created?.(file);
    // A prepared record is not a commit receipt; recovery checks the catalog.
    const bytes = Buffer.from(canonicalJson({ version: 1, state, digest: planDigest, plan, ...(prepared ? { prepared } : {}) }));
    writeFileSync(fd, bytes);
    const written = fstatSync(fd, { bigint: true });
    const unchanged = () => {
      const current = lstatSync(file, { bigint: true }), opened = fstatSync(fd, { bigint: true }), directory = lstatSync(dir);
      if (!opened.isFile() || opened.nlink !== 1n || opened.uid !== BigInt(process.getuid?.() ?? -1) || (opened.mode & 0o7777n) !== 0o600n ||
          opened.size !== BigInt(bytes.length) || opened.dev !== written.dev || opened.ino !== written.ino || opened.mtimeNs !== written.mtimeNs || opened.ctimeNs !== written.ctimeNs ||
          current.dev !== opened.dev || current.ino !== opened.ino || current.nlink !== 1n || current.mode !== opened.mode || current.uid !== opened.uid ||
          current.size !== opened.size || current.mtimeNs !== opened.mtimeNs || current.ctimeNs !== opened.ctimeNs || directory.dev !== st.dev || directory.ino !== st.ino) throw Error("audit-changed");
    };
    unchanged();
    fsyncSync(fd);
    const saved = Buffer.alloc(bytes.length);
    let used = 0;
    while (used < saved.length) {
      const count = readSync(fd, saved, used, saved.length - used, used);
      if (!count) throw Error("audit-changed");
      used += count;
    }
    if (!saved.equals(bytes)) throw Error("audit-changed");
    unchanged();
    syncDir(dir);
    unchanged();
    return file;
  } finally { closeSync(fd); }
}
function remove(db: Database.Database, p: Plan): void {
  for (const name of ["roam_folder_associations", "roam_workspace_maps", "roam_repo_maps", "roam_cursors", "roam_store_links", "projects"]) {
    if (!p.removed[name].length) continue;
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name=? LIMIT 1").get(name)) throw Error("catalog-trigger-unsafe");
    const del = db.prepare(`DELETE FROM "${name}" WHERE rowid=?`);
    for (const row of p.removed[name]) if (del.run(row.id).changes !== 1) throw Error("catalog-drift");
  }
}
export async function retireStores(options: RetireOptions): Promise<RetireResult> {
  if (!path(options.root) || realpathSync(options.root) !== options.root) throw Error("root-invalid");
  const entries = expected(options.expectFile), protect = protection(options.protectFile, entries), file = join(options.root, "spider.db");
  if (options.confirm === undefined) {
    const snapshot = catalogSnapshot(file), db = memoryDb(snapshot.bytes);
    try { const p = plan(options.root, snapshot.source, entries, protect, db); return { entries, plan: p, digest: digest(p) }; }
    finally { db.close(); }
  }
  if (!/^[a-f0-9]{64}$/.test(options.confirm)) throw Error("confirm-invalid");
  if (!deployEnrolled(options.root)) throw Error("admission-not-enrolled");
  return withMaintenanceLock(options.root, async () => {
    const closed = await readAdmission(options.root);
    if (closed.state !== "valid" || closed.mode !== "closed" || !closed.run) throw Error("admission-not-closed");
    const snapshot = catalogSnapshot(file), before = snapshot.stat;
    const db = openSqliteRaw(file, { fileMustExist: true });
    let transaction = false, preparedFile: string | undefined, preparedPlan: Plan | undefined, preparedDigest: string | undefined;
    try {
      const after = lstatSync(file, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n) throw Error("catalog-changed");
      db.pragma("foreign_keys = ON");
      db.exec("BEGIN IMMEDIATE"); transaction = true;
      const locked = lstatSync(file, { bigint: true });
      if (locked.dev !== before.dev || locked.ino !== before.ino || locked.size !== before.size || locked.mtimeNs !== before.mtimeNs || locked.ctimeNs !== before.ctimeNs) throw Error("catalog-changed");
      const size = Number(db.pragma("page_count", { simple: true })) * Number(db.pragma("page_size", { simple: true }));
      if (!Number.isSafeInteger(size) || size !== snapshot.bytes.length) throw Error("catalog-changed");
      const image = db.serialize();
      for (const bytes of [snapshot.bytes, image]) {
        if (bytes[18] === 2 && bytes[19] === 2) { bytes[18] = 1; bytes[19] = 1; }
      }
      if (!image.equals(snapshot.bytes)) throw Error("catalog-changed");
      const stillClosed = await readAdmission(options.root);
      if (canonicalJson(stillClosed) !== canonicalJson(closed)) throw Error("admission-changed");
      const currentEntries = expected(options.expectFile), currentProtect = protection(options.protectFile, currentEntries);
      const p = plan(options.root, snapshot.source, currentEntries, currentProtect, db), currentDigest = digest(p);
      if (currentDigest !== options.confirm) throw Error("plan-drift");
      remove(db, p);
      preparedPlan = p; preparedDigest = currentDigest;
      const auditFile = audit(options.root, p, currentDigest, "prepared", undefined, file => { preparedFile = file; });
      db.exec("COMMIT"); transaction = false;
      return { entries: currentEntries, plan: p, digest: currentDigest, audit: auditFile };
    } catch (error) {
      if (transaction) {
        db.exec("ROLLBACK"); transaction = false;
        if (preparedFile && preparedPlan && preparedDigest) {
          try { audit(options.root, preparedPlan, preparedDigest, "rolled-back", preparedFile); }
          catch { throw Error("rollback-audit-failed", { cause: error }); }
        }
      }
      throw error;
    } finally {
      if (transaction) db.exec("ROLLBACK");
      db.close();
    }
  });
}
