import machineIdentitySource from "../../db-core/src/roam/machine.ts?raw";
import pairUpgradeSource from "./legacy-pair-upgrade.ts?raw";
import publicationSource from "./intercom-publication.ts?raw";
import causeCodeSource from "./cause-codes.ts?raw";
import helperErrorSource from "../../intercom/src/helper-errors.ts?raw";
import fixtureGuardSource from "../../db-core/src/db.ts?raw";
import localIdentitySource from "./local-identity.ts?raw";
import configSource from "./config.ts?raw";
import machineIdSource from "./machine-id.ts?raw";
import { DEFAULT_INTERCOM_LIMITS, DEFAULT_LIMITS } from "./contracts";
import { LEGACY_PAIR_SIDECAR_CHANGES } from "./provision-contracts";
import { selectedRemoteSource } from "./selected-remote-source";

export const BOOTSTRAP_HOME_SCRIPT = `process.stdout.write(JSON.stringify(require("node:fs").realpathSync(require("node:os").homedir())));`;

// A fresh box may not have Spider installed. Run the pair inventory without
// depending on the destination's previous release.
const pairStart = pairUpgradeSource.indexOf("const MAX_EVIDENCE_ENTRIES");
const pairSnapshotStart = pairUpgradeSource.indexOf("\n  journalSnapshot(", pairStart);
const pairSnapshotEnd = pairUpgradeSource.indexOf("\n  result(): LegacyPairObservation", pairSnapshotStart);
const publicationStart = publicationSource.indexOf("export function parsePublicationFailure");
const publicationEnd = publicationSource.indexOf("\nexport function publicationText", publicationStart);
const causeStart = causeCodeSource.indexOf("const nativeHcCodes");
const causeEnd = causeCodeSource.indexOf("const revocationGateNames", causeStart);
const guardStart = fixtureGuardSource.indexOf("function assertTestFixturePath");
const guardEnd = fixtureGuardSource.indexOf("\nfunction isWindows", guardStart);
const remoteConfig = configSource
  .replace('import { readFileSync } from "node:fs";', "")
  .replace('import { basename, isAbsolute, resolve } from "node:path";', "")
  .replace('import { DEFAULT_INTERCOM_LIMITS, DEFAULT_LIMITS } from "./contracts";', "")
  .replace('import { isMachineId } from "./machine-id";', "")
  .replace('import type { IntercomConfig, IntercomConnectorRecipe, IntercomLimits, IntercomRoute, Limits, Peer, RoamConfig } from "./contracts";', "")
  .replace(/^export /gm, "");
const remoteIdentity = localIdentitySource
  .replace('import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";', "")
  .replace('import { isAbsolute, join, resolve } from "node:path";', "")
  .replace('import { parseConfig, withoutWorkspaceLimit } from "./config";', "")
  .replace('import type { RoamConfig } from "./contracts";', "")
  .replace(/^export /gm, "");
if ([pairStart, pairSnapshotStart, pairSnapshotEnd, publicationStart, publicationEnd, causeStart, causeEnd, guardStart, guardEnd]
  .some(offset => offset < 0) || remoteConfig.includes("import ") || remoteIdentity.includes("import "))
  throw new Error("Cannot assemble legacy pair inventory");

