import { gzipSync } from "node:zlib";
// @ts-expect-error The release shim is an executable JavaScript build helper.
import { SQLITE_SHIM_GUARD_MARKER } from "../../../scripts/extension-shim.mjs";
import { selectedRemoteSource } from "./selected-remote-source";
import authSource from "./auth.ts?raw";
import receiptSource from "./release-receipt.ts?raw";
import releaseRequestSource from "./release-request.ts?raw";
import enrollmentSource from "./enrollment.ts?raw";
import coreParserSource from "../../herdr/src/client/parse.ts?raw";
import coreSocketConfigSource from "../../herdr/src/client/socket-config.ts?raw";
import configSource from "./config.ts?raw";
import machineIdSource from "./machine-id.ts?raw";
import intercomReadinessSource from "./intercom-readiness.ts?raw";
import lookSource from "./look-values.ts?raw";
import boxPiLauncherSource from "./box-pi-launcher.ts?raw";
import { lookRefusals } from "./look-values";
import { DEFAULT_INTERCOM_LIMITS, DEFAULT_LIMITS } from "./contracts";
import { MAX_PERMISSION_TIGHTENINGS } from "./provision-permissions";
import { MISSING_NODE_TYPE_STRIPPING_MESSAGE, TARGET_SETUP_LOAD_FAILED } from "./provision-contracts";

// The destination executes the same file and auth checks as the local installer.
// Strip types before transfer so the destination needs no compiler or package install.
const authConsent = authSource.indexOf("export function hasProvisionConsent");
const authParse = authSource.indexOf("function parseAuth", authConsent);
const authPreview = authSource.indexOf("export function previewPiAuthBytes", authParse);
const authInstall = authSource.indexOf("export function installPiAuth", authPreview);
if (authConsent < 0 || authParse <= authConsent || authPreview <= authParse || authInstall <= authPreview)
  throw new Error("Cannot assemble remote authentication installer");
// Consent, preview and transfer run on the hub; only validation and installation run remotely.
const authForRemote = (authSource.slice(0, authConsent) + authSource.slice(authParse, authPreview) + authSource.slice(authInstall))
  .replace('import { basename, dirname } from "node:path";', 'import { basename } from "node:path";')
  .replace('import type { Journal, Peer } from "./contracts";', "")
  .replace('import { installPiAuthBytes, readPrivateBytes } from "./selected-files";', "");
const configForRemote = configSource
  .replace('import { readFileSync } from "node:fs";', "")
  .replace('import { basename, isAbsolute, resolve } from "node:path";', "")
  .replace('import { DEFAULT_INTERCOM_LIMITS, DEFAULT_LIMITS } from "./contracts";', "")
  .replace('import { isMachineId } from "./machine-id";', "")
  .replace('import type { IntercomConfig, IntercomConnectorRecipe, IntercomLimits, IntercomRoute, Limits, Peer, RoamConfig } from "./contracts";', "")
  .replace(/^export /gm, "");
const machineIdForRemote = machineIdSource.replace(/^export /gm, "");
const enrollmentForRemote = enrollmentSource.replace('import { parseConfig as parseRoamConfig } from "./config";', "")
  .replace('import { beginShortWrite, endShortWrite, type ReleaseOwner } from "./release-receipt";', "");
const socketStart = coreParserSource.indexOf("export function selectedSocket(");
const socketEnd = coreParserSource.indexOf("export function parseCore(", socketStart);
if (socketStart < 0 || socketEnd <= socketStart) throw new Error("Cannot assemble core socket selection");
// Keep enrollment and the client on one socket-selection implementation, including TOML.
const enrollmentSocketForRemote = `const enrollmentSocket = (() => {\nconst join = enrollPath.join, win32 = enrollPath.win32, readFileSync = enrollFs.readFileSync, statSync = enrollFs.statSync;\nclass HerdrError extends Error { readonly code: string; constructor(code: string, message: string, _details?: unknown) { super(message); this.code = code; } }\n${coreSocketConfigSource.replace(/^export /gm, "")}\n${coreParserSource.slice(socketStart, socketEnd).replace(/^export /gm, "")}\nreturn selectedSocket;\n})();\n`;
// Remote verification needs the inspector, not the host's validator or diagnostic formatter.
const intercomHostStart = intercomReadinessSource.indexOf("export const INTERCOM_UNIQUENESS_DESCRIPTION");
const intercomHostEnd = intercomReadinessSource.indexOf("function irLegacyPath", intercomHostStart);
if (intercomHostStart < 0 || intercomHostEnd <= intercomHostStart) throw new Error("Cannot assemble intercom readiness inspector");
const intercomForRemote = intercomReadinessSource.slice(0, intercomHostStart) + intercomReadinessSource.slice(intercomHostEnd);
if (authForRemote === authSource || authForRemote.includes('from "./') || configForRemote.includes("import ") ||
    enrollmentForRemote === enrollmentSource || enrollmentForRemote.includes('from "./')) throw new Error("Cannot assemble provisioning program");
const enrollmentConfigForRemote = `const parseRoamConfig = (() => {\nconst DEFAULT_LIMITS = ${JSON.stringify(DEFAULT_LIMITS)};\nconst DEFAULT_INTERCOM_LIMITS = ${JSON.stringify(DEFAULT_INTERCOM_LIMITS)};\n${machineIdForRemote}\n${configForRemote}\nreturn parseConfig;\n})();\n`;

// Only protocol codes may leave the destination as the primary error.
const provisionReplyCodes = ["invalid-enrollment", "invalid-config", "core-pin-required", "core-pin-invalid", "core-pin-conflict", "core-pin-changed", "core-pin-in-use", "core-pin-busy", "unsafe-enrollment", "enrollment-identity-mismatch", "enrollment-conflict", "enrollment-publication-pending",
    "invalid-request", "invalid-staging-name", "unsafe-path", "unsafe-staging", "invalid-chunk", "invalid-chunks",
    "chunk-mismatch", "too-large", "command-failed", "unsafe-context", "machine-mismatch", "invalid-limits", "invalid-file",
    "invalid-release", "release-hash-mismatch", "incomplete-release", "pi-version-mismatch", "published-release-mismatch", "release-install-busy",
    "unsafe-release", "invalid-switchover-journal", "missing-switchover-backup", "sqlite-shim-guard-required", "sqlite-shim-pin-required", TARGET_SETUP_LOAD_FAILED, "unknown-provision-action", "provision-failed",
    "selection-not-allowed", "unsafe-destination", "invalid-destination-settings", "settings-preview-changed", "invalid-settings-preview",
    "credential-file-requires-consent", "provider-consent-required", "invalid-providers", "invalid-auth", "unsafe-auth", "provider-unavailable",
    "unsupported-credential-command", "invalid-release-request", "invalid-release-receipt", "release-arguments-changed",
    "release-evidence-unavailable", "release-evidence-unfiltered", "release-in-progress", "process-identity-unavailable", "operation-arguments-changed", "short-write-pending", "core-unavailable", "core-changed",
    "destination-permissions-unsafe", "invalid-provision-reply", "intercom-unit-unavailable", "intercom-unit-mismatch",
    "connector-not-pair-scoped", "revocation-pending", "intercom-unit-repair-unavailable", "look-settings-lock-held", ...Object.keys(lookRefusals)];
const supportedProvisionReplyCodes = new Set(provisionReplyCodes);
export const isProvisionReplyCode = (code: string): boolean => supportedProvisionReplyCodes.has(code);

const provisionErrnoPattern = "E[A-Z0-9]{2,31}";
const provisionErrno = new RegExp(`^${provisionErrnoPattern}$`);
const provisionErrorNames = ["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError"] as const;
type ProvisionCause = { errno: string } | { name: typeof provisionErrorNames[number] };
export function isProvisionCause(value: unknown): value is ProvisionCause {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const { errno, name } = value as Record<string, unknown>;
  if (keys[0] === "errno") return typeof errno === "string" && provisionErrno.test(errno);
  return keys[0] === "name" && provisionErrorNames.some(allowed => name === allowed);
}

const provisionActions = ["roaming-enabled", "enrollment", "prepare", "secret-chunk", "cleanup", "install-files", "install-look", "auth-install", "release-prepare",
  "release-observe", "switchover", "verify", "clear-secrets", "permission-summary", "agent-private-modes"] as const;
const supportedProvisionActions = new Set<string>(provisionActions);
export const isProvisionAction = (action: unknown): action is typeof provisionActions[number] =>
  typeof action === "string" && supportedProvisionActions.has(action);
const provisionFailureDiagnostic = new RegExp(
  `^provision-failed \\((?:${provisionActions.join("|")})(?:: (?:${provisionErrnoPattern}|${provisionErrorNames.join("|")}))?\\)$`,
);
const targetSetupLoadMessage = "Could not load the target release's setup code";
const targetSetupLoadDiagnostic = new RegExp(`^${targetSetupLoadMessage} \\((?:${provisionErrnoPattern}|${provisionErrorNames.join("|")})\\)\\.$`);
export function formatTargetSetupLoadFailure(cause: ProvisionCause | undefined): string {
  const errorClass = cause ? ("errno" in cause ? cause.errno : cause.name) : "Error";
  return `${targetSetupLoadMessage} (${errorClass}).`;
}
export const isProvisionFailureDiagnostic = (reason: string): boolean =>
  provisionFailureDiagnostic.test(reason) || targetSetupLoadDiagnostic.test(reason);

const sqliteGuardMarkerPrefix = SQLITE_SHIM_GUARD_MARKER.replace(/[0-9]+$/, "");

