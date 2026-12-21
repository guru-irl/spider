import { constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { SCHEMA_VERSION } from "@v14/schema";
import { createV0Runtime } from "@v14/runtime";
import { runLocalStatus } from "@v14/diagnostics";
import { readLocalRoamIdentity } from "@v14/identity";
import { parseEnrollmentReservation } from "@v14/enrollment";
import { currentV14Context } from "./v14-neutral-context.mjs";

const machineId = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
function privateDirectory(path) {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error("unsafe-sync-path");
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700 ||
      typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("unsafe-sync-directory");
}
function codeOf(outcomes) {
  const text = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
  const receipt = value => value && typeof value === "object" && text(value.batchId) && text(value.stream) &&
    Number.isSafeInteger(value.through) && value.through >= 0 && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256) &&
    (value.applyMs === null || typeof value.applyMs === "number" && Number.isFinite(value.applyMs) && value.applyMs >= 0);
  if (!Array.isArray(outcomes) || outcomes.some(row => !row || ![0, 1, 2, 3].includes(row.code) || row.code === 0 && !receipt(row.value))) return 3;
  return outcomes.some(row => row.code === 3) ? 3 : outcomes.some(row => row.code === 1) ? 1 : outcomes.some(row => row.code === 2) ? 2 : 0;
}

