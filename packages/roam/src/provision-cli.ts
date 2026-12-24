import { execFile, spawnSync } from "node:child_process";
import { readEmbeddedBoxPiPin } from "../../../scripts/build-id.mjs";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, readFileSync } from "node:fs";
import { link, mkdtemp, open, rename, rm, unlink } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline/promises";
import type { Journal, Operation, Outcome, Peer, RoamConfig } from "./contracts";
import { privateDirectory } from "@spider/herdr/sessions/registry";
import { assertTestConfigPath } from "@spider/db-core";
import { openJournal, readBoundOperation, readPeerReservationDatabase, readProvisionHistory } from "./journal";
import { isRevoked } from "./revocation";
import { readLocalIdentity } from "./runtime";
import { loadHerdrConfig } from "./production-hub";
import { createProvisionTransport, observeProvisionRoute } from "./transport";
import { ConfiguredPeerCoreError, assertEnrollmentAlias, openPeerReservations, type EnrollmentPaths, type EnrollmentReservation, type FreshEnrollmentRequest } from "./peer-reservations";
import { parseEnrollmentPaths, validEnrollmentAlias, validProvisionCoreUnit, validProvisionOperationId, validProvisionPath } from "./provision-input";
import { PeerPublicationConflict, readDirectPeerRoster } from "./peer-publication";
import { assertProvisionPeerActive, enrollmentPeer, persistProvisionPeer, prepareEnrollmentPublicationLocked, prepareOrdinaryPublicationLocked,
  provisionReleasePaths, publishProvisionPeer, readProvisionRevocations, verifyProvisionPublication, withProvisionConfiguration, type OrdinaryPeerOverrides } from "./provision-config";
import { createProvisionAliasLock } from "./provision-lock";
import { createProductionProvisionPorts, installFreshPeer, setProvisionParticipation } from "./production-provision";
import { legacyPairRefusal, prepareProvisionSelection, provision, provisionSelectionDigest } from "./provision";
import { carriesThemeSetting, provisionLookDigest, readProvisionLook } from "./provision-look";
import { LOOK_THEME_MAX_BYTES, type ProvisionLook } from "./look-values";
import { inventory } from "./inventory";
import manifest from "../../../package.json";
import { isExactPiVersion, RELEASE_ENTRIES } from "./release-request";
import { parseBuildId } from "../../../scripts/build-id.mjs";
import { recordRelease } from "./release-record";
import { describeSelectedFiles, readPrivateBytes, SelectedFilesError } from "./selected-files";
import { AuthError, previewPiAuthBytes } from "./auth";
import { isProvisionFailureReason, isProvisionSuccessReason, provisionDisposition, provisionReservationAbandoned, type ProvisionPreview,
  SQLITE_SHIM_GUARD_REQUIRED_MESSAGE, SQLITE_SHIM_PIN_REQUIRED_MESSAGE, type ProvisionFailureReason, type ProvisionResult, type ProvisionSuccessReason, type ProvisionTerminalReceipt } from "./provision-contracts";
import { isPermissionTighteningCount, MAX_PERMISSION_TIGHTENINGS, isAgentModeRepairs, isAgentModeRefusal } from "./provision-permissions";

declare global {
  interface ImportMeta { readonly spiderBoxPiPin?: string }
}

interface ConsentRequest { operationId: string; target: string; machineId: string; hubMachineId: string;
  files: readonly { path: string; size: number; mode: number }[]; releaseHash: string; providers?: readonly string[]; selectionDigest?: string;
  settingsFingerprint?: string | null; settingsKeys?: readonly string[]; useDestinationAuth?: boolean; replaceCorePin?: boolean; allowRunningPi?: true; firstBoxContext?: string;
  peerOverrides?: OrdinaryPeerOverrides; lookDigest?: string }
interface ConsentPorts { tty: boolean; yes: boolean; consent: string | null; consentedProviders?: readonly string[];
  actor: string; now(): number; ask(text: string): Promise<string>; recordConsent?(record: () => void): Promise<void> }
