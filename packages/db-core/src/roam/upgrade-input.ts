import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmSync, writeSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { openDbReadOnly, type Db } from "../db";
import { isRoamUuid, parseRoamJson, storeScope } from "./codec";
import { DESCRIPTORS } from "./descriptors";
import { containsPath, matchesSavedInodeAtSamePath } from "./store-links";
import { LedgerUpgradeHold } from "./upgrade-state";
import { GENERATED_TRIGGERS } from "./generated";
import { canonicalScopedJson, portableEnvelope, scopedChangeDigest, scopedFileIdentity, type ScopedLedgerRow } from "./scoped-prefix";
import { checkHomeChain } from "./upgrade-history";
import { checkDelivery, originalChanges, proveMovedHistory, validOriginalUuid, type ReadDeparture } from "./upgrade-evidence";
import { EVIDENCE_PART_LIMIT, estimateEvidenceTables } from "./upgrade-budget";
import { applyEventOwnerEvidence, isEventTable, projectRunEvents, type EventProjection, type EvidenceFormat } from "./upgrade-event-evidence";
import type { Entity, JsonObject, Scope, StoredRecord } from "./types";

export type LegacyInventory = {
  version: number;
  scope: Scope;
  file: ReturnType<typeof scopedFileIdentity> & { sha256: string };
  machine: string | null;
  stream: string | null;
  storeKey: string | null;
  nativeProject: string | null;
  head: number | null;
  digest: string;
  schema: Record<string, unknown>[];
  tables: Record<string, { columns: string[]; rows: Record<string, unknown>[]; projection?: EventProjection } | null>;
};

type HistoryTables = Record<string, { columns: string[]; rows: Record<string, unknown>[] } | null>;
type HistoryIssue = { code: string; path?: string; detail?: string };

/** The collector's origin-local part; collection is evidence, not migration authority. */
export type StoreEvidence = {
  file: string;
  part: {
    version: EvidenceFormat;
    machine: string;
    sources: { machine: string; globalRoot: string };
    files: { path: string; scope: Scope | "unknown"; project: string | null; kind: "present" | "missing" | "refused";
      expectedKeys?: string[]; projectIdentity?: { path: string; dev: string; ino: string }; cutoverDigest?: string; inventory?: LegacyInventory; errors: HistoryIssue[] }[];
    catalog: { path: string; sha256: string; tables: HistoryTables } | null;
    journal: { path: string; sha256: string; tables: HistoryTables } | null;
    machineDirectory: { path: string; kind: "missing" | "present" | "refused"; entries?: string[]; sha256?: string };
    configuration: { path: string; kind: "missing" | "present" | "refused"; sha256?: string; facts?: unknown }[];
    errors: HistoryIssue[];
  };
};

/** A repo's single display project can stand for several registrations of one Git common directory. */
function registeredRepo(part: StoreEvidence["part"], registration: Record<string, unknown>, repo: StoreEvidence["part"]["files"][number]): boolean {
  const { project_key: project, real_path: real, db_path: work, git_common_dir: common } = registration;
  if (typeof project !== "string" || typeof real !== "string" || typeof work !== "string" ||
      !isAbsolute(project) || resolve(project) !== project || !isAbsolute(real) || resolve(real) !== real ||
      !containsPath(project, real) || work !== join(project, ".spider", "project.db") || repo.scope !== "repo") return false;
  const path = common === null && real === project ? join(project, ".spider", "repo.db") :
    typeof common === "string" && isAbsolute(common) && resolve(common) === common ? join(common, "spider", "repo.db") : null;
  if (!path || repo.path !== path || !repo.project) return false;
  if (repo.project === project) return true;
  if (typeof common !== "string" || !Object.hasOwn(registration, "repo_key")) return false;
  const owner = part.catalog?.tables.projects?.rows.filter(row => row.project_key === repo.project) ?? [];
  return owner.length === 1 && owner[0].git_common_dir === common && Object.hasOwn(owner[0], "repo_key") &&
    owner[0].repo_key === registration.repo_key && typeof owner[0].real_path === "string" &&
    containsPath(repo.project, owner[0].real_path) && owner[0].db_path === join(repo.project, ".spider", "project.db") &&
    repo.inventory?.nativeProject === repo.project;
}

const historyColumns: Record<string, string[]> = {
  roam_meta: ["id", "machine_id", "stream_id", "store_key", "capture_enabled", "importing", "roamable", "problem", "hlc_ms", "hlc_count"],
  roam_changes: ["seq", "change_id", "entity", "row_key", "op", "hlc_ms", "hlc_count", "origin_machine", "origin_stream",
    "writer_session", "writer_epoch", "schema_version", "body_json", "wire_json"],
  roam_versions: ["entity", "row_key", "change_id", "hlc_ms", "hlc_count", "origin_machine", "origin_stream", "deleted"],
  roam_receipts: ["peer_machine", "batch_id", "peer_stream", "after_seq", "through_seq", "sha256", "applied_at"],
  roam_cursors: ["peer_machine", "peer_stream", "last_seq"],
  sessions: ["id", "origin_machine", "parent_session_id"],
  runs: ["id", "session_id", "origin_machine", "parent_run_id"],
  run_events: ["uuid", "run_id", "session_id", "type", "payload"],
  todos: ["id", "session_id", "seq", "uuid", "text", "done", "created_at", "updated_at"],
  roam_sessions: ["session_id", "epoch", "state", "move_id", "freeze_seq"],
  roam_seed_progress: ["session_id", "entity", "last_key", "complete"],
  session_homes: ["session_id", "machine_id", "epoch", "move_id", "updated_at", "state", "destination"],
  roam_locations: ["session_id", "stores_json", "home_json", "file", "cwd"],
  session_bindings: ["session_id", "worktree_root"],
  global_memory: ["uuid", "machine_id"],
  memory: ["uuid", "machine_id"],
};

function historyTable(tables: HistoryTables, name: string, columns: readonly string[]): boolean {
  const table = tables[name];
  return !!table && Array.isArray(table.columns) && Array.isArray(table.rows) &&
    new Set(table.columns).size === table.columns.length && columns.every(column => table.columns.includes(column)) &&
    table.rows.every(row => isRecord(row) && table.columns.every(column => Object.hasOwn(row, column)));
}

// v14 recorded every row sharing a display sequence, without ordering group_concat.
function nativeDuplicateQuarantine(inventory: LegacyInventory): boolean {
  const meta = inventory.tables.roam_meta!.rows[0];
  if (inventory.scope !== "worktree" || inventory.storeKey !== null || !inventory.nativeProject || inventory.head !== 0 ||
      meta.capture_enabled !== 0 || meta.importing !== 0 || meta.roamable !== 0 || typeof meta.problem !== "string" ||
      !/^Duplicate todo sequence for row IDs [0-9]+(?:,[0-9]+)+$/.test(meta.problem)) return false;
  const slots = new Map<string, string[]>();
  for (const row of inventory.tables.todos!.rows) {
    const key = JSON.stringify([row.session_id, row.seq]);
    const ids = slots.get(key) ?? [];
    ids.push(String(row.id));
    slots.set(key, ids);
  }
  const duplicates = [...slots.values()].filter(ids => ids.length > 1).flat().sort();
  return duplicates.join(",") === meta.problem.slice("Duplicate todo sequence for row IDs ".length).split(",").sort().join(",");
}

function completeHistoryInventory(inventory: LegacyInventory, scope: Scope, machine: string, format: EvidenceFormat): boolean {
  const names = ["roam_meta", "roam_changes", "roam_versions", "roam_receipts", "roam_cursors",
    ...(scope === "global" ? ["session_homes", "roam_locations", "global_memory", "session_bindings"] : []),
    ...(scope === "worktree" ? ["sessions", "runs", "run_events", "todos", "roam_sessions", "roam_seed_progress"] : []),
    ...(scope === "repo" ? ["memory"] : [])];
  if (inventory.version !== 14 || inventory.scope !== scope || inventory.machine !== machine || !isRoamUuid(inventory.stream) ||
      !inventory.file || !/^[0-9a-f]{64}$/.test(inventory.file.sha256) || !/^[0-9a-f]{64}$/.test(inventory.file.instance) ||
      !Array.isArray(inventory.schema) || !inventory.tables ||
      Object.entries(inventory.tables).some(([name, table]) => table && Object.hasOwn(table, "projection") &&
        (name !== "run_events" || scope !== "worktree" || format !== 2 || !isEventTable(table))) ||
      format === 2 && scope === "worktree" && !isEventTable(inventory.tables.run_events) ||
      !names.every(name => historyTable(inventory.tables, name, historyColumns[name]) &&
        inventory.schema.some(row => row.type === "table" && row.name === name))) return false;
  const triggers = inventory.schema.filter(row => row.type === "trigger");
  const sql = (value: string) => value.trim().replace(/;\s*$/, "");
  if (!GENERATED_TRIGGERS[scope].every(expected => {
    const found = triggers.filter(row => row.name === expected.name);
    return found.length === 1 && typeof found[0].sql === "string" && sql(found[0].sql) === sql(expected.sql);
  })) return false;
  const { digest, ...body } = inventory;
  if (!/^[0-9a-f]{64}$/.test(digest) || createHash("sha256").update(canonicalScopedJson(body)).digest("hex") !== digest) return false;
  const fields = [inventory.file.path, inventory.file.dev, inventory.file.ino];
  if (inventory.file.birthtimeNs !== null) fields.push(inventory.file.birthtimeNs);
  if (fields.some(value => typeof value !== "string" || !value) ||
      createHash("sha256").update(JSON.stringify(fields)).digest("hex") !== inventory.file.instance) return false;
  const meta = inventory.tables.roam_meta!.rows;
  return meta.length === 1 && meta[0].id === 1 && meta[0].machine_id === machine && meta[0].stream_id === inventory.stream &&
    meta[0].store_key === inventory.storeKey && (meta[0].capture_enabled === 0 || meta[0].capture_enabled === 1) &&
    (meta[0].importing === 0 || meta[0].importing === 1) &&
    (meta[0].roamable === 1 && meta[0].problem === null || nativeDuplicateQuarantine(inventory)) &&
    Number.isSafeInteger(meta[0].hlc_ms) && Number.isSafeInteger(meta[0].hlc_count) &&
    typeof meta[0].hlc_ms === "number" && meta[0].hlc_ms >= 0 && typeof meta[0].hlc_count === "number" && meta[0].hlc_count >= 0;
}

type RetiredSourcePart = Pick<StoreEvidence["part"], "machine" | "sources" | "files" | "catalog"> & { version?: EvidenceFormat };
type RetiredSourceFile = RetiredSourcePart["files"][number];

/** A retired native copy remains evidence, but is never a second writable store. */
export function retiredNativeCopy(part: RetiredSourcePart, source: RetiredSourceFile): boolean {
  try {
    const old = source.inventory, key = old?.storeKey, directory = join(part.sources.globalRoot, "roam", "stores"), format = part.version ?? 1;
    if ((format !== 1 && format !== 2) || !old || source.kind !== "present" || (source.scope !== "worktree" && source.scope !== "repo") ||
        !key || containsPath(directory, source.path) || old.file.path !== source.path ||
        source.errors.some(issue => issue.code !== "alias-different-identity") ||
        !completeHistoryInventory(old, source.scope, part.machine, format)) return false;
    const links = part.catalog?.tables.roam_store_links?.rows.filter(link => link.store_key === key) ?? [];
    if (links.length !== 1) return false;
    const link = links[0], expected = join(directory, `${createHash("sha256").update(key).digest("hex")}.db`);
    if (link.storage !== "private" || link.file !== expected || link.machine_id !== part.machine || link.stream_id !== old.stream ||
        typeof link.dev !== "string" || typeof link.ino !== "string") return false;
    const targets = part.files.filter(file => file.path === expected), target = targets[0], current = target?.inventory;
    const unrelatedErrors = ["alias-different-identity", "child-evidence", "not-declared", "repo-location-unproved", "unverified-project"];
    if (targets.length !== 1 || !current || target.kind !== "present" || target.scope !== source.scope ||
        target.errors.some(issue => !unrelatedErrors.includes(issue.code)) || current.file.path !== target.path ||
        current.file.instance === old.file.instance || current.file.dev !== link.dev || current.file.ino !== link.ino ||
        typeof source.cutoverDigest !== "string" || !/^[0-9a-f]{64}$/.test(source.cutoverDigest) ||
        source.cutoverDigest !== target.cutoverDigest || current.storeKey !== key || current.stream !== old.stream ||
        !completeHistoryInventory(current, source.scope, part.machine, format)) return false;
    // Equal heads alone do not prove equal changes or unlogged legacy rows.
    const changes = old.tables.roam_changes!.rows;
    if (changes.some((row, index) => typeof row.seq !== "number" || !Number.isSafeInteger(row.seq) || row.seq < 0 ||
        index > 0 && (typeof changes[index - 1].seq !== "number" || (changes[index - 1].seq as number) >= row.seq)) ||
        old.head !== (changes.length ? changes[changes.length - 1].seq : 0)) return false;
    if (old.head !== current.head || Object.keys(old.tables).length !== Object.keys(current.tables).length ||
        Object.keys(old.tables).some(name => name !== "roam_cursors" &&
          canonicalScopedJson(old.tables[name]) !== canonicalScopedJson(current.tables[name]))) return false;
    const cursors = (inventory: LegacyInventory) => inventory.tables.roam_cursors!.rows;
    const fence = (inventory: LegacyInventory) => cursors(inventory).filter(row => row.peer_machine === "" && row.peer_stream === "mapping-fence");
    if (fence(old).length !== 1 || fence(current).length !== 0) return false;
    const local = (inventory: LegacyInventory, kind: string): unknown => {
      const prefix = `spider-local:${kind}:`, found: unknown[] = [];
      for (const cursor of cursors(inventory)) {
        if (cursor.peer_machine !== "" || typeof cursor.peer_stream !== "string" || !cursor.peer_stream.startsWith(prefix)) continue;
        const value: unknown = parseRoamJson(cursor.peer_stream.slice(prefix.length));
        if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string") throw new Error("Invalid cutover record");
        if (value[0] === key) found.push(value[1]);
      }
      if (found.length !== 1) throw new Error("Missing or ambiguous cutover record");
      return found[0];
    };
    const hint = local(old, "mapping-fence-target"), receipt = local(current, "context-cutover-source");
    const ownRecord = (row: Record<string, unknown>, kind: string): boolean => {
      const prefix = `spider-local:${kind}:`;
      if (row.peer_machine !== "" || typeof row.peer_stream !== "string" || !row.peer_stream.startsWith(prefix)) return false;
      const value: unknown = parseRoamJson(row.peer_stream.slice(prefix.length));
      return Array.isArray(value) && value.length === 2 && value[0] === key;
    };
    const previousCursors = cursors(old).filter(row => !(row.peer_machine === "" && row.peer_stream === "mapping-fence") &&
      !ownRecord(row, "mapping-fence-target"));
    const currentCursors = cursors(current).filter(row => !ownRecord(row, "context-cutover-source"));
    if (canonicalScopedJson(previousCursors) !== canonicalScopedJson(currentCursors)) return false;
    if (!isRecord(hint) || hint.file !== target.path || hint.device !== current.file.dev || hint.inode !== current.file.ino ||
        hint.clearOnCancel !== false || !isRecord(receipt) || !isRecord(receipt.source) ||
        typeof receipt.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(receipt.sha256)) return false;
    const saved = receipt.source;
    if (saved.key !== key || saved.file !== source.path || saved.storage !== "native" || saved.machineId !== part.machine ||
        saved.streamId !== old.stream || saved.dev !== old.file.dev || saved.ino !== old.file.ino) return false;
    if (receipt.copy !== undefined && (!isRecord(receipt.copy) || receipt.copy.dev !== current.file.dev ||
        receipt.copy.ino !== current.file.ino || receipt.copy.birthtimeNs !== current.file.birthtimeNs)) return false;
    return true;
  } catch { return false; }
}