function verifyNode() {
  const node = currentV14Context().node;
  if (realpathSync(process.execPath) !== node.path || process.versions.node !== node.version || process.versions.modules !== node.abi ||
      process.platform !== node.platform || process.arch !== node.arch ||
      createHash("sha256").update(readFileSync(node.path)).digest("hex") !== node.sha256) throw new Error("node-pin-mismatch");
  if (SCHEMA_VERSION !== 14) throw new Error("v14-schema-required");
}
function stamp(file, sidecars = false) {
  if (typeof file !== "string" || !isAbsolute(file) || resolve(file) !== file || realpathSync(file) !== file) throw new Error("unsafe-evidence");
  privateDirectory(dirname(file));
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600 ||
      typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("unsafe-evidence");
  if (sidecars) for (const suffix of ["-wal", "-shm", "-journal"]) {
    try { lstatSync(file + suffix); throw new Error("unsafe-evidence-sidecar"); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  return info;
}
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function evidenceDb(file, allowExtension = false) {
  const uri = pathToFileURL(file);
  uri.searchParams.set("immutable", "1");
  return new DatabaseSync(uri.href, { readOnly: true, allowExtension });
}
const safeCore = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const hold = reason => ({ ok: false, reason });

// v14 sync.ts:752-782 updates peer state via local-state.ts:35-44.
// v14 relocate/context-cutover.ts:73-80,317-352,357-489 uses
// db-core/roam/repo-map.ts:585-705 and store-links.ts:183-240.
// v14 roam/apply.ts:238-299,350-436,693-699 writes the descriptors in
// roam/descriptors.ts:10-47 and the accompanying replication tables.
// Its FTS/vector effects are in roam/effects.ts:19-73; db-core/db.ts:405
// defines the single-column vectors index. The old sync journal writes are
// in roam/src/journal.ts:232-235,380-465.
const V14_WRITES = new Set([
  "global_memory", "memory", "sessions", "todos", "runs", "run_events",
  "decisions", "status_reports", "status_pull_requests", "session_homes",
  "roam_meta", "roam_changes", "roam_versions", "roam_cursors", "roam_receipts",
  "roam_sessions", "roam_store_links", "roam_folder_associations",
  "roam_operations", "roam_operation_actions", "embed_queue", "vector_map", "vectors",
  "vectors_vector_chunks00", "vectors_rowids", "vectors_chunks", "vectors_info",
  "memory_fts", "memory_fts_data", "memory_fts_idx", "memory_fts_content", "memory_fts_docsize", "memory_fts_config",
  "sessions_fts", "sessions_fts_data", "sessions_fts_idx", "sessions_fts_content", "sessions_fts_docsize", "sessions_fts_config",
  "todos_fts", "todos_fts_data", "todos_fts_idx", "todos_fts_docsize", "todos_fts_config",
]);
const MAX_ROWS = 1_000_000;
const digest = value => createHash("sha256").update(value).digest("hex");
const quote = value => `"${value.replaceAll('"', '""')}"`;
function checkedCopy(file) {
  try { return stamp(file, true); }
  catch { throw new Error("unsafe-validation-copy"); }
}
function cell(type, value) {
  if (type === "null") return ["null"];
  if ((type === "text" || type === "blob") && value instanceof Uint8Array) return [type, Buffer.from(value).toString("hex")];
  if (type === "integer" && typeof value === "bigint") return [type, value.toString()];
  if (type === "real" && typeof value === "number" && Number.isFinite(value)) {
    const bytes = Buffer.allocUnsafe(8); bytes.writeDoubleBE(value); return [type, bytes.toString("hex")];
  }
  throw new Error("invalid-sqlite-value");
}
function summarize(db, table, sequenceName) {
  const name = quote(table.name);
  const columns = db.prepare(`PRAGMA table_xinfo(${name})`).all().filter(column => column.hidden !== 1).map(column => column.name);
  const used = new Set(columns.map(column => column.toLowerCase()));
  const rowid = table.wr ? null : ["rowid", "_rowid_", "oid"].find(alias => !used.has(alias));
  if (!table.wr && !rowid) throw new Error("unreadable-row-identity");
  const fields = [...(rowid ? [rowid] : []), ...columns.map(quote)];
  if (!fields.length) throw new Error("unreadable-table");
  const expressions = fields.flatMap((field, i) => [`typeof(${field}) AS t${i}`,
    `CASE WHEN typeof(${field}) IN ('text','blob') THEN CAST(${field} AS BLOB) ELSE ${field} END AS v${i}`]);
  const statement = db.prepare(`SELECT ${expressions.join(",")} FROM ${name}${sequenceName === undefined ? "" : " WHERE name = ?"}`);
  statement.setReadBigInts(true);
  const rows = sequenceName === undefined ? statement.iterate() : statement.iterate(sequenceName);
  const records = [];
  for (const row of rows) {
    if (records.length === MAX_ROWS) throw new Error("table-too-large");
    const values = fields.map((_field, i) => cell(row[`t${i}`], row[`v${i}`]));
    records.push(digest(JSON.stringify(values)));
  }
  records.sort();
  return { rows: records.length, sha256: digest(records.join("\n")) };
}
function enableVectors(db) {
  const local = createRequire(import.meta.url), root = currentV14Context().native.tree;
  const packageRoot = join(root, "node_modules", "sqlite-vec") + sep;
  const module = realpathSync(local.resolve("sqlite-vec"));
  if (!module.startsWith(packageRoot)) throw new Error("unqualified-vector-extension");
  const extension = realpathSync(local("sqlite-vec").getLoadablePath());
  const expected = join(root, "node_modules", `sqlite-vec-${process.platform}-${process.arch}`, `vec0.${process.platform === "darwin" ? "dylib" : "so"}`);
  if (extension !== expected) throw new Error("unqualified-vector-extension");
  currentV14Context().recheck();
  db.enableLoadExtension(true);
  try { db.loadExtension(extension); } finally { db.enableLoadExtension(false); }
}
function snapshot(file) {
  const before = checkedCopy(file);
  const db = evidenceDb(file, true);
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version !== 0 && version !== 14) throw new Error("unsupported-store-schema");
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name,sql").all();
    if (schema.some(row => row.type === "table" && row.name === "vectors" && /^CREATE\s+VIRTUAL\s+TABLE\b.*\bUSING\s+vec0\b/is.test(row.sql ?? "")))
      enableVectors(db);
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new Error("invalid-validation-copy");
    const applicationId = db.prepare("PRAGMA application_id").get().application_id;
    const tables = db.prepare("PRAGMA table_list").all().filter(table => table.schema === "main" && table.name !== "sqlite_schema");
    const result = new Map(), names = new Set(tables.map(table => table.name));
    for (const table of tables) {
      if (table.name !== "sqlite_sequence") { result.set(table.name, summarize(db, table)); continue; }
      const rows = db.prepare("SELECT name FROM sqlite_sequence").all(), seen = new Set();
      for (const row of rows) {
        if (typeof row.name !== "string" || !names.has(row.name) || seen.has(row.name)) throw new Error("invalid-sqlite-sequence");
        seen.add(row.name);
        result.set(`sqlite_sequence/${row.name}`, summarize(db, table, row.name));
      }
    }
    db.exec("ROLLBACK");
    if (!sameFile(before, checkedCopy(file))) throw new Error("validation-copy-changed");
    return { schema: digest(JSON.stringify({ version, applicationId, schema })), tables: result };
  } finally { db.close(); }
}
/** Compare independently verified, checkpointed private validation copies. */
export function classifyV14Changes(before, after) {
  verifyNode();
  const aFile = checkedCopy(before), bFile = checkedCopy(after);
  if (aFile.dev === bFile.dev && aFile.ino === bFile.ino) throw new Error("independent-validation-copies-required");
  const a = snapshot(before), b = snapshot(after), schema = { before: a.schema, after: b.schema };
  if (a.schema !== b.schema) return { ok: false, reason: "schema-change", schema, tables: [] };
  const names = new Set([...a.tables.keys(), ...b.tables.keys()]), empty = { rows: 0, sha256: digest("") };
  const tables = [...names].sort().map(name => {
    const left = a.tables.get(name) ?? empty, right = b.tables.get(name) ?? empty;
    const owner = name.startsWith("sqlite_sequence/") ? name.slice("sqlite_sequence/".length) : name;
    return { name, before: left, after: right, changed: left.rows !== right.rows || left.sha256 !== right.sha256, allowed: V14_WRITES.has(owner) };
  });
  const ok = tables.every(table => !table.changed || table.allowed);
  return { ok, reason: ok ? null : "unapproved-table-change", schema, tables };
}