export const BOOTSTRAP_LEGACY_PAIR_SCRIPT: string = `
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, opendirSync, readFileSync, readSync, realpathSync, rmSync, writeSync } from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
${machineIdSource.replace(/^export /gm, "")}
const { parseConfig, withoutWorkspaceLimit } = (() => {
const DEFAULT_LIMITS = ${JSON.stringify(DEFAULT_LIMITS)};
const DEFAULT_INTERCOM_LIMITS = ${JSON.stringify(DEFAULT_INTERCOM_LIMITS)};
${remoteConfig}
return { parseConfig, withoutWorkspaceLimit };
})();
${fixtureGuardSource.slice(guardStart, guardEnd)}
${remoteIdentity}
function readLocalIdentity(root: string): RoamConfig {
  return readLocalRoamIdentity(root, assertTestConfigPath);
}
${helperErrorSource}
${causeCodeSource.slice(causeStart, causeEnd)}
${publicationSource.slice(publicationStart, publicationEnd)}
const LEGACY_PAIR_SIDECAR_CHANGES = ${JSON.stringify(LEGACY_PAIR_SIDECAR_CHANGES)};
${pairUpgradeSource.slice(pairStart, pairSnapshotStart)}${pairUpgradeSource.slice(pairSnapshotEnd)}
function openInventoryDb(file, privateCopy) {
  if (privateCopy) assertTestDbPath(file);
  const uri = pathToFileURL(file);
  // SQLite still takes its WAL read locks. Only a private copy may initialize SHM.
  if (!privateCopy) uri.searchParams.set("readonly_shm", "1");
  return new DatabaseSync(uri, { readOnly: true, timeout: 0 });
}
function catalogPath(value) {
  if (!text(value, 4096) || !isAbsolute(value) || resolve(value) !== value) throw new Error("Invalid catalog path");
  return value;
}
function readCatalogProjection(db, file) {
  let remaining = MAX_DECODED_EVIDENCE_BYTES;
  function bounded(columns, from, ...args) {
    const sizes = db.prepare("SELECT " + textBytesSql(columns) + " AS bytes " + from + " LIMIT ?").all(...args, MAX_EVIDENCE_ENTRIES + 1);
    if (sizes.length > MAX_EVIDENCE_ENTRIES) throw new InventoryHold("catalog-entry-limit-1024");
    for (const { bytes } of sizes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > remaining) throw new Error("Catalog evidence byte limit");
      remaining -= bytes;
    }
    return sizes.length ? db.prepare("SELECT " + columns.join(",") + " " + from + " LIMIT ?").all(...args, sizes.length) : [];
  }
  const [identity, extra] = bounded(["store_key", "machine_id", "stream_id"], "FROM roam_meta WHERE id=1");
  if (!identity || extra || !isMachineId(identity.machine_id) || !isMachineId(identity.stream_id) ||
      identity.store_key !== null && identity.store_key !== "global") throw new Error("Invalid catalog identity");
  const projects = bounded(["project_key", "db_path", "git_common_dir"], "FROM projects ORDER BY project_key");
  const worktrees = bounded(["repo_key", "workspace_id", "path"], "FROM roam_workspace_maps ORDER BY repo_key,workspace_id");
  const repos = bounded(["repo_key", "path"], "FROM roam_repo_maps ORDER BY repo_key");
  const redirects = bounded(["peer_stream"], "FROM roam_cursors WHERE peer_machine='' AND peer_stream>=? AND peer_stream<? ORDER BY peer_stream",
    "spider-local:mapping-redirect:", "spider-local:mapping-redirect;").map(({ peer_stream }) => {
      const row = JSON.parse(peer_stream.slice("spider-local:mapping-redirect:".length));
      if (!Array.isArray(row) || row.length !== 2 || !text(row[0], 4096)) throw new Error("Invalid catalog redirect");
      return [row[0], catalogPath(row[1])];
    });
  const linkTable = db.prepare("SELECT type FROM sqlite_schema WHERE name='roam_store_links'").get();
  if (linkTable && linkTable.type !== "table") throw new Error("Invalid store link table");
  const linked = linkTable ? bounded(["store_key", "file", "storage", "dev", "ino", "machine_id", "stream_id"], "FROM roam_store_links ORDER BY store_key") : [];
  const global = inspectLegacyPairRouteLedger(file, db, { verdictOnly: true });
  return { identity, projects, worktrees, repos, redirects, linked, global };
}
function catalogRoutes(root) {
  const file = join(root, "spider.db"), deadline = performance.now() + 1000;
  const checkTime = () => { if (performance.now() >= deadline) throw new Error("Catalog proof deadline"); };
  const catalog = readInventoryWal(file, "catalog", openInventoryDb, db => readCatalogProjection(db, file));
  if (!catalog) return { files: [], projection: null, global: inspectLegacyPairRouteLedger(file), recheck: () => {
    if (SQLITE_SUFFIXES.some(suffix => statIfPresent(file + suffix))) throw new EvidenceChanged();
  } };
  const { identity, projects, worktrees, repos, redirects, linked, global } = catalog.data;
  const locators = new Map(), stores = [], files = [];
  for (const [key, locator] of redirects) {
    if (locators.has(key)) throw new Error("Duplicate catalog redirect");
    locators.set(key, locator);
  }
  const linkKeys = new Set(), privateRoot = join(root, "roam", "stores");
  for (const link of linked) {
    checkTime();
    const file = catalogPath(link.file), key = link.store_key;
    if (!text(key, 4096) || key === "global" || linkKeys.has(key) || link.machine_id !== identity.machine_id || !isMachineId(link.stream_id) ||
        locators.has(key) && locators.get(key) !== file) throw new Error("Unverified store locator");
    if (link.storage === "private" ? file !== join(privateRoot, createHash("sha256").update(key).digest("hex") + ".db") :
        link.storage !== "native" || file.startsWith(privateRoot + sep)) throw new Error("Invalid store location");
    const store = readInventoryWal(file, "store", openInventoryDb, db => {
      const meta = db.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND store_key COLLATE BINARY=? AND machine_id COLLATE BINARY=? AND stream_id COLLATE BINARY=?").get(key, link.machine_id, link.stream_id);
      if (!meta) throw new Error("Store locator identity differs");
    }, link);
    if (!store) throw new Error("Missing store locator");
    stores.push(store);
    linkKeys.add(key);
    locators.set(key, file);
  }
  for (const project of projects) {
    files.push(catalogPath(project.db_path));
    if (project.git_common_dir !== null) files.push(join(catalogPath(project.git_common_dir), "spider", "repo.db"));
  }
  for (const worktree of worktrees) {
    if (!locators.has("worktree:" + worktree.repo_key + ":" + worktree.workspace_id)) files.push(join(catalogPath(worktree.path), ".spider", "project.db"));
  }
  for (const repo of repos) {
    if (locators.has("repo:" + repo.repo_key)) continue;
    const directory = catalogPath(repo.path);
    // A registered common directory can identify pre-cutover state without Git.
    const project = projects.find(project => project.project_key === directory);
    if (project?.git_common_dir) { files.push(join(catalogPath(project.git_common_dir), "spider", "repo.db")); continue; }
    try {
      if (realpathSync(directory) !== directory || statIfPresent(join(directory, ".git"))) throw new Error();
    } catch { throw new InventoryHold("mapped-repository-unavailable"); }
    files.push(join(directory, ".spider", "repo.db"));
  }
  files.push(...locators.values());
  return { files, projection: [catalog.binding, identity, projects, worktrees, repos, redirects, linked, stores.map(store => store.binding)], global,
    recheck: () => { for (const proof of [catalog, ...stores]) { checkTime(); proof.recheck(); } checkTime(); } };
}
function inventoryProof<T>(detail: LegacyPairFailureDetail, observe: () => T): T {
  try { return observe(); }
  catch (error) {
    if (error instanceof InventoryHold) throw error;
    throw new InventoryHold(detail);
  }
}
const proofFingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function inspectPairEvidence(root, home, journalLimits?) {
  const marker = inspectLegacyPairUpgrade(root, { home, skipGlobalLedger: true });
  const journal = inventoryProof("journal-proof", () => inspectBootstrapLegacyPairJournal(root, openInventoryDb, journalLimits));
  const catalog = inventoryProof("catalog-store-identity", () => catalogRoutes(root)), parents = new Set([root]);
  const artifacts = [marker, catalog.global];
  for (const file of [join(root, "roam", "stores", "replica.db"), ...catalog.files]) {
    const parent = dirname(file);
    if (!parents.has(parent)) { parents.add(parent); artifacts.push(inspectLegacyPairRouteLedger(file)); }
  }
  inventoryProof("catalog-store-identity", catalog.recheck);
  const journalStatus = journal?.inventory.status;
  const status = journalStatus === "legacy-upgrade-unverified" ? inventoryHoldStatus("journal-proof") :
    artifacts.some(item => item.inventory.status === "legacy-upgrade-unverified") ? inventoryHoldStatus("artifact-proof") :
    journalStatus === "legacy-upgrade-blocked" || artifacts.some(item => item.inventory.status === "legacy-upgrade-blocked")
      ? "legacy-upgrade-blocked" : "legacy-upgrade-ready";
  return { status, journal: journal?.fingerprint ?? null, stores: proofFingerprint(catalog.projection),
    artifacts: proofFingerprint(artifacts.map(item => item.fingerprint)) };
}
try {
  const request = readFileSync(0, "utf8");
  if (request.length > 16384) throw new Error("Invalid request");
  const input = JSON.parse(request);
  const valid = value => typeof value === "string" && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\\u0000-\\u001f\\u007f]/.test(value);
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).sort().join() !== "globalRoot,home" ||
      !valid(input.home) || !valid(input.globalRoot) || input.home !== realpathSync(homedir()) ||
      !(input.globalRoot === input.home || input.globalRoot.startsWith(input.home + sep))) throw new Error("Invalid request");
  process.umask(0o077);
  const first = inspectPairEvidence(input.globalRoot, input.home);
  let value = first.status;
  if (value === "legacy-upgrade-ready") {
    const services = inspectLegacyPairServices(args => spawnSync("systemctl", args,
      { encoding: "utf8", timeout: 5000, maxBuffer: 65536, stdio: ["ignore", "pipe", "pipe"] }));
    value = services === "legacy-upgrade-unverified" ? inventoryHoldStatus("artifact-proof") : services;
  }
  // Re-read the same evidence after the service calls, just before publishing
  // a ready result. No external lookup follows this proof.
  const second = inspectPairEvidence(input.globalRoot, input.home);
  if (first.journal !== second.journal) throw new InventoryHold("journal-changed-during-probe");
  if (first.stores !== second.stores) throw new InventoryHold("catalog-store-changed-during-probe");
  if (first.artifacts !== second.artifacts) throw new InventoryHold("artifacts-changed-during-probe");
  if (first.status !== second.status) value = "legacy-upgrade-unverified";
  process.stdout.write(JSON.stringify({ version: 1, kind: "legacy-pair", value }));
} catch (error) {
  const value = error instanceof InventoryHold ? error.status : "legacy-upgrade-unverified";
  process.stdout.write(JSON.stringify({ version: 1, kind: "legacy-pair", value }));
}
`;

