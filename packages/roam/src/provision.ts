import { createHash } from "node:crypto";
import { basename, dirname, posix } from "node:path";
import type { JsonObject } from "@spider/db-core/roam/types";
import type { Peer } from "./contracts";
import type { AgentDirectoryProbe, ProvisionFailureReason, ProvisionInstallOutcome, ProvisionPorts, ProvisionRequest, ProvisionResult } from "./provision-contracts";
import { isProvisionFailureReason, LEGACY_PAIR_INVENTORY_FAILURES, MISSING_NODE_TYPE_STRIPPING_MESSAGE, provisionDisposition, TARGET_SETUP_LOAD_FAILED, VerifiedReleaseFailure } from "./provision-contracts";
import { AuthError, copyPiAuth, hasProvisionConsent, previewPiAuthBytes } from "./auth";
import { inventory } from "./inventory";
import { isMachineId } from "./machine-id";
import { formatTargetSetupLoadFailure, isProvisionAction, isProvisionCause } from "./provision-remote-script";
import { doctorPeer } from "./resource-doctor";
import { isExactPiVersion } from "./release-request";
import { provisionLookDigest } from "./provision-look";
import { describeSelectedFiles, prepareSelectedFiles, readPrivateBytes, selectedSettingsDigests, SelectedFilesError } from "./selected-files";
import type { PreparedFiles, SelectedFileMetadata } from "./selected-files";
import { destinationPermissionPath, isPermissionTighteningCount, permissionRepairCommand, permissionTreeRoot, isAgentModeFailure, isInstallModeFailure, isAgentModeRepairs, agentModeRefusal } from "./provision-permissions";