// v14 journal.ts:246-256,300-335,358-359 repairs these records on open,
// before an agent request can succeed or fail. Inspect a verified A copy first.
function handlerCheck(journal) {
  try {
    const before = stamp(journal, true);
    const db = evidenceDb(journal);
    try {
      db.exec("PRAGMA query_only=ON; BEGIN");
      const schema = db.prepare("SELECT type,name FROM sqlite_schema WHERE type IN ('table','index')").all();
      const names = new Set(schema.map(row => `${row.type}:${row.name}`));
      const required = ["table:roam_operations", "table:roam_operation_actions", "table:roam_relocate_stop_checks", "table:roam_journal_sweep",
        "index:roam_operation_actions_id", "index:roam_relocate_stop_checks_move", "index:roam_relocate_stop_checks_retention",
        "index:roam_operations_completed", "index:roam_operations_retention"];
      if (required.some(name => !names.has(name)) || names.has("table:roam_meta")) return hold("handler-journal-unqualified");
      if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN
        ('roam_operations','roam_operation_actions','roam_relocate_stop_checks','roam_journal_sweep') LIMIT 1`).get())
        return hold("handler-journal-unqualified");
      const columns = new Set(db.prepare("PRAGMA table_info(roam_operations)").all().map(row => row.name));
      if (["operation_id", "machine_id", "kind", "digest", "expected_epoch", "result_json", "references_json", "released", "completed_at"].some(name => !columns.has(name)))
        return hold("handler-journal-unqualified");
      const repair = db.prepare(`SELECT 1 FROM roam_operations o WHERE
        (result_json IS NOT NULL AND completed_at IS NULL) OR
        (kind='provision-cli' AND result_json IS NULL AND completed_at IS NULL AND expected_epoch IS NULL
          AND EXISTS (SELECT 1 FROM roam_operation_actions a WHERE a.operation_id=o.operation_id AND action='provision-completed')
          AND NOT EXISTS (SELECT 1 FROM roam_operation_actions a WHERE a.operation_id=o.operation_id AND action='done')) LIMIT 1`).get();
      if (repair) return hold("handler-recovery-pending");
    } finally { db.close(); }
    if (!sameFile(before, stamp(journal, true))) return hold("handler-journal-changed");
    return { ok: true };
  } catch { return hold("handler-journal-unqualified"); }
}
export function checkV14Handler(journal) {
  try { verifyNode(); return handlerCheck(journal); }
  catch { return hold("handler-journal-unqualified"); }
}

/** Validate the approved scope using the v14 config and checkpointed A copies. */
/** Read the old runtime's local status without starting a peer or a sync.
 * Return no session records, paths or diagnostic text to the caller. */
export function readV14Health(root, machine, hub) {
  verifyNode(); privateDirectory(root);
  const configFile = join(root, "roam/config.json"), identityFile = join(root, "roam/machine.json");
  const before = stamp(configFile), identity = stamp(identityFile), config = readLocalRoamIdentity(root);
  const fleet = currentV14Context().installedBuilds.map(row => row.machine);
  const peers = machine === hub ? fleet.filter(id => id !== hub) : [];
  const exact = (rows) => Array.isArray(rows) && rows.length === peers.length &&
    peers.every(id => rows.filter(row => row.machineId === id).length === 1);
  if (!fleet.includes(hub) || !fleet.includes(machine) || !config.enabled || config.machineId !== machine ||
      config.hubMachineId !== hub || config.role !== (hub === machine ? "hub" : "box") || !exact(config.peers))
    throw Error("health-cohort");
  const status = runLocalStatus({ root }), now = Date.now();
  if (!status.enabled || !status.cached || !status.available || !status.complete || !exact(status.peers) ||
      status.homeConflicts.length || status.diagnostics.some(row => row.severity === "block") ||
      status.peers.some(peer => peer.connected !== true || peer.failure !== null || peer.backlog !== 0 ||
        !Number.isSafeInteger(peer.observationAgeMs) || peer.observationAgeMs < 0 || peer.observationAgeMs > 120000 ||
        !Number.isSafeInteger(peer.lastSyncAt) || peer.lastSyncAt > now || now - peer.lastSyncAt > 120000) ||
      !sameFile(before, stamp(configFile)) || !sameFile(identity, stamp(identityFile))) throw Error("health-unverified");
  return { machine, connected: status.peers.map(peer => peer.machineId), backlog: status.peers.reduce((n, peer) => n + peer.backlog, 0) };
}

export function checkV14Cohort(root, catalog, journal, approved) {
  try {
    verifyNode(); privateDirectory(root);
    if (!Array.isArray(approved) || approved.length < 2 || approved.some(site => !site || !machineId(site.id) || !safeCore(site.core)) ||
        new Set(approved.map(site => site.id)).size !== approved.length || new Set(approved.map(site => site.core)).size !== approved.length)
      return hold("peer-set-mismatch");
    const configFile = `${root}/roam/config.json`, identityFile = `${root}/roam/machine.json`;
    const configBefore = stamp(configFile), identityBefore = stamp(identityFile);
    const configHash = createHash("sha256").update(readFileSync(configFile)).digest("hex");
    const config = readLocalRoamIdentity(root);
    if (!sameFile(configBefore, stamp(configFile)) || !sameFile(identityBefore, stamp(identityFile)) ||
        configHash !== createHash("sha256").update(readFileSync(configFile)).digest("hex")) return hold("cohort-evidence-changed");
    if (!config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId || !machineId(config.machineId) || !Array.isArray(config.peers))
      return hold("peer-set-mismatch");
    const expected = new Map(approved.map(site => [site.id, site.core]));
    if (!expected.has(config.machineId) || config.peers.length !== approved.length - 1 ||
        new Set(config.peers.map(peer => peer.machineId)).size !== config.peers.length ||
        config.peers.some(peer => !machineId(peer.machineId) || peer.machineId === config.machineId || !expected.has(peer.machineId)))
      return hold("peer-set-mismatch");
    const catalogBefore = stamp(catalog, true), journalBefore = stamp(journal, true);
    if (catalogBefore.dev === journalBefore.dev && catalogBefore.ino === journalBefore.ino) return hold("cohort-evidence-unavailable");
    const handler = handlerCheck(journal);
    if (!handler.ok) return handler;
    const catalogDb = evidenceDb(catalog);
    let journalDb;
    try {
      catalogDb.exec("PRAGMA query_only=ON; BEGIN");
      const version = catalogDb.prepare("PRAGMA user_version").get();
      const meta = catalogDb.prepare("SELECT machine_id FROM roam_meta WHERE id=1").all();
      if (version.user_version !== 14 || meta.length !== 1 || meta[0].machine_id !== config.machineId) return hold("catalog-mismatch");
      journalDb = evidenceDb(journal);
      journalDb.exec("PRAGMA query_only=ON; BEGIN");
      const table = name => !!journalDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      if (!table("roam_operations") || table("roam_meta")) return hold("cohort-evidence-unavailable");
      if (!table("roam_peer_reservations")) return hold("reservation-unavailable");
      const revoked = table("roam_machine_revocations")
        ? journalDb.prepare("SELECT 1 FROM roam_machine_revocations WHERE machine_id=?") : null;
      const reservations = journalDb.prepare("SELECT alias_key,machine_id,operation_id,reservation_json FROM roam_peer_reservations WHERE machine_id=?");
      for (const peer of config.peers) {
        if (revoked?.get(peer.machineId)) return hold("peer-revoked");
        const rows = reservations.all(peer.machineId);
        if (rows.length !== 1 || typeof rows[0].reservation_json !== "string" || Buffer.byteLength(rows[0].reservation_json) > 65536)
          return hold("reservation-unavailable");
        let saved;
        try { saved = parseEnrollmentReservation(JSON.parse(rows[0].reservation_json)); }
        catch { return hold("reservation-unavailable"); }
        if (saved.hubMachineId !== config.machineId || saved.machineId !== peer.machineId || saved.alias !== peer.alias ||
            rows[0].alias_key !== peer.alias.toLowerCase() || rows[0].operation_id !== saved.operationId ||
            saved.paths.node !== peer.node || saved.paths.core !== peer.core || saved.paths.globalRoot !== peer.globalRoot ||
            saved.paths.agentDir !== peer.agentDir || saved.paths.coreUnit !== peer.coreUnit) return hold("reservation-unavailable");
        if (saved.core.local !== expected.get(config.machineId) || saved.core.remote !== expected.get(peer.machineId)) return hold("core-mismatch");
      }
    } finally { journalDb?.close(); catalogDb.close(); }
    if (!sameFile(catalogBefore, stamp(catalog, true)) || !sameFile(journalBefore, stamp(journal, true)) ||
        !sameFile(configBefore, stamp(configFile)) || !sameFile(identityBefore, stamp(identityFile))) return hold("cohort-evidence-changed");
    const fleet = currentV14Context().installedBuilds;
    if (fleet.length !== approved.length || fleet.some(site => expected.get(site.machine) !== site.core)) return hold("fleet-pin-mismatch");
    return { ok: true, configSha256: configHash };
  } catch { return hold("cohort-evidence-unavailable"); }
}

/** This entry must be launched only through the verified, pinned deploy job. */
export async function runV14Sync(root, peers, out) {
  verifyNode();
  privateDirectory(root);
  if (!Array.isArray(peers) || !peers.length || !peers.every(machineId) || new Set(peers).size !== peers.length)
    throw new Error("scoped-peer-required");
  if (typeof out !== "string" || !isAbsolute(out) || resolve(out) !== out) throw new Error("unsafe-sync-path");
  privateDirectory(dirname(out));
  const fd = openSync(out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) throw new Error("unsafe-sync-output");
    const rows = [];
    const runtime = createV0Runtime(root);
    try {
      if (Number(runtime.options.globalDb.pragma("user_version")) !== 14) throw new Error("v14-schema-required");
      // Each targeted round inventories the entire configured roster. The
      // independent cohort gate must have approved that same whole roster.
      const configured = runtime.options.config.peers;
      if (!Array.isArray(configured) || configured.length !== peers.length ||
          new Set(configured.map(peer => peer.machineId)).size !== peers.length ||
          configured.some(peer => !peers.includes(peer.machineId))) throw new Error("unscoped-peer-inventory");
      for (const machine of peers) {
        const startedAt = Date.now();
        let code;
        try { code = codeOf(await runtime.sync.sync(machine)); }
        catch { code = 3; }
        rows.push({ machine, startedAt, finishedAt: Date.now(), code,
          reason: code === 0 ? "Synchronization complete" : code === 3 ? "Synchronization outcome unknown" : "Synchronization needs attention" });
        if (code !== 0) break;
      }
    } finally {
      try { await runtime.sync.drain(); } finally { await runtime.close(); }
    }
    writeFileSync(fd, JSON.stringify(rows));
    fsyncSync(fd);
    const directory = openSync(dirname(out), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return rows;
  } finally { closeSync(fd); }
}