// Settings values stay on their respective machines. The probe receives only key paths.
export const BOOTSTRAP_SETTINGS_SCRIPT: string = selectedRemoteSource + String.raw`
import { readFileSync as bootstrapSettingsRead } from "node:fs";
import { homedir as bootstrapSettingsHome } from "node:os";
let bootstrapSettingsRoot: string | undefined;
try {
  const raw = bootstrapSettingsRead(0);
  if (raw.length > 2 * 1024 * 1024) throw new Error("request");
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      !["agentDir,home,maximum,paths", "agentDir,home,maximum,paths,selectedPaths"].includes(Object.keys(input).sort().join(",")) ||
      typeof input.home !== "string" || input.home !== bootstrapSettingsHome() ||
      typeof input.agentDir !== "string") throw new Error("request");
  bootstrapSettingsRoot = input.agentDir;
  const value = inspectDestinationSettingsDigests({ home: input.home, destinationRoot: input.agentDir, paths: input.paths, maximum: input.maximum, selectedPaths: input.selectedPaths, repairablePrivateModes: true });
  process.stdout.write(JSON.stringify({ version: 1, kind: "settings-preview", value }));
} catch (error) {
  const allowed = new Set(["invalid-destination-settings", "unsafe-destination", "invalid-settings-preview", "destination-permissions-unsafe"]);
  let code = error instanceof SelectedFilesError && allowed.has(error.code) ? error.code : "settings-preview-failed";
  const path = code === "destination-permissions-unsafe" && error instanceof SelectedFilesError && error.files.length === 1 &&
    isAbsolute(error.files[0]) && error.files[0].length <= 4096 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(error.files[0]) ? error.files[0] : undefined;
  if (code === "destination-permissions-unsafe" && !path) code = "unsafe-destination";
  const details = code === "unsafe-destination" && error && typeof error === "object" && "details" in error &&
    error.details && typeof error.details === "object" && "path" in error.details &&
    typeof bootstrapSettingsRoot === "string" && isAgentModeFailure(error.details, bootstrapSettingsHome(), bootstrapSettingsRoot) ? error.details : undefined;
  process.stdout.write(JSON.stringify({ version: 1, kind: "settings-preview", error: code, ...(path ? { path } : {}), ...(details ? { details } : {}) }));
}
`;