function hasUnprovedHistory(inventory: LegacyInventory, machine: string): boolean {
  const rows = (name: string) => inventory.tables[name]!.rows;
  if (["roam_changes", "roam_versions"].some(name => rows(name).some(row => row.origin_machine !== machine))) return true;
  if (["roam_cursors", "roam_receipts"].some(name => rows(name).some(row =>
    typeof row.peer_machine !== "string" || row.peer_machine !== "" && row.peer_machine !== machine))) return true;
  if (inventory.scope === "worktree" && ["sessions", "runs"].some(name => rows(name).some(row => row.origin_machine !== machine))) return true;
  // machine_id on a memory row is a visibility tag, not proof of its origin.
  if (inventory.scope === "global" && rows("global_memory").length) return true;
  if (inventory.scope === "repo" && rows("memory").length) return true;
  return false;
}

/** Unknown is a hold. The caller must validate the collector part before replaying it. */
export function assessHistory(e: StoreEvidence): { classification: "native" | "roamed" | "unknown"; reason: string } {
  try {
    const { part } = e;
    const path = join(part.sources.globalRoot, "roam", "machine.json");
    const identities = part.configuration.filter(item => item.path === path);
    if (identities.length !== 1) return { classification: "unknown", reason: "machine-identity-unavailable" };
    const identity = identities[0];
    if (identity.kind === "missing") return { classification: "unknown", reason: "machine-identity-missing" };
    if (identity.kind !== "present" || !identity.sha256 || !/^[0-9a-f]{64}$/.test(identity.sha256) ||
        !isRecord(identity.facts) || !isRoamUuid(identity.facts.machineId)) {
      return { classification: "unknown", reason: "machine-identity-unavailable" };
    }
    const global = part.files.filter(file => file.path === join(part.sources.globalRoot, "spider.db"));
    if (global.length !== 1 || global[0].kind !== "present" || !global[0].inventory || !isRoamUuid(global[0].inventory.machine)) {
      return { classification: "unknown", reason: "global-evidence-incomplete" };
    }
    if (identity.facts.machineId !== global[0].inventory.machine || identity.facts.machineId !== part.machine) {
      return { classification: "unknown", reason: "machine-identity-mismatch" };
    }
    const route = part.configuration.filter(item => item.path === join(part.sources.globalRoot, "roam", "intercom-v0.json"));
    if (route.length !== 1 || route[0].kind === "refused") return { classification: "unknown", reason: "peer-route-unavailable" };
    if (route[0].kind === "present") return { classification: "unknown", reason: "peer-route-present" };
    const config = part.configuration.filter(item => item.path === join(part.sources.globalRoot, "roam", "config.json"));
    if (config.length !== 1 || config[0].kind === "refused") return { classification: "unknown", reason: "roaming-config-unavailable" };
    if (config[0].kind === "present") return { classification: "unknown", reason: "roaming-config-present" };
    const classification = classifyHistoryCore(e);
    return { classification, reason: classification === "unknown" ? "history-incomplete" : classification === "native" ? "no-enrollment-evidence" : "store-roaming-evidence" };
  } catch {
    return { classification: "unknown", reason: "history-incomplete" };
  }
}

export function classifyHistory(e: StoreEvidence): "native" | "roamed" | "unknown" {
  return assessHistory(e).classification;
}

function classifyHistoryCore(e: StoreEvidence): "native" | "roamed" | "unknown" {
  try {
    const { part } = e;
    if (part.version !== 1 && part.version !== 2 || !isRoamUuid(part.machine) || part.sources.machine !== part.machine ||
        !isAbsolute(part.sources.globalRoot) || resolve(part.sources.globalRoot) !== part.sources.globalRoot ||
        !Array.isArray(part.errors) || part.errors.length || !Array.isArray(part.files)) return "unknown";
    const globalPath = join(part.sources.globalRoot, "spider.db");
    const files = part.files.filter(file => file.path === e.file);
    const globals = part.files.filter(file => file.path === globalPath);
    if (files.length !== 1 || globals.length !== 1) return "unknown";
    const file = files[0], global = globals[0], catalog = part.catalog;
    if (file.kind !== "present" || global.kind !== "present" || file.errors.length || global.errors.length ||
        !file.inventory || !global.inventory || global.scope !== "global" ||
        !(file.scope === "worktree" || file.scope === "global" && file.path === globalPath) ||
        file.inventory.file.path !== file.path || global.inventory.file.path !== globalPath ||
        !completeHistoryInventory(file.inventory, file.scope, part.machine, part.version) ||
        !completeHistoryInventory(global.inventory, "global", part.machine, part.version) ||
        !catalog || catalog.path !== globalPath || catalog.sha256 !== global.inventory.file.sha256) return "unknown";
    const catalogColumns: Record<string, string[]> = {
      projects: ["project_key", "real_path", "git_common_dir", "db_path"], session_bindings: historyColumns.session_bindings,
      roam_store_links: ["store_key", "file"],
      roam_folder_associations: ["path", "worktree_key", "repo_key"], roam_repo_maps: ["repo_key", "path"],
      roam_workspace_maps: ["repo_key", "workspace_id", "path"], roam_locations: historyColumns.roam_locations,
      session_homes: historyColumns.session_homes, roam_home_actions: ["move_id", "session_id"],
      roam_cursors: historyColumns.roam_cursors,
    };
    if (!Object.entries(catalogColumns).every(([name, columns]) => historyTable(catalog.tables, name, columns)) ||
        !["roam_locations", "session_homes", "roam_cursors"].every(name =>
          canonicalScopedJson(catalog.tables[name]!.rows) === canonicalScopedJson(global.inventory!.tables[name]!.rows))) return "unknown";
    if (file.scope === "worktree") {
      const project = file.project, identity = file.projectIdentity;
      if (!project || !isAbsolute(project) || resolve(project) !== project || !identity || identity.path !== project ||
          !/^\d+$/.test(identity.dev) || !/^[1-9]\d*$/.test(identity.ino) || file.inventory.nativeProject !== project) return "unknown";
      const registrations = catalog.tables.projects!.rows.filter(row => row.project_key === project && row.db_path === file.path &&
        typeof row.real_path === "string" && isAbsolute(row.real_path) && resolve(row.real_path) === row.real_path &&
        (row.real_path === project || row.real_path.startsWith(project + sep)));
      if (registrations.length !== 1 || catalog.tables.projects!.rows.filter(row => row.project_key === project || row.db_path === file.path).length !== 1) return "unknown";
    } else if (file.project !== null || file.inventory.nativeProject !== null) return "unknown";
    const directory = part.machineDirectory, identityPath = join(part.sources.globalRoot, "roam", "machine.json");
    const configPath = join(part.sources.globalRoot, "roam", "config.json");
    const routePath = join(part.sources.globalRoot, "roam", "intercom-v0.json");
    const identities = part.configuration.filter(item => item.path === identityPath && item.kind === "present");
    if (!directory || directory.path !== join(part.sources.globalRoot, "roam") || directory.kind !== "present" ||
        !Array.isArray(directory.entries) || canonicalScopedJson(directory.entries) !== canonicalScopedJson(["machine.json"]) ||
        directory.sha256 !== createHash("sha256").update(canonicalScopedJson(directory.entries)).digest("hex") ||
        part.configuration.length !== 3 || identities.length !== 1 || !isRecord(identities[0].facts) ||
        Object.keys(identities[0].facts).length !== 1 || !isRoamUuid(identities[0].facts.machineId) ||
        part.configuration.filter(item => item.path === configPath && item.kind === "missing").length !== 1 ||
        part.configuration.filter(item => item.path === routePath && item.kind === "missing").length !== 1 ||
        part.journal !== null) return "unknown";
    // A registered project needs its actual repo, including the non Git fallback.
    for (const registration of catalog.tables.projects!.rows) {
      const { project_key: project, real_path: real, db_path: work, git_common_dir: common } = registration;
      if (typeof project !== "string" || typeof real !== "string" || typeof work !== "string") return "unknown";
      const repo = common === null && real === project && work === join(project, ".spider", "project.db")
        ? join(project, ".spider", "repo.db")
        : typeof common === "string" && isAbsolute(common) && resolve(common) === common ? join(common, "spider", "repo.db") : null;
      if (!repo || part.files.filter(candidate => candidate.path === repo && candidate.scope === "repo" &&
          candidate.inventory?.nativeProject === candidate.project && registeredRepo(part, registration, candidate)).length !== 1) return "unknown";
    }
    // Check every related store before returning either native or roamed. A
    // repo's memory origin is not recorded, so nonempty memory cannot prove absence.
    const paths = new Set<string>(), instances = new Set<string>();
    for (const candidate of part.files) {
      if (paths.has(candidate.path) || candidate.kind !== "present" || candidate.errors.length || !candidate.inventory ||
          instances.has(candidate.inventory.file.instance) || candidate.scope === "unknown" ||
          candidate.inventory.file.path !== candidate.path ||
          !completeHistoryInventory(candidate.inventory, candidate.scope, part.machine, part.version) ||
          hasUnprovedHistory(candidate.inventory, part.machine)) return "unknown";
      paths.add(candidate.path); instances.add(candidate.inventory.file.instance);
      if (candidate.path === file.path || candidate.path === globalPath) continue;
      const other = candidate.inventory, otherMeta = other.tables.roam_meta!.rows[0];
      if (other.storeKey !== null || other.head !== 0 || otherMeta.capture_enabled !== 0 || otherMeta.importing !== 0 ||
          otherMeta.hlc_ms !== 0 || otherMeta.hlc_count !== 0 ||
          ["roam_changes", "roam_versions", "roam_receipts", "roam_cursors"]
            .some(name => other.tables[name]!.rows.length > 0) ||
          candidate.scope === "worktree" && ["roam_sessions", "roam_seed_progress"]
            .some(name => other.tables[name]!.rows.length > 0)) return "unknown";
    }
    const globalMeta = global.inventory.tables.roam_meta!.rows[0];
    if (!(global.inventory.storeKey === null || global.inventory.storeKey === "global") || global.inventory.head !== 0 ||
        globalMeta.capture_enabled !== 0 || globalMeta.importing !== 0 || globalMeta.hlc_ms !== 0 || globalMeta.hlc_count !== 0 ||
        ["roam_changes", "roam_versions", "roam_receipts", "roam_cursors", "session_homes", "roam_locations"]
          .some(name => global.inventory!.tables[name]!.rows.length > 0) ||
        ["roam_store_links", "roam_folder_associations", "roam_repo_maps", "roam_workspace_maps", "roam_home_actions"]
          .some(name => catalog.tables[name]!.rows.length > 0)) return "unknown";
    if (file.scope === "worktree") {
      const local = file.inventory, meta = local.tables.roam_meta!.rows[0];
      if (local.storeKey !== null || meta.capture_enabled === 1 || meta.importing === 1 ||
          ["roam_sessions", "roam_seed_progress", "roam_changes", "roam_versions", "roam_receipts"].some(name => local.tables[name]!.rows.length > 0) ||
          local.tables.roam_cursors!.rows.some(row => typeof row.peer_machine === "string" && row.peer_machine !== "")) return "roamed";
      if (local.tables.roam_cursors!.rows.length || local.head !== 0 || meta.hlc_ms !== 0 || meta.hlc_count !== 0) return "unknown";
    }
    return "native";
  } catch {
    return "unknown";
  }
}

function evidenceFormat(value: unknown): EvidenceFormat {
  if (value === undefined) return 1;
  if (value === 1 || value === 2) return value;
  throw new Error("Unsupported evidence format");
}

export const legacyTables = ["roam_meta", "global_memory", "memory", "sessions", "runs", "run_events", "run_routes", "session_bindings", "roam_locations",
  "session_homes", "roam_sessions", "roam_seed_progress", "todos", "roam_changes", "roam_versions", "roam_receipts",
  "roam_cursors"] as const;

function legacyValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new Error("Unsafe integer in legacy inventory");
    return number;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid number in legacy inventory");
  if (Buffer.isBuffer(value)) return { blobBase64: value.toString("base64") };
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  throw new Error("Unsupported value in legacy inventory");
}

function legacyRows(db: Db, sql: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const row of db.prepare(sql).safeIntegers().iterate() as Iterable<Record<string, unknown>>) {
    rows.push(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, legacyValue(value)])));
  }
  return rows;
}

