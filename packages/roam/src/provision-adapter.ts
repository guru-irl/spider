import { parsePaneRegistrySwitchReceipt, type PaneRegistrySwitchReceipt } from "../../../scripts/intercom-switchover.mjs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { HerdrError } from "@spider/herdr/client/parse";
import type { AuthPorts, AuthStage } from "./auth";
import type { Limits, Peer } from "./contracts";
import type { ProvisionDestination, ProvisionPorts, ProvisionVerification } from "./provision-contracts";
import { MISSING_NODE_TYPE_STRIPPING_MESSAGE, SQLITE_SHIM_GUARD_REQUIRED_MESSAGE, SQLITE_SHIM_PIN_REQUIRED_MESSAGE, TARGET_SETUP_LOAD_FAILED, VerifiedReleaseFailure } from "./provision-contracts";
import { carriesThemeSetting } from "./provision-look";
import { lookRefusals, type LookWrite } from "./look-values";
import { formatTargetSetupLoadFailure, isProvisionAction, isProvisionCause, UnsupportedProvisioningNodeError } from "./provision-remote-script";
import type { SelectedFile } from "./selected-files";
import { assertCredentialSelectedFile, assertPublicSelectedFile } from "./selected-files";
import type { EnrollmentReservation } from "./peer-reservations";
import type { ProvisionTransport } from "./transport";
import { isPiUsage, type ReleaseObservation } from "./release-receipt";
import { isExactPiVersion } from "./release-request";
import { destinationPermissionPath, isPermissionTighteningCount, permissionTreeRoot, isAgentModeFailure, isInstallModeFailure, isAgentModeRepairs, agentModeRefusal } from "./provision-permissions";