// The program receives only selected paths on stdin. Its text never varies by peer.
export const BOOTSTRAP_SCRIPT: string = String.raw`
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');

function reply(value) { process.stdout.write(JSON.stringify({ version: 1, kind: 'inventory', value }) + '\n'); }
function fail(error) { process.stdout.write(JSON.stringify({ version: 1, kind: 'inventory', error }) + '\n'); }
function command(file, args, capture = true, maxBuffer = 1024) {
  try { return spawnSync(file, args, { encoding: 'utf8', timeout: 1500, maxBuffer, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] }); }
  catch { return { status: null }; }
}
function version(text, pattern) {
  if (typeof text !== 'string' || text.length > 1024) return null;
  const match = pattern.exec(text.trim());
  return match ? match[1] : null;
}
function numberFile(file) {
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    if (!/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  } catch { return null; }
}
function nofile() {
  try {
    const match = /^Max open files\s+(\S+)\s+(\S+)/m.exec(fs.readFileSync('/proc/self/limits', 'utf8'));
    const limit = value => {
      if (value === 'unlimited') return 'unlimited';
      if (!/^\d+$/.test(value)) return null;
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    };
    return match ? [limit(match[1]), limit(match[2])] : [null, null];
  } catch { return [null, null]; }
}
function list(dir) {
  try { return fs.readdirSync(dir).filter(name => typeof name === 'string').sort().slice(0, 128); }
  catch { return []; }
}

try {
  const request = fs.readFileSync(0, 'utf8');
  if (typeof request !== 'string' || request.length > 300000) throw new Error('request');
  const input = JSON.parse(request);
  const validPath = value => typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && !/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value);
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !['checks,cli,core,coreId,coreUnit,globalRoot,pi', 'agentDir,checks,cli,core,coreId,coreUnit,globalRoot,pi'].includes(Object.keys(input).sort().join(',')) || !validPath(input.core) || typeof input.coreId !== 'string' || !input.coreId || input.coreId.length > 4096 || /[\u0000-\u001f\u007f]/.test(input.coreId) || !validPath(input.pi) || !validPath(input.cli) || !validPath(input.globalRoot) || input.agentDir !== undefined && !validPath(input.agentDir) ||
      !(input.coreUnit === null || typeof input.coreUnit === 'string' && input.coreUnit.length <= 255 && /^[a-zA-Z0-9][a-zA-Z0-9_.@:-]*\.service$/.test(input.coreUnit)) ||
      !Array.isArray(input.checks) || input.checks.length > 32 || input.checks.some(check => !check || typeof check !== 'object' ||
        Array.isArray(check) || Object.keys(check).sort().join(',') !== 'authFile,executable' ||
        !validPath(check.executable) || !(check.authFile === null || validPath(check.authFile)))) {
    throw new Error('request');
  }
  const home = fs.realpathSync(os.homedir());
  if (!path.isAbsolute(home)) throw new Error('home');
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const inside = value => value === home || value.startsWith(home + '/');
  const runtimePrefix = path.basename(path.dirname(input.pi)) === 'bin' ? path.dirname(path.dirname(input.pi)) : null;
  function parentSafety(file, protectionRoot = null) {
    const dir = path.dirname(path.resolve(file));
    if (!inside(dir)) return { status: 'unsafe', protected: false };
    let cursor = home, protectedPath = false;
    for (const part of ['', ...path.relative(home, dir).split('/').filter(Boolean)]) {
      if (part) cursor = path.join(cursor, part);
      try {
        const stat = fs.lstatSync(cursor);
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o7000) !== 0 ||
            (stat.mode & 0o022) !== 0 && !protectedPath) return { status: 'unsafe', protected: false };
        if (protectionRoot && (cursor === protectionRoot || cursor.startsWith(protectionRoot + '/')) && (stat.mode & 0o7777) === 0o700) protectedPath = true;
      } catch (error) { return { status: error && error.code === 'ENOENT' ? 'missing' : 'unsafe', protected: false }; }
    }
    return { status: 'ok', protected: protectedPath };
  }
  function parents(file) { return parentSafety(file).status; }
  function homeFile(file, access) {
    try {
      if (!inside(path.resolve(file)) || parentSafety(file, runtimePrefix).status !== 'ok') return null;
      const link = fs.lstatSync(file), actual = fs.realpathSync(file), safety = parentSafety(actual, runtimePrefix);
      if (!inside(actual) || link.uid !== uid || safety.status !== 'ok') return null;
      const stat = fs.statSync(actual);
      if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7000) !== 0 || (stat.mode & 0o022) !== 0 && !safety.protected) return null;
      fs.accessSync(actual, access);
      return actual;
    } catch { return null; }
  }
  function fileStatus(file, credential = false) {
    if (!inside(path.resolve(file))) return null;
    const parent = parents(file);
    if (parent === 'unsafe') return null;
    if (parent === 'missing') return { present: false, readable: false, modeSafe: false };
    try {
      const stat = fs.lstatSync(file);
      let readable = false;
      if (stat.isFile() && !stat.isSymbolicLink() && stat.uid === uid) {
        try { fs.accessSync(file, fs.constants.R_OK); readable = true; } catch {}
      }
      return { present: true, readable, modeSafe: stat.isFile() && !stat.isSymbolicLink() && stat.uid === uid && stat.nlink === 1 && (credential ? (stat.mode & 0o7777) === 0o600 : (stat.mode & 0o077) === 0) };
    } catch { return { present: false, readable: false, modeSafe: false }; }
  }
  function roamingStatus(file) {
    const root = path.resolve(file);
    const result = { rootExists: null, rootSafe: false, identityExists: null, machineId: null };
    if (!inside(root)) return result;
    const parent = root === home ? 'ok' : parents(root);
    if (parent === 'unsafe') return result;
    if (parent === 'missing') { result.rootExists = false; result.rootSafe = true; result.identityExists = false; return result; }
    function privateDirectory(stat) {
      return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid && (stat.mode & 0o7777) === 0o700;
    }
    let stat;
    try { stat = fs.lstatSync(root); }
    catch (error) { if (error && error.code === 'ENOENT') { result.rootExists = false; result.rootSafe = true; result.identityExists = false; } return result; }
    result.rootExists = true;
    if (!privateDirectory(stat)) return result;
    const directory = path.join(root, 'roam');
    try { stat = fs.lstatSync(directory); }
    catch (error) { if (error && error.code === 'ENOENT') { result.rootSafe = true; result.identityExists = false; } return result; }
    if (!privateDirectory(stat)) return result;
    const identity = path.join(directory, 'machine.json');
    try { stat = fs.lstatSync(identity); }
    catch (error) { if (error && error.code === 'ENOENT') { result.rootSafe = true; result.identityExists = false; } return result; }
    result.identityExists = true;
    const safeFile = value => value.isFile() && !value.isSymbolicLink() && value.uid === uid && value.nlink === 1 &&
      (value.mode & 0o7777) === 0o600 && value.size <= 4096;
    if (!safeFile(stat)) return result;
    try {
      const fd = fs.openSync(identity, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const opened = fs.fstatSync(fd);
        if (!safeFile(opened) || opened.dev !== stat.dev || opened.ino !== stat.ino) return result;
        result.rootSafe = true;
        const bytes = Buffer.alloc(4097), length = fs.readSync(fd, bytes, 0, bytes.length, 0);
        if (length <= 4096) try {
          const parsed = JSON.parse(bytes.subarray(0, length).toString('utf8'));
          if (parsed && !Array.isArray(parsed) && typeof parsed.machineId === 'string' &&
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(parsed.machineId)) result.machineId = parsed.machineId;
        } catch {}
      } finally { fs.closeSync(fd); }
    } catch { result.rootSafe = false; result.machineId = null; }
    return result;
  }
  function fixedFileStatus(file) {
    return fileStatus(file, true) || { present: true, readable: false, modeSafe: false };
  }
  function executableStatus(file) {
    const status = fileStatus(file);
    if (!status) return null;
    let executable = false;
    if (status.present) try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.uid === uid) { fs.accessSync(file, fs.constants.X_OK); executable = true; }
    } catch {}
    return { ...status, executable };
  }
  function diskFree(file) {
    try {
      let dir = path.dirname(path.resolve(file));
      if (!inside(dir)) return null;
      while (inside(dir)) {
        try {
          const status = parents(path.join(dir, '.probe'));
          if (status === 'unsafe') return null;
          if (status === 'missing') { if (dir === home) break; dir = path.dirname(dir); continue; }
          const actual = fs.realpathSync(dir);
          if (!inside(actual)) return null;
          const stats = fs.statfsSync(actual, { bigint: true });
          const bytes = BigInt(stats.bavail) * BigInt(stats.bsize);
          return bytes >= 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
        } catch { if (dir === home) break; dir = path.dirname(dir); }
      }
    } catch {}
    return null;
  }
  function coreStatus() {
    const unitDir = path.join(home, '.config/systemd/user');
    const unitDirSafe = parents(path.join(unitDir, '.probe')) === 'ok';
    const transientDir = '/run/user/' + String(uid) + '/systemd/transient';
    const transientDirSafe = ownedDirectory('/run/user/' + String(uid)) && ownedDirectory(path.dirname(transientDir)) && ownedDirectory(transientDir);
    const candidatePattern = /^(?:(?:herdr(?:-core)?|hc(?:-core)?)(?:@[A-Za-z0-9_.-]+)?|hc-serve-[0-9a-f]+)\.service$/;
    const candidates = input.coreUnit ? [input.coreUnit] : [...new Set([...(unitDirSafe ? list(unitDir) : []), ...(transientDirSafe ? list(transientDir) : [])])].filter(name => candidatePattern.test(name));
    let pid = null;
    const status = command(input.core, ['server', 'status', '--json'], true, 64 * 1024);
    if (status.status === 0 && typeof status.stdout === 'string') try {
      const value = JSON.parse(status.stdout);
      if (value && value.core && value.core.id === input.coreId && Number.isSafeInteger(value.pid) && value.pid > 0) pid = value.pid;
    } catch {}
    function inspectUnit(name) {
      const result = command('systemctl', ['--user', 'show', '--property=Transient,FragmentPath,MainPID', name], true, 64 * 1024);
      if (result.status !== 0 || typeof result.stdout !== 'string') return null;
      const properties = Object.create(null);
      for (const line of result.stdout.replace(/\n$/, '').split('\n')) {
        const match = /^(Transient|FragmentPath|MainPID)=(.*)$/.exec(line);
        if (!match || Object.hasOwn(properties, match[1])) throw new Error('bootstrap-probe-failed');
        properties[match[1]] = match[2];
      }
      if (Object.keys(properties).length !== 3 || !['yes', 'no'].includes(properties.Transient) ||
          !/^(?:0|[1-9][0-9]*)$/.test(properties.MainPID) || !Number.isSafeInteger(Number(properties.MainPID))) throw new Error('bootstrap-probe-failed');
      if (properties.Transient === 'no' && properties.MainPID === '0' && properties.FragmentPath === '') return null;
      if (!validPath(properties.FragmentPath)) throw new Error('bootstrap-probe-failed');
      const transient = properties.Transient === 'yes', file = path.join(transient ? transientDir : unitDir, name);
      if (properties.FragmentPath !== file || !(transient ? transientDirSafe : unitDirSafe)) return null;
      let stat;
      try { stat = fs.lstatSync(file); } catch { return null; }
      const owned = stat.isFile() && !stat.isSymbolicLink() && stat.uid === uid;
      if (!stat.isFile() && !stat.isSymbolicLink() || transient && (!owned || pid === null || Number(properties.MainPID) !== pid) ||
          !transient && !input.coreUnit && (pid === null || Number(properties.MainPID) !== pid)) return null;
      return { name, owned, transient };
    }
    const names = candidates.map(inspectUnit).filter(Boolean);
    if (!input.coreUnit && names.length !== 1) throw new Error(names.length ? 'peer-core-unit-ambiguous' : 'peer-core-unit-required');
    const selected = names.length === 1 ? names[0] : null;
    const unit = selected ? selected.name : null, unitOwned = selected ? selected.owned : false, transient = selected ? selected.transient : null;
    let socketExists = false, socketOwned = false;
    function socket(file) {
      try {
        const stat = fs.lstatSync(file);
        if (stat.isSocket() && !stat.isSymbolicLink()) { socketExists = true; if (stat.uid === uid) socketOwned = true; }
      } catch {}
    }
    function ownedDirectory(dir) {
      try { const stat = fs.lstatSync(dir); return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid && (stat.mode & 0o022) === 0; }
      catch { return false; }
    }
    const runRoot = '/run/user/' + String(uid), runtime = runRoot + '/herdr-core';
    if (ownedDirectory(runRoot) && ownedDirectory(runtime)) {
      for (const name of list(runtime)) if (/^[A-Za-z0-9_.-]+\.sock$/.test(name)) socket(path.join(runtime, name));
    }
    const state = path.join(home, '.local/state/herdr-core');
    if (parents(path.join(state, '.probe')) === 'ok') for (const name of list(state)) if (/^[A-Za-z0-9_.-]+$/.test(name)) {
      const dir = path.join(state, name);
      if (parents(path.join(dir, '.probe')) === 'ok') for (const file of list(dir)) if (/^[A-Za-z0-9_.-]+\.sock$/.test(file)) socket(path.join(dir, file));
    }
    return { unit, unitExists: names.length > 0, unitOwned, transient, socketExists, socketOwned };
  }
  const piFile = homeFile(input.pi, fs.constants.X_OK);
  const piResult = piFile ? command(input.pi, ['--version']) : { status: null };
  const piVersion = piResult.status === 0 ? version(piResult.stdout, /^v?(\d+\.\d+\.\d+)(?:[-+][\w.-]+)?$/) : null;
  const cliFile = homeFile(input.cli, fs.constants.R_OK);
  let installed = false, spiderVersion = null, nativeModuleReady = false;
  if (cliFile) try {
    const manifest = path.resolve(cliFile, '../../../package.json');
    const actual = homeFile(manifest, fs.constants.R_OK);
    if (actual && fs.statSync(actual).size <= 65536) {
      const info = JSON.parse(fs.readFileSync(actual, 'utf8'));
      if (info && info.name === '@guru-irl/spider' && typeof info.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(info.version)) {
        installed = true; spiderVersion = info.version;
        try {
          const nativeRequire = createRequire(cliFile);
          if (homeFile(nativeRequire.resolve('better-sqlite3'), fs.constants.R_OK)) {
            const Database = nativeRequire('better-sqlite3'); const db = new Database(':memory:'); db.close(); nativeModuleReady = true;
          }
        } catch {}
      }
    }
  } catch {}
  const git = command('git', ['--version']);
  const gitVersion = git.status === 0 ? version(git.stdout, /^git version\s+(\d+\.\d+(?:\.\d+)?)(?:[.\w+-]*)?$/) : null;
  const systemd = command('systemctl', ['--user', 'is-system-running']);
  const systemdUser = systemd.status === 0 || typeof systemd.stdout === 'string' && /^(running|degraded|starting)$/.test(systemd.stdout.trim());
  const lingering = command('loginctl', ['show-user', String(uid), '--property=Linger', '--value']);
  const lingerText = lingering.status === 0 && typeof lingering.stdout === 'string' ? lingering.stdout.trim() : '';
  const linger = lingerText === 'yes' ? true : lingerText === 'no' ? false : null;
  const gh = command('gh', ['--version'], false).status === 0;
  const ghAuth = gh ? command('gh', ['auth', 'status'], false) : { status: null };
  const ghSignedIn = ghAuth.status === 0 ? true : typeof ghAuth.status === 'number' ? false : null;
  const name = command('git', ['config', '--get', 'user.name'], false);
  const email = command('git', ['config', '--get', 'user.email'], false);
  const [softNofile, hardNofile] = nofile();
  reply({
    platform: os.platform(), kernel: os.release(), nodeVersion: process.versions.node, nodeAbi: process.versions.modules,
    gitVersion, roaming: roamingStatus(input.globalRoot), systemdUser, linger, core: coreStatus(), pi: piFile ? input.pi : null, piVersion,
    softNofile, hardNofile,
    inotifyInstances: numberFile('/proc/sys/fs/inotify/max_user_instances'),
    inotifyWatches: numberFile('/proc/sys/fs/inotify/max_user_watches'),
    diskFreeBytes: diskFree(input.cli),
    spider: { installed, version: spiderVersion, nativeModuleReady },
    cli: { gh, gitIdentity: name.status === 0 && email.status === 0,
      configured: input.checks.map(check => ({ executable: executableStatus(check.executable), auth: check.authFile === null ? null : fileStatus(check.authFile, true) })) },
    auth: { pi: fixedFileStatus(path.join(input.agentDir ?? path.join(home, '.pi/agent'), 'auth.json')), gh: fixedFileStatus(path.join(home, '.config/gh/hosts.yml')), ghSignedIn },
  });
} catch (error) { fail(error && ['peer-core-unit-required', 'peer-core-unit-ambiguous'].includes(error.message) ? error.message : 'bootstrap-probe-failed'); }
`;