function consentOperation(request: ConsentRequest) {
  const providers = [...(request.providers ?? (request.useDestinationAuth ? [] : ["github-copilot"]))].sort();
  if ((!request.useDestinationAuth && !providers.includes("github-copilot")) || providers.length > 64 || new Set(providers).size !== providers.length ||
      providers.some(name => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(name))) throw new Error("provision-provider-invalid");
  return { id: request.operationId, kind: "provision-cli", machineId: request.machineId, expectedEpoch: null,
    args: { target: request.target, hubMachineId: request.hubMachineId, files: request.files.map(row => ({ ...row })), releaseHash: request.releaseHash, providers, ...(request.useDestinationAuth ? { useDestinationAuth: true } : {}), ...(request.replaceCorePin ? { replaceCorePin: true } : {}), ...(request.allowRunningPi ? { allowRunningPi: true } : {}),
      ...(request.selectionDigest ? { selectionDigest: request.selectionDigest } : {}),
      ...(request.lookDigest && !request.firstBoxContext ? { lookDigest: request.lookDigest } : {}),
      ...(request.firstBoxContext ? { firstBoxContext: request.firstBoxContext } : {}),
      ...(request.peerOverrides ? { peerOverrides: { ...request.peerOverrides } } : {}) } };
}
export async function confirmProvision(journal: Journal, request: ConsentRequest, ports: ConsentPorts): Promise<boolean> {
  const operation = consentOperation(request), providers = operation.args.providers;
  const settingsFingerprint = request.settingsFingerprint ?? null, settingsKeys = [...(request.settingsKeys ?? [])];
  if (settingsFingerprint !== null && !/^[a-f0-9]{64}$/.test(settingsFingerprint) ||
      settingsKeys.some(key => typeof key !== "string" || !key || key.length > 4096 || /[\u0000-\u001f\u007f]/.test(key)) ||
      new Set(settingsKeys).size !== settingsKeys.length || settingsFingerprint === null && settingsKeys.length) throw new Error("settings-preview-changed");
  journal.begin(operation);
  const prior = journal.read(request.operationId).find(row => row.action === "human-consent");
  if (prior) {
    if ((prior.result.settingsFingerprint ?? null) !== settingsFingerprint || JSON.stringify(prior.result.settingsKeys ?? []) !== JSON.stringify(settingsKeys)) {
      throw new Error("settings-preview-changed");
    }
    return true;
  }
  const extra = providers.filter(name => name !== "github-copilot");
  const supplied = [...(ports.consentedProviders ?? [])].sort();
  const install = request.useDestinationAuth
    ? `Use the destination sign-in on ${request.target} without copying hub authentication and install this release?`
    : `Copy copilot-auth${extra.length ? ` and credentials for ${extra.join(", ")}` : ""} to ${request.target} and install this release?`;
  const participation = request.firstBoxContext ? "Run enable locally on the box as a separate step."
    : "This permits box roaming participation when the hub is enabled.";
  const approved = ports.tty ? /^(?:y|yes)$/i.test((await ports.ask(`${install} ${participation} [y/N] `)).trim())
    : ports.yes && (request.useDestinationAuth || ports.consent === "copilot-auth") && JSON.stringify(supplied) === JSON.stringify(extra);
  if (!approved) return false;
  const record = () => journal.record(request.operationId, "human-consent", { actor: ports.actor, at: ports.now(), operationId: request.operationId,
    target: request.target, machineId: request.machineId, consent: request.useDestinationAuth ? "destination-auth" : "copilot-auth", providers, files: request.files.map(row => ({ ...row })), releaseHash: request.releaseHash,
    settingsFingerprint, settingsKeys, ...(request.lookDigest ? { lookDigest: request.lookDigest } : {}) });
  if (ports.recordConsent) await ports.recordConsent(record);
  else record();
  return true;
}
export async function pinProvisionRelease(file: string, maximum: number): Promise<{ file: string; sha256: string; bytes: Buffer }> {
  if (!isAbsolute(file) || realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error("release-path-unsafe");
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maximum || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("release-file-invalid");
    const bytes = await fd.readFile();
    if (bytes.length !== stat.size || bytes.length > maximum || (await fd.stat()).mtimeMs !== stat.mtimeMs) throw new Error("release-file-changed");
    return { file, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
  } finally { await fd.close(); }
}
function installedRoot(url: URL): string {
  let path = dirname(fileURLToPath(url));
  for (;;) {
    let manifest: { name?: string } | undefined;
    try { manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8")); } catch { /* Continue to the package root. */ }
    if (manifest?.name === "@guru-irl/spider") {
      try {
        for (const entry of RELEASE_ENTRIES) { const stat = lstatSync(join(path, entry)); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("missing"); }
        if (!parseBuildId(readFileSync(join(path, "dist", "extension.js")).subarray(0, 16384).toString("utf8"))) throw new Error("missing-build-identity");
      }
      catch { throw new Error("installed-build-unavailable"); }
      return path;
    }
    const parent = dirname(path); if (parent === path) throw new Error("installed-build-unavailable"); path = parent;
  }
}
async function packInstalled(root: string, destination: string): Promise<string> {
  const npm = join(dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
  const stdout = await new Promise<string>((done, reject) => execFile(npm, ["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", destination],
    { cwd: root, timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, out) => error ? reject(new Error("release-pack-failed")) : done(out)));
  const result: unknown = JSON.parse(stdout);
  if (!Array.isArray(result) || result.length !== 1 || typeof result[0]?.filename !== "string" || posix.basename(result[0].filename) !== result[0].filename) throw new Error("release-pack-failed");
  return join(destination, result[0].filename);
}
function archivePiPin(bytes: Buffer, expected: string): string {
  // Read only the CLI entry from the same bytes whose digest is sent to the box.
  const entry = spawnSync("tar", ["-xOzf", "-", "package/dist/roam/cli-main.mjs"],
    { input: bytes, encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  const pi = entry.status === 0 ? readEmbeddedBoxPiPin(entry.stdout) : null;
  if (pi === null) throw new Error("release-archive-pi-pin-missing");
  if (pi !== expected) throw new Error("release-archive-pi-pin-mismatch");
  return pi;
}

type StagedProvisionRelease = { file: string; sha256: string; pi?: string };
export async function stageProvisionRelease(input: { root: string; operationId: string; release?: string; maximum: number;
  bundleUrl?: URL; expectedPiPin?: string; recordWarning?: (message: string) => void }): Promise<StagedProvisionRelease> {
  if (!validProvisionOperationId(input.operationId)) throw new Error("invalid-provision-operation");
  const base = join(input.root, "roam", "provision-source"), directory = join(base, input.operationId), file = join(directory, "release.tgz");
  assertTestConfigPath(file); await privateDirectory(base); await privateDirectory(directory);
  const existing = readPrivateBytes(directory, "release.tgz", input.maximum);
  if (existing && !input.release) return { file, sha256: createHash("sha256").update(existing).digest("hex"),
    ...(input.expectedPiPin ? { pi: archivePiPin(existing, input.expectedPiPin) } : {}) };
  const work = await mkdtemp(join(directory, "pack-"));
  try {
    const source = input.release ?? await packInstalled(installedRoot(input.bundleUrl ?? new URL(import.meta.url)), work);
    const pinned = await pinProvisionRelease(source, input.maximum);
    if (existing && !existing.equals(pinned.bytes)) throw new Error("release-arguments-changed");
    const result = { file, sha256: pinned.sha256,
      ...(input.release && input.expectedPiPin ? { pi: archivePiPin(pinned.bytes, input.expectedPiPin) } : {}) };
    if (existing) return result;
    const temporary = join(work, "release.tgz"), fd = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { await fd.writeFile(pinned.bytes); await fd.sync(); } finally { await fd.close(); }
    try { await link(temporary, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !readPrivateBytes(directory, "release.tgz", input.maximum)?.equals(pinned.bytes)) throw new Error("release-arguments-changed"); }
    await unlink(temporary); const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
    if (!input.release) {
      try { await recordRelease(input.root, pinned.sha256, pinned.bytes); }
      catch { input.recordWarning?.("Could not record this release's build identity. The upgrade can continue."); }
    }
    return result;
  } finally { await rm(work, { recursive: true, force: true }); }
}
const LOOK_FILE = "look.json";
function readPinnedLook(directory: string, maximum: number, digest: string): ProvisionLook {
  let bytes: Buffer | null;
  try { bytes = readPrivateBytes(directory, LOOK_FILE, maximum); }
  catch (error) {
    throw new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "provision-pinned-look-missing" : "provision-pinned-look-changed");
  }
  if (!bytes) throw new Error("provision-pinned-look-missing");
  try {
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("provision-pinned-look-changed");
    // These are the exact bytes serialized by this hub at staging time.
    return JSON.parse(bytes.toString("utf8")) as ProvisionLook;
  } finally { bytes.fill(0); }
}

async function stageProvisionLook(directory: string, look: ProvisionLook, maximum: number): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(look));
  if (bytes.length > maximum) throw new Error("provision-look-too-large");
  const work = await mkdtemp(join(directory, "look-"));
  try {
    const temporary = join(work, LOOK_FILE), fd = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    await rename(temporary, join(directory, LOOK_FILE));
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { bytes.fill(0); await rm(work, { recursive: true, force: true }); }
}

async function removeProvisionSource(root: string, operationId: string): Promise<void> {
  const base = join(root, "roam", "provision-source"), directory = join(base, operationId);
  assertTestConfigPath(directory);
  try {
    for (const path of [base, directory]) {
      const info = lstatSync(path);
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(path) !== path ||
          typeof process.getuid === "function" && info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o700) {
        throw new Error("release-source-unsafe");
      }
    }
    await rm(directory, { recursive: true, force: true });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
const safe = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, "?");
const legacyPairGuide = "docs/guide/roaming-upgrade.md#retire-old-pair-connections-before-choosing-the-release";
function reportLegacyPairRefusal(reason: string, err: (text: string) => void): void {
  const guidance = reason === "legacy-pair-present" ? `Follow the retirement steps in ${legacyPairGuide}.` :
    "No legacy pair was confirmed. Retry the upgrade.";
  err(`${reason}. ${guidance}\n`);
}
function reportPermissionTightening(count: number | null, out: (text: string) => void): void {
  out(count === null ? "Installer permission tightenings: unavailable for this saved operation.\n"
    : `Installer permission tightenings: ${count === MAX_PERMISSION_TIGHTENINGS ? "at least " : ""}${count} entries.\n`);
}
function reportPiInUse(target: string, err: (text: string) => void): void {
  // A disable from the hub only clears the box's flag. The box's own disable command stops its supervisor, which can still start pi.
  err(`pi-in-use: pi on ${safe(target)} may still be in use. From a terminal on ${safe(target)}, run the box's disable command from the roaming guide's upgrade steps, close its pi sessions, and rerun with a new operation ID. A disable from the hub leaves the box's supervisor running.\n`);
}
function reportDestinationEnable(target: string, out: (text: string) => void): void {
  out(`Run spider roam enable locally on ${safe(target)} when the box is ready to host.\n`);
}
function reportDeclinedProvision(enrollment: EnrollmentReservation | undefined, err: (text: string) => void): void {
  err(enrollment
    ? `consent-refused. Run spider roam enroll ${enrollment.alias} --abandon, then rerun the original enrollment without --operation-id.\n`
    : "consent-refused. Rerun without --operation-id to start a new upgrade attempt.\n");
}
function reportFreshEnrollment(saved: EnrollmentReservation, err: (text: string) => void, occupiedRoot = false): void {
  err(`${occupiedRoot ? "If this attempt has not claimed the box, run" : "Run"} spider roam enroll ${saved.alias} --abandon.\n`);
  err("Then enroll with fresh paths for --box-root, --npm-prefix, and --agent-dir. Use a new operation ID or omit it. Leave the old roots in place.\n");
}
function presentInventory(preview: ProvisionPreview, out: (text: string) => void): void {
  const value = preview.inventory;
  out(`Inventory for ${safe(preview.target)}: ${safe(value.platform)}, Node ${safe(value.nodeVersion)}, pi ${safe(value.piVersion ?? "missing")}.\n`);
  out(`Git ${value.gitVersion ? "available" : "missing"}; systemd user ${value.systemdUser ? "available" : "missing"}; core ${value.core.unitOwned ? "owned" : "unverified"}; pi auth ${value.auth.pi.present ? "present" : "missing"}.\n`);
  out(`Agent directory: ${safe(preview.destinations.agentDir)}\nRoaming root: ${safe(preview.destinations.globalRoot)}\nPi: ${safe(preview.destinations.pi)}\n`);
  out(`Settings keys changing: ${preview.settingsKeys.map(safe).join(", ") || "none"}\n`);
  for (const warning of preview.warnings) out(`${safe(warning)}\n`);
}
function presentLook(look: ProvisionLook, agentDir: string, globalRoot: string, out: (text: string) => void): void {
  if (look.theme) {
    const files = Object.entries(look.theme.files ?? {}).map(([name, file]) =>
      `theme file ${Buffer.byteLength(file)} bytes -> ${posix.join(agentDir, "themes", name + ".json")}`);
    const key = carriesThemeSetting(look) ? `theme key -> ${posix.join(agentDir, "settings.json")}` : "theme key left unchanged";
    out(`${safe([`Pi theme: ${look.theme.name}`, ...files, key].join("; "))}\n`);
  }
  if (look.ui) out(`${safe(`Spider ui keys: ${Object.keys(look.ui).join(", ")} -> ${posix.join(globalRoot, "config.json")}`)}\n`);
  const folders = [...(look.theme?.files ? [agentDir, posix.join(agentDir, "themes")] : carriesThemeSetting(look) ? [agentDir] : []),
    ...(look.ui ? [globalRoot] : [])];
  if (folders.length) out(`${safe(`Look folders set to mode 700: ${folders.join(", ")}`)}\n`);
}
function reportEnrollmentRecovery(root: string, saved: EnrollmentReservation, reason: string, err: (text: string) => void): void {
  const { alias, paths } = saved;
  err(`Reserved box: ${alias}\nRoaming root: ${paths.globalRoot}\nNpm prefix: ${paths.npmPrefix}\nAgent directory: ${paths.agentDir}\nNode: ${paths.node}\nHerdr CLI: ${paths.core}\n`);
  if (paths.coreUnit) err(`Herdr unit: ${paths.coreUnit}\n`);
  let claim;
  try { claim = openPeerReservations(root).claimState(saved); }
  catch { err("Box identity claim: journal unavailable. Do not remove the reservation or box root.\n"); return; }
  err(`Box identity claim: ${claim}.\n`);
  if (claim === "not started" && reason !== "provision-abandon-refused") {
    err(`To start over, run spider roam enroll ${alias} --abandon, then retry with corrected options and a new or omitted operation ID.\n`);
  } else if (claim === "confirmed") {
    err("Do not remove the hub reservation. Do not remove the claimed roaming root on the box while enrollment is pending.\n");
    err("Retry only with the original enrollment options and original Herdr core.\n");
  } else if (claim === "unconfirmed") {
    err("Consent was recorded, but the journal cannot confirm the claim. Inspect the box before cleaning up. Do not remove the hub reservation.\n");
    if (reason === "provision-core-changed") err("Restore the original Herdr core before retrying enrollment.\n");
  } else {
    err("This reservation cannot be abandoned. Do not remove it or the box root by hand.\n");
  }
}
export interface ProvisionCliRequest extends OrdinaryPeerOverrides { root: string; target: string; release?: string; yes: boolean; consent: string | null; operationId?: string;
  skills?: readonly string[]; consentedProviders?: readonly string[]; noSettings?: boolean; useDestinationAuth?: boolean; replaceCorePin?: boolean; allowRunningPi?: true; enroll?: EnrollmentPaths; abandon?: true }
export interface ProvisionCliIO { out(text: string): void; err(text: string): void }
export interface ProvisionCliOptions { bundleUrl?: URL; tty?: boolean; ask?(text: string): Promise<string> }

const equal = isDeepStrictEqual;
class ForgottenEnrollmentAlias extends Error {
  constructor(readonly peer: Pick<Peer, "alias" | "machineId">) { super("machine-revoked"); }
}
function configuredCoreDetail(error: ConfiguredPeerCoreError): string {
  const alias = safe(error.alias).slice(0, 255);
  if (error.problem === "already-assigned") return `The Herdr core is already assigned to ${alias}.`;
  if (error.problem === "unverified") return `Cannot verify the Herdr core for ${alias}.`;
  return `Cannot resolve the configured peer ${alias} in Herdr (${error.problem}).`;
}
function routeErrorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
}
function knownRouteRefusal(error: unknown): boolean {
  return ["machine-not-found", "machine-ambiguous", "machine-disconnected", "machine-is-local"].includes(routeErrorCode(error));
}
function configurationEvidence<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error instanceof Error && (/^provision-[a-z-]+$/.test(error.message) || error.message === "machine-revoked")) throw error;
    throw new Error("provision-peer-publication-unconfirmed");
  }
}