export { getProvisionRemoteScript } from "./provision-remote-script";
interface Chunk { name: string; size: number; sha256: string }
export interface AdapterOptions {
  peer: Peer; operationId: string; destination: ProvisionDestination;
  limits: Limits; transport: ProvisionTransport; piProviders: readonly string[]; enrollment?: EnrollmentReservation;
}
export type HcProvisionAdapter = Omit<ProvisionPorts["transfer"], "switchover"> & Required<Pick<ProvisionPorts["transfer"], "installLook">> & {
  verifyPeer(): Promise<ProvisionVerification>; permissionTightening: ProvisionPorts["permissionTightening"];
  switchover(peer: Peer, operationId: string): Promise<{ status: "applied" | "already" | "migration-pending"; registry: PaneRegistrySwitchReceipt }>;
};
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
function failure(error: unknown, action: string, destination: ProvisionDestination): HerdrError {
  if (error instanceof UnsupportedProvisioningNodeError) return new HerdrError("provision-failed", MISSING_NODE_TYPE_STRIPPING_MESSAGE);
  const safe = new Set(["core-changed","invalid-config", "core-pin-required", "core-pin-invalid", "core-pin-conflict", "core-pin-changed", "core-pin-in-use", "core-pin-busy",  "core-unavailable", "machine-not-found", "machine-ambiguous", "machine-mismatch", "machine-not-enrolled",
    "peer-invalidated", "unresolved-peer", "cli-timeout", "cli-aborted", "cli-exit", "stdin-error", "missing-hc", "spawn-error", "reply-too-large",
    "enrollment-conflict", "unsafe-enrollment", "enrollment-identity-mismatch", "enrollment-publication-pending", "invalid-enrollment",
    "consent-required", "invalid-provision-request", "invalid-provision-reply", "invalid-request", "unsafe-path", "unsafe-staging", "unsafe-context",
    "invalid-chunk", "invalid-chunks", "chunk-mismatch", "too-large", "command-failed", "invalid-file", "invalid-release", "release-hash-mismatch",
    "incomplete-release", "pi-version-mismatch", "published-release-mismatch", "release-install-busy", "unsafe-release", "invalid-switchover-journal",
    "registry-transaction-unavailable", "pane-registry-unsafe", "pane-registry-unproved", "pane-registry-changed", "pane-registry-busy", "pane-registry-pending",
    "missing-switchover-backup", "sqlite-shim-guard-required", "sqlite-shim-pin-required", "selection-not-allowed", "unsafe-destination", "invalid-destination-settings", "settings-preview-changed", "invalid-settings-preview",
    "credential-file-requires-consent", "provider-consent-required", "invalid-providers", "invalid-auth", "unsafe-auth",
    "provider-unavailable", "unsupported-credential-command", "release-arguments-changed", "invalid-release-receipt", "release-evidence-unavailable", "release-evidence-unfiltered",
    "release-in-progress", "process-identity-unavailable", "release-launch-uncertain", "operation-arguments-changed", "short-write-pending", "destination-permissions-unsafe",
    "invalid-limits", "invalid-staging-name", "invalid-release-request", "unknown-provision-action", "provision-transport-failed",
    "intercom-unit-unavailable", "intercom-unit-mismatch", "connector-not-pair-scoped", "revocation-pending", "intercom-unit-repair-unavailable", "look-settings-lock-held", ...Object.keys(lookRefusals)]);
  const candidate = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
  const details = error && typeof error === "object" && "details" in error ? error.details : undefined;
  const roots = ["release-observe", "release-prepare"].includes(action) ? [destination.npmPrefix] : [destination.agentDir];
  const permission = candidate === "destination-permissions-unsafe" && details && typeof details === "object" && "path" in details &&
    destinationPermissionPath(details.path, destination.home, roots) &&
    (!("recursive" in details) || ["release-observe", "release-prepare"].includes(action) && details.recursive === true && permissionTreeRoot(details.path, destination.npmPrefix))
    ? { path: details.path, ...("recursive" in details ? { recursive: true } : {}) } : undefined;
  const agentFailure = candidate === "unsafe-destination" &&
    (isAgentModeFailure(details, destination.home, destination.agentDir) || ["release-observe", "release-prepare"].includes(action) &&
      isInstallModeFailure(details, destination.home, destination.npmPrefix)) ? details : undefined;
  const lookPath = candidate === "unsafe-look-target" && details && typeof details === "object" && "path" in details &&
    destinationPermissionPath(details.path, destination.home, [destination.agentDir]) ? { path: details.path } : undefined;
  const code = candidate === "destination-permissions-unsafe" && !permission ? "invalid-provision-reply" : safe.has(candidate) ? candidate : "provision-failed";
  const blocking = code === "release-in-progress" && details && typeof details === "object" && "blockingOperationId" in details &&
    typeof details.blockingOperationId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(details.blockingOperationId)
    ? { blockingOperationId: details.blockingOperationId } : undefined;
  const cause = details && typeof details === "object" && "cause" in details && isProvisionCause(details.cause) ? details.cause : undefined;
  if (candidate === TARGET_SETUP_LOAD_FAILED && action === "switchover") {
    return new HerdrError(candidate, formatTargetSetupLoadFailure(cause), { cause });
  }
  const diagnostic = code === "provision-failed" && isProvisionAction(action) ? { action,
    ...(candidate === code && cause ? { cause } : {}) } : undefined;
  const message = code === "sqlite-shim-guard-required" ? SQLITE_SHIM_GUARD_REQUIRED_MESSAGE
    : code === "sqlite-shim-pin-required" ? SQLITE_SHIM_PIN_REQUIRED_MESSAGE
    : agentFailure ? agentModeRefusal(agentFailure) : `Provisioning ${action} failed (${code})`;
  return new HerdrError(code, message, blocking ?? permission ?? agentFailure ?? lookPath ?? diagnostic);
}
function samePeer(expected: Peer, actual: Peer): boolean {
  return expected.machineId === actual.machineId && expected.alias === actual.alias && expected.node === actual.node &&
    expected.pi === actual.pi && expected.cli === actual.cli && expected.core === actual.core && expected.globalRoot === actual.globalRoot && expected.agentDir === actual.agentDir && expected.coreUnit === actual.coreUnit;
}