function inventorySnapshot(db: Db, scope: Scope, file: LegacyInventory["file"], nativeProject: string | null, format: EvidenceFormat, evidenceBudget: boolean, remainingBytes: number = EVIDENCE_PART_LIMIT): LegacyInventory {
  if (!db.raw.readonly) throw new Error("Legacy inventory requires a read only snapshot");
  const read = () => {
    const version = Number(db.pragma("user_version"));
    if (!Number.isSafeInteger(version) || version < 0 || version > 14) throw new Error("Not a legacy schema");
    const compactEvents = format === 2 && version === 14 && scope === "worktree";
    const otherBytes = evidenceBudget ? estimateEvidenceTables(db.raw, compactEvents ? legacyTables.filter(name => name !== "run_events") : legacyTables, remainingBytes) : 0;
    if (db.pragma("quick_check") !== "ok") throw new Error("Inconsistent SQLite snapshot");
    const schema = legacyRows(db, "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name");
    const names = new Set(schema.filter(row => row.type === "table").map(row => row.name));
    const events = compactEvents && names.has("run_events") ? projectRunEvents(db, remainingBytes - otherBytes) : null;
    const tables: LegacyInventory["tables"] = {};
    for (const name of legacyTables) {
      if (!names.has(name)) { tables[name] = null; continue; }
      if (name === "run_events" && compactEvents) { tables[name] = events; continue; }
      const columns = Array.from(db.prepare(`PRAGMA table_info(${name})`).iterate() as Iterable<{ name: string }>, column => column.name);
      const rows = legacyRows(db, `SELECT * FROM ${name}`);
      if (name === "roam_changes" && columns.includes("seq")) {
        rows.sort((a, b) => Number(a.seq) - Number(b.seq));
      } else {
        rows.sort((a, b) => {
          const left = canonicalScopedJson(a), right = canonicalScopedJson(b);
          return left < right ? -1 : left > right ? 1 : 0;
        });
      }
      tables[name] = { columns, rows };
    }
    const meta = tables.roam_meta?.rows.find(row => row.id === 1);
    const text = (value: unknown) => typeof value === "string" ? value : null;
    const changes = tables.roam_changes;
    const sequences = changes?.columns.includes("seq") ? changes.rows.map(row => row.seq) : null;
    if (sequences && sequences.some(seq => typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)) {
      throw new Error("Invalid legacy change sequence");
    }
    const head = sequences ? (sequences.length ? sequences[sequences.length - 1] as number : 0) : null;
    const evidence = { version, scope, file, machine: text(meta?.machine_id), stream: text(meta?.stream_id),
      storeKey: text(meta?.store_key), nativeProject, head, schema, tables };
    return { ...evidence, digest: createHash("sha256").update(canonicalScopedJson(evidence)).digest("hex") };
  };
  return db.raw.inTransaction ? read() : db.raw.transaction(read)();
}

function rejectSidecars(file: string): void {
  const base = basename(file);
  if (readdirSync(dirname(file)).some(name => name === `${base}-wal` || name === `${base}-shm` ||
      name === `${base}-journal` || name.startsWith(`${base}-mj`))) {
    throw new Error("Unaccounted SQLite sidecar");
  }
}

function fileHash(fd: number, destination?: number): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  let position = 0;
  for (;;) {
    const count = readSync(fd, buffer, 0, buffer.length, position);
    if (!count) break;
    hash.update(buffer.subarray(0, count));
    if (destination !== undefined) {
      let written = 0;
      while (written < count) {
        const n = writeSync(destination, buffer, written, count - written, position + written);
        if (n <= 0) throw new Error("Could not copy legacy file");
        written += n;
      }
    }
    position += count;
    if (!Number.isSafeInteger(position)) throw new Error("Legacy file is too large");
  }
  return hash.digest("hex");
}

function checkUnchanged(file: string, physical: ReturnType<typeof scopedFileIdentity>, fd: number,
  before: BigIntStats, sha256: string): void {
  rejectSidecars(physical.path);
  const digest = fileHash(fd);
  const after = fstatSync(fd, { bigint: true });
  const current = lstatSync(file, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || current.dev !== before.dev ||
      current.ino !== before.ino || current.nlink !== 1n || realpathSync(file) !== physical.path || digest !== sha256) {
    throw new Error("Changed legacy file");
  }
  rejectSidecars(physical.path);
}

/** Only for a caller-owned, unmodified private snapshot; use inspectLegacyFile for source files. */
export function inspectLegacy(db: Db, scope: Scope, options: { format?: EvidenceFormat; evidenceBudget?: boolean } = {}): LegacyInventory {
  const format = evidenceFormat(options.format);
  if (!db.raw.readonly || !db.raw.name || db.raw.name === ":memory:") throw new Error("Legacy inventory requires a file snapshot");
  const file = scopedFileIdentity(db.raw.name);
  rejectSidecars(file.path);
  const link = lstatSync(db.raw.name, { bigint: true });
  const fd = openSync(db.raw.name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!link.isFile() || link.nlink !== 1n || link.dev !== before.dev || link.ino !== before.ino ||
        String(before.dev) !== file.dev || String(before.ino) !== file.ino) throw new Error("Changed legacy file");
    const sha256 = fileHash(fd);
    const inventory = inventorySnapshot(db, scope, { ...file, sha256 }, null, format, options.evidenceBudget === true);
    checkUnchanged(db.raw.name, file, fd, before, sha256);
    return inventory;
  } finally { closeSync(fd); }
}

/**
 * Observe a cold file, not a writer fence or migration authority. The caller must
 * keep scratch outside the entire source set and verify any supplied native
 * project against the catalog. An absent project is unknown, not a new store.
 */