async function reserveEnrollment(input: ProvisionCliRequest, paths: EnrollmentPaths, binary: string): Promise<EnrollmentReservation> {
  const { root, target: alias, operationId } = input, store = openPeerReservations(root), options = { binary, env: process.env };
  function inspect() {
    const { config, routes } = readDirectPeerRoster(root);
    if (!config.enabled) throw new Error("provision-enroll-requires-enabled-hub");
    const reservations = store.list(), saved = store.get(alias), peers = [...config.peers, ...routes];
    const revoked = readProvisionRevocations(root, [config.machineId, ...peers.map(peer => peer.machineId), ...(saved ? [saved.machineId] : [])]);
    if (revoked.has(config.machineId)) throw new Error("machine-revoked");
    const forgotten = config.peers.find(peer => peer.alias.toLowerCase() === alias.toLowerCase() && revoked.has(peer.machineId));
    if (forgotten) throw new ForgottenEnrollmentAlias(forgotten);
    if (saved && revoked.has(saved.machineId)) throw new Error("machine-revoked");
    // Use a UUID of the same serialized width for capacity before allocation.
    // Do not look up a user-supplied ID until reserve checks both paired keys.
    const candidate = saved ?? { alias, paths, machineId: randomUUID(), operationId: randomUUID() };
    if (saved && (alias !== saved.alias || operationId !== undefined && operationId !== saved.operationId || !equal(paths, saved.paths))) {
      throw new Error("provision-enrollment-conflict");
    }
    prepareEnrollmentPublicationLocked(root, candidate, reservations);
    const unpinned = new Map<string, Peer>();
    for (const peer of peers) {
      if (!revoked.has(peer.machineId) && !reservations.some(row => row.alias === peer.alias && row.machineId === peer.machineId)) {
        unpinned.set(`${peer.machineId}:${peer.alias}`, peer);
      }
    }
    return { saved, unpinned: [...unpinned.values()] };
  }
  const observed = await withProvisionConfiguration(root, () => configurationEvidence(() => {
    const config = readLocalIdentity(root);
    if (!config.enabled) throw new Error("provision-enroll-requires-enabled-hub");
    assertProvisionPeerActive(root, config.machineId);
    store.importLegacy();
    return inspect();
  }));
  let core: EnrollmentReservation["core"];
  try { core = await observeProvisionRoute(options, alias); }
  catch (error) { throw new Error(!observed.saved && knownRouteRefusal(error) ? "provision-target-unavailable" : "provision-core-unverified"); }
  const configuredCores: NonNullable<FreshEnrollmentRequest["configuredCores"]>[number][] = [];
  if (!observed.saved) for (const peer of observed.unpinned) {
    try {
      const other = await observeProvisionRoute(options, peer.alias, true);
      if (other.local !== core.local) throw new Error("local core changed");
      configuredCores.push({ alias: peer.alias, machineId: peer.machineId, coreId: other.remote });
    } catch (error) {
      const code = routeErrorCode(error);
      throw new ConfiguredPeerCoreError(peer.alias, code === "machine-not-found" || code === "machine-ambiguous" ? code : "unverified");
    }
  }
  return withProvisionConfiguration(root, () => configurationEvidence(() => {
    if (!equal(inspect().saved, observed.saved)) throw new Error("provision-enrollment-conflict");
    return store.reserve({ alias, paths, core, operationId, configuredCores });
  }));
}