const provisionSource: string = selectedRemoteSource + "\n" + authForRemote + "\n" + receiptSource + "\n" + releaseRequestSource + "\n" + enrollmentConfigForRemote + enrollmentForRemote + "\n" + enrollmentSocketForRemote + intercomForRemote + "\n" + lookSource + "\n" +
  boxPiLauncherSource.replace('import { atomicWrite } from "./selected-files";', "") + String.raw`
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

type Request = Record<string, any>;
const requestFile = process.argv[1] ?? null;
const request: Request = JSON.parse(requestFile === null ? readFileSync(0, "utf8") : readFile(requestFile, 2 * 1024 * 1024).bytes.toString("utf8"));
function bad(code: string): never { throw Object.assign(new Error("Provision request refused"), { code }); }
function releaseInProgress(operationId: string): never {
  throw Object.assign(new Error("Provision request refused"), { code: "release-in-progress", operationId });
}
function scanEnrollmentPi(agentDir: string, npmPrefix: string, roamingEnabled: boolean): PiUsage {
  const usage = { running: 0, skipped: 0, roamingEnabled };
  let entries: string[];
  try { entries = readdirSync("/proc"); }
  catch (error) {
    // The box runs Linux. Non-Linux installer fixtures have no procfs.
    if (process.platform !== "linux" && (error as NodeJS.ErrnoException).code === "ENOENT") return usage;
    throw error;
  }
  // Pi rewrites its argv, but enrolled launches export their exact agent directory.
  const marker = Buffer.from("PI_CODING_AGENT_DIR=" + agentDir + "\0");
  const entry = Buffer.concat([Buffer.from("\0"), marker]);
  const releases = join(npmPrefix, "spider-releases") + "/";
  const brokerEntry = /^[a-f0-9]{64}\/node_modules\/@guru-irl\/spider\/dist\/intercom\/broker\.mjs$/;
  for (const pid of entries) {
    if (!/^[1-9][0-9]*$/.test(pid) || Number(pid) === process.pid) continue;
    let env: Buffer;
    try { env = readFileSync(join("/proc", pid, "environ")); }
    catch { usage.skipped++; continue; }
    try {
      if (!env.length) usage.skipped++;
      else if (env.subarray(0, marker.length).equals(marker) || env.includes(entry)) {
        // The detached broker inherits the same environment and may outlive roaming.
        // Exclude only the enrollment's direct broker script, not a process name.
        try {
          const [, script, end, ...rest] = readFileSync(join("/proc", pid, "cmdline")).toString("utf8").split("\0");
          if (end === "" && rest.length === 0 && script?.startsWith(releases) && brokerEntry.test(script.slice(releases.length))) continue;
        } catch { /* The environment already identifies this process with the enrollment. */ }
        usage.running++;
      }
    } finally { env.fill(0); }
  }
  return usage;
}
function text(name: string): string {
  const value = request[name];
  if (typeof value !== "string" || !value || value.includes("\0")) bad("invalid-request");
  return value;
}
function inside(base: string, value: string): boolean {
  return isAbsolute(value) && resolve(value) === value && value.startsWith(base + sep);
}
function name(value: unknown): string {
  if (typeof value !== "string" || !/^(?:public|secret|release)-[A-Za-z0-9.-]{1,80}$/.test(value)) bad("invalid-staging-name");
  return value;
}
function ensurePrivate(base: string, target: string, privateMode = true, reportPermissions = false, protectionRoot?: string): void {
  if (!inside(base, target)) bad("unsafe-path");
  let current = base;
  for (const part of target.slice(base.length + 1).split(sep)) {
    current = join(current, part);
    if (!exists(current)) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    if (protectionRoot) {
      inspectInstallDirectory(base, current, protectionRoot);
      if (privateMode && current === target) directory(current, true);
    } else if (reportPermissions) destinationDirectory(current, privateMode && current === target);
    else directory(current, privateMode && current === target);
  }
  if (realpathSync(target) !== target) bad("unsafe-path");
}
function parseLookWrite(value: unknown): LookWrite {
  if (!isLookObject(value)) bad("invalid-request");
  if (value.kind === "ui" && isLookObject(value.values)) return { kind: value.kind, values: filterLookUi(value.values) };
  if (value.kind !== "theme-setting" && value.kind !== "theme-file") bad("invalid-request");
  const { kind, name, file } = value;
  if (kind === "theme-setting") {
    if (!validLookThemeSetting(name)) bad("invalid-look-name");
    return { kind, name };
  }
  if (!validLookThemeName(name)) bad("invalid-look-name");
  if (!validLookThemeFile(name, file)) bad("invalid-look-theme-file");
  return { kind, name, file };
}
function tightenLookDirectory(path: string): void {
  const link = lstatSync(path);
  directory(path, false);
  if ((link.mode & 0o7777) === 0o700) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!own(stat) || stat.ino !== link.ino || stat.dev !== link.dev || stat.mode !== link.mode) bad("unsafe-look-target");
    fchmodSync(fd, 0o700);
    tightened = Math.min(${MAX_PERMISSION_TIGHTENINGS}, tightened + 1);
  } finally { closeSync(fd); }
}
function installLook(home: string, agentDir: string, globalRoot: string, maximum: number, write: LookWrite): true {
  if (write.kind === "ui" && !Object.keys(write.values).length) return true;
  const root = write.kind === "ui" ? globalRoot : agentDir;
  const target = write.kind === "ui" ? join(root, "config.json") : write.kind === "theme-setting" ? join(root, "settings.json") : join(root, "themes", write.name + ".json");
  const parent = dirname(target);
  if (!inside(root, target)) bad("unsafe-look-target");
  try {
    // Provisioning already previews the agent tree's private modes. Recheck
    // this write's parent and target, including global config outside that tree.
    ensurePrivate(home, parent, false);
  } catch { bad("unsafe-look-target"); }
  const settingsLock = write.kind === "theme-setting" ? acquireSettingsLock(target, "unsafe-look-target") : undefined;
  let current: Stats | undefined, previous: ReturnType<typeof readFile> | undefined;
  let next: Buffer | undefined;
  try {
    try {
      current = lstatSync(target, { throwIfNoEntry: false });
      if (current) {
        fileStat(current, false);
        if (realpathSync(target) !== target) bad("unsafe-look-target");
        previous = readFile(target, maximum, false, false);
      }
    } catch { bad("unsafe-look-target"); }
    if (write.kind === "theme-file") {
      next = Buffer.from(write.file);
      if (previous?.bytes.equals(next)) {
        if ((current!.mode & 0o7777) === 0o600) { next.fill(0); next = undefined; }
      } else if (previous) {
        const backup = target + ".spider-roam.bak";
        try {
          if (exists(backup)) readFile(backup, maximum).bytes.fill(0);
          else atomicWrite(backup, previous.bytes, 0o600, true);
        } catch { bad("unsafe-look-target"); }
      }
    } else {
      let json: Record<string, unknown>;
      try { json = previous ? parseDestinationObject(previous.bytes) : {}; }
      catch { bad("invalid-look-target-json"); }
      const patch = write.kind === "ui" ? write.values : { theme: write.name };
      if (!current || (current.mode & 0o7777) !== 0o600 || Object.entries(patch).some(([key, value]) => !sameSettingValue(json[key], value))) {
        next = Buffer.from(JSON.stringify({ ...json, ...patch }, null, 2) + "\n");
      }
    }
    try {
      tightenLookDirectory(root);
      if (parent !== root) tightenLookDirectory(parent);
    } catch { bad("unsafe-look-target"); }
    if (next) atomicWrite(target, next, 0o600, false, ".spider-roam-", () => {
      const latest = lstatSync(target, { throwIfNoEntry: false });
      if (latest?.ino !== current?.ino || latest?.dev !== current?.dev || latest?.ctimeMs !== current?.ctimeMs || latest?.isSymbolicLink() ||
          realpathSync(parent) !== parent) bad("unsafe-look-target");
    });
    return true;
  } finally {
    previous?.bytes.fill(0);
    next?.fill(0);
    releaseSettingsLock(settingsLock);
  }
}
// A private creation receipt binds installer ownership to this exact inode.
function installerReceipt(roam: string, root: string): string {
  return "installer-tree-" + createHash("sha256").update(root).digest("hex") + ".json";
}
function installerOwned(roam: string, root: string): boolean {
  const bytes = readPrivateBytes(roam, installerReceipt(roam, root), 8192);
  if (!bytes) return false;
  try {
    const value = JSON.parse(bytes.toString("utf8")), stat = lstatSync(root);
    return value.version === 1 && value.root === root && value.dev === stat.dev && value.ino === stat.ino && value.uid === stat.uid && own(stat);
  } finally { bytes.fill(0); }
}
let tightened = 0;
function permissionTighteningCount(stage: string): number {
  const prior = readPrivateBytes(stage, "permission-tightening.json", 1024);
  if (!prior) return 0;
  try {
    let value: unknown;
    try { value = JSON.parse(prior.toString("utf8")); } catch { bad("unsafe-staging"); }
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
        !("version" in value) || value.version !== 1 || !("changed" in value) ||
        typeof value.changed !== "number" || !Number.isSafeInteger(value.changed) || value.changed < 0 || value.changed > ${MAX_PERMISSION_TIGHTENINGS}) bad("unsafe-staging");
    return value.changed;
  } finally { prior.fill(0); }
}
const releaseChunkName = /^release-[a-f0-9]{32}-[0-9]{1,5}$/;
const releaseTemporaryName = /^\.release-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;
function installWalk(root: string, tighten: boolean, protectedParent = false, liveReleaseStage?: string, excludedRoot?: string): void {
  const pending = [{ path: root, protected: protectedParent }];
  while (pending.length) {
    const next = pending.pop()!, path = next.path;
    if (path === excludedRoot) continue;
    // The worker can link, replace, or remove these entries while the observer walks.
    // Their consumers validate them separately; keep checking the rest of the tree.
    if (dirname(path) === liveReleaseStage) {
      const entry = basename(path);
      if (entry === "release.lock" || entry === "release-receipt.json" || entry === "release-release.tgz" ||
          releaseChunkName.test(entry) || releaseTemporaryName.test(entry)) continue;
    }
    const link = lstatSync(path);
    if (!own(link)) agentModeFailure(path, link, "owner");
    if (link.isSymbolicLink()) {
      let target: string; try { target = realpathSync(path); } catch { agentModeFailure(path, link, "symlink"); }
      if (!inside(root, target!)) agentModeFailure(path, link, "symlink");
      continue; // Internal npm bin links are allowed, but never followed or chmodded.
    }
    if (!link.isDirectory() && !link.isFile()) agentModeFailure(path, link, "type");
    if (link.isFile() && link.nlink !== 1) agentModeFailure(path, link, "hard-link");
    if ((link.mode & 0o7000) !== 0) agentModeFailure(path, link, "owner-mode");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (link.isDirectory() ? constants.O_DIRECTORY : 0));
    try {
      const stat = fstatSync(fd);
      if (stat.dev !== link.dev || stat.ino !== link.ino || stat.mode !== link.mode || stat.nlink !== link.nlink || !own(stat)) agentModeFailure(path, stat, "changed");
      if ((stat.mode & 0o022) !== 0 && (tighten || !next.protected)) {
        if (!tighten) agentModeFailure(path, stat, "writable-parent");
        fchmodSync(fd, stat.mode & 0o7777 & ~0o022);
        tightened = Math.min(${MAX_PERMISSION_TIGHTENINGS}, tightened + 1);
      }
      if (stat.isDirectory()) for (const entry of readdirSync(path).sort().reverse()) pending.push({
        path: join(path, entry), protected: next.protected || (stat.mode & 0o7777) === 0o700,
      });
    } finally { closeSync(fd); }
  }
}
function installerDirectory(home: string, roam: string, root: string, privateMode = false, protectionRoot?: string, liveReleaseStage?: string): void {
  if (dirname(root) !== home) existingInstallDirectory(home, dirname(root), protectionRoot);
  if (exists(root)) {
    if (installerOwned(roam, root)) installWalk(root, true, false, liveReleaseStage, root === request.npmPrefix ? join(root, "spider-releases") : undefined);
    try { ensurePrivate(home, root, privateMode, true, protectionRoot); }
    catch (error) { if (error instanceof SelectedFilesError) throw error; bad(privateMode ? "unsafe-staging" : "unsafe-path"); }
    return;
  }
  if (dirname(root) !== home) ensurePrivate(home, dirname(root), false, true, protectionRoot);
  try { mkdirSync(root, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; destinationDirectory(root, privateMode); return; }
  const stat = lstatSync(root);
  atomicWrite(join(roam, installerReceipt(roam, root)), Buffer.from(JSON.stringify({ version: 1, root, dev: stat.dev, ino: stat.ino, uid: stat.uid })), 0o600, false);
}
function inspectInstallDirectory(home: string, target: string, protectionRoot?: string): { exists: boolean; protected: boolean } {
  if (!(target === home || inside(home, target))) bad("unsafe-path");
  let current = home, protectedPath = false;
  const components = target === home ? [] : target.slice(home.length + 1).split(sep);
  for (const part of ["", ...components]) {
    if (part) current = join(current, part);
    if (!exists(current)) return { exists: false, protected: protectedPath };
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) agentModeFailure(current, stat, "symlink");
    if (!own(stat)) agentModeFailure(current, stat, "owner");
    if (!stat.isDirectory()) agentModeFailure(current, stat, "type");
    if ((stat.mode & 0o7000) !== 0) agentModeFailure(current, stat, "owner-mode");
    // A later private folder cannot protect an earlier replaceable ancestor.
    if ((stat.mode & 0o022) !== 0 && !protectedPath) agentModeFailure(current, stat, "writable-parent");
    if (protectionRoot && (current === protectionRoot || inside(protectionRoot, current)) && (stat.mode & 0o7777) === 0o700) protectedPath = true;
  }
  return { exists: true, protected: protectedPath };
}
function existingInstallDirectory(home: string, target: string, protectionRoot?: string): boolean {
  return inspectInstallDirectory(home, target, protectionRoot).exists;
}
function checkInstallPermissions(home: string, prefix: string, sha: string, roam: string): void {
  const pi = join(prefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  const release = join(prefix, "spider-releases", sha);
  if (dirname(prefix) !== home) existingInstallDirectory(home, dirname(prefix));
  if (exists(prefix) && installerOwned(roam, prefix)) installWalk(prefix, true, false, undefined, join(prefix, "spider-releases"));
  existingInstallDirectory(home, prefix, prefix);
  const bin = join(prefix, "bin"), binSafety = inspectInstallDirectory(home, bin, prefix);
  if (binSafety.exists) {
    const executable = join(bin, "pi");
    if (exists(executable)) {
      const stat = lstatSync(executable);
      if (!own(stat)) agentModeFailure(executable, stat, "owner");
      if (stat.isSymbolicLink()) {
        let target: string; try { target = realpathSync(executable); } catch { agentModeFailure(executable, stat, "symlink"); }
        if (!inside(pi, target!)) agentModeFailure(executable, stat, "symlink");
      } else {
        if (!stat.isFile()) agentModeFailure(executable, stat, "type");
        if (stat.nlink !== 1) agentModeFailure(executable, stat, "hard-link");
        if ((stat.mode & 0o7000) !== 0) agentModeFailure(executable, stat, "owner-mode");
        if ((stat.mode & 0o022) !== 0 && !binSafety.protected) agentModeFailure(executable, stat, "writable-parent");
      }
    }
  }
  for (const root of [pi, release]) {
    // Check shared ancestors individually, then report a package tree as one unit.
    const parent = inspectInstallDirectory(home, dirname(root), prefix);
    if (!parent.exists || !exists(root)) continue;
    const stat = lstatSync(root);
    if (stat.isSymbolicLink()) agentModeFailure(root, stat, "symlink");
    if (!own(stat)) agentModeFailure(root, stat, "owner");
    if (!stat.isDirectory()) agentModeFailure(root, stat, "type");
    installWalk(root, false, parent.protected);
  }
}
function setPrivate(file: string): void {
  const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !own(info) || info.nlink !== 1) bad("unsafe-staging");
    fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
}
function digest(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
// Only a marker written after verified installation makes a release reusable.
// A pre-existing tree without our installation marker may have been published by
// an older installer, so it is never repaired or installed over.
const installingMarker = ".spider-installing.json", publishedMarker = ".spider-published.json";
const installTemporary = /^\.spider-roam-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;
function markerBytes(directory: string, name: string): Buffer | null {
  const file = join(directory, name);
  if (!exists(file)) return null;
  return readFile(file, 8192, true, false).bytes;
}
function releaseBundle(release: string, maximum: number): { marker: string; bundleSha256: string } {
  const bundle = readFile(join(release, "dist", "extension.js"), maximum, false, false).bytes;
  const ready = readFile(join(release, "dist", "extension.js.ready"), 4096, false, false).bytes;
  const firstLineEnd = bundle.subarray(0, 4096).indexOf(10);
  if (firstLineEnd < 0) bad("published-release-mismatch");
  const header = bundle.subarray(0, firstLineEnd).toString("utf8");
  const marker = header.startsWith("// ") ? header.slice(3) : header;
  const match = /^SPIDER_BUILD_ID=(?:unknown|[a-f0-9]{7,40})(?:-dirty)?@(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(marker);
  if (!match || new Date(match[1]).toISOString() !== match[1] || ready.toString("utf8").replace(/\n$/, "") !== marker) bad("published-release-mismatch");
  return { marker, bundleSha256: digest(bundle) };
}
function verifyPublishedRelease(installPrefix: string, sha: string, maximum: number): void {
  try {
    const bytes = markerBytes(installPrefix, publishedMarker);
    if (!bytes) bad("published-release-mismatch");
    const value = JSON.parse(bytes.toString("utf8"));
    const release = join(installPrefix, "node_modules", "@guru-irl", "spider");
    const current = releaseBundle(release, maximum);
    if (Object.keys(value).sort().join() !== "bundleSha256,marker,sha256,version" || value.version !== 1 ||
        value.sha256 !== sha || value.bundleSha256 !== current.bundleSha256 || value.marker !== current.marker) bad("published-release-mismatch");
    for (const entry of RELEASE_ENTRIES) {
      const info = lstatSync(join(release, entry));
      if (!info.isFile() || info.isSymbolicLink() || !own(info)) bad("published-release-mismatch");
    }
  } catch { bad("published-release-mismatch"); }
}
function verifyInstallState(lockDir: string, sha: string): "creating" | "ready" {
  try {
    const bytes = markerBytes(lockDir, "install-state.json");
    if (!bytes) bad("published-release-mismatch");
    const value = JSON.parse(bytes.toString("utf8"));
    if (value.version !== 1 || value.sha256 !== sha) bad("published-release-mismatch");
    if (Object.keys(value).sort().join() === "sha256,version") return "ready";
    if (Object.keys(value).sort().join() === "phase,sha256,version" && value.phase === "creating") return "creating";
    return bad("published-release-mismatch");
  } catch { return bad("published-release-mismatch"); }
}
function checkReleasePublication(release: string, maximum: number): void {
  const installPrefix = resolve(release, "..", "..", "..");
  const sha = basename(installPrefix), lockDir = join(dirname(installPrefix), ".locks", sha);
  if (!exists(join(lockDir, "install-state.json")) && !exists(join(installPrefix, installingMarker)) && !exists(join(installPrefix, publishedMarker))) return; // Legacy release.
  if (!/^[a-f0-9]{64}$/.test(sha) || release !== join(installPrefix, "node_modules", "@guru-irl", "spider")) bad("published-release-mismatch");
  if (verifyInstallState(lockDir, sha) !== "ready") bad("published-release-mismatch");
  verifyPublishedRelease(installPrefix, sha, maximum);
}
function verifyInstallingRelease(installPrefix: string, sha: string, phase: "running" | "retryable" = "retryable"): void {
  try {
    const bytes = markerBytes(installPrefix, installingMarker);
    if (!bytes) bad("published-release-mismatch");
    const value = JSON.parse(bytes.toString("utf8"));
    if (Object.keys(value).sort().join() !== "phase,sha256,version" || value.version !== 1 || value.sha256 !== sha || value.phase !== phase) bad("published-release-mismatch");
  } catch { bad("published-release-mismatch"); }
}
function setInstallPhase(installPrefix: string, sha: string, phase: "running" | "retryable"): void {
  atomicWrite(join(installPrefix, installingMarker), Buffer.from(JSON.stringify({ version: 1, sha256: sha, phase })), 0o600, false);
}
function decode(value: unknown, maximum: number): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(maximum / 3) * 4 + 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) bad("invalid-chunk");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > maximum || bytes.toString("base64") !== value) bad("invalid-chunk");
  return bytes;
}
function assemble(stage: string, chunks: unknown, maximum: number): Buffer {
  if (!Array.isArray(chunks) || !chunks.length || chunks.length > 10_000) bad("invalid-chunks");
  const pieces: Buffer[] = []; let size = 0;
  for (const item of chunks) {
    if (!item || typeof item !== "object") bad("invalid-chunks");
    const file = name(item.name), path = join(stage, file);
    if (!Number.isSafeInteger(item.size) || item.size < 0 || !/^[0-9a-f]{64}$/.test(item.sha256)) bad("invalid-chunks");
    setPrivate(path);
    const bytes = readPrivateBytes(stage, file, maximum - size);
    if (!bytes || bytes.length !== item.size || digest(bytes) !== item.sha256) bad("chunk-mismatch");
    size += bytes.length;
    if (size > maximum) bad("too-large");
    pieces.push(bytes);
  }
  return Buffer.concat(pieces, size);
}
class NpmInstallFailure extends Error {
  readonly code = "npm-install-failed";
  readonly diagnostic: NpmDiagnostic;
  constructor(diagnostic: NpmDiagnostic) { super("npm install failed"); this.diagnostic = diagnostic; }
}
function npmStructuredFields() {
  const decoder = new StringDecoder("utf8");
  let partial = "", overflow = false, npmCode: NpmCode | null = null, packageName: string | null = null;
  const line = (text: string) => {
    const code = /^npm (?:ERR!|error) code\s+(\S+)\s*$/.exec(text);
    if (code) npmCode = releaseNpmCode(code[1]) ? code[1] : null;
    const match = /^npm (?:ERR!|error) path\s+(.+?)\s*$/.exec(text);
    if (!match) return;
    packageName = null;
    const path = match[1];
    if (!(path.startsWith("/") && !path.startsWith("//")) && !/^[A-Za-z]:[\\/]/.test(path)) return;
    const parts = path.split(/[\\/]/), index = parts.lastIndexOf("node_modules"), suffix = parts.slice(index + 1);
    if (index < 0 || !suffix[0] || suffix.some(part => part === "." || part === "..")) return;
    const candidate = suffix[0].startsWith("@") ? (suffix[1] ? suffix[0] + "/" + suffix[1] : "") : suffix[0];
    if (releaseNpmPackageName(candidate)) packageName = candidate;
  };
  const consume = (text: string) => {
    const parts = text.split("\n");
    for (let index = 0; index < parts.length; index++) {
      if (!overflow) {
        if (partial.length + parts[index].length > 8192) { partial = ""; overflow = true; }
        else partial += parts[index];
      }
      if (index < parts.length - 1) {
        if (!overflow) line(partial);
        partial = ""; overflow = false;
      }
    }
  };
  return {
    write(chunk: Buffer) { consume(decoder.write(chunk)); },
    finish() { consume(decoder.end()); if (!overflow && partial) line(partial); return { npmCode, packageName }; },
  };
}
async function npmCommand(step: NpmDiagnostic["step"], file: string, argv: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<void> {
  const capture = npmStructuredFields();
  const ionice = spawnSync("/bin/sh", ["-c", "command -v ionice >/dev/null 2>&1"], { env, stdio: "ignore", timeout: 5000 }).status === 0;
  let child: ReturnType<typeof spawn>;
  try { child = spawn("nice", ["-n", "19", ...(ionice ? ["ionice", "-c3"] : []), file, ...argv], { env, stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" }); }
  catch { throw new NpmInstallFailure({ step, exitCode: null, signal: null, npmCode: null, packageName: null }); }
  let streamError = false, timedOut = false;
  child.stderr?.on("data", (chunk: Buffer) => capture.write(chunk));
  child.stderr?.on("error", () => { streamError = true; });
  const stop = (signal: NodeJS.Signals) => {
    try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal); else child.kill(signal); }
    catch { try { child.kill(signal); } catch { /* The process has already exited. */ } }
  };
  const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; error?: NodeJS.ErrnoException }>(resolve => {
    let hardKill: NodeJS.Timeout | undefined, error: NodeJS.ErrnoException | undefined, interrupted = false;
    const signals = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
    const onExit = () => stop("SIGKILL");
    const handlers = signals.map(signal => {
      const handle = () => {
        if (interrupted) return;
        interrupted = true; clearTimeout(timer); if (hardKill) clearTimeout(hardKill);
        stop("SIGTERM");
        hardKill = setTimeout(() => {
          stop("SIGKILL");
          for (const [name, handler] of handlers) process.removeListener(name, handler);
          process.kill(process.pid, signal);
        }, 1000);
      };
      return [signal, handle] as const;
    });
    for (const [signal, handler] of handlers) process.on(signal, handler);
    process.once("exit", onExit);
    const timer = setTimeout(() => { timedOut = true; stop("SIGTERM"); hardKill = setTimeout(() => stop("SIGKILL"), 1000); }, timeout);
    child.once("error", (failure: NodeJS.ErrnoException) => { error = failure; });
    child.once("close", (status, signal) => {
      if (interrupted) return;
      clearTimeout(timer); if (hardKill) clearTimeout(hardKill);
      for (const [name, handler] of handlers) process.removeListener(name, handler);
      process.removeListener("exit", onExit);
      resolve({ status, signal, error });
    });
  });
  const fields = capture.finish();
  if (result.status === 127 || result.error && ["ENOENT", "ENOTDIR"].includes(result.error.code ?? "")) {
    try { realpathSync(file); } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) bad("npm-not-found");
    }
  }
  if (result.status !== 0 || result.signal || result.error || streamError || timedOut) {
    const exitCode = result.status !== null && Number.isSafeInteger(result.status) && result.status >= 0 && result.status <= 255 ? result.status : null;
    const exit = exitCode === null
      ? { exitCode: null, signal: result.signal && Object.hasOwn(releaseOsConstants.signals, result.signal) ? result.signal : null }
      : { exitCode, signal: null };
    throw new NpmInstallFailure({ step, ...exit, ...fields, ...(timedOut ? { timedOut: true as const } : {}) });
  }
}
function releaseRuntimeOwner(): ReleaseOwner {
  if (process.platform !== "linux") return { pid: process.pid, bootId: "nonlinux", start: String(Date.now()) };
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync("/proc/self/stat", "utf8"), start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (!/^[a-f0-9-]{36}$/.test(bootId) || !/^[0-9]+$/.test(start)) bad("process-identity-unavailable");
    return { pid: process.pid, bootId, start };
  } catch { return bad("process-identity-unavailable"); }
}
function releaseRuntimeProbe(owner: ReleaseOwner): "live" | "absent" | "unknown" {
  if (process.platform !== "linux") return "unknown";
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!/^[a-f0-9-]{36}$/.test(bootId)) return "unknown";
    if (bootId !== owner.bootId) return "absent";
    const stat = readFileSync("/proc/" + owner.pid + "/stat", "utf8"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!fields[0] || !/^[0-9]+$/.test(fields[19] ?? "")) return "unknown";
    return fields[0] === "Z" || fields[19] !== owner.start ? "absent" : "live";
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown"; }
}
function pruneReleaseChunks(stage: string): void {
  let removed = false;
  for (const entry of readdirSync(stage)) {
    if (!releaseChunkName.test(entry)) continue;
    const path = join(stage, entry);
    try {
      const stat = lstatSync(path);
      if (!own(stat) || !(stat.isFile() || stat.isSymbolicLink())) bad("unsafe-staging");
      unlinkSync(path); removed = true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (removed) syncDirectory(stage);
}
function releaseCore(core: string, coreId: string, env: Readonly<NodeJS.ProcessEnv> = process.env): unknown {
  const status = spawnSync(core, ["server", "status", "--json"], { env, encoding: "utf8", timeout: 5000, maxBuffer: 16_384, stdio: ["ignore", "pipe", "ignore"] });
  if (status.status !== 0) bad("core-unavailable");
  try {
    const reply = JSON.parse(status.stdout);
    if (reply.core.id !== coreId) bad("core-changed");
    return reply.pid;
  } catch (error) { if (error && typeof error === "object" && "code" in error && error.code === "core-changed") throw error; bad("core-unavailable"); }
}
function releaseTerminals(core: string, coreId: string, operationId: string, machineId: string): "none" | "live" | "finished" {
  releaseCore(core, coreId);
  const list = spawnSync(core, ["ls", "--all", "--json", "--label", "spider.operation=" + operationId, "--label", "spider.machine=" + machineId],
    { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  if (list.status !== 0) bad("release-evidence-unavailable");
  let rows: unknown;
  try { rows = JSON.parse(list.stdout).terminals; } catch { bad("release-evidence-unavailable"); }
  // Herdr 0.1.16 applies both filters but omits labels in terminal rows.
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== "object" || Array.isArray(row) ||
      ("labels" in row && (!row.labels || typeof row.labels !== "object" || Array.isArray(row.labels) ||
        row.labels["spider.operation"] !== operationId || row.labels["spider.machine"] !== machineId)) ||
      !["live", "finished"].includes(row.state))) {
    bad("release-evidence-unavailable");
  }
  if (rows.some(row => !("labels" in row))) {
    let probeOperation: string;
    do { probeOperation = releaseUuid(); } while (probeOperation === operationId);
    const probe = spawnSync(core, ["ls", "--all", "--json", "--label", "spider.operation=" + probeOperation, "--label", "spider.machine=" + machineId],
      { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    if (probe.status !== 0) bad("release-evidence-unavailable");
    let control: unknown;
    try { control = JSON.parse(probe.stdout).terminals; } catch { bad("release-evidence-unavailable"); }
    if (!Array.isArray(control)) bad("release-evidence-unavailable");
    if (control.length !== 0) bad("release-evidence-unfiltered");
  }
  releaseCore(core, coreId);
  return rows.some(row => row.state === "live") ? "live" : rows.length ? "finished" : "none";
}
function supervisorUnitIdle(name: string): boolean {
  const unit = spawnSync("systemctl", ["--user", "show", name, "--property=Id,LoadState,ActiveState,MainPID", "--all"],
    { encoding: "utf8", timeout: 5000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] });
  // Linux show exits 0 for not-found; a failed command is not evidence of absence.
  if (unit.error || unit.signal || unit.status !== 0 || unit.stderr !== "") return false;
  const lines = unit.stdout.split("\n");
  if (lines.length !== 5 || lines.pop() !== "") return false;
  const evidence = new Set(lines);
  return evidence.has("Id=" + name) && evidence.has("MainPID=0") && (
    evidence.has("LoadState=not-found") && evidence.has("ActiveState=inactive") ||
    evidence.has("LoadState=loaded") && (evidence.has("ActiveState=inactive") || evidence.has("ActiveState=failed")));
}
async function run(): Promise<unknown> {
  // One request per short-lived process. Every child inherits this mask; no restore is needed.
  process.umask(0o022);
  const action = text("action");
  if (action !== "release" && !${JSON.stringify(provisionActions)}.includes(action)) bad("unknown-provision-action");
  if (action === "roaming-enabled") {
    if (typeof request.enabled !== "boolean" || Object.hasOwn(request, "restoreAutostart")) bad("invalid-request");
    releaseCore(text("core"), text("coreId"));
    setBoxRoamingEnabled(text("globalRoot"), text("machineId"), text("hubMachineId"), request.enabled);
    return { enabled: request.enabled };
  }
  const home = text("home"), globalRoot = text("globalRoot"), agentDir = text("agentDir"), npmPrefix = text("npmPrefix");
  const operationId = text("operationId"), machineId = text("machineId");
  if (resolve(home) !== home || realpathSync(home) !== home || homedir() !== home ||
      !inside(home, globalRoot) || !inside(home, agentDir) || !inside(home, npmPrefix) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operationId)) bad("unsafe-context");
  directory(globalRoot, false);
  const roam = join(globalRoot, "roam"); directory(roam, true);
  const identity = readPrivateBytes(roam, "machine.json", 4096);
  if (!identity || (JSON.parse(identity.toString("utf8")) as { machineId?: unknown }).machineId !== machineId) bad("machine-mismatch");
  const provision = join(roam, "provision"), stage = join(provision, operationId);
  const look = action === "install-look" ? parseLookWrite(request.look) : undefined;
  const liveReleaseStage = action === "release-observe" ? stage : undefined;
  installerDirectory(home, roam, provision, true, undefined, liveReleaseStage);
  installerDirectory(home, roam, stage, true, undefined, liveReleaseStage);
  if (requestFile === null ? action === "release" : action !== "release" || requestFile !== join(stage, "release-request")) bad("invalid-request");
  const maximum = request.maximum, chunkBytes = request.chunkBytes;
  if (!Number.isSafeInteger(maximum) || maximum <= 0 || maximum > 256 * 1024 * 1024 ||
      !Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > 1024 * 1024) bad("invalid-limits");
  let unlock = () => {};
  if (action !== "release" && action !== "release-observe" && action !== "verify") {
    const intents = join(roam, "provision-intents"), intentDir = join(intents, operationId);
    ensurePrivate(home, intents); ensurePrivate(home, intentDir);
    let key: unknown = action;
    if (action === "prepare") key = [action, Array.isArray(request.names) ? String(request.names[0]).replace(/-\d+$/, "") : ""];
    else if (action === "secret-chunk") key = [action, request.name, request.offset];
    else if (action === "cleanup") key = [action, request.names];
    else if (action === "install-files") key = [action, request.file?.path];
    else if (look) key = look.kind === "theme-file" ? [action, look.kind, look.name] : [action, look.kind];
    const step = createHash("sha256").update(JSON.stringify(key)).digest("hex");
    const intent = "intent-" + step, file = join(intentDir, intent);
    const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const matches = () => {
      const bytes = readPrivateBytes(intentDir, intent, 1024);
      if (!bytes) return false;
      try {
        const prior = JSON.parse(bytes.toString("utf8"));
        if (!prior || Object.keys(prior).length !== 2 || prior.version !== 1) bad("operation-arguments-changed");
        if (prior.digest === hash) return true;
        // Old short-write intents hashed the whole request in wire order. Accept only the exact old payload, with the fixed unitDir field restored for comparison.
        if (Object.hasOwn(request, "unitDir")) bad("operation-arguments-changed");
        const legacy = Object.fromEntries(Object.entries(request).flatMap(([key, value]) => key === "npmPrefix"
          ? [[key, value], ["unitDir", join(home, ".config/systemd/user")]] : [[key, value]]));
        if (prior.digest !== createHash("sha256").update(JSON.stringify(legacy)).digest("hex")) bad("operation-arguments-changed");
        return true;
      } finally { bytes.fill(0); }
    };
    if (!matches()) {
      try { atomicWrite(file, Buffer.from(JSON.stringify({ version: 1, digest: hash })), 0o600, true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !matches()) throw error;
      }
    }
    const lockInput = { directory: intentDir, operationId, digest: hash, owner: releaseRuntimeOwner() };
    const claim = beginShortWrite(lockInput, releaseRuntimeProbe);
    if (claim.kind === "busy") bad("short-write-pending");
    unlock = () => endShortWrite(lockInput, claim.token);
  }
  try {
  if (action === "agent-private-modes") {
    if (dirname(agentDir) !== home) ensurePrivate(home, dirname(agentDir), false, true);
    if (!exists(agentDir)) mkdirSync(agentDir, { mode: 0o700 });
    const receipt = "agent-private-modes.json", bytes = readPrivateBytes(stage, receipt, 2 * 1024 * 1024);
    let repairs: AgentPrivateModeRepair[] = [];
    if (bytes) try {
      const prior = JSON.parse(bytes.toString("utf8"));
      if (!isAgentModeRepairs(prior, home, agentDir)) bad("unsafe-staging");
      repairs = [...prior];
    } finally { bytes.fill(0); }
    // Validate the whole tree first, so known foreign entries cannot cause partial repair.
    inspectAgentPrivateModes(agentDir);
    inspectAgentPrivateModes(agentDir, true, entry => {
      if (!repairs.some(prior => prior.path === entry.path)) repairs.push(entry);
      const saved = Buffer.from(JSON.stringify(repairs));
      try { if (saved.length > 2 * 1024 * 1024) bad("too-large"); atomicWrite(join(stage, receipt), saved, 0o600, false); }
      finally { saved.fill(0); }
    });
    return repairs;
  }
  if (action === "enrollment") {
    const pid = releaseCore(text("core"), text("coreId"));
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) bad("core-unavailable");
    // hc injects the owning socket into terminal context. Never save a conflicting override.
    const socket = process.env.HC_TERMINAL_SOCKET || enrollmentSocket(process.env);
    if (process.env.HC_SOCKET && process.env.HC_SOCKET !== socket) bad("core-pin-invalid");
    const corePin = parseSupervisorCorePin({ binary: text("core"), coreId: text("coreId"), socket,
      sessionNamespace: process.env.HC_SESSION || "default", stateHome: process.env.XDG_STATE_HOME || join(home, ".local/state"),
      configHome: process.env.XDG_CONFIG_HOME || join(home, ".config") });
    const env = supervisorCoreEnvironment(corePin, process.env);
    if (releaseCore(corePin.binary, corePin.coreId, env) !== pid) bad("core-changed");
    if (request.replaceCorePin !== undefined && typeof request.replaceCorePin !== "boolean") bad("invalid-request");
    if (request.replaceCorePin) {
      const { DatabaseSync } = await import("node:sqlite");
      const replacement = replaceSupervisorCorePin(globalRoot, corePin, operationId, () => {
        const configBytes = readPrivateBytes(roam, "config.json", maximum);
        if (!configBytes) bad("core-pin-required");
        const config = parseRoamConfig(JSON.parse(configBytes.toString("utf8")));
        if (config.role !== "box" || config.machineId !== machineId || config.hubMachineId !== text("hubMachineId")) bad("enrollment-conflict");
        if (config.enabled || !supervisorUnitIdle("spider-roam-supervisor.service") || !supervisorUnitIdle("spider-roam-supervisor-v0.service")) bad("core-pin-in-use");
        const file = join(globalRoot, "spider.db");
        if (exists(file)) try {
          const info = lstatSync(file);
          if (!info.isFile() || info.isSymbolicLink() || !own(info) || info.nlink !== 1) bad("core-pin-in-use");
          const db = new DatabaseSync(file, { readOnly: true });
          try {
            if ((db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id?: unknown } | undefined)?.machine_id !== machineId) bad("core-pin-in-use");
            const columns = db.prepare("PRAGMA table_info(session_homes)").all().map(row => row.name).sort().join(",");
            const local = "SELECT 1 FROM session_homes WHERE machine_id = ?";
            if (columns === "epoch,machine_id,move_id,session_id,updated_at") {
              if (db.prepare(local + " LIMIT 1").get(machineId)) bad("core-pin-in-use");
            } else if (columns !== "destination,epoch,machine_id,move_id,session_id,state,updated_at" ||
                db.prepare(local + " OR (state = 'moving' AND destination = ?) LIMIT 1").get(machineId, machineId)) bad("core-pin-in-use");
          } finally { db.close(); }
        } catch { bad("core-pin-in-use"); }
        if (releaseCore(corePin.binary, corePin.coreId, env) !== pid) bad("core-changed");
      });
      const enrollment = installBoxEnrollment(globalRoot, machineId, text("hubMachineId"), text("coreUnit"));
      return { enrollment, replacement };
    }
    const result = installBoxEnrollment(globalRoot, machineId, text("hubMachineId"), text("coreUnit"), { corePin });
    releaseCore(corePin.binary, corePin.coreId, env);
    return result;
  }
  if (action === "clear-secrets") {
    for (const operation of readdirSync(provision)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operation)) continue;
      const directoryPath = join(provision, operation), info = lstatSync(directoryPath);
      if (!info.isDirectory() || info.isSymbolicLink() || !own(info) || (info.mode & 0o7777) !== 0o700) bad("unsafe-staging");
      if (operation !== operationId) {
        const prior = readPrivateBytes(directoryPath, "release-request", 2 * 1024 * 1024);
        if (prior) {
          let previous: Request; try { previous = JSON.parse(prior.toString("utf8")); } catch { bad("invalid-release-request"); }
          if (previous.operationId !== operation || previous.machineId !== machineId || previous.globalRoot !== globalRoot) bad("invalid-release-request");
          const key = { directory: directoryPath, operationId: operation, digest: releaseRequestDigest(previous as ReleaseArguments) };
          let observed = inspectRelease(key, releaseRuntimeProbe);
          // Give a dispatched launch time to publish a terminal. The receipt lock below
          // fences a delayed launch that reaches the box after this observation.
          if (observed.state === "absent" && Date.now() - lstatSync(join(directoryPath, "release-request")).mtimeMs >= ${DEFAULT_LIMITS.launchMs}) {
            let terminal: "none" | "live" | "finished" | null = null;
            try {
              if (previous.core === text("core") && previous.coreId === text("coreId")) {
                terminal = releaseTerminals(previous.core, previous.coreId, operation, machineId);
              }
            } catch { /* Missing or changed core evidence cannot prove absence. */ }
            if (terminal === "none") {
              const input = { ...key, owner: releaseRuntimeOwner() }, claim = beginRelease(input);
              if (claim.kind === "acquired") finishRelease(input, claim.token, { state: "failed", reason: "release-abandoned" });
              observed = inspectRelease(key, releaseRuntimeProbe);
            }
          }
          if (observed.state === "started" || observed.state === "absent") releaseInProgress(operation);
          pruneReleaseChunks(directoryPath);
        }
      }
      let removed = false;
      for (const entry of readdirSync(directoryPath)) {
        if (!/^(?:secret-[A-Za-z0-9.-]{1,80}|doctor-[A-Za-z0-9-]{1,80}|\.secret-[a-f0-9-]{36}\.tmp)$/.test(entry)) continue;
        const target = join(directoryPath, entry), stat = lstatSync(target);
        if (!own(stat)) bad("unsafe-staging");
        if (stat.isSymbolicLink() || stat.isFile()) unlinkSync(target);
        else if (entry.startsWith("doctor-") && stat.isDirectory() && (stat.mode & 0o7777) === 0o700) rmSync(target, { recursive: true, force: true });
        else bad("unsafe-staging");
        removed = true;
      }
      if (removed) syncDirectory(directoryPath);
    }
    return true;
  }
  if (action === "prepare") {
    if (!Array.isArray(request.names) || request.names.length > 10_000) bad("invalid-chunks");
    for (const item of request.names) {
      const file = name(item);
      if (!/^(?:public|release)-[a-f0-9]{32}-[0-9]{1,5}$/.test(file)) bad("invalid-staging-name");
      const target = join(stage, file);
      if (exists(target)) readPrivateBytes(stage, file, maximum);
      else {
        try { atomicWrite(target, Buffer.alloc(0), 0o600, true); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; readPrivateBytes(stage, file, maximum); }
      }
    }
    return true;
  }
  if (action === "secret-chunk") {
    const file = name(request.name);
    if (!file.startsWith("secret-") || !Number.isSafeInteger(request.offset) || request.offset < 0) bad("invalid-chunk");
    const bytes = decode(request.data, chunkBytes);
    try {
      if (request.offset + bytes.length > maximum) bad("too-large");
      const previous = readPrivateBytes(stage, file, maximum);
      try {
        if (previous && previous.length >= request.offset + bytes.length) {
          if (!previous.subarray(request.offset, request.offset + bytes.length).equals(bytes)) bad("operation-arguments-changed");
        } else {
          if ((previous?.length ?? 0) !== request.offset) bad("invalid-chunk");
          const next = previous ? Buffer.concat([previous, bytes]) : Buffer.from(bytes);
          try { atomicWrite(join(stage, file), next, 0o600, previous === null, ".secret-"); } finally { next.fill(0); }
        }
      } finally { previous?.fill(0); }
    } finally { bytes.fill(0); }
    return true;
  }
  if (action === "cleanup") {
    if (!Array.isArray(request.names) || request.names.length > 10_001) bad("invalid-chunks");
    for (const item of request.names) {
      const file = name(item);
      if (!/^(?:(?:public|release)-[a-f0-9]{32}-[0-9]{1,5}|secret-(?:auth|file)-[a-f0-9]{32}|release-release\.tgz)$/.test(file)) bad("invalid-staging-name");
      const path = join(stage, file);
      if (!exists(path)) continue;
      const stat = lstatSync(path); if (!own(stat) || stat.isDirectory()) bad("unsafe-staging");
      unlinkSync(path);
    }
    for (const entry of readdirSync(stage)) {
      if (!/^\.secret-[a-f0-9-]{36}\.tmp$/.test(entry)) continue;
      const target = join(stage, entry), stat = lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || !own(stat) || (stat.mode & 0o7777) !== 0o600) bad("unsafe-staging");
      unlinkSync(target);
    }
    syncDirectory(stage);
    return true;
  }
  if (action === "install-files") {
    ensurePrivate(home, agentDir, false, true);
    if (!request.file || typeof request.file !== "object" || typeof request.file.path !== "string" ||
        (request.file.mode !== 0o600 && request.file.mode !== 0o700)) bad("invalid-file");
    const chunks = request.file.chunks;
    if (!Array.isArray(chunks) || !chunks.length) bad("invalid-chunks");
    const privateFile = chunks.every(item => item && typeof item.name === "string" && /^secret-file-[a-f0-9]{32}$/.test(item.name));
    const publicFile = chunks.every(item => item && typeof item.name === "string" && /^public-[a-f0-9]{32}-[0-9]{1,5}$/.test(item.name));
    if (!privateFile && !publicFile) bad("invalid-chunks");
    const bytes = assemble(stage, chunks, maximum);
    try {
      const file = { path: request.file.path, mode: request.file.mode, bytes };
      if (file.path === "settings.json") {
        let value: Record<string, unknown>, filtered: unknown;
        try { value = parseConfig(file); filtered = JSON.parse(rewriteSettings(value).toString("utf8")); }
        catch { bad("invalid-file"); }
        if (!isDeepStrictEqual(value, filtered)) bad("selection-not-allowed");
        if (typeof request.expectedSettingsFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(request.expectedSettingsFingerprint)) bad("invalid-settings-preview");
      }
      if (privateFile) {
        if (!Array.isArray(request.providers) || !request.providers.length || request.providers.length > 64 || new Set(request.providers).size !== request.providers.length ||
            request.providers.some((provider: unknown) => typeof provider !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(provider))) bad("provider-consent-required");
        assertCredentialSelectedFile(file, request.providers);
      } else assertPublicSelectedFile(file);
      installSelectedFiles({ destinationRoot: agentDir, files: [file],
        ...(file.path === "settings.json" ? { expectedSettingsFingerprint: request.expectedSettingsFingerprint } : {}) });
    } finally { bytes.fill(0); }
    return true;
  }
  if (look) return installLook(home, agentDir, globalRoot, maximum, look);
  if (action === "auth-install") {
    ensurePrivate(home, agentDir, false, true);
    const file = name(request.name);
    if (!file.startsWith("secret-") || !Array.isArray(request.providers)) bad("invalid-request");
    installPiAuth({ destinationRoot: agentDir, stagingRoot: stage, stagedFile: join(stage, file), providers: request.providers });
    return true;
  }
  if (action === "permission-summary") {
    return { changed: Math.min(${MAX_PERMISSION_TIGHTENINGS}, permissionTighteningCount(stage) + tightened) };
  }
  if (action === "release-prepare" || action === "release-observe" || action === "release") {
    const sha = text("sha256"), node = text("node"), cli = text("cli"), supervisor = text("supervisor"), core = text("core"), coreId = text("coreId");
    const piVersion: unknown = request.piVersion;
    if (!/^[0-9a-f]{64}$/.test(sha) || !isAbsolute(node) || !isAbsolute(core) || !isExactPiVersion(piVersion) ||
        request.allowRunningPi !== undefined && request.allowRunningPi !== true) bad("invalid-release");
    const key: ReleaseKey = { directory: stage, operationId, digest: releaseRequestDigest(request as ReleaseArguments) };
    const saved = readPrivateBytes(stage, "release-request", 2 * 1024 * 1024);
    if (saved) {
      let previous: Request;
      try { previous = JSON.parse(saved.toString("utf8")); } catch { bad("invalid-release-request"); }
      if (releaseRequestDigest(previous as ReleaseArguments) !== key.digest) bad("release-arguments-changed");
      if (previous.coreId !== coreId) bad("core-changed");
    }
    if (action === "release-prepare") {
      checkInstallPermissions(home, npmPrefix, sha, roam);
      if (saved) return true;
      if (!Array.isArray(request.chunks) || !request.chunks.length || request.chunks.length > 10_000 ||
          request.chunks.some((chunk: any) => !chunk || typeof chunk !== "object" || !/^release-[a-f0-9]{32}-[0-9]{1,5}$/.test(name(chunk.name)) ||
            !Number.isSafeInteger(chunk.size) || chunk.size < 0 || chunk.size > chunkBytes || !/^[a-f0-9]{64}$/.test(chunk.sha256))) bad("invalid-chunks");
      const immutable = { action: "release", operationId, machineId, home, globalRoot, agentDir, npmPrefix, core, coreId,
        node, pi: text("pi"), cli, supervisor, maximum, chunkBytes, timeout: request.timeout, sha256: sha, piVersion, ...(request.allowRunningPi === true ? { allowRunningPi: true } : {}), chunks: request.chunks };
      atomicWrite(join(stage, "release-request"), Buffer.from(JSON.stringify(immutable)), 0o600, true);
      return true;
    }
    if (action === "release-observe") {
      const observation = inspectRelease(key, releaseRuntimeProbe);
      if (observation.state === "absent" || observation.state === "finished") checkInstallPermissions(home, npmPrefix, sha, roam);
      if (observation.state === "finished" || observation.state === "failed") { pruneReleaseChunks(stage); return observation; }
      const terminal = releaseTerminals(core, coreId, operationId, machineId);
      if (observation.state === "started") {
        const reconciled = terminal === "finished" ? inspectRelease(key, owner => {
          const state = releaseRuntimeProbe(owner); return state === "unknown" ? "absent" : state;
        }) : observation;
        if (reconciled.state === "finished" || reconciled.state === "failed") pruneReleaseChunks(stage);
        return reconciled;
      }
      if (terminal === "live") return { state: "started" };
      if (terminal === "finished") {
        const input = { ...key, owner: releaseRuntimeOwner() }, claim = beginRelease(input);
        if (claim.kind === "acquired") finishRelease(input, claim.token, { state: "failed", reason: "installer-interrupted" });
        const finished = inspectRelease(key, releaseRuntimeProbe);
        if (finished.state === "finished" || finished.state === "failed") pruneReleaseChunks(stage);
        return finished;
      }
      return { state: "absent", prepared: saved !== null };
    }
    checkInstallPermissions(home, npmPrefix, sha, roam);
    releaseCore(core, coreId);
    const input = { ...key, owner: releaseRuntimeOwner() }, claim = beginRelease(input);
    if (claim.kind === "duplicate") return true;
    let bytes: Buffer | null = null, piUsage: PiUsage | undefined;
    const scanResult = () => piUsage ? { piUsage } : {};
    const archive = join(stage, "release-release.tgz");
    try {
      installerDirectory(home, roam, npmPrefix);
      bytes = assemble(stage, request.chunks, maximum);
      if (digest(bytes) !== sha) bad("release-hash-mismatch");
      atomicWrite(archive, bytes, 0o600, false, ".release-");
      const installPrefix = join(npmPrefix, "spider-releases", sha);
      // All operations installing this digest use the same recoverable bakery lock.
      const lockDir = join(npmPrefix, "spider-releases", ".locks", sha);
      ensurePrivate(home, lockDir, true, true, npmPrefix);
      const lockInput = { directory: lockDir, operationId: "release-install", digest: sha, owner: releaseRuntimeOwner() };
      const installLock = beginShortWrite(lockInput, releaseRuntimeProbe);
      if (installLock.kind === "busy") bad("release-install-busy");
      try {
      const existed = exists(installPrefix), stateExists = exists(join(lockDir, "install-state.json"));
      if (!stateExists) {
        if (existed) bad("published-release-mismatch");
        atomicWrite(join(lockDir, "install-state.json"), Buffer.from(JSON.stringify({ version: 1, sha256: sha, phase: "creating" })), 0o600, true);
      }
      const creating = verifyInstallState(lockDir, sha) === "creating";
      if (creating) {
        // The creating state is durable before mkdir, and is cleared before npm.
        // Only our pre-npm marker and its temporary files can be resumed.
        if (!existed) {
          try { mkdirSync(installPrefix, { mode: 0o700 }); } catch { bad("published-release-mismatch"); }
        }
        const entries = readdirSync(installPrefix);
        if (entries.some(entry => entry !== installingMarker && !installTemporary.test(entry))) bad("published-release-mismatch");
        const markerExists = exists(join(installPrefix, installingMarker));
        if (markerExists) verifyInstallingRelease(installPrefix, sha, "running");
        const temporaries = entries.filter(entry => installTemporary.test(entry));
        for (const entry of temporaries) {
          const file = join(installPrefix, entry), info = lstatSync(file);
          if (!info.isFile() || info.isSymbolicLink() || !own(info) || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) bad("published-release-mismatch");
          unlinkSync(file);
        }
        if (temporaries.length) syncDirectory(installPrefix);
        const stat = lstatSync(installPrefix);
        atomicWrite(join(roam, installerReceipt(roam, installPrefix)), Buffer.from(JSON.stringify({ version: 1, root: installPrefix, dev: stat.dev, ino: stat.ino, uid: stat.uid })), 0o600, false);
        if (!markerExists) setInstallPhase(installPrefix, sha, "running");
        atomicWrite(join(lockDir, "install-state.json"), Buffer.from(JSON.stringify({ version: 1, sha256: sha })), 0o600, false);
      } else if (!existed) bad("published-release-mismatch");
      const published = exists(join(installPrefix, publishedMarker));
      if (published) verifyPublishedRelease(installPrefix, sha, maximum);
      else if (!creating) { verifyInstallingRelease(installPrefix, sha); setInstallPhase(installPrefix, sha, "running"); }
      const release = join(installPrefix, "node_modules", "@guru-irl", "spider");
      const expectedCli = join(release, "dist", "roam", "cli.mjs"), expectedSupervisor = join(release, "dist", "roam", "supervisor.mjs");
      if (cli !== expectedCli || supervisor !== expectedSupervisor || text("pi") !== join(npmPrefix, "bin", "pi")) bad("invalid-release");
      const npm = join(dirname(node), "npm");
      const env = { ...process.env, PATH: dirname(node) + ":" + (process.env.PATH ?? ""), SPIDER_GLOBAL_ROOT: globalRoot,
        npm_config_update_notifier: "false", npm_config_onnxruntime_node_install_cuda: "skip", npm_config_color: "false", npm_config_loglevel: "notice" };
      const timeout = Number.isSafeInteger(request.timeout) && request.timeout > 0 ? request.timeout : 600_000;
      // Never run npm in a published tree, even when the archive digest matches.
      if (!published) {
        let identity: { marker: string; bundleSha256: string };
        try {
          await npmCommand("release", npm, ["install", "--prefix", installPrefix, "--no-audit", "--no-fund", archive], env, timeout);
          installWalk(installPrefix, true);
          for (const file of RELEASE_ENTRIES.map(entry => join(release, entry))) {
            const info = lstatSync(file); if (!info.isFile() || info.isSymbolicLink() || !own(info)) bad("incomplete-release");
          }
          identity = releaseBundle(release, maximum);
          // Remove retry permission before publishing. A crash in this gap is a
          // refusal, never permission to install over a once-published tree.
          unlinkSync(join(installPrefix, installingMarker));
        } catch (error) {
          // npmCommand settles only after its child exits. A killed installer
          // leaves "running" because its detached npm may still be alive. Do
          // not restore retry permission once the marker has been removed.
          if (exists(join(installPrefix, installingMarker))) setInstallPhase(installPrefix, sha, "retryable");
          throw error;
        }
        syncDirectory(installPrefix);
        atomicWrite(join(installPrefix, publishedMarker), Buffer.from(JSON.stringify({ version: 1, sha256: sha, ...identity })), 0o600, true);
        verifyPublishedRelease(installPrefix, sha, maximum);
      }
      const pi = text("pi");
      const piVersionProbe = () => spawnSync(pi, ["--version"], { env, encoding: "utf8", timeout: 15_000, maxBuffer: 4096 });
      const existingPi = exists(pi) ? piVersionProbe() : null;
      const piChanged = existingPi !== null && (existingPi.status !== 0 || existingPi.stdout?.trim() !== piVersion);
      if (piChanged && request.allowRunningPi !== true) {
        const configBytes = readPrivateBytes(roam, "config.json", 1024 * 1024);
        const config = configBytes ? parseRoamConfig(JSON.parse(configBytes.toString("utf8"))) : null;
        if (config && (config.role !== "box" || config.machineId !== machineId)) bad("invalid-config");
        piUsage = scanEnrollmentPi(agentDir, npmPrefix, config?.enabled === true);
        if (piUsage.roamingEnabled || piUsage.running > 0) bad("pi-in-use");
      }
      await npmCommand("pi", npm, ["install", "--global", "--prefix", npmPrefix, "--no-audit", "--no-fund", "@earendil-works/pi-coding-agent@" + piVersion], env, timeout);
      checkInstallPermissions(home, npmPrefix, sha, roam);
      const version = piVersionProbe();
      if (version.status !== 0 || version.stdout.trim() !== piVersion) bad("pi-version-mismatch");
      const value: InstalledRelease = { pi, cli: expectedCli, supervisor: expectedSupervisor, ...(piChanged ? { piChanged: true } : {}) };
      finishRelease(input, claim.token, { state: "finished", value, ...scanResult() });
      return value;
      } finally { endShortWrite(lockInput, installLock.token); }
    } catch (error) {
      if (error instanceof NpmInstallFailure) {
        finishRelease(input, claim.token, { state: "failed", reason: "npm-install-failed", diagnostic: error.diagnostic, ...scanResult() });
        return { state: "failed", reason: "npm-install-failed" };
      }
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      const reason = releaseReason(code) && code !== "npm-install-failed" ? code : "release-install-failed";
      finishRelease(input, claim.token, { state: "failed", reason, ...scanResult() });
      return { state: "failed", reason };
    } finally {
      bytes?.fill(0); try { unlinkSync(archive); } catch { /* a retry cleans partial staging */ }
      try {
        const finished = inspectRelease(key, releaseRuntimeProbe);
        if (finished.state === "finished" || finished.state === "failed") pruneReleaseChunks(stage);
      } catch { /* A later receipt observation retries cleanup. */ }
    }
  }
  if (action === "verify") {
    const verification = { corePin: inspectSupervisorCorePin(globalRoot, process.env), piSignedIn: false, nativeSqlite: false, extensionLoaded: false, exactSession: false,
      privateModes: false, bundledIntercom: false, intercomUnique: false, legacyDrained: false, federation: false,
      intercomEvidence: { settings: "settings-resolution-unavailable", legacy: "intercom-broker-unavailable", federation: "intercom-broker-unavailable", otherExtensions: [] } };
    const release = resolve(dirname(text("cli")), "..", ".."), pi = text("pi");
    if (!inside(npmPrefix, release) || pi !== join(npmPrefix, "bin", "pi") || !Array.isArray(request.providers) ||
        !Array.isArray(request.files) || request.files.length > 10_000) bad("invalid-request");
    checkReleasePublication(release, maximum);
    const probe = join(stage, "doctor-" + randomUUID()), agent = join(probe, "agent"), isolatedRoot = join(probe, "global");
    ensurePrivate(home, probe); ensurePrivate(home, agent); ensurePrivate(home, isolatedRoot);
    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agent, SPIDER_GLOBAL_ROOT: isolatedRoot,
      PI_SUBAGENT_CHILD: "1", PI_OFFLINE: "1" };
    delete env.HC_SOCKET; delete env.HC_SESSION;
    try {
      try {
        rootPath(agentDir); directory(roam, true); directory(stage, true);
        for (const file of request.files) {
          if (!file || typeof file.path !== "string" || !allowed(file.path) || (file.mode !== 0o600 && file.mode !== 0o700)) throw new Error("Unsafe file");
          const parent = parentPath(agentDir, file.path, false), found = readFile(join(parent, file.path.split("/").at(-1)!), maximum);
          if (found.mode !== file.mode) throw new Error("Unsafe file");
        }
        if (request.providers.length === 0) {
          const auth = lstatSync(join(agentDir, "auth.json"));
          verification.piSignedIn = auth.isFile() && !auth.isSymbolicLink() && own(auth) && auth.nlink === 1 && (auth.mode & 0o7777) === 0o600;
          if (!verification.piSignedIn) throw new Error("Unsafe destination sign-in");
        } else {
          const auth = readPrivateBytes(agentDir, "auth.json", maximum); auth?.fill(0);
        }
        verification.privateModes = true;
      } catch { /* Missing evidence is not readiness. */ }
      try {
        const files = [join(release, "dist", "extension.js"), join(release, "dist", "intercom", "broker.mjs")];
        verification.bundledIntercom = files.every(file => { const stat = lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() && own(stat); });
      } catch { /* Missing evidence is not readiness. */ }
      const nativeScript = "import {createRequire} from 'node:module'; const r=createRequire(process.argv[1]+'/package.json'); const D=r('better-sqlite3'); const db=new D(':memory:'); try { if(db.prepare('SELECT 1 AS value').get().value!==1) process.exitCode=1; const v=r('sqlite-vec'); db.loadExtension(v.getLoadablePath()); db.exec('CREATE VIRTUAL TABLE v USING vec0(embedding float[4])'); } finally { db.close(); }";
      try { verification.nativeSqlite = spawnSync(process.execPath, ["--input-type=module", "-e", nativeScript, release],
        { cwd: probe, env, stdio: "ignore", timeout: 15_000 }).status === 0; } catch { /* Missing evidence is not readiness. */ }
      const sdk = join(npmPrefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
      Object.assign(verification, await inspectIntercomReadiness({ agentDir, release, sdk, cwd: home }));
      const extensionScript = "(async()=>{const {pathToFileURL}=await import('node:url'); const p=await import(pathToFileURL(process.argv[1]).href); const l=new p.DefaultResourceLoader({cwd:process.argv[3],agentDir:process.argv[4],additionalExtensionPaths:[process.argv[2]],noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true}); await l.reload(); const v=l.getExtensions(); if(v.errors.length||!v.extensions.some(e=>e.tools.has('spider')))process.exitCode=1;})().catch(()=>{process.exitCode=1});";
      try { verification.extensionLoaded = spawnSync(process.execPath, ["-e", extensionScript, sdk,
        join(release, "scripts", "package-extension.ts"), probe, agent], { cwd: probe, env, stdio: "ignore", timeout: 20_000 }).status === 0; }
      catch { /* Missing evidence is not readiness. */ }
      try {
        const sessionId = randomUUID(), sessionFile = join(probe, "exact.jsonl");
        atomicWrite(sessionFile, Buffer.from(JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: probe }) + "\n"), 0o600, true);
        const child = spawnSync(pi, ["--session", sessionFile, "--mode", "rpc", "--offline", "--no-extensions", "--no-mcp", "--no-approve"],
          { cwd: probe, env, input: JSON.stringify({ id: "probe", type: "get_state" }) + "\n", encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 20_000 });
        if (child.status === 0) {
          for (const line of child.stdout.split("\n")) {
            try {
              const item = JSON.parse(line);
              if (item.id === "probe" && item.type === "response" && item.command === "get_state" && item.success === true &&
                  item.data?.sessionFile === sessionFile && item.data?.sessionId === sessionId) verification.exactSession = true;
            } catch { /* Ignore non-protocol output. */ }
          }
        }
      } catch { /* Missing evidence is not readiness. */ }
      if (request.providers.length) try {
        const source = readPrivateBytes(agentDir, "auth.json", maximum);
        if (source) try {
          const entries = parseAuth(source);
          for (const provider of request.providers) {
            if (typeof provider !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(provider)) continue;
            const item = entries[provider] as Record<string, unknown> | undefined;
            const stored = item && typeof item === "object" && !Array.isArray(item) &&
              (item.type === "oauth" && typeof item.access === "string" && !!item.access || item.type === "api_key" && typeof item.key === "string" && !!item.key);
            if (!stored) continue;
            let filtered: Buffer;
            try { filtered = approvedAuth(source, [provider]); } catch { continue; }
            try {
              atomicWrite(join(agent, "auth.json"), filtered, 0o600, false);
              const check = spawnSync(pi, ["auth", "check", "--provider", provider, "--no-refresh"], { cwd: probe, env, stdio: "ignore", timeout: 15_000 });
              if (check.status === 0) { verification.piSignedIn = true; break; }
            } finally { filtered.fill(0); }
          }
        } finally { source.fill(0); }
      } catch { /* Missing evidence is not readiness. */ }
      if (request.inspectPairUnits === true) {
        let needsRepair: boolean | null = null;
        const enrollmentDir = join(globalRoot, "roam", "intercom", "enrollments");
        let inspect = true;
        try {
          const stat = lstatSync(enrollmentDir);
          if (stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(enrollmentDir) === enrollmentDir &&
              !readdirSync(enrollmentDir).some(name => name.endsWith(".json"))) { needsRepair = false; inspect = false; }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") { needsRepair = false; inspect = false; }
        }
        if (inspect) try {
          const child = spawnSync(text("node"), [text("cli"), "--global-root", globalRoot, "roam", "intercom", "inspect-units"], {
            env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, SPIDER_ROAM_PI: pi },
            timeout: 5000, maxBuffer: 8192, stdio: ["ignore", "pipe", "ignore"],
          });
          if (!child.error && !child.signal && child.status === 0) {
            const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(child.stdout));
            if (reply && typeof reply === "object" && !Array.isArray(reply) &&
                Object.keys(reply).sort().join() === "kind,machineId,needsRepair,ok,version" &&
                reply.version === 1 && reply.kind === "intercom-unit-inspect" && reply.ok === true &&
                reply.machineId === machineId && (typeof reply.needsRepair === "boolean" || reply.needsRepair === null)) needsRepair = reply.needsRepair;
          }
        } catch { /* An unavailable observation must not change provisioning. */ }
        Object.assign(verification, { pairUnitRepair: needsRepair });
      }
      return verification;
    } finally { rmSync(probe, { recursive: true, force: true }); }
  }
  if (action === "switchover") {
    ensurePrivate(home, agentDir, false, true);
    const cli = text("cli"), release = resolve(dirname(cli), "..", "..");
    if (!inside(npmPrefix, release)) bad("unsafe-release");
    checkReleasePublication(release, maximum);
    // Check before the transaction can recover a prior journal or write new state.
    let checkedShim: string;
    try {
      const shimModule = await import(pathToFileURL(join(release, "scripts", "extension-shim.mjs")).href);
      const shimSource: unknown = shimModule.extensionShim(join(release, "dist", "extension.js"));
      if (typeof shimSource !== "string") throw new TypeError("Expected generated shim text");
      checkedShim = shimSource;
    } catch (cause) {
      throw Object.assign(new Error("Cannot load target setup", { cause }), { code: ${JSON.stringify(TARGET_SETUP_LOAD_FAILED)} });
    }
    const prefix = ${JSON.stringify(sqliteGuardMarkerPrefix)};
    const marker = checkedShim.split("\n", 2)[1] ?? "";
    const version = marker.slice(prefix.length);
    if (!marker.startsWith(prefix) || !/^[1-9]/.test(version) || /[^0-9]/.test(version)) bad("sqlite-shim-guard-required");
    if (version === "1") bad("sqlite-shim-pin-required");
    const switchover = await import(pathToFileURL(join(release, "scripts", "intercom-switchover.mjs")).href);
    const activeFile = join(roam, "active-release.json"), extensionDir = join(agentDir, "extensions"), shim = join(extensionDir, "spider.ts");
    ensurePrivate(home, extensionDir, false, true);
    const base = switchover.filesystemSwitchoverPorts(activeFile);
    const ports = { ...base,
      async backup(file: string, value: string) {
        if (dirname(file) !== agentDir && dirname(file) !== extensionDir) bad("unsafe-path");
        const bytes = Buffer.from(value);
        const matches = () => {
          const prior = readFile(file, maximum).bytes;
          try { if (!prior.equals(bytes)) bad("missing-switchover-backup"); } finally { prior.fill(0); }
        };
        try {
          if (exists(file)) matches();
          else try { atomicWrite(file, bytes, 0o600, true); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; matches(); }
        } finally { bytes.fill(0); }
      },
      async activeRelease() {
        const active = await base.activeRelease(), prior = readPrivateBytes(extensionDir, "spider.ts", 1024 * 1024);
        const backup = shim + "." + operationId + ".bak";
        if (prior) await base.backup(backup, prior.toString("utf8"));
        return { active, hadShim: prior !== null, backup };
      },
      async activate(value: unknown) {
        if (typeof value === "string") {
          if (value !== release) bad("unsafe-release");
          await base.writeAtomic(shim, checkedShim);
          await base.activate(value);
        } else {
          const prior = value as { active: string | null; hadShim: boolean; backup: string };
          if (!prior || prior.backup !== shim + "." + operationId + ".bak" || typeof prior.hadShim !== "boolean") bad("invalid-switchover-journal");
          if (prior.hadShim) {
            const bytes = readPrivateBytes(extensionDir, basename(prior.backup), 1024 * 1024);
            if (!bytes) bad("missing-switchover-backup");
            await base.writeAtomic(shim, bytes.toString("utf8"));
          } else if (exists(shim)) { readPrivateBytes(extensionDir, "spider.ts", 1024 * 1024); unlinkSync(shim); }
          await base.activate(prior.active);
        }
      },
    };
    const result = await switchover.applyIntercomSwitchover({ operationId, release, settingsFiles: [join(agentDir, "settings.json")],
      journalFile: join(roam, "switchover-" + operationId + ".json"),
      legacyRoots: [join(agentDir, "npm", "node_modules", "pi-intercom"), join(agentDir, "node_modules", "pi-intercom")] }, ports);
    let launcherWarning = false;
    try { installBoxPiLauncher(home, { agentDir, globalRoot, pi: join(npmPrefix, "bin", "pi"), node: text("node") }); }
    catch { launcherWarning = true; }
    return { status: result.status, ...(launcherWarning ? { launcherWarning: true } : {}) };
  }
  bad("unknown-provision-action");
  } finally {
    try {
      if (tightened) {
        const changed = permissionTighteningCount(stage);
        atomicWrite(join(stage, "permission-tightening.json"), Buffer.from(JSON.stringify({ version: 1, changed: Math.min(${MAX_PERMISSION_TIGHTENINGS}, changed + tightened) })), 0o600, false);
      }
    } finally { unlock(); }
  }
}
try { const value = await run(); process.stdout.write(JSON.stringify({ kind: "provision", version: 1, value })); }
catch (error) {
  const candidate = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const code = typeof candidate === "string" && ${JSON.stringify(provisionReplyCodes)}.includes(candidate) ? candidate : "provision-failed";
  const setupFailed = code === ${JSON.stringify(TARGET_SETUP_LOAD_FAILED)};
  const failure = setupFailed && error instanceof Error ? error.cause : error;
  const errno = failure && typeof failure === "object" && "code" in failure ? failure.code : undefined;
  const name = failure && typeof failure === "object" && "name" in failure ? failure.name : undefined;
  const cause = code !== "provision-failed" && !setupFailed ? undefined
    : typeof errno === "string" && Object.hasOwn(releaseOsConstants.errno, errno) ? { errno }
    : typeof name === "string" && ${JSON.stringify(provisionErrorNames)}.includes(name) ? { name }
    : setupFailed ? { name: "Error" } : undefined;
  const operationId = code === "release-in-progress" && error && typeof error === "object" && "operationId" in error &&
    typeof error.operationId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(error.operationId) ? error.operationId : undefined;
  const path = code === "destination-permissions-unsafe" && error instanceof SelectedFilesError && error.files.length === 1 &&
    isAbsolute(error.files[0]) && error.files[0].length <= 4096 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(error.files[0]) ? error.files[0] : undefined;
  const details = code === "unsafe-destination" && error && typeof error === "object" && "details" in error &&
    typeof request.home === "string" && typeof request.agentDir === "string" &&
    (isAgentModeFailure(error.details, request.home, request.agentDir) || typeof request.npmPrefix === "string" &&
      ["release", "release-observe", "release-prepare"].includes(request.action) && isInstallModeFailure(error.details, request.home, request.npmPrefix)) ? error.details
    : code === "unsafe-look-target" && error && typeof error === "object" && "details" in error &&
      error.details && typeof error.details === "object" && "path" in error.details &&
      typeof request.home === "string" && typeof request.agentDir === "string" &&
      destinationPermissionPath(error.details.path, request.home, [request.agentDir]) ? { path: error.details.path } : undefined;
  process.stdout.write(JSON.stringify({ kind: "provision", version: 1, error: code, ...(operationId ? { operationId } : {}), ...(path ? { path, ...("recursive" in error && error.recursive === true ? { recursive: true } : {}) } : {}), ...(details ? { details } : {}), ...(cause ? { cause } : {}) }));
}
`;

export class UnsupportedProvisioningNodeError extends Error {
  readonly code = "node-type-stripping-unavailable";
  constructor() {
    super(MISSING_NODE_TYPE_STRIPPING_MESSAGE);
    this.name = "UnsupportedProvisioningNodeError";
  }
}

// Linux limits each exec argument to 128 KiB, even when ARG_MAX is larger.
// Keep stdin available for the request and argv[1] for release request files.
let provisionScript: string | undefined;
export function getProvisionRemoteScript(): string {
  if (provisionScript === undefined) {
    const { stripTypeScriptTypes } = process.getBuiltinModule("node:module");
    if (typeof stripTypeScriptTypes !== "function") throw new UnsupportedProvisioningNodeError();
    const provisionPayload = gzipSync(stripTypeScriptTypes(provisionSource)).toString("base64");
    provisionScript = `import { gunzipSync } from "node:zlib";
const source = gunzipSync(Buffer.from(${JSON.stringify(provisionPayload)}, "base64")).toString("utf8");
await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));`;
  }
  return provisionScript;
}