/** A provisioning adapter is bound to one consented peer, operation and destination. */
export function createHcProvisionAdapter(options: AdapterOptions): HcProvisionAdapter {
  const { peer, operationId, destination, limits, transport } = options;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operationId) || !Number.isSafeInteger(limits.chunkBytes) ||
      limits.chunkBytes <= 0 || limits.chunkBytes > 1024 * 1024 || !Number.isSafeInteger(limits.agentBytes) ||
      limits.agentBytes <= 0 || limits.agentBytes > 256 * 1024 * 1024) throw new HerdrError("invalid-provision-options", "Invalid provisioning options");
  const stage = join(peer.globalRoot, "roam", "provision", operationId);
  let resolved: Peer | null = null;
  const installedFiles = new Map<string, 0o600 | 0o700>();
  async function handle(target: Peer): Promise<Peer> {
    if (!samePeer(peer, target)) throw new HerdrError("machine-mismatch", "Provision target changed");
    if (!resolved) resolved = await transport.transport.resolve(peer);
    return resolved;
  }
  const tag = (kind: string, key: string): string => createHash("sha256").update(JSON.stringify([operationId, kind, key])).digest("hex").slice(0, 32);
  async function action(target: Peer, action: string, value: Record<string, unknown> = {}): Promise<unknown> {
    const request = {
      action, operationId, machineId: peer.machineId, home: destination.home, globalRoot: peer.globalRoot,
      agentDir: destination.agentDir, npmPrefix: destination.npmPrefix, core: peer.core, node: peer.node, pi: peer.pi,
      cli: peer.cli, supervisor: destination.supervisor, maximum: limits.agentBytes, chunkBytes: limits.chunkBytes,
      timeout: limits.importMs, ...value,
    };
    try {
      try { return await transport.executeProvision(await handle(target), request); }
      catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "cli-timeout") throw error;
        resolved = null;
        return await transport.executeProvision(await handle(target), request);
      }
    } catch (error) { throw failure(error, action, destination); }
  }
  async function cleanup(target: Peer, names: readonly string[]): Promise<void> {
    try { await action(target, "cleanup", { names }); }
    catch { throw new HerdrError("staging-cleanup-pending", "Private provisioning staging needs cleanup"); }
  }
  function split(bytes: Buffer, prefix: string, key: string): { chunks: Chunk[]; pieces: Buffer[] } {
    if (!Buffer.isBuffer(bytes) || bytes.length > limits.agentBytes) throw new HerdrError("too-large", "Provisioning input is too large");
    const chunks: Chunk[] = [], pieces: Buffer[] = [], nonce = tag(prefix, key);
    const count = Math.max(1, Math.ceil(bytes.length / limits.chunkBytes));
    if (count > 10_000) throw new HerdrError("too-large", "Provisioning input has too many chunks");
    for (let index = 0; index < count; index++) {
      const piece = bytes.subarray(index * limits.chunkBytes, Math.min(bytes.length, (index + 1) * limits.chunkBytes));
      pieces.push(piece); chunks.push({ name: `${prefix}-${nonce}-${index}`, size: piece.length, sha256: digest(piece) });
    }
    return { chunks, pieces };
  }
  async function publicUpload(target: Peer, key: string, bytes: Buffer, use: (chunks: Chunk[]) => Promise<unknown>): Promise<unknown> {
    const { chunks, pieces } = split(bytes, "public", key), names = chunks.map(chunk => chunk.name);
    try {
      await action(target, "prepare", { names });
      const destinationPeer = await handle(target);
      for (let index = 0; index < chunks.length; index++) {
        await transport.transport.write(destinationPeer, join(stage, chunks[index].name), pieces[index], limits.fileMs);
      }
      return await use(chunks);
    } finally { await cleanup(target, names); }
  }
  async function secretUpload(target: Peer, name: string, bytes: Buffer, providers: readonly string[]): Promise<void> {
    if (!Buffer.isBuffer(bytes) || bytes.length > limits.agentBytes) throw new HerdrError("too-large", "Provisioning input is too large");
    const count = Math.max(1, Math.ceil(bytes.length / limits.chunkBytes));
    for (let index = 0; index < count; index++) {
      const offset = index * limits.chunkBytes, piece = bytes.subarray(offset, Math.min(bytes.length, offset + limits.chunkBytes));
      await action(target, "secret-chunk", { name, offset, data: piece.toString("base64"), providers });
    }
  }
  async function installFiles(target: Peer, files: readonly SelectedFile[], providers?: readonly string[], expectedSettingsFingerprint?: string): Promise<void> {
    if (expectedSettingsFingerprint !== undefined && (typeof expectedSettingsFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(expectedSettingsFingerprint))) {
      throw new HerdrError("invalid-settings-preview", "Invalid settings preview");
    }
    if (!Array.isArray(files) || files.length > 10_000) throw new HerdrError("too-large", "Provisioning input is too large");
    if (providers !== undefined && (!Array.isArray(providers) || !providers.length || providers.length > 64 ||
        new Set(providers).size !== providers.length || providers.some(name => typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(name)))) {
      throw new HerdrError("provider-consent-required", "Authentication providers must be confirmed before installation");
    }
    const consented = providers === undefined ? undefined : [...providers], snapshots: SelectedFile[] = [];
    try {
      let total = 0;
      for (const file of files) {
        if (!file || !Buffer.isBuffer(file.bytes) || (total += file.bytes.length) > limits.agentBytes) throw new HerdrError("too-large", "Provisioning input is too large");
        snapshots.push({ ...file, bytes: Buffer.from(file.bytes) });
      }
      if (new Set(snapshots.map(file => file.path)).size !== snapshots.length) throw new HerdrError("selection-not-allowed", "Invalid selected files");
      const secret = consented !== undefined;
      if (secret) for (const file of snapshots) assertCredentialSelectedFile(file, consented);
      else for (const file of snapshots) assertPublicSelectedFile(file);
      if (snapshots.some(file => file.path === "settings.json") && !expectedSettingsFingerprint) {
        throw new HerdrError("invalid-settings-preview", "Settings require an approved preview");
      }
      for (const file of snapshots) {
        const settingsGuard = file.path === "settings.json" && expectedSettingsFingerprint ? { expectedSettingsFingerprint } : {};
        if (secret) {
          const name = `secret-file-${tag("secret-file", file.path)}`;
          try {
            await secretUpload(target, name, file.bytes, consented);
            await action(target, "install-files", { providers: consented, ...settingsGuard, file: { path: file.path, mode: file.mode,
              chunks: [{ name, size: file.bytes.length, sha256: digest(file.bytes) }] } });
          } finally { await cleanup(target, [name]); }
        } else {
          await publicUpload(target, file.path, file.bytes, chunks => action(target, "install-files", { ...settingsGuard, file: { path: file.path, mode: file.mode, chunks } }));
        }
        installedFiles.set(file.path, file.mode);
      }
    } finally { for (const file of snapshots) file.bytes.fill(0); }
  }
  function auth(target: Peer, requestedOperationId: string): AuthPorts {
    if (requestedOperationId !== operationId) throw new HerdrError("invalid-operation", "Provisioning operation changed");
    const name = `secret-auth-${tag("secret-auth", "auth.json")}`, stagedFile = join(stage, name);
    return {
      async stage(bytes) { await secretUpload(target, name, bytes, options.piProviders); return { file: stagedFile }; },
      async install(value, providers) {
        if (value.file !== stagedFile) throw new HerdrError("unsafe-auth", "Invalid authentication staging file");
        await action(target, "auth-install", { name, providers });
      },
      async remove(value: AuthStage | null) {
        if (value && value.file !== stagedFile) throw new HerdrError("unsafe-auth", "Invalid authentication staging file");
        await cleanup(target, [name]);
      },
    };
  }
  return {
    async repairAgentDirectory(target) {
      const value = await action(target, "agent-private-modes");
      if (!isAgentModeRepairs(value, destination.home, destination.agentDir)) throw new HerdrError("invalid-provision-reply", "Invalid private-mode repair summary");
      return value;
    },
    async permissionTightening(target) {
      const value = await action(target, "permission-summary");
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 ||
          !("changed" in value) || !isPermissionTighteningCount(value.changed)) throw new HerdrError("invalid-provision-reply", "Invalid permission summary");
      return value.changed;
    },
    async setEnabled(target, hubMachineId, enabled) { await action(target, "roaming-enabled", { hubMachineId, enabled }); },
    async enroll(target, hubMachineId, coreUnit, replaceCorePin) {
      const value = await action(target, "enrollment", { hubMachineId, coreUnit, ...(replaceCorePin ? { replaceCorePin: true } : {}) });
      if (replaceCorePin) return (value as { replacement: import("./enrollment").CorePinReplacement }).replacement;
    },
    async cleanupSecrets(target: Peer) { await action(target, "clear-secrets"); },
    async installRelease(target, input) {
      if (!isExactPiVersion(input.pi)) throw new HerdrError("invalid-release", "The pi version is not an exact release");
      if (input.npmPrefix !== destination.npmPrefix || input.globalRoot !== peer.globalRoot ||
          input.intercom !== "spider-owned" || !/^[0-9a-f]{64}$/.test(input.sha256) || digest(input.bytes) !== input.sha256) {
        throw new HerdrError("release-hash-mismatch", "The pinned release does not match the provisioning request");
      }
      type Observation = Exclude<ReleaseObservation, { state: "absent" }> |
        { state: "absent"; prepared: true } | { state: "absent"; prepared: false; published?: true };
      const params = { sha256: input.sha256, piVersion: input.pi, ...(input.allowRunningPi === true ? { allowRunningPi: true } : {}) };
      const observe = async (): Promise<Observation> => await action(target, "release-observe", params) as Observation;
      let observation = await observe();
      if (observation.state === "absent" && !observation.prepared) {
        if (observation.published === true) {
          // The destination rechecks publication under its installer lock.
          await action(target, "release-prepare", { ...params, chunks: [] });
        } else {
          const { chunks, pieces } = split(input.bytes, "release", "archive"), names = chunks.map(chunk => chunk.name);
          await action(target, "prepare", { names });
          const destinationPeer = await handle(target);
          for (let index = 0; index < chunks.length; index++) {
            await transport.transport.write(destinationPeer, join(stage, chunks[index].name), pieces[index], limits.fileMs);
          }
          await action(target, "release-prepare", { ...params, chunks });
        }
        observation = await observe();
      }
      let launched = false, attempts = 0;
      const deadline = Date.now() + limits.importMs;
      for (;;) {
        if ((observation.state === "finished" || observation.state === "failed") && isPiUsage(observation.piUsage)) {
          await input.reportPiUsage?.(observation.piUsage);
        }
        if (observation.state === "finished") return observation.value;
        if (observation.state === "failed") {
          if (typeof observation.reason !== "string") throw new HerdrError("invalid-provision-reply", "Invalid release failure receipt");
          if (observation.reason === "published-release-mismatch" || observation.reason === "release-install-busy") {
            // Leave the hub operation pending rather than persisting a new terminal outcome.
            throw failure({ code: observation.reason }, "release", destination);
          }
          throw new VerifiedReleaseFailure(observation.reason);
        }
        if (observation.state === "absent" && observation.prepared && !launched && attempts < 2) {
          attempts++;
          try { await transport.launchRelease(await handle(target), operationId, join(stage, "release-request")); launched = true; }
          catch (error) {
            const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
            if (typeof code !== "string" || !["release-launch-uncertain", "cli-timeout", "cli-aborted", "cli-exit", "reply-too-large"].includes(code)) {
              throw failure(error, "release", destination);
            }
          }
          observation = await observe();
          continue;
        }
        if (observation.state === "absent" && !launched && attempts >= 2) throw new HerdrError("release-launch-failed", "Release launch was not observed");
        if (Date.now() >= deadline) throw new HerdrError("release-pending", "Release installation is still being reconciled");
        const delay = limits.retryDelaysMs[Math.min(attempts, limits.retryDelaysMs.length - 1)] ?? 1000;
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(delay, Math.max(1, deadline - Date.now()))));
        observation = await observe();
      }
    },
    async installLook(target, look) {
      const warnings: string[] = [];
      async function write(label: string, look: LookWrite): Promise<boolean> {
        try {
          if (await action(target, "install-look", { look }) !== true) throw new HerdrError("invalid-provision-reply", "Invalid look install reply");
          return true;
        } catch (error) {
          if (!(error instanceof HerdrError) || !Object.hasOwn(lookRefusals, error.code)) throw error;
          const path = error.details && typeof error.details === "object" && "path" in error.details && typeof error.details.path === "string"
            ? ` (${error.details.path})` : "";
          warnings.push(`${label} left unchanged: ${lookRefusals[error.code as keyof typeof lookRefusals]}${path}.`);
          return false;
        }
      }
      if (look.theme) {
        let allWritten = true;
        for (const [name, file] of Object.entries(look.theme.files ?? {})) {
          if (!await write("Destination Pi theme file", { kind: "theme-file", name, file })) allWritten = false;
        }
        if (carriesThemeSetting(look)) {
          if (allWritten) await write("Destination Pi settings.json", { kind: "theme-setting", name: look.theme.name });
          else warnings.push("Destination pi theme left unchanged because its theme file could not be written.");
        }
      }
      if (look.ui) await write("Destination Spider config.json", { kind: "ui", values: look.ui });
      return warnings;
    },
    installFiles: (target: Peer, files: readonly SelectedFile[], expectedSettingsFingerprint?: string) => installFiles(target, files, undefined, expectedSettingsFingerprint),
    installCredentialFiles: (target: Peer, files: readonly SelectedFile[], providers: readonly string[], expectedSettingsFingerprint?: string) =>
      installFiles(target, files, providers, expectedSettingsFingerprint),
    auth,
    async verifyPeer() {
      const files = [...installedFiles].map(([path, mode]) => ({ path, mode }));
      return await action(peer, "verify", { providers: options.piProviders, files }) as ProvisionVerification;
    },
    async switchover(target: Peer, requestedOperationId: string) {
      if (requestedOperationId !== operationId) throw new HerdrError("invalid-operation", "Provisioning operation changed");
      const switched = await action(target, "switchover") as { status?: unknown; registry?: unknown } | null;
      const status = switched?.status;
      const registry = parsePaneRegistrySwitchReceipt(switched?.registry, peer.globalRoot, resolve(dirname(peer.cli), "..", ".."));
      if (!registry || status !== "applied" && status !== "already" && status !== "migration-pending") {
        throw new HerdrError("invalid-provision-reply", "Cannot verify the pane registry switch");
      }
      const enrollment = options.enrollment;
      if (enrollment) {
        // The switch activates the release even when old broker drain is still
        // pending. The installed writer independently checks that active release.
        const expected = { version: 1, kind: "v0-setup", machineId: peer.machineId,
          hubMachineId: enrollment.hubMachineId, coreId: enrollment.core.remote };
        const stdin = Buffer.from(JSON.stringify({ version: 1, machineId: expected.machineId, hubMachineId: expected.hubMachineId,
          coreId: expected.coreId, agentDir: destination.agentDir }));
        const invalid = () => new HerdrError("invalid-provision-reply", "Cannot verify enrolled box setup");
        if (stdin.length > 16 * 1024) throw invalid();
        let receipt: unknown;
        try {
          const bytes = await transport.transport.exec(await handle(target), ["roam", "agent", "--v0", "setup"],
            { timeoutMs: limits.controlMs, maxBytes: 16 * 1024, stdin });
          if (bytes.length > 16 * 1024) throw invalid();
          receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        } catch { throw invalid(); }
        if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || Object.keys(receipt).length !== Object.keys(expected).length ||
            Object.entries(expected).some(([key, value]) => !Object.hasOwn(receipt, key) || (receipt as Record<string, unknown>)[key] !== value)) throw invalid();
      }
      return { status, registry };
    },
  };
}