function selectedFileDigests(selected: PreparedFiles) {
  return [...selected.files, ...selected.credentialFiles].map(file => ({ path: file.path, mode: file.mode,
    sha256: createHash("sha256").update(file.bytes).digest("hex") })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
export function provisionSelectionDigest(selected: PreparedFiles): string {
  return createHash("sha256").update(JSON.stringify(selectedFileDigests(selected))).digest("hex");
}
function result(operationId: string, code: 0 | 1 | 2 | 3, reason: string, value: ProvisionResult | null,
    disposition: "terminal" | "pending" = code === 0 ? "terminal" : "pending"): ProvisionInstallOutcome {
  return Object.defineProperty({ code, reason, operationId, home: null, epoch: null, repairCommand: null, value },
    provisionDisposition, { value: disposition });
}
export function legacyPairRefusal(status: unknown): "legacy-pair-present" | "legacy-pair-unverified" | typeof LEGACY_PAIR_INVENTORY_FAILURES[keyof typeof LEGACY_PAIR_INVENTORY_FAILURES] | null {
  if (status === "legacy-upgrade-ready") return null;
  if (typeof status === "string" && Object.hasOwn(LEGACY_PAIR_INVENTORY_FAILURES, status))
    return LEGACY_PAIR_INVENTORY_FAILURES[status as keyof typeof LEGACY_PAIR_INVENTORY_FAILURES];
  return status === "legacy-upgrade-blocked" ? "legacy-pair-present" : "legacy-pair-unverified";
}
function inside(home: string, path: string): boolean {
  return typeof path === "string" && path.length <= 4096 && posix.isAbsolute(path) && posix.normalize(path) === path &&
    !/[\u0000-\u001f\u007f]/.test(path) && (path === home || path.startsWith(`${home}/`));
}
function validProviders(value: readonly string[]): boolean {
  return Array.isArray(value) && value.length <= 64 && value.every(name => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(name)) &&
    new Set(value).size === value.length;
}
function validate(input: ProvisionRequest, ports: ProvisionPorts): void {
  const peer = input?.peer, op = input?.operation, destination = ports?.destination;
  if (!peer || !op || !destination || !isMachineId(ports.hubMachineId) || !isMachineId(peer.machineId) || op.machineId !== peer.machineId || op.kind !== "provision" ||
      typeof op.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(op.id) || op.expectedEpoch !== null ||
      typeof peer.alias !== "string" || !peer.alias || peer.alias.trim() !== peer.alias || /[\u0000-\u001f\u007f]/.test(peer.alias) ||
      typeof peer.node !== "string" || !posix.isAbsolute(peer.node) || /[\u0000-\u001f\u007f]/.test(peer.node) ||
      input.replaceCorePin !== undefined && typeof input.replaceCorePin !== "boolean" ||
      typeof input.includeAuth !== "boolean" || !validProviders(input.confirmedProviders) || !validProviders(ports.source?.piProviders) ||
      !input.includeAuth && input.confirmedProviders.length !== 0 || !Array.isArray(input.selected) ||
      input.expectedFiles !== undefined && !Array.isArray(input.expectedFiles) ||
      input.expectedSelectionDigest !== undefined && !/^[a-f0-9]{64}$/.test(input.expectedSelectionDigest) ||
      input.expectedAuthBytes !== undefined && (!input.includeAuth || !Number.isSafeInteger(input.expectedAuthBytes) || input.expectedAuthBytes < 1 || input.expectedAuthBytes > ports.limits.agentBytes)) throw new Error("invalid-provision-request");
  const home = destination.home;
  if (typeof home !== "string" || !posix.isAbsolute(home) || posix.normalize(home) !== home || home === "/" || home.split("/")[1] === "Users") {
    throw new Error("invalid-provision-destination");
  }
  if (destination.agentDir !== (peer.agentDir ?? posix.join(home, ".pi/agent"))) throw new Error("custom-agent-directory-unsupported");
  if (![destination.agentDir, destination.npmPrefix, destination.supervisor, peer.globalRoot, peer.pi, peer.cli].every(path => inside(home, path)) ||
      !inside(destination.npmPrefix, peer.pi) || !inside(destination.npmPrefix, peer.cli) || !inside(destination.npmPrefix, destination.supervisor)) {
    throw new Error("invalid-provision-destination");
  }
  if (!/^[a-f0-9]{64}$/.test(ports.release.spiderSha256) || !isExactPiVersion(ports.release.pi) || ports.release.intercom !== "spider-owned" ||
      ports.release.nodeRange !== "22.23.4 || 26.4.0") throw new Error("invalid-release");
}
function safeReason(error: unknown): string {
  if (error instanceof AuthError && error.code === "unsupported-credential-command") return `${error.code} (auth.json)`;
  if (error instanceof SelectedFilesError) {
    if (error.code === "invalid-destination-settings" || error.code === "settings-preview-changed" || error.code === "destination-permissions-unsafe") return error.code;
    const files = error.files.filter(file => typeof file === "string" && file.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(file));
    return files.length ? `${error.code} (${files.join(", ")})` : error.code;
  }
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "provision-failed" && error instanceof Error && error.message === MISSING_NODE_TYPE_STRIPPING_MESSAGE) {
    return `provision-failed (${MISSING_NODE_TYPE_STRIPPING_MESSAGE})`;
  }
  const details = error && typeof error === "object" && "details" in error ? error.details : undefined;
  if (code === TARGET_SETUP_LOAD_FAILED) {
    return formatTargetSetupLoadFailure(details && typeof details === "object" && "cause" in details && isProvisionCause(details.cause)
      ? details.cause : undefined);
  }
  if (code === "provision-failed" && details && typeof details === "object" && "action" in details && isProvisionAction(details.action)) {
    const cause = "cause" in details && isProvisionCause(details.cause) ? details.cause : undefined;
    return cause ? `provision-failed (${details.action}: ${"errno" in cause ? cause.errno : cause.name})`
      : `provision-failed (${details.action})`;
  }
  if (code === "release-in-progress" && details && typeof details === "object" && "blockingOperationId" in details &&
      typeof details.blockingOperationId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(details.blockingOperationId)) {
    return `release-in-progress (${details.blockingOperationId})`;
  }
  const allowed = new Set(["missing-prerequisite","invalid-config", "core-pin-required", "core-pin-invalid", "core-pin-conflict", "core-pin-changed", "core-pin-in-use", "core-pin-check-unavailable", "core-pin-busy",  "machine-mismatch", "unsafe-identity", "core-changed", "core-unavailable", "machine-not-found",
    "machine-ambiguous", "cli-timeout", "destination-auth-missing", "destination-auth-unsafe", "consent-required", "invalid-auth", "unsafe-auth", "provider-unavailable", "unsupported-credential-command",
    "auth-cleanup-pending", "auth-install-failed", "auth-preview-changed", "invalid-destination-settings", "settings-preview-changed", "settings-preview-failed", "invalid-settings-preview", "unsafe-destination",
    "release-digest-mismatch", "invalid-release-path", "core-unit-required", "peer-core-unit-required", "peer-core-unit-ambiguous", "provider-consent-required", "credential-file-requires-consent",
    "enrollment-conflict", "unsafe-enrollment", "enrollment-identity-mismatch", "enrollment-publication-pending", "invalid-enrollment",
    "release-pending", "release-launch-failed", "release-arguments-changed", "operation-arguments-changed", "short-write-pending", "release-evidence-unavailable", "release-evidence-unfiltered", "release-in-progress",
    "installer-interrupted", "release-abandoned", "release-install-failed", "command-failed", "npm-not-found", "npm-install-failed", "release-hash-mismatch", "incomplete-release", "pi-version-mismatch", "published-release-mismatch", "release-install-busy",
    "chunk-mismatch", "cli-aborted", "cli-exit", "invalid-chunk", "invalid-chunks", "invalid-file", "invalid-providers", "invalid-provision-reply",
    "invalid-release", "invalid-release-receipt", "invalid-request", "invalid-switchover-journal", "machine-not-enrolled", "missing-hc",
    "missing-switchover-backup", "sqlite-shim-guard-required", "sqlite-shim-pin-required", "peer-invalidated", "process-identity-unavailable", "release-launch-uncertain", "reply-too-large", "selection-not-allowed",
    "spawn-error", "stdin-error", "too-large", "unresolved-peer", "unsafe-context", "unsafe-path", "unsafe-release", "unsafe-staging", "invalid-operation",
    "invalid-provision-options", "invalid-provision-request", "staging-cleanup-pending", "invalid-bootstrap-reply", "invalid-bootstrap-request", "invalid-bootstrap-kind",
    "invalid-byte-limit", "invalid-cli-deadline", "invalid-reply", "bootstrap-probe-failed", "agent-directory-probe-failed", "provision-transport-failed", "provision-enrollment-conflict", "provision-peer-publication-unconfirmed", "provision-lock-unavailable", "machine-revoked", "invalid-release-request",
    "destination-permissions-unsafe", "invalid-limits", "invalid-staging-name", "unknown-provision-action", "intercom-unit-unavailable",
    "intercom-unit-mismatch", "connector-not-pair-scoped", "revocation-pending", "intercom-unit-repair-unavailable", "look-settings-lock-held"]);
  if (typeof code === "string" && allowed.has(code)) return code;
  const message = error instanceof Error ? error.message : "";
  if (message === "Operation ID already has different arguments") return "operation-arguments-changed";
  return ["invalid-provision-request", "invalid-provision-destination", "custom-agent-directory-unsupported", "invalid-release", "release-digest-mismatch", "invalid-release-path",
    "core-unit-required", "peer-core-unit-required", "peer-core-unit-ambiguous", "provider-consent-required", "selected-files-changed", "settings-preview-changed", "invalid-journal-result"].includes(message) ? message : "provision-failed";
}

/** Install selected files only after a target-bound consent record exists. */
// Provisioning always handles the theme separately, even when there is no look to carry.
export function prepareProvisionSelection(sourceRoot: string, selected: readonly string[], maxBytes: number): PreparedFiles {
  return prepareSelectedFiles({ sourceRoot, selected, maxBytes, omitTheme: true });
}

export async function provision(input: ProvisionRequest, ports: ProvisionPorts): Promise<ProvisionInstallOutcome> {
  const operationId = typeof input?.operation?.id === "string" ? input.operation.id : "";
  if (!input?.peer || !isMachineId(input.peer.machineId)) return result(operationId, 1, "invalid-provision-request", null);
  try { validate(input, ports); } catch (error) { return result(operationId, 1, safeReason(error), null); }
  try { return await ports.withPeerLock(input.peer.machineId, () => provisionLocked(input, ports)); }
  catch (error) {
    const reason = safeReason(error);
    return reason === "provision-failed" ? result(operationId, 3, "provision-lock-unavailable", null) : result(operationId, 1, reason, null);
  }
}

async function provisionLocked(input: ProvisionRequest, ports: ProvisionPorts): Promise<ProvisionInstallOutcome> {
  const operationId = input.operation.id;
  const finishRefusal = (reason: ProvisionFailureReason) => {
    const outcome = result(operationId, 1, reason, null, "terminal");
    try { ports.journal.record(operationId, "done", outcome as unknown as JsonObject); }
    catch { return result(operationId, 3, "provision-completion-unconfirmed", null); }
    return outcome;
  };
  let mutated = false;
  let piChanged = false, switchState: "not-started" | "unconfirmed" | "confirmed" = "not-started";
  let credentialFiles: PreparedFiles["credentialFiles"] = [];
  try {
    validate(input, ports);
    const peer = Object.freeze({ ...input.peer });
    let agentDirectory: AgentDirectoryProbe;
    try { agentDirectory = await ports.bootstrap.probeAgentDirectory(peer, ports.destination.home); }
    catch (error) {
      const reason = safeReason(error);
      if (reason === "destination-permissions-unsafe" || reason === "unsafe-destination" && error && typeof error === "object" &&
          "details" in error && isAgentModeFailure(error.details, ports.destination.home, ports.destination.agentDir)) throw error;
      return result(operationId, 3, reason === "provision-failed" ? "agent-directory-unverified" : reason, null);
    }
    if (agentDirectory.status === "custom") return result(operationId, 1, peer.agentDir ? "agent-directory-mismatch" : "custom-agent-directory-unsupported", null);
    if (agentDirectory.status !== "default") return result(operationId, 3, "agent-directory-unverified", null);
    const look = input.look, lookDigest = provisionLookDigest(look), installLook = ports.transfer.installLook;
    if ((look.theme || look.ui) && !installLook) throw new Error("invalid-provision-request");
    const selected = prepareProvisionSelection(ports.source.agentRoot, input.selected, ports.limits.agentBytes);
    credentialFiles = selected.credentialFiles;
    if (input.expectedFiles !== undefined && JSON.stringify(describeSelectedFiles(selected)) !== JSON.stringify(input.expectedFiles) ||
        input.expectedSelectionDigest !== undefined && provisionSelectionDigest(selected) !== input.expectedSelectionDigest) throw new Error("selected-files-changed");
    if (selected.credentialFiles.length && !input.includeAuth || input.includeAuth &&
        [...selected.providers, ...ports.source.piProviders].some(provider => !input.confirmedProviders.includes(provider))) {
      throw new Error("provider-consent-required");
    }
    const settings = [...selected.files, ...selected.credentialFiles].find(file => file.path === "settings.json");
    const settingsEntries = settings ? selectedSettingsDigests(settings) : [];
    const inspectSettings = () => ports.bootstrap.previewSettings(peer, ports.destination.home, settingsEntries, ports.limits.agentBytes, agentDirectory.core, describeSelectedFiles(selected).map(file => file.path));
    const checkedSettings = await inspectSettings();
    const settingsPreview = settings ? checkedSettings : null;
    const authSize = (): number => {
      let auth: Buffer | null;
      try { auth = readPrivateBytes(ports.source.agentRoot, "auth.json", ports.limits.agentBytes); } catch { throw new AuthError("unsafe-auth"); }
      if (!auth) throw new AuthError("unsafe-auth");
      try { return previewPiAuthBytes(auth, ports.source.piProviders); } finally { auth.fill(0); }
    };
    const selectedAuthSize = input.includeAuth && ports.source.piProviders.length ? authSize() : null;
    if (input.expectedAuthBytes !== undefined && selectedAuthSize !== input.expectedAuthBytes) throw new AuthError("auth-preview-changed");
    let release: Buffer | null;
    try { release = readPrivateBytes(dirname(ports.source.releaseFile), basename(ports.source.releaseFile), ports.limits.agentBytes); }
    catch { throw new Error("invalid-release"); }
    if (!release || createHash("sha256").update(release).digest("hex") !== ports.release.spiderSha256) throw new Error("release-digest-mismatch");
    const inspectPeer = () => inventory(peer, ports.transport, { timeoutMs: ports.limits.controlMs, maxBytes: ports.limits.replyBytes,
      expectedCore: agentDirectory.core, legacyHome: ports.destination.home, ...(ports.configuredClis ? { configuredClis: ports.configuredClis } : {}),
      ...(ports.coreUnit ? { coreUnit: ports.coreUnit } : {}) });
    const observed = await inspectPeer();
    const pairRefusal = legacyPairRefusal(observed.legacyPairs);
    if (pairRefusal) {
      const disposition = pairRefusal === "legacy-pair-present" && ports.journal.lookupOperation?.(operationId) === null ? "terminal" : "pending";
      return result(operationId, 1, pairRefusal, null, disposition);
    }
    if (input.requireDestinationAuth && (checkedSettings.agentModes ? !checkedSettings.agentModes.authPresent :
        !observed.auth.pi.present || !observed.auth.pi.readable || !observed.auth.pi.modeSafe)) {
      throw Object.assign(new Error("Destination sign-in required"), { code: observed.auth.pi.present ? "destination-auth-unsafe" : "destination-auth-missing" });
    }
    if (observed.roaming.identityExists && observed.roaming.machineId !== peer.machineId) {
      throw Object.assign(new Error("Identity mismatch"), { code: "machine-mismatch" });
    }
    const coreUnit = ports.coreUnit ?? peer.coreUnit ?? observed.core.unit;
    if (!coreUnit) throw new Error("core-unit-required");
    const files = selectedFileDigests(selected);
    const digest = createHash("sha256").update(JSON.stringify({ peer, core: agentDirectory.core, selected: [...input.selected].sort(), files,
      includeAuth: input.includeAuth, ...(input.replaceCorePin ? { replaceCorePin: true } : {}), ...(input.allowRunningPi ? { allowRunningPi: true } : {}), requireDestinationAuth: input.requireDestinationAuth, selectedAuthSize, expectedAuthBytes: input.expectedAuthBytes, expectedFiles: input.expectedFiles, expectedSelectionDigest: input.expectedSelectionDigest, providers: [...input.confirmedProviders].sort(), piProviders: [...ports.source.piProviders].sort(), source: ports.source,
      destination: ports.destination, release: ports.release, limits: ports.limits, coreUnit, lookDigest })).digest("hex");
    const operation = { ...input.operation, args: { requestDigest: digest } };
    const prior = ports.beginInstall ? await ports.beginInstall(operation) : ports.journal.begin(operation);
    if (prior.kind === "done") {
      const saved = prior.result;
      if (saved?.code === 1 && saved.operationId === operationId && saved.value === null && isProvisionFailureReason(saved.reason)) {
        return result(operationId, 1, saved.reason, null, "terminal");
      }
      if (!saved || saved.code !== 0 || !saved.value || typeof saved.value !== "object" || Array.isArray(saved.value) ||
          typeof saved.value.hostingReady !== "boolean" ||
          saved.value.permissionTightenings != null && !isPermissionTighteningCount(saved.value.permissionTightenings) ||
          saved.value.privateModeRepairs !== undefined && !isAgentModeRepairs(saved.value.privateModeRepairs, ports.destination.home, ports.destination.agentDir)) {
        return result(operationId, 3, "invalid-journal-result", null);
      }
      mutated = true;
      await ports.setParticipation(peer, null);
      return result(operationId, 0, typeof saved.reason === "string" ? saved.reason : "installed", {
        hostingReady: saved.value.hostingReady, permissionTightenings: saved.value.permissionTightenings ?? null,
        ...(saved.value.privateModeRepairs !== undefined ? { privateModeRepairs: saved.value.privateModeRepairs } : {}),
      });
    }
    const consent = ports.journal.read(operationId).find(({ action, result: receipt }) => action === "provision-consent" &&
      receipt.approved === true && receipt.target === peer.alias && receipt.machineId === peer.machineId && receipt.requestDigest === digest &&
      Array.isArray(receipt.providers) && input.confirmedProviders.every(provider => (receipt.providers as unknown[]).includes(provider)));
    let approvedSettings = settingsPreview;
    if (consent && settingsPreview) {
      const saved = consent.result.settingsPreview;
      const names = new Set(settingsEntries.map(entry => entry.path.join(".")));
      if (!saved || typeof saved !== "object" || Array.isArray(saved) || typeof saved.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(saved.fingerprint) ||
          !Array.isArray(saved.changedKeys) || saved.changedKeys.some(name => typeof name !== "string" || !names.has(name)) ||
          new Set(saved.changedKeys).size !== saved.changedKeys.length) throw new Error("invalid-journal-result");
      approvedSettings = { fingerprint: saved.fingerprint, changedKeys: saved.changedKeys as string[] };
      if (settingsPreview.fingerprint !== approvedSettings.fingerprint && settingsPreview.changedKeys.length) throw new Error("settings-preview-changed");
    }
    const previewFiles: SelectedFileMetadata[] = describeSelectedFiles(selected);
    if (selectedAuthSize !== null) previewFiles.push({ path: "auth.json", size: selectedAuthSize, mode: 0o600 });
    previewFiles.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    await ports.present({ target: peer.alias, machineId: peer.machineId, inventory: observed,
      destinations: { ...ports.destination, globalRoot: peer.globalRoot, pi: peer.pi },
      selectedFiles: previewFiles, settingsKeys: approvedSettings?.changedKeys ?? [], settingsFingerprint: approvedSettings?.fingerprint ?? null,
      providers: [...input.confirmedProviders], warnings: ["Hand-edited selected files may need re-editing after provisioning.",
        ...(observed.pi !== null && observed.piVersion !== ports.release.pi ?
          [`This upgrade replaces pi ${observed.piVersion ?? "(unknown version)"} with ${ports.release.pi} in place. Disable roaming on the box and close its sessions first.`] : []),
        ...(input.replaceCorePin ? ["The stopped box's enrolled core pin will be replaced; both identities are journaled."] : [])] });
    if (!consent) {
      if (!await ports.confirm(peer.alias, [...input.confirmedProviders])) return finishRefusal("consent-refused");
      ports.journal.record(operationId, "provision-consent", { approved: true, enablesRoaming: true, target: peer.alias, machineId: peer.machineId,
        providers: [...input.confirmedProviders], requestDigest: digest,
        settingsPreview: approvedSettings ? { fingerprint: approvedSettings.fingerprint, changedKeys: [...approvedSettings.changedKeys] } : null });
    }
    const currentSettings = await inspectSettings();
    if (approvedSettings && currentSettings.fingerprint !== approvedSettings.fingerprint && currentSettings.changedKeys.length) {
      throw new Error("settings-preview-changed");
    }
    if (selectedAuthSize !== null && authSize() !== selectedAuthSize) throw new AuthError("auth-preview-changed");
    const currentPairs = legacyPairRefusal((await inspectPeer()).legacyPairs);
    if (currentPairs) return result(operationId, 1, currentPairs, null);
    // A missing claim reply cannot prove that the box left its identity alone.
    mutated = true;
    const identity = await ports.bootstrap.claimIdentity(peer, operationId, agentDirectory.core);
    if (identity.machineId !== peer.machineId) throw Object.assign(new Error("Identity mismatch"), { code: "machine-mismatch" });
    if (identity.coreId !== agentDirectory.core.remote) throw Object.assign(new Error("Core changed"), { code: "core-changed" });
    const privateModeRepairs = currentSettings.agentModes ? await ports.transfer.repairAgentDirectory(peer) : undefined;
    if (input.replaceCorePin) await ports.assertCorePinReplaceIdle(peer);
    const replacement = await ports.transfer.enroll(peer, ports.hubMachineId, coreUnit, input.replaceCorePin);
    if (input.replaceCorePin) {
      if (!replacement) throw new Error("invalid-journal-result");
      ports.journal.record(operationId, "core-pin-replaced", { ...replacement });
    }
    await ports.transfer.cleanupSecrets(peer);
    let installed;
    try {
      installed = await ports.transfer.installRelease(peer, { bytes: release, sha256: ports.release.spiderSha256,
        npmPrefix: ports.destination.npmPrefix, globalRoot: peer.globalRoot, pi: ports.release.pi, intercom: ports.release.intercom,
        ...(input.allowRunningPi ? { allowRunningPi: true } : {}), async reportPiUsage({ running, roamingEnabled, skipped }) {
          await ports.report([{ severity: running || roamingEnabled || skipped ? "warning" : "info", repairCommand: null,
            reason: `Pi replacement check on ${peer.alias}: roaming is ${roamingEnabled ? "enabled" : "disabled"}; ${running} enrollment processes found; ${skipped} processes skipped.` }]);
        } });
    } catch (error) {
      if (error instanceof VerifiedReleaseFailure) return finishRefusal(error.reason);
      throw error;
    }
    piChanged = installed.piChanged === true;
    if (installed.pi !== peer.pi || installed.cli !== peer.cli || installed.supervisor !== ports.destination.supervisor) throw new Error("invalid-release-path");
    await ports.transfer.installFiles(peer, selected.files, approvedSettings?.fingerprint);
    if (selected.credentialFiles.length) {
      if (!input.includeAuth || !hasProvisionConsent(ports.journal, operationId, peer, selected.providers)) throw new Error("provider-consent-required");
      await ports.transfer.installCredentialFiles(peer, selected.credentialFiles, selected.providers, approvedSettings?.fingerprint);
    }
    if (input.includeAuth && ports.source.piProviders.length) {
      await copyPiAuth({ sourceRoot: ports.source.agentRoot, peer, operationId, providers: ports.source.piProviders, journal: ports.journal,
        maxBytes: ports.limits.agentBytes, expectedBytes: selectedAuthSize ?? undefined }, ports.transfer.auth(peer, operationId));
    }
    switchState = "unconfirmed";
    const switched = await ports.transfer.switchover(peer, operationId);
    switchState = "confirmed";
    if (switched.launcherWarning === true) await ports.report([{ severity: "warning", repairCommand: null,
      reason: "Could not install the box Pi launcher. Run spider roam doctor on the box." }]);
    // The intercom switchover may reconcile its own settings.json writes on
    // retry. Apply the theme after that step, before publishing the box.
    if ((look.theme || look.ui) && installLook) {
      const warnings = await installLook(peer, look);
      if (warnings.length) await ports.report(warnings.map(reason => ({ severity: "warning", repairCommand: null, reason })));
    }
    await ports.persistPeer(peer);
    const diagnostics = await doctorPeer(peer, ports, { allowDrainedOffline: true });
    await ports.report(diagnostics);
    const hostingReady = diagnostics.every(item => item.severity !== "block");
    await ports.setParticipation(peer, hostingReady);
    const permissionTightenings = await ports.permissionTightening(peer).catch(() => null);
    const outcome = result(operationId, 0, hostingReady ? "installed" : "installed-hosting-disabled", { hostingReady, permissionTightenings, ...(privateModeRepairs !== undefined ? { privateModeRepairs } : {}) });
    ports.journal.record(operationId, "done", outcome as unknown as JsonObject);
    return outcome;
  } catch (error) {
    if (piChanged) {
      const state = switchState === "not-started" ? "the Spider release was not switched"
        : switchState === "unconfirmed" ? "the Spider release switch could not be confirmed"
        : "the Spider release was switched, but the upgrade did not finish";
      await ports.report([{ severity: "warning", repairCommand: null,
        reason: `pi ${ports.release.pi} installed; ${state}. Fix the error and retry with the original operation ID before enabling roaming.` }]);
    }
    const details = error && typeof error === "object" && "details" in error ? error.details : undefined;
    const reason = isAgentModeFailure(details, ports.destination.home, ports.destination.agentDir) ||
      isInstallModeFailure(details, ports.destination.home, ports.destination.npmPrefix) ? agentModeRefusal(details) : safeReason(error);
    const outcome = result(operationId, ["core-changed", "provision-lock-unavailable", "provision-peer-publication-unconfirmed", "look-settings-lock-held"].includes(reason) || mutated && reason !== "machine-mismatch" ? 3 : 1, reason, null);
    if (reason === "look-settings-lock-held") {
      const retryId = operationId.endsWith("-install") && operationId.length > "-install".length ? operationId.slice(0, -"-install".length) : operationId;
      const target = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/.test(input.peer.alias) ? input.peer.alias : input.peer.machineId;
      outcome.repairCommand = `spider roam upgrade ${target} --operation-id ${retryId}`;
      await ports.report([{ severity: "warning", repairCommand: outcome.repairCommand,
        reason: `Destination settings.json.lock is held by another writer. Rerun with --operation-id ${retryId} and the original options once the lock clears.` }]);
    } else if (["core-pin-changed", "core-pin-conflict"].includes(reason)) {
      const target = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/.test(input.peer.alias) ? input.peer.alias : input.peer.machineId;
      outcome.repairCommand = `spider roam upgrade ${target} --replace-core-pin`;
    } else if (reason === "destination-permissions-unsafe") {
      const details = error && typeof error === "object" && "details" in error ? error.details : undefined;
      const path = error instanceof SelectedFilesError && error.files.length === 1 ? error.files[0]
        : details && typeof details === "object" && "path" in details ? details.path : undefined;
      if (destinationPermissionPath(path, ports.destination.home, [ports.destination.agentDir, ports.destination.npmPrefix])) {
        const recursive = details && typeof details === "object" && "recursive" in details && details.recursive === true;
        if (!recursive || permissionTreeRoot(path, ports.destination.npmPrefix)) outcome.repairCommand = permissionRepairCommand(path, !!recursive);
      }
    }
    return outcome;
  } finally {
    for (const file of credentialFiles) file.bytes.fill(0);
  }
}