// The reply contains only the directory classification, never environment values.
export const BOOTSTRAP_AGENT_DIRECTORY_SCRIPT: string = String.raw`
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { spawnSync } = require('node:child_process');
const reply = value => process.stdout.write(JSON.stringify({ version: 1, kind: 'agent-directory', value }) + '\n');
try {
  const request = fs.readFileSync(0, 'utf8');
  if (request.length > 16384) throw new Error('request');
  const input = JSON.parse(request);
  if (!input || typeof input !== 'object' || Array.isArray(input) || !['home', 'home,agentDir'].includes(Object.keys(input).join(',')) ||
      typeof input.home !== 'string' || input.home.length > 4096 || !path.isAbsolute(input.home) ||
      path.resolve(input.home) !== input.home || /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(input.home)) throw new Error('request');
  const home = fs.realpathSync(os.homedir()), expected = input.agentDir ?? path.join(home, '.pi/agent');
  if (input.agentDir !== undefined) {
    if (input.home !== home || typeof expected !== 'string' || expected.length > 4096 || !path.isAbsolute(expected) || path.normalize(expected) !== expected || !expected.startsWith(home + '/') || /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(expected)) throw new Error('request');
  }
  function isDefault(value, cwd) {
    if (!value) return expected === path.join(home, '.pi/agent');
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) return false;
    try {
      let expanded = value;
      if (value === '~') expanded = home;
      else if (value.startsWith('~/')) expanded = path.join(home, value.slice(2));
      else if (value.startsWith('file://')) expanded = fileURLToPath(value);
      return path.resolve(cwd, expanded) === expected;
    } catch { return false; }
  }
  function configuredDirectoryStatus() {
    if (input.agentDir === undefined) return { safe: true };
    try {
      let cursor = home;
      for (const part of path.relative(home, expected).split(path.sep)) {
        cursor = path.join(cursor, part);
        const stat = fs.lstatSync(cursor);
        if (cursor === expected && (stat.isSymbolicLink() || stat.uid !== process.getuid() || !stat.isDirectory())) {
          return { safe: false, failure: { path: cursor, mode: stat.mode & 0o7777, uid: stat.uid,
            problem: stat.isSymbolicLink() ? 'symlink' : stat.uid !== process.getuid() ? 'owner' : 'type' } };
        }
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()) return { safe: false };
        if (cursor !== expected && (stat.mode & 0o022) !== 0) return { safe: false, path: cursor };
      }
      return { safe: fs.realpathSync(expected) === expected };
    } catch { return { safe: false }; }
  }
  const execOverride = process.env.PI_CODING_AGENT_DIR;
  const execMatches = (input.agentDir !== undefined && !execOverride) || isDefault(execOverride, process.cwd());
  if (input.home !== home || !execMatches) reply('custom');
  else {
    const status = configuredDirectoryStatus();
    if (status.failure) process.stdout.write(JSON.stringify({ version: 1, kind: 'agent-directory', error: 'unsafe-destination', details: status.failure }) + '\n');
    else if (status.path) process.stdout.write(JSON.stringify({ version: 1, kind: 'agent-directory', error: 'destination-permissions-unsafe', path: status.path }) + '\n');
    else if (!status.safe) reply('custom');
    else {
      const manager = spawnSync('systemctl', ['--user', 'show-environment'],
        { encoding: 'utf8', timeout: 1500, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'ignore'] });
      if (manager.status !== 0 || typeof manager.stdout !== 'string') reply('unknown');
      else {
        const entries = manager.stdout.split('\n').filter(line => line.startsWith('PI_CODING_AGENT_DIR='));
        if (entries.length > 1) reply('unknown');
        else {
          let value = entries.length ? entries[0].slice('PI_CODING_AGENT_DIR='.length) : '';
          if (/^'[^']*'$/.test(value)) value = value.slice(1, -1);
          else if (/^"(?:[^"\\$\x60]|\\["\\$\x60])*"$/.test(value)) value = value.slice(1, -1).replace(/\\(["\\$\x60])/g, '$1');
          // Configured launches set their own directory without a manager override.
          reply((input.agentDir !== undefined && !value) || isDefault(value, home) ? 'default' : 'custom');
        }
      }
    }
  }
} catch { process.stdout.write(JSON.stringify({ version: 1, kind: 'agent-directory', error: 'agent-directory-probe-failed' }) + '\n'); }
`;