async function abandonEnrollment(root: string, alias: string): Promise<string> {
  const store = openPeerReservations(root);
  const preflight = await withProvisionConfiguration(root, () => configurationEvidence(() => {
    assertProvisionPeerActive(root, readLocalIdentity(root).machineId);
    store.importLegacy();
    const saved = store.get(alias);
    if (!saved) throw new Error("provision-reservation-missing");
    if (saved.alias !== alias) throw new Error("provision-enrollment-conflict");
    // Before consent, abandon must be able to run while the prompt owns the alias lock.
    return store.claimState(saved) === "not started" ? { removed: store.abandon(alias) } : { saved };
  }));
  if (preflight.removed !== undefined) return preflight.removed;
  return createProvisionAliasLock(root)(alias, () => withProvisionConfiguration(root, () => configurationEvidence(() => {
    if (!equal(store.get(alias), preflight.saved)) throw new Error("provision-enrollment-conflict");
    return store.abandon(alias);
  })));
}

type CompletedEnrollment = { releaseHash: string } & (
  | { code: 0; reason: ProvisionSuccessReason; value: ProvisionResult }
  | { code: 1; reason: ProvisionFailureReason; value: null }
);
function readCompletedEnrollment(root: string, saved: EnrollmentReservation): CompletedEnrollment | null {
  const { operationId, alias, machineId, hubMachineId, paths } = saved, installOperationId = `${operationId}-install`;
  const unverified = () => new Error("provision-enrollment-replay-unverified");
  try {
    return readPeerReservationDatabase<CompletedEnrollment | null>(join(root, "roam", "journal.db"), db => {
      const outer = readProvisionHistory(db, operationId), result = outer?.result;
      if (!outer || !result) return null;
      if ((result.code !== 0 && result.code !== 1) || result.operationId !== operationId || result.installOperationId !== installOperationId) throw unverified();
      const action = result.code === 0 ? "provision-completed" : "provision-terminal-request";
      const markers = outer.actions.filter(entry => entry.action === action).map(entry => entry.result);
      const marker = markers[0];
      if (!marker || !markers.every(entry => equal(entry, marker)) || Object.keys(marker).length !== 3 || marker.installOperationId !== installOperationId ||
          typeof marker.releaseHash !== "string" || !/^[a-f0-9]{64}$/.test(marker.releaseHash) ||
          typeof marker.contextDigest !== "string" || !/^[a-f0-9]{64}$/.test(marker.contextDigest)) throw unverified();
      const { releaseHash, contextDigest } = marker;
      // Enrollment has no selected files or copy options. Use the context
      // already bound by the terminal receipt rather than probing the box.
      const operation = consentOperation({ operationId, target: alias, machineId, hubMachineId, files: [], releaseHash,
        useDestinationAuth: true, firstBoxContext: contextDigest,
        selectionDigest: provisionSelectionDigest({ files: [], credentialFiles: [], providers: [] }) });
      if (readBoundOperation(db, operation)?.kind !== "done") throw unverified();
      const child = readProvisionHistory(db, installOperationId), install = child?.result;
      if (child && (child.kind !== "provision" || child.machineId !== machineId || child.expectedEpoch !== null || !install ||
          install.operationId !== installOperationId || install.reason !== result.reason || install.code !== result.code ||
          install.home !== null || install.epoch !== null || install.repairCommand !== null)) throw unverified();
      if (result.code === 1) {
        if (!isProvisionFailureReason(result.reason) || (install ? install.value !== null : result.reason !== "legacy-pair-present")) throw unverified();
        return { code: 1, reason: result.reason, releaseHash, value: null };
      }
      const value = install?.value;
      if (!isProvisionSuccessReason(result.reason) || result.releaseHash !== releaseHash || result.contextDigest !== contextDigest ||
          !value || typeof value !== "object" || Array.isArray(value) || typeof value.hostingReady !== "boolean" ||
          value.hostingReady !== (result.reason === "installed")) throw unverified();
      const { hostingReady, privateModeRepairs } = value, permissionTightenings = value.permissionTightenings ?? null;
      if (permissionTightenings !== null && !isPermissionTighteningCount(permissionTightenings) ||
          privateModeRepairs !== undefined && !isAgentModeRepairs(privateModeRepairs)) throw unverified();
      return { code: 0, reason: result.reason, releaseHash, value: { hostingReady, permissionTightenings,
        installedCli: provisionReleasePaths(paths.npmPrefix, releaseHash).cli, ...(privateModeRepairs !== undefined ? { privateModeRepairs } : {}) } };
    }) ?? null;
  } catch { throw unverified(); }
}

function withCheckedConfiguration<T>(root: string, work: () => T): Promise<T> {
  return withProvisionConfiguration(root, () => configurationEvidence(work)).catch(error => {
    const lock = error && typeof error.code === "string" && (/^lock-/.test(error.code) || error.code === "invalid-lock-ticket");
    const reason = lock ? "provision-lock-unavailable" : error.message;
    throw Object.assign(new Error(reason), { code: reason });
  });
}

