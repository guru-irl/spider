import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { assertTestConfigPath, openDbReadOnly, type Db } from "../db";
import { isRoamUuid, parseRoamJson } from "./codec";
import { GENERATED_V15_TRIGGERS } from "./generate";
import { STORE_LINK_SCHEMA } from "./schema";
import { scopedStoreFileIdentity } from "./scoped-prefix";
import { classifyHistory, collectChildBindings, inspectLegacyFile, resolveRoot, type LegacyInventory, type StoreEvidence } from "./upgrade-input";
import { evidenceDigest, type CollectedFile, type Owner, type ReplayedCut } from "./upgrade-evidence";
import type { HomeProof } from "./upgrade-contracts";
import { assertStartupUpgradeSafe, readRoot, readUpgrade } from "./upgrade-state";
import type { Scope } from "./types";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function safe(path: string, directory = false) {
  assertTestConfigPath(path);
  const stat = lstatSync(path, { bigint: true });
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())) throw new Error("Unsafe native source");
  return stat;
}

/** A previously converted sibling must still have its verified v14 backup. */
function originalFile(db: Db, scope: Scope, project: string | null, globalRoot: string): LegacyInventory {
  const path = db.raw.name, physical = scopedStoreFileIdentity(db);
  if (Number(db.pragma("user_version")) === 15) {
    assertStartupUpgradeSafe(db, 15, undefined, scope);
    const proof = readUpgrade(db);
    if (proof.kind !== "native" || proof.instance !== physical.instance ||
        db.prepare("SELECT 1 FROM roam_meta WHERE capture_enabled<>0 OR importing<>0 OR problem IS NOT NULL OR roamable<>1").get() ||
        ["roam_changes", "roam_versions", "roam_cursors", "roam_receipts", ...(scope === "worktree" ? ["roam_sessions", "roam_seed_progress"] : [])]
          .some(table => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())) throw new Error("Sibling is not native");
    const directory = join(globalRoot, "roam", "backups");
    safe(directory, true);
    const prefix = `${scope}-${hash(path)}-v14`;
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(prefix) || !name.endsWith(".db")) continue;
      const file = join(directory, name); safe(file);
      const snapshot = inspectLegacyFile(file, scope, { nativeProject: project ?? undefined });
      if (snapshot.kind !== "present" || snapshot.inventory.file.sha256 !== proof.backup) continue;
      const sha256 = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").pluck().get('["native-source"]');
      if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Missing original source digest");
      const { digest: _, ...body } = snapshot.inventory;
      const original = { ...body, file: { ...physical, sha256 } };
      if (evidenceDigest(original) !== proof.inventory) throw new Error("Native backup inventory changed");
      return { ...original, digest: proof.inventory };
    }
    throw new Error("Missing native backup");
  }
  if (Number(db.pragma("user_version")) !== 14 || safe(path).size > 256n * 1024n * 1024n) throw new Error("Unsupported native source");
  const wal = lstatSync(`${path}-wal`, { throwIfNoEntry: false });
  if (wal && (!wal.isFile() || wal.size !== 0)) throw new Error("Unsettled native WAL");
  const directory = mkdtempSync(join(tmpdir(), "spider-native-"));
  try {
    const copy = join(directory, "input.db"), bytes = readFileSync(path);
    writeFileSync(copy, bytes, { flag: "wx", mode: 0o600 });
    const snapshot = inspectLegacyFile(copy, scope, { nativeProject: project ?? undefined });
    if (snapshot.kind !== "present" || snapshot.inventory.file.sha256 !== hash(bytes)) throw new Error("Invalid native snapshot");
    const { digest: _, ...body } = snapshot.inventory;
    const original = { ...body, file: { ...physical, sha256: snapshot.inventory.file.sha256 } };
    return { ...original, digest: evidenceDigest(original) };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const catalogTables = ["projects", "session_bindings", "roam_store_links", "roam_folder_associations", "roam_repo_maps",
  "roam_workspace_maps", "roam_locations", "session_homes", "roam_home_actions", "roam_cursors"];

type NativeFile = CollectedFile & { childRoots?: readonly { session: string; root: string }[] };

/** Reuse the offline no-enrollment predicate and the original Pi ancestry reader. */
export function collectNativeEvidence(db: Db, scope: Scope, globalRoot: string): { files: NativeFile[]; facts: ReplayedCut; homes: HomeProof[] } {
  const directory = join(globalRoot, "roam"), identity = join(directory, "machine.json");
  safe(directory, true);
  const names = readdirSync(directory).sort();
  if (names.some(name => name !== "machine.json" && name !== "backups") || safe(identity).size > 4096n) throw new Error("Enrollment evidence present");
  const bytes = readFileSync(identity), facts = parseRoamJson(bytes.toString("utf8")) as { machineId: string };
  const machine = facts.machineId;
  if (!isRoamUuid(machine)) throw new Error("Missing original machine");
  const entries = names.filter(name => name !== "backups");
  const part: StoreEvidence["part"] = { version: 1, machine, sources: { machine, globalRoot }, files: [], catalog: null,
    journal: null, errors: [], machineDirectory: { path: directory, kind: "present", entries, sha256: evidenceDigest(entries) },
    configuration: [{ path: identity, kind: "present", sha256: hash(bytes), facts },
      { path: join(directory, "config.json"), kind: "missing" }, { path: join(directory, "intercom-v0.json"), kind: "missing" }] };
  const handles = new Map<string, Db>(), files: NativeFile[] = [];
  const open = (path: string, kind: Scope, project: string | null) => {
    safe(path);
    if (handles.has(path) || path === db.raw.name && kind !== scope) throw new Error("Ambiguous native registration");
    const handle = path === db.raw.name ? db : openDbReadOnly(path);
    if (!handle) throw new Error("Missing registered file");
    handles.set(path, handle);
    const inventory = originalFile(handle, kind, project, globalRoot);
    files.push({ machine, globalRoot, inventory });
    const stat = project && safe(project, true);
    part.files.push({ path, scope: kind, project, kind: "present", inventory, errors: [],
      ...(project && stat ? { projectIdentity: { path: project, dev: String(stat.dev), ino: String(stat.ino) } } : {}) });
    return handle;
  };
  try {
    const path = join(globalRoot, "spider.db"), global = open(path, "global", null);
    const tables: LegacyInventory["tables"] = {};
    // The first v14 global catalog predates store links. Only the absent
    // pair represents an empty catalog; a partial or altered pair is unsafe.
    const links = global.prepare(`SELECT type,name,sql FROM main.sqlite_schema WHERE lower(name) IN
      ('roam_store_links','roam_folder_associations')`).all() as { type: string; name: string; sql: string }[];
    const original = files[0].inventory;
    const prelink = original.scope === "global" && original.version === 14 && !links.length &&
      !original.schema.some(row => row.name === "roam_store_links" || row.name === "roam_folder_associations");
    const expected = STORE_LINK_SCHEMA.split(";").map(sql => sql.trim().replace(" IF NOT EXISTS", ""));
    if (!prelink && (links.length !== 2 || links.some(row => row.type !== "table" || !expected.includes(row.sql)))) {
      throw new Error("Invalid roaming store link catalog");
    }
    for (const table of catalogTables) {
      if (prelink && (table === "roam_store_links" || table === "roam_folder_associations")) {
        tables[table] = { columns: table === "roam_store_links" ? ["store_key", "file"] : ["path", "worktree_key", "repo_key"], rows: [] };
        continue;
      }
      const columns = (global.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name);
      const rows = global.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
      tables[table] = { columns, rows };
    }
    part.catalog = { path, sha256: files[0].inventory.file.sha256, tables };
    const stores: { db: Db; store: string; cwd: string }[] = [];
    for (const row of tables.projects!.rows) {
      const project = row.project_key, common = row.git_common_dir;
      if (typeof project !== "string" || project !== row.real_path || row.db_path !== join(project, ".spider", "project.db") ||
          common !== null && typeof common !== "string") throw new Error("Unproved project binding");
      const work = open(row.db_path as string, "worktree", project);
      stores.push({ db: work, store: work.raw.name, cwd: project });
      open(common === null ? join(project, ".spider", "repo.db") : join(common, "spider", "repo.db"), "repo", project);
    }
    if (!handles.has(db.raw.name)) throw new Error("Unregistered native file");
    if (names.includes("backups")) {
      const backups = join(directory, "backups"); safe(backups, true);
      for (const name of readdirSync(backups)) {
        // An interrupted VACUUM can leave private staging files. They are
        // never evidence of a completed backup or a reason to delete data.
        const staged = /^\.backup-([0-9a-f-]+)\.tmp(?:\.json)?$/.exec(name);
        if (staged && isRoamUuid(staged[1]) && (safe(join(backups, name)).mode & 0o077n) === 0n) continue;
        if (!files.some(({ inventory }) => name.startsWith(`${inventory.scope}-${hash(inventory.file.path)}-v14`)) ||
            !/\.db(?:\.json|\.lock)?$/.test(name)) throw new Error("Unknown native backup history");
        safe(join(backups, name));
      }
    }
    for (const file of part.files) if (file.scope !== "repo" && classifyHistory({ file: file.path, part }) !== "native") {
      throw new Error("Native history unproved");
    }
    const owners: Owner[] = [];
    const sessions = join(process.env.PI_CODING_AGENT_DIR || dirname(globalRoot), "sessions");
    // readHeader checks the parent of subagent-sessions. Only Pi's sessions tree proves top-level roots.
    const transcriptRoots = [sessions, ...stores.map(({ cwd }) => join(cwd, ".spider", "scratch"))];
    for (const entry of stores) {
      const origin = { machine, stores, dispatchStore: entry.store, transcriptRoots, remote: [] };
      const links = collectChildBindings(entry.db, origin);
      const file = files.find(file => file.inventory.file.path === entry.store)!;
      const source = file.inventory;
      const childRoots: { session: string; root: string }[] = [];
      for (const row of source.tables.sessions!.rows) {
        if (typeof row.id !== "string") throw new Error("Invalid native session");
        const session = row.id, root = resolveRoot(session, { origin, nativeSessions: [sessions], placements: [] });
        const target = files.find(file => file.inventory.tables.sessions?.rows.some(item => item.id === root))?.inventory;
        if (!target?.nativeProject) throw new Error("Missing native target");
        if (session !== root) childRoots.push({ session, root });
        const parent = links.find(link => link.child === session)?.parent;
        owners.push({ machine, session, root, project: target.nativeProject, instance: target.file.instance,
          sourceInstance: source.file.instance, ...(parent ? { parent } : {}) });
      }
      // checkedCut carries the source file into the cut even when the child has no selected rows.
      if (childRoots.length) file.childRoots = childRoots;
    }
    const homes: HomeProof[] = [];
    if (scope === "repo") {
      for (const owner of owners) {
        if (owner.session !== owner.root) continue;
        const file = files.find(file => file.inventory.file.instance === owner.instance)!;
        const store = handles.get(file.inventory.file.path)!;
        if (Number(store.pragma("user_version")) !== 15) continue;
        // originalFile already verified the original instance, backup and the
        // durable post-commit readback before exposing any mapping.
        const proof = readUpgrade(store), root = readRoot(store, owner.project, owner.root);
        if (proof.kind !== "native" || root.kind !== "native" || root.enrollment || root.owner.project !== owner.project) {
          throw new Error("Invalid native repo authority");
        }
        homes.push({ kind: "native", instance: proof.instance, manifest: proof.manifest, readback: root.rows, root });
      }
    }
    return { files, homes, facts: { hub: null, generation: evidenceDigest({ machine, identity: hash(bytes) }),
      release: evidenceDigest(GENERATED_V15_TRIGGERS), writers: [machine], observed: [machine], pins: [], placements: [],
      backup: [], operations: [], missing: [], owners, limit: 0 } };
  } finally { for (const handle of handles.values()) if (handle !== db) handle.close(); }
}