// Execute the same identity publication code used by local admission. The appended
// program accepts only the enrollment request on stdin, never executable input.
export const BOOTSTRAP_IDENTITY_SCRIPT: string = machineIdentitySource + String.raw`
import { opendirSync as bootstrapOpenDir, readSync } from 'node:fs';
import { homedir as bootstrapHome } from 'node:os';
import { isAbsolute as bootstrapAbsolute, relative as bootstrapRelative, resolve as bootstrapResolve, sep as bootstrapSep } from 'node:path';
import { spawnSync as bootstrapSpawn } from 'node:child_process';

const bootstrapReply = value => process.stdout.write(JSON.stringify({ version: 1, kind: 'identity', ...value }) + '\n');
try {
  const request = Buffer.alloc(16385); let count = 0;
  while (count < request.length) { const size = readSync(0, request, count, request.length - count, null); if (!size) break; count += size; }
  if (count > 16384) throw new Error('invalid-request');
  const input = JSON.parse(request.subarray(0, count).toString('utf8'));
  const valid = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value);
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).sort().join(',') !== (input.fresh === true
        ? 'core,coreId,fresh,globalRoot,machineId,operationId' : 'core,coreId,globalRoot,machineId,operationId') ||
      typeof input.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.operationId) ||
      !valid(input.core) || !bootstrapAbsolute(input.core) || !valid(input.coreId) || !valid(input.globalRoot) ||
      !bootstrapAbsolute(input.globalRoot) || bootstrapResolve(input.globalRoot) !== input.globalRoot ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.machineId)) throw new Error('invalid-request');
  const result = bootstrapSpawn(input.core, ['server', 'status', '--json'],
    { encoding: 'utf8', timeout: 1500, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.status !== 0 || typeof result.stdout !== 'string') throw new Error('core-unavailable');
  let core;
  try { core = JSON.parse(result.stdout).core.id; } catch { throw new Error('core-unavailable'); }
  if (core !== input.coreId) throw new Error('core-changed');
  const home = realpathSync(bootstrapHome()), root = input.globalRoot, uid = process.getuid();
  if (root !== home && !root.startsWith(home + bootstrapSep)) throw new Error('unsafe-identity');
  let cursor = home, missing = false;
  for (const part of bootstrapRelative(home, root).split(bootstrapSep).filter(Boolean)) {
    cursor = join(cursor, part);
    if (missing) continue;
    try {
      const stat = lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o022) !== 0 ||
          cursor === root && (stat.mode & 0o7777) !== 0o700) throw new Error('unsafe-identity');
    } catch (error) { if (error && error.code === 'ENOENT') missing = true; else throw error; }
  }
  if (input.fresh === true && root === home) throw new Error('unsafe-identity');
  if (!missing) {
    const directory = join(root, 'roam'), file = join(directory, 'machine.json');
    let hasIdentity = false;
    try {
      const dir = lstatSync(directory);
      if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700) throw new Error('unsafe-identity');
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid || stat.nlink !== 1 ||
            (stat.mode & 0o7777) !== 0o600 || stat.size > 4096) throw new Error('unsafe-identity');
        hasIdentity = true;
      } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
    } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
    if (input.fresh === true && !hasIdentity) {
      const rootDir = bootstrapOpenDir(root);
      let first;
      try {
        first = rootDir.readSync();
        if (first && (first.name !== 'roam' || rootDir.readSync())) throw new Error('unsafe-identity');
      } finally { rootDir.closeSync(); }
      if (first) {
        const roam = bootstrapOpenDir(directory);
        try {
          let entry, entries = 0;
          while ((entry = roam.readSync())) {
            if (++entries > 32 || !/^\.machine-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(entry.name)) throw new Error('unsafe-identity');
            const stat = lstatSync(join(directory, entry.name));
            if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 4096) throw new Error('unsafe-identity');
          }
        } finally { roam.closeSync(); }
      }
    }
  }
  const machineId = claimMachineIdentity(root, input.machineId);
  bootstrapReply({ coreId: input.coreId, machineId });
} catch (error) {
  const named = error && error.code === 'machine-mismatch' ? 'machine-mismatch' : error && error.message;
  const allowed = ['invalid-request', 'core-unavailable', 'core-changed', 'unsafe-identity', 'machine-mismatch'];
  bootstrapReply({ error: allowed.includes(named) ? named : 'identity-bootstrap-failed' });
}
`;