export async function runProvisionCli(input: ProvisionCliRequest, io: ProvisionCliIO, options: ProvisionCliOptions = {}): Promise<Outcome<ProvisionResult>> {
  let operationId = input.operationId ?? "", reservedForRun: EnrollmentReservation | undefined;
  const refused = (code: 1 | 2 | 3, reason: string): Outcome<ProvisionResult> => ({ code, reason, operationId, home: null, epoch: null, repairCommand: null, value: null });
  const retryEnrollment = () => io.err(`Repeat spider roam enroll ${input.target} with the original options and --operation-id ${operationId}.\n`);
  const { node, coreUnit } = input;
  const hasOverrides = node !== undefined || coreUnit !== undefined;
  const overrides = { ...(node === undefined ? {} : { node }), ...(coreUnit === undefined ? {} : { coreUnit }) };
  try {
    const paths = input.enroll && parseEnrollmentPaths(input.enroll);
    if ((input.enroll || input.abandon) && (!validEnrollmentAlias(input.target) || input.skills?.length || input.consentedProviders?.length ||
          input.noSettings || input.replaceCorePin || input.allowRunningPi || input.consent !== null || hasOverrides) ||
        node !== undefined && !validProvisionPath(node) || coreUnit !== undefined && !validProvisionCoreUnit(coreUnit) ||
        input.enroll && (!paths || !input.useDestinationAuth || input.release !== undefined && !validProvisionPath(input.release) ||
          input.operationId !== undefined && !validProvisionOperationId(input.operationId)) ||
        input.abandon && (input.enroll || input.yes || input.release !== undefined || input.operationId !== undefined || input.useDestinationAuth)) {
      operationId = "";
      return refused(2, "invalid-arguments");
    }
    if (paths) assertEnrollmentAlias(input.target);
    const initial = readLocalIdentity(input.root);
    if (initial.role !== "hub") throw new Error("provision-requires-hub");
    // Enrollment probes unpinned aliases. An upgrade also replaces the pinned CLI.
    if (initial.peerPolicySha256 !== undefined && !input.abandon) throw new Error("provision-peer-policy");
    if (input.abandon) {
      operationId = await abandonEnrollment(input.root, input.target);
      await cleanAbandonedSource(operationId);
      io.out("Enrollment reservation removed. Use a new operation ID or omit it. If the box already has a claimed identity, enroll with fresh roots.\n");
      return { code: 0, reason: provisionReservationAbandoned, operationId, home: null, epoch: null, repairCommand: null, value: null };
    }
    const alias = paths ? input.target : configuredPeer(initial.peers).alias;
    return await createProvisionAliasLock(input.root)(alias, () => runLocked(paths || undefined, initial.machineId, alias));
  } catch (error) {
    if (error instanceof SelectedFilesError) {
      const files = error.files.filter(file => file.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(file));
      io.err(`${error.code}${files.length ? ` (${files.join(", ")})` : ""}.\n`);
      return refused(1, error.code);
    }
    const message = error instanceof Error ? error.message : "";
    const named = /^(?:provision-|copilot-auth-|release-|installed-build-|invalid-provision-)[a-z-]+$/.test(message) ? message
      : message === "Operation ID already has different arguments" ? "provision-operation-arguments-changed" : "provision-unavailable";
    const lockCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
    const lockPending = /^lock-/.test(lockCode) || lockCode === "invalid-lock-ticket";
    const enrollAction = !!input.enroll || !!input.abandon;
    const uncertain = lockPending || ["provision-core-unverified", "provision-revocations-unverified",
      "provision-peer-publication-unconfirmed", "provision-enrollment-replay-unverified"].includes(named);
    const reason = lockPending ? "provision-lock-unavailable" : message === "machine-revoked" ? message : named;
    const detail = error instanceof PeerPublicationConflict ? error.detail
      : error instanceof ConfiguredPeerCoreError ? configuredCoreDetail(error)
      : error instanceof ForgottenEnrollmentAlias && validEnrollmentAlias(error.peer.alias)
        ? `To reuse this alias, run spider roam remove ${error.peer.alias} --from ${error.peer.machineId}.`
      : reason === "provision-reservation-import-conflict" ? "Inspect roam/setup-peer.json. Its contents differ from the imported file."
      : reason === "provision-revocations-unverified" ? "Cannot verify peer revocations. Inspect roam/journal.db."
      : reason === "provision-enrollment-replay-unverified" ? "Cannot verify the saved enrollment result. Inspect roam/journal.db."
      : reason === "provision-enroll-requires-enabled-hub" ? "Enable roaming on the Mac hub before enrolling a box."
      : reason === "provision-pinned-look-missing" || reason === "provision-pinned-look-changed"
        ? `The saved look is ${reason.endsWith("missing") ? "missing" : "changed or unsafe"}. Restore the original private look.json from a backup and retry with the same operation ID.${enrollAction ? " If it cannot be restored, follow the enrollment recovery guidance before starting over." : " If it cannot be restored, start a new upgrade with a new operation ID."}`
      : reason === "provision-look-too-large" ? "The staged look exceeds the agent byte limit. Reduce the size of the hub look and retry."
      : reason === "release-archive-pi-pin-missing" ? "The selected archive has no exact pi pin in its roam bundle. Choose a matching release."
      : reason === "release-archive-pi-pin-mismatch" ? "The selected archive's pi pin differs from the running build. Use the matching Spider build or choose a matching release."
      : reason === "provision-requires-hub" ? "Run this command on the Mac hub."
      : reason === "provision-peer-not-managed" ? "Use --node or --core-unit here only for an enrolled box." : undefined;
    io.err(`${reason}.${detail ? ` ${detail}` : ""}\n`);
    if (enrollAction) {
      let saved;
      try { saved = openPeerReservations(input.root).get(input.target); }
      catch { /* Do not print an unverified reservation. */ }
      if (saved && saved.alias === input.target) {
        operationId = saved.operationId;
        if (["provision-enrollment-conflict", "provision-core-changed", "provision-abandon-refused", "provision-pinned-look-missing", "provision-pinned-look-changed"].includes(reason)) {
          reportEnrollmentRecovery(input.root, saved, reason, io.err);
        }
      }
      if (operationId) io.err(`Operation: ${operationId}\n`);
      if (input.enroll && operationId) {
        if (reason === "machine-revoked") io.err("This identity was forgotten. Retrying enrollment cannot restore it.\n");
        else if (uncertain || reason === "release-arguments-changed" || reason === "provision-operation-arguments-changed" && saved) retryEnrollment();
      }
    }
    return refused(uncertain ? 3 : 1, reason);
  } finally {
    if (reservedForRun) try {
      const current = openPeerReservations(input.root).get(reservedForRun.alias);
      if (!equal(current, reservedForRun)) {
        // Staging may have raced the abandon command's cleanup. A missing
        // journal is not proof that the reservation was removed.
        assertProvisionPeerActive(input.root, reservedForRun.hubMachineId);
        await cleanAbandonedSource(reservedForRun.operationId);
      }
    } catch { /* Leave staged evidence if the reservation cannot be verified. */ }
  }
  async function cleanAbandonedSource(id: string): Promise<void> {
    try { await removeProvisionSource(input.root, id); }
    catch { io.err(`Cannot remove the staged release for operation ${id}.\n`); }
  }
  async function checkSuppliedRelease(releaseHash: string, maximum: number): Promise<void> {
    if (!input.release) return;
    const supplied = await pinProvisionRelease(input.release, maximum);
    try { if (supplied.sha256 !== releaseHash) throw new Error("release-arguments-changed"); }
    finally { supplied.bytes.fill(0); }
  }
  async function replayWhileDisabled(paths: EnrollmentPaths, config: RoamConfig): Promise<Outcome<ProvisionResult> | null> {
    const replay = await withProvisionConfiguration(input.root, () => {
      let saved;
      try { saved = openPeerReservations(input.root).get(input.target); }
      catch { throw new Error("provision-enrollment-replay-unverified"); }
      if (!saved) return null;
      const completed = readCompletedEnrollment(input.root, saved);
      if (!completed) return null;
      operationId = saved.operationId;
      const revoked = readProvisionRevocations(input.root, [saved.machineId, config.machineId]);
      if (revoked.has(saved.machineId)) {
        if (config.peers.some(peer => peer.alias === saved.alias && peer.machineId === saved.machineId)) throw new ForgottenEnrollmentAlias(saved);
        throw new Error("machine-revoked");
      }
      if (revoked.has(config.machineId)) throw new Error("machine-revoked");
      if (saved.alias !== input.target || input.operationId !== undefined && input.operationId !== saved.operationId || !equal(saved.paths, paths)) {
        throw new Error("provision-enrollment-conflict");
      }
      return { saved, completed };
    });
    if (!replay) return null;
    const { saved, completed: { code, reason, value, releaseHash } } = replay;
    await checkSuppliedRelease(releaseHash, config.limits.agentBytes);
    if (code === 0) {
      reportPermissionTightening(value.permissionTightenings, io.out);
      io.out(`${reason}\n`);
    } else if (reason === "consent-refused") reportDeclinedProvision(saved, io.err);
    else if (reason === "release-differs") io.err("This box already runs another build from a fleet deploy. Update it with spider roam deploy.\n");
    else if (reason === "legacy-pair-present") reportLegacyPairRefusal(reason, io.err);
    else {
      io.err(`${reason}.\n`);
      reportFreshEnrollment(saved, io.err);
    }
    return { code, reason, operationId, value, home: null, epoch: null, repairCommand: null };
  }
  function configuredPeer(peers: readonly Peer[]): Peer {
    const candidates = peers.filter(peer => peer.alias === input.target || peer.machineId === input.target);
    if (candidates.length !== 1) throw new Error("provision-target-unavailable");
    return candidates[0];
  }

  async function runLocked(paths: EnrollmentPaths | undefined, hubMachineId: string, alias: string): Promise<Outcome<ProvisionResult>> {
    const config = readLocalIdentity(input.root);
    if (config.role !== "hub" || config.machineId !== hubMachineId) throw new Error("provision-requires-hub");
    if (config.peerPolicySha256 !== undefined) throw new Error("provision-peer-policy");
    if (paths && !config.enabled) {
      const replay = await replayWhileDisabled(paths, config);
      if (replay) return replay;
      throw new Error("provision-enroll-requires-enabled-hub");
    }
    const configured = paths ? undefined : configuredPeer(config.peers);
    if (!paths && configured?.alias !== alias) throw new Error("provision-target-unavailable");
    io.out(`${paths ? "Enrollment" : "Upgrade"} installs and verifies the release without changing the box's roaming service.${config.enabled ? "" : " The hub is disabled, so box participation remains disabled."}\n`);
    const tty = options.tty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!tty && !(input.yes && (input.useDestinationAuth || input.consent === "copilot-auth"))) throw new Error("provision-consent-required");
    // Rollup embeds only the pin. The manifest branch is for unbundled source.
    const boxPiPin = import.meta.spiderBoxPiPin;
    const runningPi = boxPiPin === undefined ? manifest.devDependencies?.["@earendil-works/pi-coding-agent"]
      : boxPiPin.slice("spider-box-pi-pin:".length);
    if (!isExactPiVersion(runningPi)) throw new Error("release-pi-pin-invalid");
    let enrollment: EnrollmentReservation | undefined, herdr: ReturnType<typeof loadHerdrConfig> | undefined;
    if (paths) {
      herdr = loadHerdrConfig(input.root);
      try { reservedForRun = enrollment = await reserveEnrollment(input, paths, herdr.core.binary); }
      catch (error) {
        if (error instanceof Error && error.message === "provision-enroll-requires-enabled-hub") {
          const replay = await replayWhileDisabled(paths, readLocalIdentity(input.root));
          if (replay) return replay;
        }
        throw error;
      }
      operationId = enrollment.operationId;
    }
    const agentRoot = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    operationId = enrollment?.operationId ?? input.operationId ?? randomUUID();
    if (!validProvisionOperationId(operationId)) throw new Error("invalid-provision-operation");
    const installOperationId = `${operationId}-install`;
    const managed = enrollment ? null : await withProvisionConfiguration(input.root, () => configurationEvidence(() => {
      const live = readLocalIdentity(input.root);
      if (live.machineId !== config.machineId || !equal(configuredPeer(live.peers), configured)) throw new Error("provision-target-unavailable");
      const store = openPeerReservations(input.root);
      if (hasOverrides) {
        store.importLegacy();
        if (!store.get(alias)) throw new Error("provision-peer-not-managed");
      }
      store.bindAttempt({ alias, machineId: configured!.machineId, mode: "ordinary", operationId, installOperationId });
      return store.get(alias);
    }));
    const journal = openJournal(join(input.root, "roam", "journal.db"));
    const outerActions = journal.read(operationId);
    const completed = outerActions.find(row => row.action === "provision-completed")?.result;
    const savedRefusal = outerActions.find(row => row.action === "done")?.result.code === 1;
    const refusalRequest = savedRefusal ? outerActions.find(row => row.action === "provision-terminal-request")?.result : undefined;
    const savedRequest = completed ?? refusalRequest;
    const done = journal.read(installOperationId).find(row => row.action === "done")?.result;
    const replay = !!completed || !!enrollment && done?.code === 0;
    if (savedRefusal && (!refusalRequest || completed) || savedRequest && (typeof savedRequest.releaseHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(savedRequest.releaseHash) || typeof savedRequest.contextDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(savedRequest.contextDigest) || savedRequest.installOperationId !== installOperationId) ||
        replay && (done?.code !== 0 || done.operationId !== installOperationId || !isProvisionSuccessReason(done.reason) ||
        !done.value || typeof done.value !== "object" || Array.isArray(done.value) || typeof done.value.hostingReady !== "boolean" ||
        done.value.permissionTightenings != null && !isPermissionTighteningCount(done.value.permissionTightenings))) throw new Error("invalid-journal-result");
    const pinnedAction = outerActions.find(row => row.action === "provision-look-pinned")?.result;
    if (pinnedAction && (typeof pinnedAction.digest !== "string" || !/^[a-f0-9]{64}$/.test(pinnedAction.digest) ||
        typeof pinnedAction.noSettings !== "boolean")) throw new Error("invalid-journal-result");
    if (pinnedAction && pinnedAction.noSettings !== !!input.noSettings) throw new Error("provision-operation-arguments-changed");
    const sourceDirectory = join(input.root, "roam", "provision-source", operationId);
    // JSON serialization may escape the projected keys and each of two theme files.
    const snapshotMaximum = Math.min(256 * 1024 * 1024, 6 * (config.limits.agentBytes + 2 * LOOK_THEME_MAX_BYTES) + 1024);
    let look: ProvisionLook = {}, lookDigest = pinnedAction?.digest as string | undefined;
    // Completed outer operations keep only their digest and explicit flag.
    // A child completion without an outer receipt still has its source files.
    if (!savedRequest) {
      if (lookDigest) look = readPinnedLook(sourceDirectory, snapshotMaximum, lookDigest);
      else {
        if (journal.lookupOperation(operationId)) throw new Error("provision-pinned-look-missing");
        const projected = readProvisionLook({ agentRoot, globalRoot: input.root, maximum: config.limits.agentBytes, noSettings: input.noSettings });
        look = projected.look;
        lookDigest = provisionLookDigest(look);
        for (const warning of projected.warnings) io.out(`${safe(warning)}\n`);
      }
    }
    let size: number | undefined;
    if (!input.useDestinationAuth) {
      let auth: Buffer | null;
      try { auth = readPrivateBytes(agentRoot, "auth.json", config.limits.agentBytes); } catch { throw new Error("copilot-auth-unavailable"); }
      if (!auth) throw new Error("copilot-auth-unavailable");
      try { size = previewPiAuthBytes(auth, ["github-copilot"]); }
      catch (error) {
        if (error instanceof AuthError && error.code === "unsupported-credential-command") throw new SelectedFilesError(error.code, ["auth.json"]);
        throw new Error("copilot-auth-unavailable");
      }
      finally { auth.fill(0); }
    }
    // Other selected files can contain credentials. The look is independent of
    // that selection and uses the same checks in both authentication modes.
    const selected = input.useDestinationAuth ? [] : ["settings.json", "models.json", "keybindings.json", "AGENTS.md"].filter(name => {
      if (name === "settings.json" && input.noSettings) return false;
      try { lstatSync(join(agentRoot, name)); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    });
    if (!input.useDestinationAuth) selected.push(...(input.skills ?? []).map(name => `skills/${name}`));
    const prepared = prepareProvisionSelection(agentRoot, selected, config.limits.agentBytes);
    const selectedFiles = describeSelectedFiles(prepared), selectionDigest = provisionSelectionDigest(prepared);
    const providers = [...new Set([...(input.useDestinationAuth ? [] : ["github-copilot"]), ...prepared.providers])].sort();
    for (const file of prepared.credentialFiles) file.bytes.fill(0);
    const extra = providers.filter(name => name !== "github-copilot");
    if (!input.useDestinationAuth && !tty && JSON.stringify([...(input.consentedProviders ?? [])].sort()) !== JSON.stringify(extra)) {
      io.err(`Provider consent required: ${extra.map(safe).join(", ") || "none"}.\n`);
      throw new Error("provision-provider-consent-required");
    }
    const pinned: StagedProvisionRelease = savedRequest ? { file: join(input.root, "roam", "provision-source", operationId, "release.tgz"), sha256: savedRequest.releaseHash as string }
      : await stageProvisionRelease({ root: input.root, operationId, release: input.release, maximum: config.limits.agentBytes, bundleUrl: options.bundleUrl, expectedPiPin: runningPi, recordWarning: warning => io.err(`${warning}\n`) });
    if (!savedRequest && !pinnedAction) await stageProvisionLook(sourceDirectory, look, snapshotMaximum);
    const pi = pinned.pi ?? runningPi;
    if (savedRequest) await checkSuppliedRelease(pinned.sha256, config.limits.agentBytes);
    const npmPrefix = enrollment?.paths.npmPrefix ?? posix.dirname(posix.dirname(configured!.pi));
    if (configured && !enrollment && configured.pi !== posix.join(npmPrefix, "bin", "pi")) throw new Error("provision-destination-unavailable");
    if (!enrollment && !configured?.agentDir && posix.basename(npmPrefix) !== ".local") throw new Error("provision-agent-directory-required");
    const { cli, supervisor } = provisionReleasePaths(npmPrefix, pinned.sha256);
    const peer: Peer = enrollment ? enrollmentPeer(enrollment, pinned.sha256) : { ...configured!, ...overrides, cli };
    const publication = await withProvisionConfiguration(input.root, () => configurationEvidence(() => {
      assertProvisionPeerActive(input.root, peer.machineId);
      return enrollment ? prepareEnrollmentPublicationLocked(input.root, enrollment, openPeerReservations(input.root).list(), peer)
        : prepareOrdinaryPublicationLocked(input.root, configured!, peer, operationId, overrides);
    }));
    herdr ??= loadHerdrConfig(input.root);
    const transport = createProvisionTransport({ binary: herdr.core.binary, env: process.env, enrolled: [peer] }, journal, enrollment);
    let home: string;
    try { home = peer.agentDir ? await transport.probeHome(peer) : posix.dirname(npmPrefix); }
    catch (error) {
      if (!enrollment) throw error;
      throw new Error(error && typeof error === "object" && "code" in error && error.code === "core-changed" ? "provision-core-changed" : "provision-core-unverified");
    }
    const agentDir = peer.agentDir ?? posix.join(home, ".pi", "agent");
    const destination = { home, agentDir, npmPrefix, supervisor };
    const contextDigest = createHash("sha256").update(JSON.stringify({ peer, destination, hubMachineId: config.machineId,
      agentRoot, limits: config.limits, coreUnit: peer.coreUnit, ...(enrollment ? { core: enrollment.core } : {}), ...(input.replaceCorePin ? { replaceCorePin: true } : {}), lookDigest })).digest("hex");
    const files = [...(size === undefined ? [] : [{ path: "auth.json", size, mode: 0o600 }]), ...selectedFiles];
    io.out(`Operation: ${operationId}\nRelease SHA-256: ${pinned.sha256}\n`);
    for (const file of files) io.out(`Selected ${safe(file.path)}: ${file.size} bytes, mode ${file.mode.toString(8)}. Destination: ${safe(posix.join(agentDir, file.path))}\n`);
    if (!savedRequest && !replay) presentLook(look, agentDir, peer.globalRoot, io.out);
    const request: ConsentRequest = { operationId, target: peer.alias, machineId: peer.machineId, hubMachineId: config.machineId, files, releaseHash: pinned.sha256, providers, selectionDigest, useDestinationAuth: input.useDestinationAuth, replaceCorePin: input.replaceCorePin, allowRunningPi: input.allowRunningPi,
      lookDigest, ...(enrollment ? { firstBoxContext: contextDigest } : {}), ...(hasOverrides ? { peerOverrides: overrides } : {}) };
    // An abandon can win before consent, including before either row begins.
    // Check the reservation and begin under the same short lock as abandon.
    const savedEnrollment = enrollment;
    const beginEnrollment = savedEnrollment && ((operation: Operation, pinnedLook?: { digest: string; noSettings: boolean }) => withCheckedConfiguration(input.root, () => {
      const live = readLocalIdentity(input.root);
      if (live.role !== "hub" || live.machineId !== hubMachineId || !live.enabled ||
          !equal(openPeerReservations(input.root).get(alias), savedEnrollment)) throw new Error("provision-enrollment-conflict");
      assertProvisionPeerActive(input.root, savedEnrollment.machineId);
      return journal.begin(operation, pinnedLook);
    }));
    const operation = consentOperation(request);
    const lookEvidence = lookDigest ? { digest: lookDigest, noSettings: !!input.noSettings } : undefined;
    const attempt = beginEnrollment ? await beginEnrollment(operation, lookEvidence) : journal.begin(operation, lookEvidence);
    if (savedRequest && savedRequest.contextDigest !== contextDigest) throw new Error("Operation ID already has different arguments");
    if (completed && attempt.kind !== "done" || replay && journal.lookupOperation(installOperationId)?.machineId !== peer.machineId)
      throw new Error("invalid-journal-result");
    const evidence = { installOperationId, releaseHash: pinned.sha256, contextDigest };
    const finish = (receipt: ProvisionTerminalReceipt): boolean => {
      try {
        if (receipt.code === 1 && !journal.read(operationId).some(row => row.action === "provision-terminal-request")) {
          // A denied prompt may have no consent record. Keep the release and context for exact refusal replay.
          journal.record(operationId, "provision-terminal-request", evidence);
        }
        journal.finishProvision(operationId, receipt);
        return true;
      } catch { return false; }
    };
    const finishUnconfirmed = () => {
      io.err(`provision-completion-unconfirmed. Retry ${enrollment ? "enrollment" : "the upgrade"} with the original operation ID.\n`);
      return { ...refused(3, "provision-completion-unconfirmed"), operationId: enrollment ? operationId : installOperationId };
    };
    if (attempt.kind === "done" && attempt.result?.code !== 0) {
      const saved = attempt.result;
      if (!refusalRequest || saved?.code !== 1 || saved.operationId !== operationId || saved.installOperationId !== installOperationId ||
          !isProvisionFailureReason(saved.reason)) throw new Error("invalid-journal-result");
      await removeProvisionSource(input.root, operationId);
      if (saved.reason === "consent-refused") reportDeclinedProvision(enrollment, io.err);
      else if (saved.reason === "pi-in-use") reportPiInUse(peer.alias, io.err);
      else if (saved.reason === "release-differs") io.err("This box already runs another build from a fleet deploy. Update it with spider roam deploy.\n");
      else if (enrollment && saved.reason !== "legacy-pair-present") {
        io.err(`${saved.reason}.\n`);
        reportFreshEnrollment(enrollment, io.err);
      } else io.err(`${saved.reason}. Start a new upgrade attempt with a new operation ID.\n`);
      return { ...refused(1, saved.reason), operationId: enrollment ? operationId : installOperationId };
    }
    if (replay) {
      let pairReason: ReturnType<typeof legacyPairRefusal>;
      try {
        const observed = await inventory(peer, transport.transport, { timeoutMs: config.limits.controlMs, maxBytes: config.limits.replyBytes,
          legacyHome: home, ...(peer.coreUnit ? { coreUnit: peer.coreUnit } : {}) });
        pairReason = legacyPairRefusal(observed.legacyPairs);
      } catch { pairReason = "legacy-pair-unverified"; }
      if (pairReason) { reportLegacyPairRefusal(pairReason, io.err); return refused(1, pairReason); }
      const repairs = (done!.value as Record<string, unknown>).privateModeRepairs;
      if (repairs !== undefined && !isAgentModeRepairs(repairs, home, agentDir)) throw new Error("invalid-journal-result");
      if (publication) await verifyProvisionPublication(input.root, peer, enrollment);
      if (!enrollment) {
        try { await setProvisionParticipation({ root: input.root, hubMachineId: config.machineId, peer, ready: null, journal, transport }); }
        catch { io.err("provision-participation-unconfirmed. Retry the upgrade or run spider roam disable.\n"); return refused(3, "provision-participation-unconfirmed"); }
      }
      if (!isProvisionSuccessReason(done!.reason) || !finish({ code: 0, reason: done!.reason, ...evidence })) return finishUnconfirmed();
      await removeProvisionSource(input.root, operationId);
      const saved = done!.value as { hostingReady: boolean; permissionTightenings?: number | null };
      const permissionTightenings = saved.permissionTightenings ?? null;
      reportPermissionTightening(permissionTightenings, io.out);
      io.out(`${safe(done!.reason as string)}\n`);
      if (!enrollment) reportDestinationEnable(peer.alias, io.out);
      return { code: 0, reason: done!.reason as string, operationId: enrollment ? operationId : done!.operationId as string, home: null, epoch: null, repairCommand: null,
        value: { hostingReady: saved.hostingReady, permissionTightenings, ...(enrollment ? { installedCli: peer.cli } : {}), ...(repairs !== undefined ? { privateModeRepairs: repairs } : {}) } };
    }
    let shownSettings: { fingerprint: string | null; keys: readonly string[] } = { fingerprint: null, keys: [] };
    const ports = createProductionProvisionPorts({ enrollment, beginInstall: beginEnrollment, persistPeer: updated => publication
      ? publishProvisionPeer(input.root, publication, enrollment) : persistProvisionPeer(input.root, updated, undefined, configured), root: input.root, hubMachineId: config.machineId, peer, operationId: `${operationId}-install`, transport, journal, limits: config.limits,
      source: { agentRoot, releaseFile: pinned.file, piProviders: input.useDestinationAuth ? [] : ["github-copilot"] }, destination,
      release: { pi, intercom: "spider-owned", spiderSha256: pinned.sha256, nodeRange: "22.23.4 || 26.4.0" },
      async present(preview) { shownSettings = { fingerprint: preview.settingsFingerprint, keys: [...preview.settingsKeys] }; presentInventory(preview, io.out); },
      async confirm() { return confirmProvision(journal, { ...request, settingsFingerprint: shownSettings.fingerprint, settingsKeys: shownSettings.keys },
        { tty, yes: input.yes, consent: input.consent, consentedProviders: input.consentedProviders, actor: userInfo().username, now: Date.now,
        recordConsent: record => withCheckedConfiguration(input.root, () => {
          const live = readLocalIdentity(input.root);
          if (live.role !== "hub" || live.machineId !== hubMachineId) throw new Error("provision-enrollment-conflict");
          if (enrollment) {
            if (!live.enabled) throw new Error("provision-enrollment-conflict");
            openPeerReservations(input.root).recordConsent(enrollment, record);
          } else {
            assertProvisionPeerActive(input.root, peer.machineId);
            if (!equal(configuredPeer(live.peers), configured)) throw new Error("provision-target-unavailable");
            record();
          }
        }),
        async ask(text) { if (options.ask) return options.ask(text); const readline = createInterface({ input: process.stdin, output: process.stdout }); try { return await readline.question(text); } finally { readline.close(); } } }); },
      async report(rows) { for (const row of rows) io.out(`${safe(row.reason)}\n`); },
      async resources() { throw new Error("Local resource probes are not used for provisioning"); }, async bootId() { throw new Error("Local boot probes are not used for provisioning"); },
    });
    const result = enrollment ? await installFreshPeer({ reservation: enrollment, releaseHash: pinned.sha256,
      expectedFiles: selectedFiles, expectedSelectionDigest: selectionDigest, look }, ports)
      : await provision({ operation: { id: installOperationId, kind: "provision", machineId: peer.machineId, expectedEpoch: null, args: {} },
      peer, selected, replaceCorePin: input.replaceCorePin, allowRunningPi: input.allowRunningPi, includeAuth: !input.useDestinationAuth, requireDestinationAuth: input.useDestinationAuth, confirmedProviders: providers, expectedAuthBytes: size, expectedFiles: selectedFiles, expectedSelectionDigest: selectionDigest, look }, ports);
    const lostReservation = savedEnrollment && result.code !== 0 && configurationEvidence(() =>
      !equal(openPeerReservations(input.root).get(alias), savedEnrollment));
    if (lostReservation) throw new Error("provision-enrollment-conflict");
    if (enrollment && result.reason === "core-changed") throw new Error("provision-core-changed");
    if (enrollment && result.reason === "core-unavailable") throw new Error("provision-core-unverified");
    if (enrollment && ["provision-enrollment-conflict", "machine-revoked"].includes(result.reason)) throw new Error(result.reason);
    const replaced = journal.read(`${operationId}-install`).find(row => row.action === "core-pin-replaced")?.result;
    if (replaced && typeof replaced.oldCoreId === "string" && typeof replaced.newCoreId === "string") {
      const hash = (id: string) => createHash("sha256").update(id).digest("hex");
      io.out(`Core pin replaced. Previous identity SHA-256: ${hash(replaced.oldCoreId)}. New identity SHA-256: ${hash(replaced.newCoreId)}.\n`);
    }
    const target = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/.test(peer.alias) ? peer.alias : peer.machineId;
    if (!enrollment && ["core-pin-changed", "core-pin-conflict", "core-pin-in-use"].includes(result.reason)) {
      const retry = `spider roam upgrade ${target} --replace-core-pin`;
      io.err("Finish or undo moves and move homes off the box first. Run spider roam disable on the hub and locally on the box.\n");
      io.err("If an owned legacy supervisor is still active, follow the approved old-release stop procedure in docs/guide/roaming-upgrade.md#stop-an-owned-legacy-supervisor.\n");
      io.err(`Then run ${retry} on the hub with the same authentication options.\n`);
      reportDestinationEnable(peer.alias, io.err);
    }
    if (result.reason === "pi-in-use") reportPiInUse(peer.alias, io.err);
    if (result.reason === "release-differs") io.err("This box already runs another build from a fleet deploy. Update it with spider roam deploy.\n");
    if (result.reason === "invalid-destination-settings") io.err("Destination Pi settings.json is not a JSON object. Left it unchanged.\n");
    if (result.reason === "core-pin-check-unavailable") io.err("Cannot inspect the hub configuration or global store. Run spider roam doctor on the hub before retrying.\n");
    if (result.reason === "legacy-pair-present" || result.reason === "legacy-pair-unverified" || result.reason.startsWith("legacy-pair-unverified-")) reportLegacyPairRefusal(result.reason, io.err);
    if (result.reason === "destination-permissions-unsafe" && result.repairCommand) {
      io.err(`Unsafe permissions on ${safe(peer.alias)}. On the box, run ${result.repairCommand}.\n`);
    }
    const disposition = result[provisionDisposition];
    if (result.code === 0 && (disposition === "terminal" || journal.read(installOperationId).some(row => row.action === "done" && row.result.code === 0))) {
      if (!isProvisionSuccessReason(result.reason) || !finish({ code: 0, reason: result.reason, ...evidence })) return finishUnconfirmed();
      await removeProvisionSource(input.root, operationId);
    } else if (result.code === 1 && disposition === "terminal") {
      if (!isProvisionFailureReason(result.reason) || !finish({ code: 1, reason: result.reason, installOperationId })) return finishUnconfirmed();
      await removeProvisionSource(input.root, operationId);
    }
    if (result.reason === "release-pending" && !enrollment) {
      const repairCommand = `spider roam upgrade ${target} --operation-id ${operationId}`;
      io.err(`Installation is still finishing on ${safe(peer.alias)}. Rerun ${repairCommand} with the same options to confirm.\n`);
      return { ...result, repairCommand };
    }
    if (result.reason === "npm-not-found") {
      io.err(`Cannot find npm at ${safe(posix.join(posix.dirname(peer.node), "npm"))} on ${safe(peer.alias)}. Install npm next to Node.\n`);
      if (managed) io.err(`To change the Node path, run spider roam upgrade ${target} --node <path> with the same authentication options and a new operation ID.\n`);
      else if (enrollment) io.err("Check the executable you passed to --node.\n");
      else io.err("To change the Node path for a manually configured box, update its peer entry. Retry with a new operation ID.\n");
    }
    if (result.reason === "npm-install-failed") {
      io.err(`The destination's ${safe(posix.join(peer.globalRoot, "roam", "provision", `${operationId}-install`, "release-receipt.json"))} contains structured npm failure details.\n`);
      if (!enrollment) io.err("Fix the installation error, then retry with a new operation ID.\n");
    }
    if (!enrollment && ["peer-core-unit-required", "peer-core-unit-ambiguous"].includes(result.reason)) {
      io.err(managed ? `Run spider roam upgrade ${target} --core-unit <unit> with the same authentication options and a new operation ID.\n`
        : "Set coreUnit on this destination's peer entry in the hub roaming config, then retry.\n");
    }
    if (result.code === 0 && result.value) reportPermissionTightening(result.value.permissionTightenings, io.out);
    if (result.code === 1 && disposition === "terminal" && result.reason === "consent-refused") reportDeclinedProvision(enrollment, io.err);
    else {
      const message = result.reason === "sqlite-shim-guard-required" ? SQLITE_SHIM_GUARD_REQUIRED_MESSAGE
        : result.reason === "sqlite-shim-pin-required" ? SQLITE_SHIM_PIN_REQUIRED_MESSAGE
        : isAgentModeRefusal(result.reason)
          ? result.reason.replace(/then reprovision\.$/, `then retry ${enrollment ? "enrollment" : "the upgrade"}.`) : result.reason;
      (result.code === 0 ? io.out : io.err)(`${safe(message)}\n`);
    }
    if (result.code === 0 && !enrollment) reportDestinationEnable(peer.alias, io.out);
    if (!enrollment) return result;
    if (result.reason === "machine-mismatch") reportFreshEnrollment(enrollment, io.err, true);
    else if (result.code === 1 && disposition === "terminal" && result.reason !== "consent-refused" && result.reason !== "legacy-pair-present") {
      reportFreshEnrollment(enrollment, io.err);
    }
    const uncertain = result.code === 3 || ["machine-not-found", "machine-ambiguous", "cli-timeout", "cli-aborted",
      "cli-exit", "spawn-error", "reply-too-large", "invalid-reply", "provision-lock-unavailable"].includes(result.reason);
    if (uncertain) retryEnrollment();
    return { ...result, code: uncertain ? 3 : result.code, operationId,
      repairCommand: result.reason === "destination-permissions-unsafe" ? result.repairCommand : null,
      value: result.code === 0 && result.value ? { ...result.value, installedCli: peer.cli } : null };
  }
}