export function inspectLegacyFile(
  file: string, scope: Scope, options: { scratchRoot?: string; nativeProject?: string; format?: EvidenceFormat; evidenceBudget?: boolean; remainingBytes?: number } = {},
): { kind: "missing"; file: string } | { kind: "present"; inventory: LegacyInventory } {
  const format = evidenceFormat(options.format);
  if (!isAbsolute(file) || resolve(file) !== file) throw new Error("Expected an absolute legacy file path");
  let link;
  try { link = lstatSync(file, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing", file };
    throw error;
  }
  if (!link.isFile() || link.nlink !== 1n) throw new Error("Unsafe legacy file");
  const physical = scopedFileIdentity(file);
  rejectSidecars(physical.path);
  const scratch = realpathSync(options.scratchRoot ?? tmpdir());
  const sourceDirectory = dirname(physical.path);
  if (scratch === sourceDirectory || scratch.startsWith(sourceDirectory + sep)) {
    throw new Error("Scratch must be outside the source directory");
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.dev !== link.dev || before.ino !== link.ino ||
        String(before.dev) !== physical.dev || String(before.ino) !== physical.ino) throw new Error("Changed legacy file");
    const temp = mkdtempSync(join(scratch, "spider-legacy-"));
    try {
      const copy = join(temp, "snapshot.db");
      const output = openSync(copy, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      let sha256: string;
      try { sha256 = fileHash(fd, output); } finally { closeSync(output); }
      const snapshot = openDbReadOnly(copy);
      if (!snapshot) throw new Error("Missing private SQLite snapshot");
      let inventory: LegacyInventory;
      try { inventory = inventorySnapshot(snapshot, scope, { ...physical, sha256 }, options.nativeProject ?? null, format, options.evidenceBudget === true, options.remainingBytes); }
      finally { snapshot.close(); }
      checkUnchanged(file, physical, fd, before, sha256);
      return { kind: "present", inventory };
    } finally { rmSync(temp, { recursive: true, force: true }); }
  } finally { closeSync(fd); }
}

/** A binding is evidence, not permission to migrate or a proof of a root. */
export type ChildBinding = {
  child: string;
  parent: string;
  run: string;
  dispatchStore: string;
  childStore: string;
  origin: string;
  headerDigest: string;
  eventUuid: string;
};

/**
 * The caller supplies cold, origin-local files and effective cwd registrations.
 * Each cwd/store pair must itself come from the inspected catalog, placement and
 * project configuration, not from the transcript path. The offline verifier
 * must replay that evidence before treating a binding as authority. `remote`
 * contains bindings collected on other origins and subject to the same replay;
 * no path in a remote locator is ever opened on this machine.
 */
export type OriginFiles = {
  machine: string;
  dispatchStore: string;
  transcriptRoots: string[];
  stores: { store: string; cwd: string; db: Db }[];
  remote: ChildBinding[];
};

type Run = { id: string; session_id: string; origin_machine: string };
type Event = { uuid: string | null; run_id: string | null; session_id: string; payload: string | null };
type Header = { id: string; cwd: string; version: number; digest: string };

function hold(origin: OriginFiles, reason: string, run?: string, childStore?: string): never {
  throw new LedgerUpgradeHold({
    code: "child-evidence",
    machine: origin.machine,
    store: origin.dispatchStore,
    root: null,
    needs: `Inspect child evidence${run ? ` for run ${run}` : ""}: ${reason}${childStore ? ` (child store ${childStore})` : ""}.`,
  });
}

function readStore<T>(origin: OriginFiles, store: string, read: () => T, run?: string): T {
  try { return read(); }
  catch (error) {
    if (error instanceof LedgerUpgradeHold) throw error;
    return hold(origin, "unreadable store evidence", run, store);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function readHeaderFile(origin: OriginFiles, file: string, run?: string): Header {
  let fd: number | undefined;
  try {
    const link = lstatSync(file);
    if (!link.isFile() || link.nlink !== 1 || realpathSync(file) !== file) hold(origin, "unsafe transcript file", run);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.dev !== link.dev || before.ino !== link.ino) {
      hold(origin, "changed transcript file", run);
    }
    // Only the complete, bounded first record is needed. Never retain the body.
    const bytes = Buffer.alloc(65536);
    let used = 0;
    let newline = -1;
    while (used < bytes.length && newline < 0) {
      const n = readSync(fd, bytes, used, bytes.length - used, used);
      if (!n) break;
      newline = bytes.indexOf(10, used);
      used += n;
    }
    if (newline < 0 || newline >= used) hold(origin, "missing or oversized transcript header", run);
    const after = fstatSync(fd);
    const current = lstatSync(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        current.dev !== before.dev || current.ino !== before.ino || realpathSync(file) !== file) {
      hold(origin, "changed transcript file", run);
    }
    const line = bytes.subarray(0, newline + 1);
    const data: unknown = parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(line.subarray(0, -1)));
    if (!isRecord(data) || data.type !== "session" || !Number.isInteger(data.version) ||
        !validText(data.timestamp) || !Number.isFinite(Date.parse(data.timestamp)) ||
        !validText(data.id) || !validText(data.cwd) || !isAbsolute(data.cwd) || resolve(data.cwd) !== data.cwd) {
      hold(origin, "invalid transcript header", run);
    }
    return { id: data.id as string, cwd: data.cwd as string, version: data.version as number,
      digest: createHash("sha256").update(line).digest("hex") };
  } catch (error) {
    if (error instanceof LedgerUpgradeHold) throw error;
    return hold(origin, "unreadable transcript or header", run);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readChildHeader(origin: OriginFiles, directory: string, run: string): Header {
  if (!isAbsolute(directory) || resolve(directory) !== directory || basename(directory) !== run ||
      basename(dirname(directory)) !== "subagent-sessions") hold(origin, "invalid transcript locator", run);
  const root = dirname(dirname(directory));
  if (!origin.transcriptRoots.includes(root)) hold(origin, "unlisted transcript root", run);
  try {
    if (realpathSync(root) !== root || realpathSync(directory) !== directory || !directory.startsWith(root + sep)) {
      hold(origin, "unsafe transcript directory", run);
    }
    const names = readdirSync(directory).filter(name => name.endsWith(".jsonl"));
    if (names.length !== 1) hold(origin, "missing or ambiguous transcript", run);
    const name = names[0];
    const fresh = name === `${run}.jsonl`;
    const suffix = `_${run}.jsonl`;
    const fork = name.endsWith(suffix) && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(name.slice(0, -suffix.length));
    if (!fresh && !fork) hold(origin, "unrecognized transcript name", run);
    const header = readHeaderFile(origin, join(directory, name), run);
    if (fork && header.id !== run) hold(origin, "invalid transcript header", run);
    return header;
  } catch (error) {
    if (error instanceof LedgerUpgradeHold) throw error;
    return hold(origin, "unreadable transcript or header", run);
  }
}

function verifyStores(db: Db, origin: OriginFiles): void {
  if (!validText(origin.machine) || !validText(origin.dispatchStore)) hold(origin, "missing origin or dispatch store");
  const stores = new Map<string, Db>();
  const cwds = new Set<string>();
  for (const entry of origin.stores) {
    if (!validText(entry.store) || !validText(entry.cwd) || !isAbsolute(entry.cwd) || resolve(entry.cwd) !== entry.cwd ||
        cwds.has(entry.cwd) || (stores.has(entry.store) && stores.get(entry.store) !== entry.db)) {
      hold(origin, "invalid or duplicate store evidence");
    }
    cwds.add(entry.cwd);
    stores.set(entry.store, entry.db);
    const meta = readStore(origin, entry.store, () => entry.db.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get()) as
      { machine_id: string; store_key: string | null } | undefined;
    if (!meta || meta.machine_id !== origin.machine || (meta.store_key ? meta.store_key !== entry.store : entry.db.raw.name !== entry.store)) {
      hold(origin, "store identity or origin mismatch", undefined, entry.store);
    }
  }
  if (stores.get(origin.dispatchStore) !== db) hold(origin, "missing dispatch store");
}

/** Collect only proved links; callers must hold any source for which this throws. */
export function collectChildBindings(db: Db, origin: OriginFiles, options: { format?: EvidenceFormat; evidenceBudget?: boolean } = {}): ChildBinding[] {
  const format = evidenceFormat(options.format);
  if (!db.raw.inTransaction) return db.raw.transaction(() => collectChildBindings(db, origin, options))();
  verifyStores(db, origin);
  let runs: Run[], events: Event[];
  try {
    const runBytes = options.evidenceBudget ? estimateEvidenceTables(db.raw, format === 2 ? ["runs"] : ["runs", "run_events"]) : 0;
    const projected = format === 2 ? projectRunEvents(db, EVIDENCE_PART_LIMIT - runBytes) : null;
    runs = Array.from(db.prepare("SELECT id,session_id,origin_machine FROM runs ORDER BY id").iterate() as Iterable<Run>);
    events = projected ? projected.rows as unknown as Event[] :
      Array.from(db.prepare("SELECT uuid,run_id,session_id,payload FROM run_events WHERE type='child_transcript' ORDER BY id").iterate() as Iterable<Event>);
  } catch (error) {
    hold(origin, error instanceof Error ? error.message : "unreadable store evidence");
  }
  const byRun = new Map<string, Event[]>();
  for (const event of events) {
    if (!validText(event.run_id)) hold(origin, "locator without a run");
    const list = byRun.get(event.run_id) ?? [];
    list.push(event);
    byRun.set(event.run_id, list);
  }
  const bindings: ChildBinding[] = [];
  const children = new Set<string>();
  for (const run of runs) {
    if (!isRoamUuid(run.id) || !validText(run.session_id) || !isRoamUuid(run.origin_machine)) hold(origin, "invalid run identity");
    const matching = byRun.get(run.id) ?? [];
    byRun.delete(run.id);
    if (matching.length !== 1) hold(origin, "missing or ambiguous locator", run.id);
    const event = matching[0];
    if (!validText(event.uuid) || event.session_id !== run.session_id ||
        !readStore(origin, origin.dispatchStore, () => db.prepare("SELECT 1 FROM sessions WHERE id=?").get(run.session_id), run.id)) {
      hold(origin, "event and run owners disagree", run.id);
    }
    let locator: unknown;
    try { locator = parseRoamJson(event.payload ?? "null"); } catch { hold(origin, "invalid locator", run.id); }
    if (!isRecord(locator) || locator.version !== 1 || ("directory" in locator && "history" in locator)) {
      hold(origin, "invalid locator", run.id);
    }
    let binding: ChildBinding;
    if (isRecord(locator.history)) {
      const machine = locator.history.machineId;
      if (!isRoamUuid(machine) || machine !== run.origin_machine || machine === origin.machine) hold(origin, "invalid remote origin", run.id);
      const matches = origin.remote.filter(item => item.origin === machine && item.eventUuid === event.uuid &&
        item.run === run.id && item.parent === run.session_id && item.dispatchStore === origin.dispatchStore);
      if (matches.length !== 1) hold(origin, "missing or ambiguous origin evidence", run.id);
      binding = matches[0];
      if (!validText(binding.child) || !validText(binding.childStore) || !/^[a-f0-9]{64}$/.test(binding.headerDigest)) {
        hold(origin, "invalid origin evidence", run.id);
      }
    } else {
      if (run.origin_machine !== origin.machine || !validText(locator.directory)) hold(origin, "unknown transcript origin", run.id);
      const header = readChildHeader(origin, locator.directory, run.id);
      const matchingStores = origin.stores.filter(entry => entry.cwd === header.cwd);
      if (matchingStores.length !== 1) hold(origin, "unknown or ambiguous effective child store", run.id);
      const childStore = matchingStores[0];
      const owners = new Set(origin.stores.filter(entry => readStore(origin, entry.store,
        () => entry.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(header.id), run.id)).map(entry => entry.store));
      if (owners.size !== 1 || !owners.has(childStore.store)) hold(origin, "missing or conflicting child session", run.id, childStore.store);
      const child = readStore(origin, childStore.store,
        () => childStore.db.prepare("SELECT origin_machine FROM sessions WHERE id=?").get(header.id), run.id) as { origin_machine: string };
      if (child.origin_machine !== origin.machine) hold(origin, "child origin mismatch", run.id, childStore.store);
      binding = { child: header.id, parent: run.session_id, run: run.id, dispatchStore: origin.dispatchStore,
        childStore: childStore.store, origin: origin.machine, headerDigest: header.digest, eventUuid: event.uuid };
    }
    const key = `${binding.childStore}\0${binding.child}`;
    if (children.has(key)) hold(origin, "conflicting child runs", run.id, binding.childStore);
    children.add(key);
    bindings.push(binding);
  }
  if (byRun.size) hold(origin, "locator without matching run");
  return bindings;
}


/**
 * These are cold, complete origin inputs, not migration authority. The caller
 * must enumerate all possible stores and native sessions trees, and replay
 * registrations, remote bindings and placements against the catalog, original
 * files and saved configuration before conversion. An omitted store or tree
 * is not evidence that no child or collision exists. `nativeSessions` names
 * the inspected Pi sessions trees on this origin.
 */
export type RootEvidence = {
  origin: OriginFiles;
  nativeSessions: string[];
  placements: { session: string; store: string; file: string; cwd: string; historyMachine: string }[];
};

type SessionRow = { id: string; parent_session_id: string | null; origin_machine: string | null };
type LocatedSession = { store: string; row: SessionRow };

function rootHold(e: RootEvidence, id: string, reason: string): never {
  throw new LedgerUpgradeHold({ code: "root-evidence", machine: e.origin.machine,
    store: e.origin.dispatchStore, root: null, needs: `Inspect ancestry for ${id}: ${reason}.` });
}

function nativeFiles(e: RootEvidence, id: string): string[] {
  const files: string[] = [];
  let visited = 0;
  for (const root of e.nativeSessions) {
    try {
      if (!isAbsolute(root) || resolve(root) !== root || basename(root) !== "sessions" ||
          root.split(sep).includes("subagent-sessions") || realpathSync(root) !== root || !lstatSync(root).isDirectory()) {
        rootHold(e, id, "invalid native sessions tree");
      }
      for (const directory of readdirSync(root, { withFileTypes: true })) {
        if (++visited > 10000) rootHold(e, id, "native sessions discovery limit exceeded");
        if (directory.isSymbolicLink()) rootHold(e, id, "linked native sessions directory");
        if (!directory.isDirectory()) continue;
        const dir = join(root, directory.name);
        if (realpathSync(dir) !== dir) rootHold(e, id, "unsafe native sessions directory");
        for (const file of readdirSync(dir, { withFileTypes: true })) {
          if (++visited > 10000) rootHold(e, id, "native sessions discovery limit exceeded");
          if (file.name.endsWith(`_${id}.jsonl`)) {
            const timestamp = file.name.slice(0, -(`_${id}.jsonl`.length));
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(timestamp)) {
              rootHold(e, id, "invalid native transcript name");
            }
            files.push(join(dir, file.name));
          }
        }
      }
    } catch (error) {
      if (error instanceof LedgerUpgradeHold) throw error;
      rootHold(e, id, "unreadable native sessions tree");
    }
  }
  return files;
}

function verifyRootFile(e: RootEvidence, session: LocatedSession): void {
  const { id, origin_machine } = session.row;
  const placements = e.placements.filter(item => item.session === id);
  if (placements.length > 1) rootHold(e, id, "ambiguous saved placements");
  const native = nativeFiles(e, id);
  if (native.length > 1) rootHold(e, id, "ambiguous native transcripts");
  const placement = placements[0];
  if (placement && (placement.store !== session.store || placement.historyMachine !== e.origin.machine ||
      placement.historyMachine !== origin_machine || !isAbsolute(placement.file) || resolve(placement.file) !== placement.file ||
      placement.file.split(sep).includes("subagent-sessions"))) {
    rootHold(e, id, "saved placement or history origin disagrees");
  }
  const files = new Set([...native, ...(placement ? [placement.file] : [])]);
  if (files.size !== 1 || origin_machine !== e.origin.machine) rootHold(e, id, "missing or conflicting original top level file");
  const file = [...files][0];
  let header: Header;
  try { header = readHeaderFile(e.origin, file); }
  catch (error) {
    if (error instanceof LedgerUpgradeHold) rootHold(e, id, error.hold.needs);
    throw error;
  }
  if (header.version !== 3 || header.id !== id || placement && (placement.file !== file || placement.cwd !== header.cwd)) {
    rootHold(e, id, "top level header and placement disagree");
  }
  const registered = e.origin.stores.filter(entry => entry.cwd === header.cwd);
  if (registered.length !== 1 || registered[0].store !== session.store) {
    rootHold(e, id, "top level effective store is unproved");
  }
}

function walkRoot(id: string, context: {
  lookup(id: string): LocatedSession;
  links(id: string): ChildBinding[];
  verifyChild(id: string): void;
  verifyTop(session: LocatedSession): void;
  fail(id: string, reason: string): never;
}): string {
  const seen = new Set<string>();
  while (true) {
    if (seen.has(id)) context.fail(id, "ancestry cycle");
    seen.add(id);
    const current = context.lookup(id);
    const links = context.links(id);
    if (links.length > 1) context.fail(id, "conflicting child runs");
    const link = links[0];
    if (link) {
      context.verifyChild(id);
      const parent = context.lookup(link.parent);
      if (link.childStore !== current.store || link.dispatchStore !== parent.store ||
          link.origin !== current.row.origin_machine) context.fail(id, "child, parent or origin store disagrees");
      if (current.row.parent_session_id !== null && current.row.parent_session_id !== link.parent) {
        context.fail(id, "SQL and child parents disagree");
      }
      id = link.parent;
    } else if (current.row.parent_session_id !== null) {
      if (!validText(current.row.parent_session_id)) context.fail(id, "invalid SQL parent");
      id = current.row.parent_session_id;
    } else {
      context.verifyTop(current);
      return id;
    }
  }
}

/** Resolve only against the supplied, replayable origin evidence; never authorize conversion here. */
export function resolveRoot(id: string, e: RootEvidence): string {
  if (!validText(id)) rootHold(e, String(id), "invalid session identity");
  const stores = new Map<string, Db>();
  for (const entry of e.origin.stores) {
    const existing = stores.get(entry.store);
    if (existing && existing !== entry.db) rootHold(e, id, "conflicting store identities");
    stores.set(entry.store, entry.db);
  }
  const dispatch = stores.get(e.origin.dispatchStore);
  if (!dispatch) rootHold(e, id, "missing dispatch store");
  verifyStores(dispatch, e.origin);
  const sessions = new Map<string, LocatedSession[]>();
  for (const [store, db] of stores) {
    const rows = readStore(e.origin, store, () => db.prepare("SELECT id,parent_session_id,origin_machine FROM sessions").all()) as SessionRow[];
    for (const row of rows) {
      if (!validText(row.id)) rootHold(e, id, "invalid session row");
      const matches = sessions.get(row.id) ?? [];
      matches.push({ store, row });
      sessions.set(row.id, matches);
    }
  }
  // Recollect every listed store: an omitted or unmatched locator cannot turn
  // a child into a root. Incomplete origin coverage remains a caller precondition.
  const bindings = new Map<string, ChildBinding[]>();
  for (const [store, db] of stores) {
    for (const binding of collectChildBindings(db, { ...e.origin, dispatchStore: store })) {
      const matches = bindings.get(binding.child) ?? [];
      matches.push(binding);
      bindings.set(binding.child, matches);
    }
  }
  const lookup = (sessionId: string): LocatedSession => {
    const matches = sessions.get(sessionId) ?? [];
    if (matches.length !== 1) rootHold(e, sessionId, matches.length ? "session appears in multiple stores" : "missing session row");
    return matches[0];
  };
  return walkRoot(id, {
    lookup: sessionId => {
      const current = lookup(sessionId);
      if (current.row.parent_session_id !== null && !(bindings.get(sessionId) ?? []).length &&
          current.row.origin_machine !== e.origin.machine) rootHold(e, sessionId, "foreign SQL ancestry needs origin evidence");
      return current;
    },
    links: sessionId => bindings.get(sessionId) ?? [],
    verifyChild: sessionId => { if (nativeFiles(e, sessionId).length) rootHold(e, sessionId, "child identity also has a native transcript"); },
    verifyTop: session => verifyRootFile(e, session),
    fail: (sessionId, reason) => rootHold(e, sessionId, reason),
  });
}


/** Retained collector facts. The CLI validates the bundle before constructing this value. */
export type ReplayPart = StoreEvidence["part"] & {
  cohort: string;
  sources: StoreEvidence["part"]["sources"] & { transcriptRoots: string[] };
  headers: { path: string; id: string; cwd: string; version: number; timestamp: string; sha256: string; defect?: string }[];
  transcriptDefects?: { path: string; detail: string; contentSha256: string }[];
  childBindings: ChildBinding[];
};
export type EvidenceReference = { part: string; file: string };
export type CohortEvidence = {
  cohort: string;
  parts: { sha256: string; content: ReplayPart }[];
  writers: EvidenceReference[];
  stores: EvidenceReference[];
  holders: { key: string; parts: string[] }[];
};
export type ImpactFile = { machine: string; file: string };
export type FileVerdict = {
  machine: string;
  file: string;
  scope: Scope | "unknown";
  impact: {
    fileId: string | null;
    retired?: true;
    kind: "present" | "missing" | "refused";
    storeKey: string | null;
    fileIssues: string[];
    repoRows: number;
    repoLayoutUnproved: boolean;
    affectedCount: number | null;
    missingOrigins: string[];
    unresolvedSessions: string[];
    sessionIssues: string[];
    delayedRoots: string[];
    dependentFiles: ImpactFile[];
    evidence: { part: string; source: string | null; inventory: string | null };
  };
  classification: "native" | "roamed" | "unknown";
  root: string | null;
  owner: { machine: string; epoch: number | null } | null;
  sourceIds: { session: string; id: number; uuid: string | null }[];
  unresolved: string[];
  reasons: string[];
  candidate: boolean;
  inputsExplained: null;
  slotsDelivered: null;
};

type ReplayFile = ReplayPart["files"][number];
type ReplayOrigin = CohortEvidence["parts"][number];
function cutoverOriginal(part: ReplayPart, target: ReplayFile): ReplayFile | undefined {
  if (!target.project || !target.projectIdentity || !target.inventory?.storeKey) return undefined;
  const key = target.inventory.storeKey;
  const linked = part.catalog?.tables.roam_store_links?.rows.filter(row => row.store_key === key && row.file === target.path) ?? [];
  if (linked.length !== 1 || (part.catalog?.tables.roam_folder_associations?.rows ?? []).some(row =>
    row.path === target.project && row.worktree_key !== key)) return undefined;
  const originals = part.files.filter(file => file.project === target.project && file.projectIdentity &&
    canonicalScopedJson(file.projectIdentity) === canonicalScopedJson(target.projectIdentity) &&
    file.inventory?.storeKey === key && retiredNativeCopy(part, file));
  return originals.length === 1 ? originals[0] : undefined;
}
const replayRows = (file: ReplayFile, name: string): Record<string, unknown>[] => {
  const table = file.inventory?.tables[name];
  if (!table || !Array.isArray(table.rows)) throw new Error(`Missing ${name} evidence`);
  return table.rows;
};
const replayStore = (file: ReplayFile) => file.inventory?.storeKey ?? file.path;
const same = (left: unknown, right: unknown) => canonicalScopedJson(left) === canonicalScopedJson(right);

function replayPlacement(part: ReplayPart, session: string): Record<string, unknown> | null {
  const global = part.files.find(file => file.path === join(part.sources.globalRoot, "spider.db"));
  if (!global) throw new Error("Missing local global store");
  const prefix = "spider-local:relocate-managed:";
  const matches: Record<string, unknown>[] = [];
  for (const row of replayRows(global, "roam_cursors")) {
    if (row.peer_machine !== "" || typeof row.peer_stream !== "string" || !row.peer_stream.startsWith(prefix)) continue;
    const parsed: unknown = parseRoamJson(row.peer_stream.slice(prefix.length));
    if (!Array.isArray(parsed) || parsed.length !== 2 || !validText(parsed[0]) || !isRecord(parsed[1])) throw new Error("Invalid saved placement");
    if (parsed[0] !== session) continue;
    if (parsed[1].sessionId !== session) throw new Error("Conflicting saved placement");
    matches.push(parsed[1]);
  }
  if (matches.length > 1) throw new Error("Ambiguous saved placement");
  return matches[0] ?? null;
}

function replayNativePath(part: ReplayPart, id: string, path: string): boolean {
  const suffix = `_${id}.jsonl`;
  return part.sources.transcriptRoots.some(root => {
    if (!isAbsolute(root) || resolve(root) !== root || basename(root) !== "sessions") return false;
    if (!path.startsWith(root + sep)) return false;
    const rest = path.slice(root.length + 1).split(sep);
    if (rest.length !== 2 || !rest[1].endsWith(suffix)) return false;
    return /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(rest[1].slice(0, -suffix.length));
  });
}
function replayNativeFiles(part: ReplayPart, id: string) {
  return part.headers.filter(header => replayNativePath(part, id, header.path));
}
function transcriptProblem(part: ReplayPart, id: string, placedFile?: unknown): string | undefined {
  const needed = (path: string) => path === placedFile || replayNativePath(part, id, path);
  const rootDefect = part.headers.find(header => header.defect && needed(header.path))?.defect ??
    part.transcriptDefects?.find(defect => needed(defect.path))?.detail;
  if (rootDefect) return rootDefect;
  for (const binding of part.childBindings.filter(item => item.child === id)) {
    const events = part.files.flatMap(file => file.inventory?.tables.run_events?.rows ?? []);
    for (const event of events) {
      if (event.uuid !== binding.eventUuid || event.run_id !== binding.run || typeof event.payload !== "string") continue;
      try {
        const locator: unknown = parseRoamJson(event.payload);
        if (!isRecord(locator) || typeof locator.directory !== "string") continue;
        const header = part.headers.find(item => dirname(item.path) === locator.directory && item.sha256 === binding.headerDigest);
        if (header?.defect) return header.defect;
      } catch { /* Replay reports malformed child locators separately. */ }
    }
  }
  return undefined;
}

/** Replay the collector's folder and both store identities. A box has no native registration. */
function associatedRepo(part: ReplayPart, work: ReplayFile): ReplayFile | undefined {
  const directory = join(part.sources.globalRoot, "roam", "stores");
  const storage = containsPath(directory, work.path) ? "private" : "native";
  const folders = part.catalog?.tables.roam_folder_associations?.rows.filter(row => row.path === work.project) ?? [];
  if (storage === "native" && !folders.length) return undefined;
  const fail = (): never => { throw new Error(`Unproved ${storage} store pair`); };
  const tables = part.catalog?.tables, key = work.inventory?.storeKey, project = work.projectIdentity;
  const config = part.configuration.find(item => item.path === join(part.sources.globalRoot, "roam", "config.json"))?.facts;
  if (!tables || !key || storeScope(key) !== "worktree" || !project || project.path !== work.project ||
      !isRecord(config) || config.role !== (storage === "private" ? "box" : "hub") || config.machineId !== part.machine) return fail();
  const repoKey = `repo:${key.slice("worktree:".length, key.lastIndexOf(":"))}`;
  if (storage === "private" && folders.length === 0) {
    // Older cutovers predate folder associations. Bind both private targets to
    // the same original registration, rather than inferring a pair from names.
    const original = cutoverOriginal(part, work);
    const registrations = (tables.projects?.rows ?? []).filter(row => row.project_key === work.project && row.db_path === original?.path);
    if (!original || registrations.length !== 1) return fail();
    const oldRepos = part.files.filter(file => file.inventory?.storeKey === repoKey &&
      registeredRepo(part, registrations[0], file) && retiredNativeCopy(part, file));
    if (oldRepos.length !== 1) return fail();
    const links = tables.roam_store_links?.rows.filter(row => row.store_key === repoKey) ?? [];
    const repos = part.files.filter(file => file.inventory?.storeKey === repoKey && !retiredNativeCopy(part, file));
    if (links.length !== 1 || repos.length !== 1 || repos[0].path !== links[0].file ||
        repos[0].scope !== "repo" || repos[0].kind !== "present" || repos[0].errors.length) return fail();
    return repos[0];
  }
  const matches = (row: Record<string, unknown>, file: { dev: string; ino: string }) =>
    typeof row.dev === "string" && typeof row.ino === "string" && row.ino !== "0" &&
    matchesSavedInodeAtSamePath({ dev: row.dev, ino: row.ino }, file);
  if (folders.length !== 1 || folders[0].worktree_key !== key || folders[0].repo_key !== repoKey || !matches(folders[0], project)) return fail();
  const linked = (store: string, scope: "worktree" | "repo") => {
    const path = storage === "private" ? join(directory, `${createHash("sha256").update(store).digest("hex")}.db`)
      : part.files.find(file => file.inventory?.storeKey === store && !retiredNativeCopy(part, file))?.path;
    if (!path || containsPath(directory, path) !== (storage === "private")) return fail();
    const links = tables.roam_store_links?.rows.filter(row => row.store_key === store || row.file === path) ?? [];
    const files = part.files.filter(file => !retiredNativeCopy(part, file) && (file.path === path || file.inventory?.storeKey === store));
    const link = links[0], file = files[0], inventory = file?.inventory;
    if (links.length !== 1 || link.store_key !== store || link.file !== path || link.storage !== storage ||
        link.machine_id !== part.machine || files.length !== 1 || file.path !== path || file.scope !== scope ||
        file.kind !== "present" || file.errors.length || !inventory || inventory.storeKey !== store || inventory.file.path !== path ||
        inventory.machine !== part.machine || !isRoamUuid(inventory.stream) || link.stream_id !== inventory.stream ||
        !matches(link, inventory.file)) return fail();
    return file;
  };
  if (linked(key, "worktree") !== work) return fail();
  return linked(repoKey, "repo");
}

function placementCwd(part: ReplayPart, work: ReplayFile, repo: ReplayFile | undefined, placement: Record<string, unknown>): boolean {
  if (!repo) return placement.cwd === work.project;
  const cwd = placement.cwd, project = work.project;
  if (!project || !validText(cwd) || resolve(cwd) !== cwd || !containsPath(project, cwd) ||
      !same(placement.stores, [work.inventory!.storeKey, repo.inventory!.storeKey])) return false;
  // Pi selects the nearest associated ancestor, not any prefix of the cwd.
  return !part.catalog!.tables.roam_folder_associations!.rows.some(row => validText(row.path) && row.path !== project &&
    containsPath(project, row.path) && containsPath(row.path, cwd));
}

function replayRoot(part: ReplayPart, id: string, cohort?: CohortEvidence): { root: string; file: ReplayFile } {
  const worktrees = part.files.filter(file => file.scope === "worktree" && file.kind === "present" && file.inventory && !retiredNativeCopy(part, file));
  const located = new Map<string, { store: string; row: SessionRow; file: ReplayFile }[]>();
  for (const file of worktrees) {
    for (const row of replayRows(file, "sessions")) {
      if (!validText(row.id) || row.parent_session_id !== null && !validText(row.parent_session_id) ||
          !isRoamUuid(row.origin_machine)) throw new Error("Invalid session identity");
      const entries = located.get(row.id) ?? [];
      entries.push({ store: replayStore(file), row: { id: row.id, parent_session_id: row.parent_session_id as string | null,
        origin_machine: row.origin_machine }, file });
      located.set(row.id, entries);
    }
  }
  const lookup = (session: string) => {
    const matches = located.get(session) ?? [];
    if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous session" : "Missing session");
    return matches[0];
  };
  const links = new Map<string, ChildBinding[]>(), childDefects = new Map<string, string>();
  const seenBindings = new Set<ChildBinding>();
  for (const file of worktrees) {
    const events = replayRows(file, "run_events").filter(row => row.type === "child_transcript");
    const runs = replayRows(file, "runs");
    for (const run of runs) {
      if (!isRoamUuid(run.id) || !validText(run.session_id) || run.origin_machine !== part.machine) throw new Error("Unproved run origin");
      const matchingEvents = events.filter(event => event.run_id === run.id);
      if (matchingEvents.length !== 1) throw new Error("Missing or ambiguous child locator");
      const event = matchingEvents[0];
      if (!validText(event.uuid) || event.session_id !== run.session_id || typeof event.payload !== "string") throw new Error("Conflicting child locator");
      const candidates = part.childBindings.filter(binding => binding.run === run.id && binding.eventUuid === event.uuid &&
        binding.parent === run.session_id && binding.dispatchStore === replayStore(file) && binding.origin === part.machine);
      if (candidates.length !== 1) throw new Error("Missing or ambiguous child binding");
      const binding = candidates[0], locator: unknown = parseRoamJson(event.payload);
      if (!isRecord(locator) || locator.version !== 1 || !validText(locator.directory) || "history" in locator ||
          basename(locator.directory) !== run.id || basename(dirname(locator.directory)) !== "subagent-sessions" ||
          !part.sources.transcriptRoots.includes(dirname(dirname(locator.directory)))) throw new Error("Unproved child directory");
      const directory = locator.directory;
      const matchingHeaders = part.headers.filter(header => dirname(header.path) === directory && header.sha256 === binding.headerDigest);
      if (matchingHeaders.length !== 1) throw new Error("Missing child header");
      const header = matchingHeaders[0], name = basename(header.path), fork = name.endsWith(`_${run.id}.jsonl`);
      if (name !== `${run.id}.jsonl` && !(fork && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(name.slice(0, -(`_${run.id}.jsonl`.length)))) ||
          fork && header.id !== run.id || header.id !== binding.child || header.version !== 3) throw new Error("Conflicting child header");
      const child = lookup(binding.child), original = cutoverOriginal(part, child.file);
      const registered = (part.catalog?.tables.projects?.rows ?? []).filter(row => row.db_path === (original?.path ?? child.file.path) &&
        row.project_key === child.file.project && (row.project_key === header.cwd || row.real_path === header.cwd));
      if (child.store !== binding.childStore || child.row.origin_machine !== part.machine || registered.length !== 1) {
        throw new Error("Unproved child store");
      }
      seenBindings.add(binding);
      if (header.defect) childDefects.set(binding.child, header.defect);
      const list = links.get(binding.child) ?? []; list.push(binding); links.set(binding.child, list);
    }
    if (events.some(event => !runs.some(run => run.id === event.run_id))) throw new Error("Unaccounted child locator");
  }
  if (seenBindings.size !== part.childBindings.length) throw new Error("Unaccounted child binding");
  const root = walkRoot(id, {
    lookup: session => {
      const current = lookup(session);
      if (current.row.parent_session_id !== null && !(links.get(session) ?? []).length && current.row.origin_machine !== part.machine)
        throw new Error("Foreign ancestry needs origin evidence");
      return current;
    },
    links: session => links.get(session) ?? [],
    verifyChild: session => {
      const defect = childDefects.get(session);
      if (defect) throw new Error(`${defect} for session ${session}`);
      if (replayNativeFiles(part, session).length) throw new Error("Child also has a native file");
    },
    verifyTop: current => {
      const top = lookup(current.row.id), headers = replayNativeFiles(part, current.row.id);
      if (current.row.origin_machine !== part.machine) {
        // The worker proves the dispatch, but only the origin proves the root.
        // Omit the cohort on replay so the origin cannot redirect us again.
        const origins = cohort?.parts.filter(item => item.content.machine === current.row.origin_machine);
        const key = top.file.inventory?.storeKey;
        if (!links.has(id) || headers.length || !key || origins?.length !== 1) throw new Error("Unproved foreign root origin");
        const origin = origins[0].content;
        const original = replayRoot(origin, current.row.id);
        if (original.root !== current.row.id || original.file.inventory?.storeKey !== key) throw new Error("Foreign root or store disagrees");
        if (!replayPlacement(origin, current.row.id)) throw new Error("Foreign root placement is unproved");
        return;
      }
      const placement = replayPlacement(part, current.row.id);
      const problem = transcriptProblem(part, current.row.id, placement?.file);
      if (problem) throw new Error(`${problem} for session ${current.row.id}`);
      if (headers.length > 1) throw new Error("Ambiguous root");
      const placedFile = placement?.file;
      const placed = typeof placedFile === "string" ? part.headers.filter(header => header.path === placedFile) : [];
      const candidates = [...new Map([...headers, ...placed].map(header => [header.path, header])).values()];
      if (candidates.length !== 1) throw new Error("Missing or ambiguous original root file");
      const header = candidates[0];
      if (header.version !== 3 || header.id !== current.row.id || header.path.split(sep).includes("subagent-sessions") ||
          placement && (placement.machineId !== part.machine || placement.historyMachine !== part.machine ||
            placement.file !== header.path || placement.cwd !== header.cwd || !Array.isArray(placement.stores) ||
            !placement.stores.includes(top.store))) throw new Error("Root header or placement disagrees");
      const project = top.file.project!, linked = associatedRepo(part, top.file);
      if (linked && (!placement || !placementCwd(part, top.file, linked, placement))) throw new Error("Unproved effective project");
      if (!linked || !containsPath(join(part.sources.globalRoot, "roam", "stores"), top.file.path)) {
        const projects = part.catalog?.tables.projects?.rows ?? [];
        const registrations = projects.filter(row => row.db_path === top.file.path && row.project_key === top.file.project &&
          (linked || row.real_path === header.cwd || row.project_key === header.cwd));
        if (registrations.length !== 1 || !top.file.projectIdentity || top.file.projectIdentity.path !== top.file.project) {
          throw new Error("Unproved effective project");
        }
        const registration = registrations[0];
        const repos = part.files.filter(file => file.kind === "present" && file.inventory && file.errors.length === 0 &&
          registeredRepo(part, registration, file));
        if (repos.length !== 1 || linked && linked !== repos[0]) throw new Error("Unproved effective repo");
      }
      const bindings = part.catalog?.tables.session_bindings?.rows ?? [];
      const matching = bindings.filter(row => row.session_id === current.row.id);
      if (matching.length > 1 || matching.some(row => row.worktree_root !== project)) throw new Error("Conflicting session binding");
    },
    fail: (_session, reason) => { throw new Error(reason); },
  });
  return { root, file: lookup(root).file };
}

function evidenceChange(row: Record<string, unknown>, key: string) {
  if (key !== "global" && !key.startsWith("worktree:") && !key.startsWith("repo:")) throw new Error("Invalid store key");
  const record = { ...row, portable_json: row.wire_json ?? row.body_json } as unknown as ScopedLedgerRow;
  return portableEnvelope(record, key as import("./types").StoreKey);
}

function explainOriginals(e: CohortEvidence, files: { origin: ReplayOrigin; file: ReplayFile }[], hub: string,
  authorized: (change: StoredRecord) => boolean): void {
  const named = (origin: ReplayOrigin, file: ReplayFile) => e.writers.some(ref => ref.part === origin.sha256 && ref.file === file.path);
  for (const { file } of files) {
    const changes = replayRows(file, "roam_changes"), key = file.inventory?.storeKey;
    if (changes.length && !key) throw new Error("Changed store has no roaming key");
    for (const row of changes) {
      const change = evidenceChange(row, key!), digest = scopedChangeDigest(change);
      const originals = files.filter(item => item.file.scope === file.scope && item.origin.content.machine === change.clock.machine &&
        item.file.inventory?.stream === change.clock.stream && item.file.inventory?.storeKey === key && named(item.origin, item.file));
      if (originals.length !== 1) throw new Error("Original change writer is not named");
      const rows = replayRows(originals[0].file, "roam_changes").filter(item => item.change_id === row.change_id);
      if (rows.length !== 1 || scopedChangeDigest(evidenceChange(rows[0], key!)) !== digest) throw new Error("Original change history disagrees");
      // Memory has no session owner. A named peer can originate it, but must still prove the exact change above.
      if (file.scope === "global" && change.entity === "global_memory" && change.writerSession === null && change.writerEpoch === null) continue;
      if (file.scope === "worktree" && !authorized(change) || file.scope === "global" && change.clock.machine !== hub) {
        throw new Error("Foreign contribution needs reconciliation");
      }
    }
  }
}

function receiptDigestMatches(receipt: Record<string, unknown>, key: string, changes: Record<string, unknown>[]): boolean {
  if (!validText(receipt.batch_id) || typeof receipt.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(receipt.sha256)) return false;
  const header = { protocol: 1, schema: 14, batchId: receipt.batch_id, senderMachine: receipt.peer_machine,
    senderStream: receipt.peer_stream, storeKey: key, after: receipt.after_seq, through: receipt.through_seq, count: changes.length };
  for (const relayRefs of [false, true]) {
    const digest = createHash("sha256").update(`${JSON.stringify(header)}\n`);
    for (const row of changes) {
      const record = evidenceChange(row, key);
      const sent = relayRefs && record.clock.machine !== receipt.peer_machine
        ? { seq: record.seq, relayedChangeId: record.changeId } : record;
      digest.update(`${JSON.stringify(sent)}\n`);
    }
    if (digest.digest("hex") === receipt.sha256) return true;
  }
  return false;
}

/** Explain each receipt by the named sending stream and original stored changes. */
function explainReceipts(e: CohortEvidence, files: { origin: ReplayOrigin; file: ReplayFile }[]): void {
  const named = (origin: ReplayOrigin, file: ReplayFile) => e.writers.some(ref => ref.part === origin.sha256 && ref.file === file.path);
  for (const { origin, file } of files) {
    const key = file.inventory?.storeKey;
    for (const receipt of replayRows(file, "roam_receipts")) {
      if (!key || !isRoamUuid(receipt.peer_machine) || !isRoamUuid(receipt.peer_stream) ||
          !Number.isSafeInteger(receipt.after_seq) || !Number.isSafeInteger(receipt.through_seq) ||
          Number(receipt.after_seq) < 0 || Number(receipt.through_seq) <= Number(receipt.after_seq)) throw new Error("Invalid foreign receipt");
      const senders = files.filter(item => item.origin.content.machine === receipt.peer_machine && item.file.scope === file.scope &&
        item.file.inventory?.storeKey === key && item.file.inventory?.stream === receipt.peer_stream);
      if (senders.length !== 1 || !named(senders[0].origin, senders[0].file)) throw new Error("Receipt writer is not named");
      const sender = senders[0].file, changes = replayRows(sender, "roam_changes").filter(row =>
        typeof row.seq === "number" && row.seq > Number(receipt.after_seq) && row.seq <= Number(receipt.through_seq));
      if (changes.length !== Number(receipt.through_seq) - Number(receipt.after_seq)) throw new Error("Receipt source history has a gap");
      if (!receiptDigestMatches(receipt, key, changes)) throw new Error("Receipt digest does not match source history");
      const destination = replayRows(file, "roam_changes");
      for (let i = 0; i < changes.length; i++) {
        const row = changes[i];
        if (row.seq !== Number(receipt.after_seq) + i + 1) throw new Error("Receipt source history is unordered");
        const change = evidenceChange(row, key), digest = scopedChangeDigest(change);
        const originals = files.filter(item => item.file.scope === file.scope && item.origin.content.machine === change.clock.machine &&
          item.file.inventory?.stream === change.clock.stream && item.file.inventory?.storeKey === key && named(item.origin, item.file));
        if (originals.length !== 1) throw new Error("Original change writer is not named");
        const original = replayRows(originals[0].file, "roam_changes").filter(item => item.change_id === row.change_id);
        const received = destination.filter(item => item.change_id === row.change_id);
        if (original.length !== 1 || received.length !== 1 || scopedChangeDigest(evidenceChange(original[0], key)) !== digest ||
            scopedChangeDigest(evidenceChange(received[0], key)) !== digest) throw new Error("Receipt history differs from its original");
      }
    }
  }
}

function liveTodoVersions(versions: Record<string, unknown>[], uuid: unknown) {
  return versions.filter(version => version.entity === "todos" && version.row_key === uuid && version.deleted === 0);
}

function explainedTodos(files: { origin: ReplayOrigin; file: ReplayFile }[], key: string,
  authorized: (change: StoredRecord) => boolean): void {
  let baseline: string | undefined;
  for (const { file } of files) {
    const todos = replayRows(file, "todos"), versions = replayRows(file, "roam_versions"), changes = replayRows(file, "roam_changes");
    const rows = todos.map(row => {
      if (!validText(row.session_id) || !validText(row.uuid) || !Number.isSafeInteger(row.seq) ||
          !Number.isSafeInteger(row.id) || (row.done !== 0 && row.done !== 1)) throw new Error("Unidentified todo contribution");
      const matches = liveTodoVersions(versions, row.uuid);
      if (matches.length !== 1) throw new Error("Todo version is unproved");
      const winners = changes.filter(change => change.change_id === matches[0].change_id);
      if (winners.length !== 1) throw new Error("Todo winner is unproved");
      const change = evidenceChange(winners[0], key), body = change.body;
      if (!body || change.entity !== "todos" || change.op !== "put" || change.rowKey !== row.uuid ||
          !["uuid", "session_id", "seq", "text", "done", "created_at", "updated_at"].every(column => same(body[column], row[column]))) {
        throw new Error("Todo contribution differs from its winner");
      }
      return { session: row.session_id, uuid: row.uuid, seq: row.seq, text: row.text, done: row.done,
        created: row.created_at, updated: row.updated_at, version: matches[0].change_id };
    }).sort((a, b) => canonicalScopedJson(a).localeCompare(canonicalScopedJson(b)));
    for (const row of changes.filter(item => item.entity === "todos")) {
      const change = evidenceChange(row, key);
      if (!rows.some(todo => todo.uuid === change.rowKey)) throw new Error("Unexplained deleted todo contribution");
      if (!authorized(change) || !change.body ||
          change.writerSession !== change.body.session_id) throw new Error("Todo writer or epoch is not proved at home");
    }
    const encoded = canonicalScopedJson(rows);
    if (baseline !== undefined && baseline !== encoded) throw new Error("Unexplained replica contribution");
    baseline = encoded;
  }
}

function configuredMachines(part: ReplayPart): string[] {
  const result = new Set<string>();
  const add = (value: unknown) => {
    if (!isRoamUuid(value)) throw new Error("Invalid configured peer identity");
    if (value !== part.machine) result.add(value);
  };
  const peers = (value: unknown) => {
    if (!Array.isArray(value)) throw new Error("Invalid configured peers");
    for (const peer of value) {
      if (!isRecord(peer)) throw new Error("Invalid configured peer");
      add(peer.machineId);
    }
  };
  for (const entry of part.configuration) {
    if (entry.kind !== "present" || entry.path.endsWith(`${sep}machine.json`)) continue;
    if (!isRecord(entry.facts)) throw new Error("Missing configuration facts");
    if (entry.path.endsWith(`${sep}config.json`)) {
      peers(entry.facts.peers);
      if (!isRecord(entry.facts.intercom) || !Array.isArray(entry.facts.intercom.routes)) throw new Error("Invalid configured routes");
      for (const route of entry.facts.intercom.routes) {
        if (!isRecord(route) || !isRecord(route.peer) || !["direct", "relay"].includes(String(route.kind))) throw new Error("Invalid configured route");
        add(route.peer.machineId);
        if (route.kind === "relay") add(route.via);
      }
    } else if (entry.path.endsWith(`${sep}intercom-v0.json`)) {
      peers(entry.facts.sendTo); peers(entry.facts.acceptFrom);
      if (!Array.isArray(entry.facts.relays) || !Array.isArray(entry.facts.linkTo)) throw new Error("Invalid route identities");
      for (const machine of [...entry.facts.relays, ...entry.facts.linkTo]) add(machine);
    }
  }
  return [...result];
}

function proveRoaming(e: CohortEvidence, origin: ReplayOrigin, file: ReplayFile, root: string, readDeparture?: ReadDeparture,
  isolatedHolds: ReadonlySet<string> = new Set()): { machine: string; epoch: number } {
  const key = file.inventory?.storeKey;
  if (!key || !key.startsWith("worktree:")) throw new Error("Worktree has no roaming key");
  const configurations = origin.content.configuration.filter(item => item.path === join(origin.content.sources.globalRoot, "roam", "config.json"));
  const facts = configurations[0]?.facts;
  if (configurations.length !== 1 || configurations[0].kind !== "present" || !isRecord(facts) || !isRoamUuid(facts.hubMachineId)) {
    throw new Error("Missing hub configuration");
  }
  const hub = e.parts.filter(item => item.content.machine === facts.hubMachineId);
  if (hub.length !== 1) throw new Error("Missing hub evidence");
  const hubConfig = hub[0].content.configuration.find(item => item.path === join(hub[0].content.sources.globalRoot, "roam", "config.json"));
  if (hubConfig?.kind !== "present" || !isRecord(hubConfig.facts) || hubConfig.facts.role !== "hub" ||
      hubConfig.facts.machineId !== hub[0].content.machine || hubConfig.facts.hubMachineId !== hub[0].content.machine) throw new Error("Unproved hub identity");
  const holder = e.holders.filter(item => item.key === key);
  if (holder.length !== 1 || !holder[0].parts.includes(origin.sha256) || !holder[0].parts.includes(hub[0].sha256) ||
      e.parts.some(item => item.content.files.some(candidate => candidate.inventory?.storeKey === key) && !holder[0].parts.includes(item.sha256))) {
    throw new Error("Missing holder set");
  }
  const members = holder[0].parts.map(digest => {
    const matches = e.parts.filter(item => item.sha256 === digest);
    if (matches.length !== 1) throw new Error("Missing holder part");
    const worktrees = matches[0].content.files.filter(item => item.scope === "worktree" && item.inventory?.storeKey === key &&
      !retiredNativeCopy(matches[0].content, item));
    const globals = matches[0].content.files.filter(item => item.path === join(matches[0].content.sources.globalRoot, "spider.db"));
    if (worktrees.length !== 1 || globals.length !== 1) throw new Error("Missing holder stores");
    const part = matches[0].content, work = worktrees[0], global = globals[0];
    const identity = part.configuration.filter(item => item.path === join(part.sources.globalRoot, "roam", "machine.json"));
    const config = part.configuration.filter(item => item.path === join(part.sources.globalRoot, "roam", "config.json"));
    if (part.machineDirectory?.kind !== "present" || !Array.isArray(part.machineDirectory.entries) ||
        !part.machineDirectory.entries.includes("machine.json") || !part.machineDirectory.entries.includes("config.json") ||
        identity.length !== 1 || identity[0].kind !== "present" || !isRecord(identity[0].facts) || identity[0].facts.machineId !== part.machine ||
        config.length !== 1 || config[0].kind !== "present" || !isRecord(config[0].facts) || config[0].facts.machineId !== part.machine ||
        config[0].facts.hubMachineId !== hub[0].content.machine ||
        config[0].facts.role !== (part.machine === hub[0].content.machine ? "hub" : "box")) throw new Error("Holder machine identity disagrees");
    const catalog = part.catalog;
    if (!catalog || !global.inventory || catalog.path !== global.path || catalog.sha256 !== global.inventory.file.sha256 ||
        !["session_homes", "roam_locations", "roam_cursors"].every(name =>
          catalog.tables[name] && global.inventory!.tables[name] && same(catalog.tables[name]!.rows, global.inventory!.tables[name]!.rows))) {
      throw new Error("Holder catalog disagrees with global evidence");
    }
    const linked = associatedRepo(part, work);
    if (linked && part.machine !== hub[0].content.machine) return { origin: matches[0], file: work, global, linked, repo: linked };
    const registrations = (catalog.tables.projects?.rows ?? []).filter(row => row.project_key === work.project && row.db_path === work.path);
    if (registrations.length !== 1 || !work.project) throw new Error("Holder project registration is unproved");
    const repos = part.files.filter(candidate => !retiredNativeCopy(part, candidate) && registeredRepo(part, registrations[0], candidate));
    if (repos.length !== 1 || linked && linked !== repos[0]) throw new Error("Holder repository is unproved");
    return { origin: matches[0], file: work, global, linked, repo: repos[0] };
  });
  for (const member of members) for (const machine of configuredMachines(member.origin.content)) {
    const peer = e.parts.find(candidate => candidate.content.machine === machine);
    if (!peer || peer.content.errors.length || !peer.content.files.some(candidate => candidate.scope === "global" && candidate.kind === "present") ||
        peer.content.files.some(candidate => !e.stores.some(ref => ref.part === peer.sha256 && ref.file === candidate.path) ||
          !retiredNativeCopy(peer.content, candidate) && (candidate.kind !== "present" || candidate.errors.length))) throw new Error("Configured peer evidence is incomplete");
  }
  const allFiles = members.flatMap(member => [{ origin: member.origin, file: member.file }, { origin: member.origin, file: member.global },
    { origin: member.origin, file: member.repo }]);
  // Memory crosses worktree boundaries. Include shared streams for origin and receipt checks,
  // but never add their machines to the worktree's membership or writer intervals.
  const repoKey = `repo:${key.slice("worktree:".length, key.lastIndexOf(":"))}`;
  for (const peer of e.parts) {
    if (members.some(member => member.origin === peer)) continue;
    for (const file of peer.content.files) {
      if (!retiredNativeCopy(peer.content, file) && (file.scope === "global" || file.scope === "repo" && file.inventory?.storeKey === repoKey)) allFiles.push({ origin: peer, file });
    }
  }
  for (const { origin: owner, file: candidate } of allFiles) {
    if (!e.stores.some(ref => ref.part === owner.sha256 && ref.file === candidate.path)) throw new Error("A holder store is not named in the cohort");
    if (owner.content.errors.length || candidate.kind !== "present" || candidate.errors.length || !candidate.inventory ||
        candidate.scope === "unknown" || !completeHistoryInventory(candidate.inventory, candidate.scope, owner.content.machine, owner.content.version) ||
        candidate.inventory.file.path !== candidate.path) throw new Error("Incomplete holder evidence");
  }
  const hubMember = members.find(member => member.origin.sha256 === hub[0].sha256);
  if (!hubMember) throw new Error("Hub is not a holder");
  const hubMachine = hub[0].content.machine, hubStream = hubMember.global.inventory!.stream!;
  const proveOwner = (root: string) => {
    const hubHomes = replayRows(hubMember.global, "session_homes").filter(row => row.session_id === root);
    if (hubHomes.length !== 1) throw new Error("No unique home");
    const home = hubHomes[0];
    if (!isRoamUuid(home.machine_id) || typeof home.epoch !== "number" || !Number.isSafeInteger(home.epoch) || home.epoch < 1 ||
        home.epoch === 1 && home.move_id !== null || home.state !== "running" || home.destination !== null) {
      throw new Error("Home is not a settled running epoch");
    }
    const history = (global: ReplayFile) => originalChanges(global.inventory!).filter(r => r.entity === "session_homes" && r.rowKey === root);
    const hubHistory = history(hubMember.global);
    if (hubHistory.at(-1)?.op !== "put" || !same(hubHistory.at(-1)?.body, home)) throw new Error("Home history and row disagree");
    const digest = checkHomeChain(hubHistory, hubMachine, hubStream, root, home as JsonObject);
    const baseEpoch = Number(hubHistory[0].body!.epoch);
    if (home.epoch === baseEpoch && (home.move_id !== null || hubHistory.length !== 1 &&
        !(hubHistory.length === 2 && hubHistory[0].body?.state === null && hubHistory[1].body?.state === "running"))) {
      throw new Error("Unproved ordered home history");
    }
    const moved = home.epoch > baseEpoch ? proveMovedHistory(hubMachine, root, key, hubHistory,
      members.map(member => member.file.inventory!), readDeparture) : undefined;
    let active = 0;
    for (const member of members) {
      const localHome = replayRows(member.global, "session_homes").filter(row => row.session_id === root);
      if (localHome.length !== 1 || !same(localHome[0], home) ||
          !same(checkHomeChain(history(member.global), hubMachine, hubStream, root, localHome[0] as JsonObject), digest)) {
        throw new Error("Local home history disagrees");
      }
      const placement = moved?.placements.get(member.origin.content.machine);
      if (placement) {
        const saved = replayPlacement(member.origin.content, root);
        if (!saved || !same(saved, placement) || !placementCwd(member.origin.content, member.file, member.linked, saved) || member.origin.content.headers.filter(header =>
            header.id === root && header.path === saved.file && header.version === 3 && header.cwd === saved.cwd).length !== 1) {
          throw new Error("Move placement disagrees");
        }
      }
      const globalMeta = replayRows(member.global, "roam_meta");
      if (globalMeta.length !== 1 || member.global.inventory?.storeKey !== "global" ||
          globalMeta[0].capture_enabled !== 1 || globalMeta[0].importing !== 0) throw new Error("Global capture is unproved");
      const meta = replayRows(member.file, "roam_meta"), membership = replayRows(member.file, "roam_sessions").filter(row => row.session_id === root);
      if (meta.length !== 1 || meta[0].capture_enabled !== 1 || meta[0].importing !== 0 || membership.length !== 1 ||
          !moved && (membership[0].epoch !== home.epoch || membership[0].move_id !== null || membership[0].freeze_seq !== null ||
          !["active", "retired"].includes(String(membership[0].state)))) throw new Error("Unproved home membership");
      if (membership[0].state === "active") {
        active++;
        if (member.origin.content.machine !== home.machine_id) throw new Error("Active membership is not at home");
      }
    }
    if (active !== 1) throw new Error("Home membership is not unique");
    const owner = members.find(member => member.origin.content.machine === home.machine_id);
    if (!owner || !e.writers.some(ref => ref.part === owner.origin.sha256 && ref.file === owner.file.path)) throw new Error("Home writer is not named");
    const original = moved ? members.find(member => member.origin.content.machine === moved.first)! : owner;
    const resolved = replayRoot(original.origin.content, root);
    if (resolved.root !== root || resolved.file.path !== original.file.path || !replayPlacement(owner.origin.content, root)) throw new Error("Home root placement is unproved");
    return { machine: home.machine_id, epoch: home.epoch, moved };
  };
  // The same store can contain a moved session and a stationary one. Never
  // borrow one root's former writers to explain changes for another root.
  const owner = proveOwner(root), owners = new Map([[root, owner]]);
  type IsolatedIdentity = { entity: StoredRecord["entity"]; rowKey: string; session: string | null; safe: boolean; seen: boolean };
  const identities = new Map<string, IsolatedIdentity>();
  if (isolatedHolds.size) {
    for (const member of members) for (const change of originalChanges(member.file.inventory!)) {
      const id = canonicalScopedJson([change.entity, change.rowKey]), prior = identities.get(id);
      if (!prior) identities.set(id, { entity: change.entity, rowKey: change.rowKey, session: change.writerSession, safe: change.op === "put", seen: false });
      else if (prior.session !== change.writerSession || change.op !== "put") prior.safe = false;
    }
    const byEntity = new Map<StoredRecord["entity"], Map<string, IsolatedIdentity>>();
    for (const identity of identities.values()) {
      let rows = byEntity.get(identity.entity);
      if (!rows) { rows = new Map(); byEntity.set(identity.entity, rows); }
      rows.set(identity.rowKey, identity);
    }
    for (const [entity, identitiesForEntity] of byEntity) {
      if (!Object.hasOwn(DESCRIPTORS, entity)) {
        for (const identity of identitiesForEntity.values()) identity.safe = false;
        continue;
      }
      const descriptor = DESCRIPTORS[entity as Entity];
      if (descriptor.scope !== "worktree" || !descriptor.sessionColumn) {
        for (const identity of identitiesForEntity.values()) identity.safe = false;
        continue;
      }
      if (descriptor.table === "run_events") {
        applyEventOwnerEvidence(identitiesForEntity, members.map(member => member.file.inventory!.tables.run_events));
        continue;
      }
      for (const member of members) {
        const table = member.file.inventory!.tables[descriptor.table];
        if (!table) { for (const identity of identitiesForEntity.values()) identity.safe = false; continue; }
        for (const row of table.rows) {
          const key = row[descriptor.key];
          const identity = typeof key === "string" ? identitiesForEntity.get(key) : undefined;
          if (identity) {
            identity.seen = true;
            if (row[descriptor.sessionColumn] !== identity.session) identity.safe = false;
          }
        }
      }
    }
  }
  const authorized = (change: StoredRecord) => {
    const session = change.writerSession;
    if (!session) return false;
    // A held root is independent only when every retained write and live row
    // for the identity names that same session. Deletes have no body, so they
    // and missing or conflicting identities continue to hold the store.
    // This accepts the held session's writes without proving their owner. It is
    // safe only for inspection: apply never reads a held session's writes.
    const identity = identities.get(canonicalScopedJson([change.entity, change.rowKey]));
    if (session !== root && change.op === "put" && identity?.safe && identity.seen &&
        isolatedHolds.has(canonicalScopedJson([session, key]))) return true;
    let proof = owners.get(session);
    if (!proof) {
      proof = proveOwner(session);
      owners.set(session, proof);
    }
    if (proof.moved) return proof.moved.authorized.has(change.changeId);
    return change.clock.machine === proof.machine && (change.entity !== "todos" || change.writerEpoch === proof.epoch);
  };
  explainOriginals(e, allFiles, hubMachine, authorized);
  explainReceipts(e, allFiles);
  for (const { origin: peer, file: global } of allFiles) {
    if (global.scope !== "global" || peer.content.machine === hubMachine ||
        peer.content.files.some(candidate => candidate.scope === "worktree")) continue;
    const gaps = checkDelivery(hubMember.global.inventory!, global.inventory!);
    const download = gaps.filter(gap => gap.sender === hubMachine);
    if (gaps.some(gap => gap.reason === "stream")) throw new Error("Global peer delivery is unproved; sync before upgrade");
    if (download.some(gap => gap.reason === "tail")) throw new Error("Global peer has not received the hub stream; sync before upgrade");
    if (download.length) throw new Error("Global peer hub-stream delivery is unproved; sync before upgrade");
    if (gaps.some(gap => gap.reason === "tail")) throw new Error("Hub has not received the global peer stream; sync before upgrade");
    if (gaps.length) throw new Error("Global peer upload delivery is unproved; sync before upgrade");
  }
  explainedTodos(members.map(member => ({ origin: member.origin, file: member.file })), key, authorized);
  return { machine: owner.machine, epoch: owner.epoch };
}

function impactFacts(e: CohortEvidence, origin: ReplayOrigin, file: ReplayFile): FileVerdict["impact"] {
  const part = origin.content, inventory = file.inventory;
  const sessions = inventory?.tables.sessions?.rows, todos = inventory?.tables.todos;
  // Repo session rows do not establish worktree ancestry.
  const observed = file.scope !== "repo" && Array.isArray(sessions) ? sessions : [];
  const knownMachines = new Set(e.parts.map(item => item.content.machine));
  const missingOrigins = [...new Set(observed.map(row => row.origin_machine).filter((machine): machine is string =>
    isRoamUuid(machine) && !knownMachines.has(machine)))].sort();
  const bindings = part.childBindings;
  const unresolvedSessions = observed.filter(row => {
    if (!validText(row.id)) return false;
    if (!isRoamUuid(row.origin_machine) || !knownMachines.has(row.origin_machine)) return true;
    const source = e.parts.find(item => item.content.machine === row.origin_machine)!;
    if (source !== origin) {
      try { replayRoot(source.content, row.id, e); return false; } catch { return true; }
    }
    const bound = bindings.some(binding => binding.child === row.id);
    // Resolving ancestry does not account for a worker's unlogged contribution.
    if (bound && inventory?.storeKey && todos?.rows.some(todo => todo.session_id === row.id &&
        liveTodoVersions(inventory.tables.roam_versions?.rows ?? [], todo.uuid).length !== 1)) return true;
    if (row.parent_session_id !== null || bound) {
      try { replayRoot(part, row.id, e); return false; } catch { return true; }
    }
    try {
      const placement = replayPlacement(part, row.id);
      if (transcriptProblem(part, row.id, placement?.file)) return true;
      if (replayNativeFiles(part, row.id).length === 1) return false;
      return !placement;
    } catch { return true; }
  }).map(row => String(row.id));
  const repoLayoutUnproved = file.scope === "repo" && !!todos &&
    (!["id", "session_id", "seq", "text", "done", "created_at", "updated_at"].every(column => todos.columns.includes(column)) ||
      todos.rows.some(row => !validOriginalUuid(row.uuid) || row.done !== 0 && row.done !== 1));
  if (file.scope === "repo" && todos && repoLayoutUnproved) {
    for (const row of todos.rows) if (validText(row.session_id) && !unresolvedSessions.includes(row.session_id)) unresolvedSessions.push(row.session_id);
  }
  unresolvedSessions.sort();
  const sessionIssues = observed.flatMap(row => {
    if (!validText(row.id)) return [];
    const source = e.parts.find(item => item.content.machine === row.origin_machine)?.content;
    if (!source) return [];
    try {
      const problem = transcriptProblem(source, row.id, replayPlacement(source, row.id)?.file);
      return problem ? [`${problem} for session ${row.id}`] : [];
    } catch { return []; }
  }).sort();
  const runs = inventory?.tables.runs?.rows ?? [];
  // These are delayed diagnostics, not authority. A missing child locator can
  // still make any root in this table ambiguous, so none is cleared by this list.
  const delayedRoots = observed.filter(row => {
    if (!validText(row.id) || row.origin_machine !== part.machine || row.parent_session_id !== null ||
        bindings.some(binding => binding.child === row.id) || runs.some(run => run.session_id === row.id &&
          !bindings.some(binding => binding.run === run.id))) return false;
    const headers = replayNativeFiles(part, row.id);
    if (headers.length !== 1 || headers[0].version !== 3 || headers[0].id !== row.id || transcriptProblem(part, row.id)) return false;
    const registrations = part.catalog?.tables.projects?.rows ?? [];
    return registrations.filter(registration => registration.db_path === file.path && registration.project_key === file.project &&
      (registration.real_path === headers[0].cwd || registration.project_key === headers[0].cwd)).length === 1;
  }).map(row => String(row.id)).sort();
  const all = e.parts.flatMap(item => item.content.files.filter(candidate => !retiredNativeCopy(item.content, candidate))
    .map(candidate => ({ origin: item, file: candidate })));
  const keys = (candidate: ReplayFile) => new Set([...(candidate.expectedKeys ?? []), ...(candidate.inventory?.storeKey ? [candidate.inventory.storeKey] : [])]);
  const ownKeys = keys(file);
  const related = (left: ReplayFile, right: ReplayFile) => [...keys(left)].some(key => keys(right).has(key));
  const worktrees = all.filter(item => item.file.scope === "worktree");
  const seeds = file.scope === "worktree" ? [{ origin, file }] : worktrees.filter(item => item.origin === origin &&
    (file.scope === "global" && file.path === join(part.sources.globalRoot, "spider.db") || file.scope === "repo" &&
      (file.project !== null && file.project === item.file.project || (part.catalog?.tables.projects?.rows ?? []).some(registration =>
        registration.project_key === item.file.project && registration.db_path === item.file.path && registeredRepo(part, registration, file)))));
  const unknownDependency = file.kind !== "present" && ownKeys.size === 0;
  // Without a child binding its effective store could be any worktree on the
  // recorded origin. Follow only those stores and their known matching peers.
  const unknownChild = file.scope === "worktree" && file.errors.some(issue => issue.code === "child-evidence");
  const originWorktrees = worktrees.filter(item => item.origin === origin);
  const dependents = worktrees.filter(item => !(item.origin === origin && item.file.path === file.path) &&
    (unknownDependency || unknownChild && (item.origin === origin || originWorktrees.some(local => related(local.file, item.file))) ||
      seeds.some(seed => item.origin === seed.origin && item.file.path === seed.file.path ||
        related(seed.file, item.file) || ownKeys.size > 0 && related(file, item.file))));
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const dependentFiles = dependents.map(item => ({ machine: item.origin.content.machine, file: item.file.path }))
    .sort((a, b) => compare(a.machine, b.machine) || compare(a.file, b.file));
  const affectedCount = todos && !repoLayoutUnproved && todos.columns.includes("done") && todos.rows.every(row => row.done === 0 || row.done === 1)
    ? todos.rows.filter(row => row.done === 0).length : null;
  return { fileId: inventory?.file.instance ?? null, kind: file.kind, storeKey: inventory?.storeKey ?? null,
    fileIssues: file.errors.map(issue => issue.code).sort(), repoRows: file.scope === "repo" ? todos?.rows.length ?? 0 : 0,
    repoLayoutUnproved, affectedCount, missingOrigins, unresolvedSessions, sessionIssues, delayedRoots, dependentFiles,
    evidence: { part: origin.sha256, source: inventory?.file.sha256 ?? null, inventory: inventory?.digest ?? null } };
}

/** Candidate findings only. Input explanation and delivery remain separate and unset. */
export function verifyInputs(e: CohortEvidence, readDeparture?: ReadDeparture, isolatedHolds: ReadonlySet<string> = new Set()): FileVerdict[] {
  const verdicts: FileVerdict[] = [];
  const formats = new Set(e.parts.map(origin => origin.content.version));
  const mixedFormats = formats.size !== 1 || [...formats].some(format => format !== 1 && format !== 2);
  for (const origin of e.parts) for (const file of origin.content.files) {
    const base: FileVerdict = { machine: origin.content.machine, file: file.path, scope: file.scope, classification: "unknown",
      impact: impactFacts(e, origin, file), root: null, owner: null, sourceIds: [], unresolved: [], reasons: [],
      candidate: false, inputsExplained: null, slotsDelivered: null };
    if (mixedFormats) {
      verdicts.push({ ...base, unresolved: ["Mixed or unsupported evidence formats"] });
      continue;
    }
    if (retiredNativeCopy(origin.content, file)) {
      verdicts.push({ ...base, impact: { ...base.impact, retired: true, fileIssues: [], repoRows: 0, repoLayoutUnproved: false,
        affectedCount: null, missingOrigins: [], unresolvedSessions: [], sessionIssues: [], delayedRoots: [], dependentFiles: [] },
        reasons: ["Verified retired native cutover source"] });
      continue;
    }
    if (file.scope !== "worktree" || file.kind !== "present" || !file.inventory) {
      verdicts.push({ ...base, unresolved: [file.kind === "present" ? "No worktree root in this file" : "File evidence unavailable"] });
      continue;
    }
    try {
      const issues = [...origin.content.errors, ...file.errors];
      if (issues.length) throw new Error(`Collector evidence: ${issues.map(issue => issue.code).join(", ")}`);
      if (!e.stores.some(ref => ref.part === origin.sha256 && ref.file === file.path)) throw new Error("Store evidence is not named");
      const native = classifyHistory({ file: file.path, part: origin.content }) === "native";
      const inventory = file.inventory;
      const sessions = replayRows(file, "sessions"), todos = replayRows(file, "todos");
      if (!sessions.length) throw new Error("No resolved root");
      const groups = new Map<string, { session: string; id: number; uuid: string | null }[]>();
      for (const session of sessions) {
        if (!validText(session.id)) throw new Error("Invalid session identity");
        const source = e.parts.filter(item => item.content.machine === session.origin_machine);
        if (source.length !== 1) throw new Error("Missing session origin");
        const resolved = replayRoot(source[0].content, session.id, e);
        const equivalent = resolved.file.inventory?.storeKey === inventory.storeKey && inventory.storeKey !== null ||
          source[0] === origin && resolved.file.path === file.path;
        if (!equivalent) throw new Error("Session origin store disagrees");
        if (!groups.has(resolved.root)) groups.set(resolved.root, []);
      }
      for (const todo of todos) {
        if (!validText(todo.session_id) || !Number.isSafeInteger(todo.id) || (todo.done !== 0 && todo.done !== 1) ||
            !(todo.uuid === null || typeof todo.uuid === "string")) throw new Error("Invalid todo identity");
        const session = sessions.filter(row => row.id === todo.session_id);
        if (session.length !== 1) throw new Error("Todo session is unresolved");
        const source = e.parts.find(item => item.content.machine === session[0].origin_machine);
        if (!source) throw new Error("Todo origin is missing");
        const { root } = replayRoot(source.content, todo.session_id, e);
        if (!groups.has(root)) throw new Error("Todo root is unresolved");
        if (todo.done === 0) groups.get(root)!.push({ session: todo.session_id, id: Number(todo.id), uuid: todo.uuid as string | null });
      }
      for (const [root, selected] of groups) {
        const entry = { ...base, root, sourceIds: selected.sort((a, b) => a.session.localeCompare(b.session) || a.id - b.id) };
        try {
          if (native) {
            if (origin.content.files.some(candidate => !e.stores.some(ref => ref.part === origin.sha256 && ref.file === candidate.path))) {
              throw new Error("A discovered store is not named in the cohort");
            }
            verdicts.push({ ...entry, classification: "native", owner: { machine: origin.content.machine, epoch: null },
              candidate: true, reasons: ["Proved native root"] });
          } else {
            const owner = proveRoaming(e, origin, file, root, readDeparture, isolatedHolds);
            verdicts.push({ ...entry, classification: "roamed", owner, candidate: true, reasons: ["Proved roaming root"] });
          }
        } catch (error) {
          verdicts.push({ ...entry, unresolved: [error instanceof Error ? error.message : "Unproved root"] });
        }
      }
    } catch (error) {
      verdicts.push({ ...base, unresolved: [error instanceof Error ? error.message : "Unproved file"] });
    }
  }
  return verdicts;
}

export type FileImpact = {
  machine: string;
  file: string;
  fileId: string | null;
  scope: Scope | "unknown";
  kind: FileVerdict["impact"]["kind"];
  status: "candidate" | "hold" | "context";
  affectedCount: number | null;
  mustStayIntact: boolean;
  reasons: string[];
  nextEvidence: string[];
  missingOrigins: string[];
  unresolvedSessions: string[];
  delayedRoots: string[];
  roots: { root: string; status: "candidate" | "hold" | "delayed"; classification: FileVerdict["classification"];
    owner: FileVerdict["owner"]; sourceIds: FileVerdict["sourceIds"]; reasons: string[] }[];
  dependentFiles: ImpactFile[];
  evidence: FileVerdict["impact"]["evidence"];
};

/** A candidate is not permission to write. A hold applies to the whole file. */
export function fileImpact(verdicts: FileVerdict[]): FileImpact[] {
  const groups = new Map<string, FileVerdict[]>();
  for (const verdict of verdicts) {
    const key = canonicalScopedJson([verdict.machine, verdict.file]);
    const group = groups.get(key) ?? []; group.push(verdict); groups.set(key, group);
  }
  const impacts: FileImpact[] = [];
  for (const group of groups.values()) {
    const first = group[0], fact = first.impact;
    const reasons = [...new Set([...fact.fileIssues.map(issue => `Collector evidence: ${issue}`), ...fact.sessionIssues,
      ...group.flatMap(verdict => verdict.unresolved).filter(reason => reason !== "No worktree root in this file")])].sort();
    if (fact.missingOrigins.length) reasons.push(`Missing session origin: ${fact.missingOrigins.join(", ")}`);
    if (fact.unresolvedSessions.length) reasons.push(`Unresolved sessions: ${fact.unresolvedSessions.join(", ")}`);
    if (fact.repoLayoutUnproved) reasons.push("Repository todo layout is unproved.");
    const bad = fact.kind !== "present" || fact.fileIssues.length > 0 || fact.repoLayoutUnproved || first.scope === "worktree" &&
      (group.some(verdict => !verdict.candidate) || fact.missingOrigins.length > 0 || fact.unresolvedSessions.length > 0);
    if (fact.retired) reasons.push("Verified retired native cutover source; preserve this file.");
    const status: FileImpact["status"] = fact.retired ? "context" : bad ? "hold" : first.scope === "worktree" ? "candidate" : "context";
    const nextEvidence: string[] = [];
    if (fact.repoRows && !fact.repoLayoutUnproved) {
      nextEvidence.push("Verify repository row owners and provide committed home proof for open rows before upgrading the repo.");
    }
    if (status === "hold") {
      if (fact.missingOrigins.length) nextEvidence.push("Collect the missing origin and its named files.");
      if (fact.repoLayoutUnproved) nextEvidence.push("Inspect the original repository layout and resolve its row owners.");
      if (first.scope === "worktree" && (fact.unresolvedSessions.length || fact.fileIssues.includes("child-evidence"))) nextEvidence.push("Collect the original child transcript and ancestry evidence.");
      if (fact.kind !== "present") nextEvidence.push("Collect the named original file without creating a replacement.");
      if (reasons.some(reason => /todo|contribution|version/i.test(reason))) nextEvidence.push("Reconcile each unproved contribution at its home and recollect the evidence.");
      if (!nextEvidence.length) nextEvidence.push("Collect complete original source and authority evidence.");
    }
    const delayedRoots = status === "hold" ? fact.delayedRoots.filter(root => !group.some(verdict => verdict.root === root && !verdict.candidate)) : [];
    const roots: FileImpact["roots"] = group.filter((verdict): verdict is FileVerdict & { root: string } => verdict.root !== null)
      .map(verdict => ({ root: verdict.root, status: verdict.candidate ? status === "hold" ? "delayed" : "candidate" : "hold",
        classification: verdict.classification, owner: verdict.owner, sourceIds: verdict.sourceIds, reasons: verdict.unresolved }));
    for (const root of delayedRoots) if (!roots.some(entry => entry.root === root)) {
      roots.push({ root, status: "delayed", classification: "unknown", owner: null, sourceIds: [],
        reasons: ["Root header observed; shared file contains unresolved evidence."] });
    }
    roots.sort((a, b) => a.root < b.root ? -1 : a.root > b.root ? 1 : 0);
    impacts.push({ machine: first.machine, file: first.file, fileId: fact.fileId, scope: first.scope, kind: fact.kind, status,
      affectedCount: fact.affectedCount, mustStayIntact: status !== "candidate", reasons, nextEvidence,
      missingOrigins: fact.missingOrigins, unresolvedSessions: fact.unresolvedSessions, delayedRoots, roots,
      dependentFiles: fact.dependentFiles, evidence: fact.evidence });
  }
  // Propagate only along recorded file dependencies, never to every file on a machine.
  const byId = new Map(impacts.map(impact => [canonicalScopedJson([impact.machine, impact.file]), impact]));
  const queue = impacts.filter(impact => impact.status === "hold");
  for (let index = 0; index < queue.length; index++) {
    const cause = queue[index];
    for (const dependency of cause.dependentFiles) {
      const target = byId.get(canonicalScopedJson([dependency.machine, dependency.file]));
      if (!target || target.status === "context") continue;
      const reason = `Dependent source held: ${cause.machine} ${cause.file}`;
      if (!target.reasons.includes(reason)) target.reasons.push(reason);
      const need = "Resolve the named dependent source and recollect its evidence.";
      if (!target.nextEvidence.includes(need)) target.nextEvidence.push(need);
      if (target.status !== "candidate") continue;
      target.status = "hold"; target.mustStayIntact = true;
      for (const root of target.roots) if (root.status === "candidate") root.status = "delayed";
      target.delayedRoots = target.roots.filter(root => root.status === "delayed").map(root => root.root);
      queue.push(target);
    }
  }
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return impacts.sort((a, b) => compare(a.machine, b.machine) || compare(a.file, b.file));
}
