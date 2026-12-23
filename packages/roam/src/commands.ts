import { copyHostingWarning, hostingWarningText, validHostingWarning, type HostingWarning } from "./hosting-warning";
import { safeAgentOperationKind, safeCauseCode } from "./cause-codes";
import { moveFailureRepair, safeMoveCause, parseMoveFailure } from "./move-failure";
import { LEGACY_MOVE_UPGRADE_ADVICE, type RoamStatus } from "./diagnostics";
import { isAbsolute } from "node:path";
import { MOVE_REFUSAL_MESSAGES, type MoveRefusal, type MoveRefusalCode, type SourceCleanup, type Outcome, type RoamConfig } from "./contracts";
import { validateBlockerId, parseSourceCleanup } from "./move";
import { isPeerFailureReason } from "./peer-errors";
import { INTERCOM_UNIQUENESS_DESCRIPTION } from "./intercom-readiness";
import { storeScope } from "@spider/db-core/roam/codec";
import { isPermissionRepairCommand, isPermissionTighteningCount, isAgentModeRepairs, isAgentModeRefusal } from "./provision-permissions";
import { isMachineId } from "./machine-id";
import type { ProvisionCliRequest } from "./provision-cli";
import { validEnrollmentAlias, validProvisionCoreUnit, validProvisionOperationId, validProvisionPath } from "./provision-input";
import { parseFirstHomeWithheld } from "./first-home-diagnostics";
import { publicBoxRepairCommand } from "./box-repair-command";
import { isProvisionFailureDiagnostic } from "./provision-remote-script";
import { fixedSyncReasons, isSyncReason, isSyncStoreLabel } from "./sync-reason";

export type PublicControl =
  | { kind: "status" | "sync" | "doctor" | "enable" | "disable"; machine?: string; session?: string }
  | { kind: "move"; session: string; machine: string }
  | { kind: "stop"; session: string; mode: "graceful" | "hard" }
  | { kind: "start"; session: string }
  | { kind: "forget"; machine: string; confirmation: string }
  | { kind: "remove"; alias: string; from: string; operationId?: string; yes: boolean }
  | { kind: "stores-prune"; confirm: boolean }
  | { kind: "repo-map"; repoKey: string; path: string }
  | { kind: "memory-tag"; storeKey: string; uuid: string; machine: string }
  | { kind: "provision"; machine: string; options: readonly string[] };
const plain = (value: string | undefined): value is string => !!value && value.length <= 1024 && !/[\u0000-\u0020\u007f]/.test(value) && !value.startsWith("-");
type SessionControl = Extract<PublicControl, { kind: "stop" | "start" }>;
export function parseSessionAction(input: readonly string[]): { control: SessionControl | null; json: boolean } {
  const command = input[1];
  let json = false, now = false, literal = false, invalid = false, session: string | undefined;
  for (const arg of input.slice(2)) {
    if (!literal && arg === "--") { literal = true; continue; }
    if (!literal && arg === "--json") { if (json) invalid = true; json = true; continue; }
    if (!literal && arg === "--now") { if (now || command !== "stop") invalid = true; now = true; continue; }
    if (!literal && arg.startsWith("-")) { invalid = true; continue; }
    if (session !== undefined) invalid = true; else session = arg;
  }
  if (input[0] !== "roam" || command !== "stop" && command !== "start" || invalid ||
      session === undefined || !session.trim() || session.length > 1024 || /[\u0000-\u001f\u007f]/.test(session))
    return { control: null, json };
  return { control: command === "stop" ? { kind: "stop", session, mode: now ? "hard" : "graceful" } : { kind: "start", session }, json };
}
export function parsePublicControl(input: readonly string[]): PublicControl | null {
  if (input[0] === "roam" && (input[1] === "stop" || input[1] === "start")) return parseSessionAction(input).control;
  const args = input.at(-1) === "--json" ? input.slice(0, -1) : input;
  const [group, command, a, b, c, d] = args;
  if (group === "move") return args.length === 3 && plain(command) && plain(a) ? { kind: "move", session: command, machine: a } : null;
  if (group !== "roam") return null;
  if (["status", "enable", "disable"].includes(command) && args.length === 2) return { kind: command as "status" | "enable" | "disable" };
  if (command === "status" && args.length === 3 && plain(a)) return { kind: "status", session: a };
  if (command === "sync" || command === "doctor") {
    if (args.length === 2) return { kind: command };
    if (args.length === 3 && plain(a)) return { kind: command, machine: a };
    if (args.length === 4 && ["--", "--machine"].includes(a) && b && b.length <= 1024 && !/[\u0000-\u0020\u007f]/.test(b)) return { kind: command, machine: b };
  }
  if (command === "forget" && args.length === 5 && plain(a) && b === "--confirm" && /^destroyed [A-Za-z0-9._-]+$/.test(c)) return { kind: command, machine: a, confirmation: c };
  if (command === "remove") return parseRemoval(a, args.slice(3));
  if (command === "stores" && a === "prune" && (args.length === 3 || args.length === 4 && b === "--confirm")) return { kind: "stores-prune", confirm: b === "--confirm" };
  if (command === "repo" && a === "map" && args.length === 5 && plain(b) && typeof c === "string" && c.length <= 1024 &&
      !c.startsWith("-") && !/[\u0000-\u001f\u007f]/.test(c) && isAbsolute(c)) return { kind: "repo-map", repoKey: b, path: c };
  if (command === "memory" && a === "tag" && plain(b) && plain(c)) {
    const machine = args.length === 6 && plain(d) ? d
      : args.length === 7 && d === "--" && args[6] && args[6].length <= 1024 && !/[\u0000-\u0020\u007f]/.test(args[6]) ? args[6] : null;
    if (!machine) return null;
    try { if (storeScope(b) === "worktree") return null; } catch { return null; }
    return { kind: "memory-tag", storeKey: b, uuid: c, machine };
  }
  if (["provision", "enroll", "upgrade"].includes(command) && plain(a)) {
    const flags = args.slice(3);
    if (command !== "provision" && flags.includes("--enroll") || command === "upgrade" && flags.includes("--abandon")) return null;
    const options = command === "enroll" ? ["--enroll", ...flags] : flags;
    if (parseProvisionOptions(a, options)) return { kind: "provision", machine: a, options };
  }
  return null;
}
function parseRemoval(alias: string | undefined, flags: readonly string[]): Extract<PublicControl, { kind: "remove" }> | null {
  if (!validEnrollmentAlias(alias)) return null;
  let from: string | undefined, operationId: string | undefined, yes = false;
  for (let i = 0; i < flags.length; i++) {
    switch (flags[i]) {
      case "--from":
        if (from !== undefined || !isMachineId(flags[++i])) return null;
        from = flags[i]; break;
      case "--operation-id":
        if (operationId !== undefined || !validProvisionOperationId(flags[++i])) return null;
        operationId = flags[i]; break;
      case "--yes":
        if (yes) return null;
        yes = true; break;
      default: return null;
    }
  }
  return from === undefined ? null : { kind: "remove", alias, from, operationId, yes };
}
const enrollmentFlags = ["--node", "--hc", "--box-root", "--npm-prefix", "--agent-dir", "--core-unit"];
const copyFlags = ["--skill", "--consent-provider", "--no-settings", "--consent"];
const provisionSwitches = new Set(["--yes", "--replace-core-pin", "--allow-running-pi", "--use-destination-auth", "--no-settings", "--enroll", "--abandon"]);
const provisionValues = new Set(["--release", "--operation-id", "--consent", "--skill", "--consent-provider", ...enrollmentFlags]);

export function parseProvisionOptions(target: string, args: readonly string[]): Omit<ProvisionCliRequest, "root"> | null {
  if (!plain(target)) return null;
  const seen = new Set<string>(), values = new Map<string, string>(), skills: string[] = [], consentedProviders: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const flag = args[index], repeated = flag === "--skill" || flag === "--consent-provider";
    if (seen.has(flag) && !repeated) return null;
    seen.add(flag);
    if (provisionSwitches.has(flag)) continue;
    if (!provisionValues.has(flag)) return null;
    const value = args[++index];
    if (enrollmentFlags.includes(flag) && flag !== "--core-unit" ? !validProvisionPath(value) : !plain(value)) return null;
    if (flag === "--skill") skills.push(value);
    else if (flag === "--consent-provider") consentedProviders.push(value);
    else values.set(flag, value);
  }
  const release = values.get("--release"), operationId = values.get("--operation-id");
  if (release !== undefined && !isAbsolute(release)) return null;
  const input = { target, release, operationId, yes: seen.has("--yes"), consent: values.get("--consent") ?? null, skills, consentedProviders,
    noSettings: seen.has("--no-settings"), useDestinationAuth: seen.has("--use-destination-auth"), replaceCorePin: seen.has("--replace-core-pin"),
    ...(seen.has("--allow-running-pi") ? { allowRunningPi: true as const } : {}) };
  if (seen.has("--abandon")) return seen.has("--enroll") && seen.size === 2 && validEnrollmentAlias(target) ? { ...input, abandon: true } : null;
  const node = values.get("--node"), core = values.get("--hc"), globalRoot = values.get("--box-root"), npmPrefix = values.get("--npm-prefix");
  const agentDir = values.get("--agent-dir"), coreUnit = values.get("--core-unit");
  if (coreUnit !== undefined && !validProvisionCoreUnit(coreUnit)) return null;
  if (!seen.has("--enroll")) {
    if (["--hc", "--box-root", "--npm-prefix", "--agent-dir"].some(flag => seen.has(flag))) return null;
    return { ...input, ...(node === undefined ? {} : { node }), ...(coreUnit === undefined ? {} : { coreUnit }) };
  }
  if (!validEnrollmentAlias(target) || !input.useDestinationAuth || copyFlags.some(flag => seen.has(flag)) || input.replaceCorePin || input.allowRunningPi ||
      release !== undefined && !validProvisionPath(release) || operationId !== undefined && !validProvisionOperationId(operationId)) return null;
  if (!node || !core || !globalRoot || !npmPrefix || !agentDir) return null;
  return { ...input, enroll: { node, core, globalRoot, npmPrefix, agentDir, ...(coreUnit === undefined ? {} : { coreUnit }) } };
}

export function controlRefusal(control: PublicControl, config: RoamConfig): string | null {
  if (!config.enabled && !["status", "doctor", "enable", "disable", "provision", "forget", "remove", "stores-prune"].includes(control.kind)) return "roaming-disabled";
  if (config.role === "box" && !(control.kind === "status" || control.kind === "repo-map" || control.kind === "stores-prune" || control.kind === "doctor" && control.machine === undefined)) return "mac-hub-required";
  return null;
}
export function resolveControlSession(target: string, catalog: readonly { id: string; name: string | null }[]): { sessionId: string } | { reason: string; candidates: string[] } {
  const exact = catalog.find(row => row.id === target);
  if (exact) return { sessionId: exact.id };
  const candidates = [...new Set(catalog.filter(row => row.id.startsWith(target) || row.name === target).map(row => row.id))].sort();
  return candidates.length === 1 ? { sessionId: candidates[0] } : { reason: candidates.length ? "ambiguous-session" : "session-not-found", candidates };
}
export function resolveControlMachine(target: string, config: RoamConfig): string | null {
  if (target === "mac" || target === config.hubMachineId) return config.hubMachineId;
  const matches = config.peers.filter(peer => peer.machineId === target || peer.alias === target);
  return matches.length === 1 ? matches[0].machineId : null;
}
const token = (value: unknown): string | null => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/.test(value) ? value : null;
export type ControlOutcomeScope = "setup" | "enrollment" | "removal";
export type SafeControlOutcome = Outcome<unknown> & { refusal?: MoveRefusal };
const syncReasons = new Set<string>(fixedSyncReasons);
function safeReason(value: unknown): string {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) return "control-failed";
  const valid = (reason: string) => /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(reason) || syncReasons.has(reason) || isSyncReason(reason) ||
    isPeerFailureReason(reason) || isAgentModeRefusal(reason) || isProvisionFailureDiagnostic(reason) ||
    /^Mapping fenced replica (?:global|(?:repo|worktree):[A-Za-z0-9._:-]{1,250})\. Re-resolve placement and retry\.$/.test(reason);
  if (valid(value)) return value;
  const machineAt = value.lastIndexOf(") on ");
  const detail = machineAt >= 0 && isMachineId(value.slice(machineAt + 5)) ? value.slice(0, machineAt + 1) : value;
  if (detail.length <= 2200 && detail.endsWith(")")) for (let at = detail.indexOf(" ("); at >= 0; at = detail.indexOf(" (", at + 2)) {
    const reason = detail.slice(0, at), key = detail.slice(at + 2, -1);
    const dynamic = /^sync (?:pull|push|gather) (.+) (?:TypeError|RangeError|SqliteError|Error|Unknown)$/.exec(reason);
    if (isSyncStoreLabel(key) && valid(reason) && (!dynamic || dynamic[1] === key)) return value;
  }
  return "control-failed";
}
function safeHome(value: unknown): Outcome<unknown>["home"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!token(row.sessionId) || !token(row.machineId) || !Number.isSafeInteger(row.epoch) || !Number.isSafeInteger(row.updatedAt) ||
      !(row.moveId === null || token(row.moveId))) return null;
  return { sessionId: row.sessionId as string, machineId: row.machineId as string, epoch: row.epoch as number, moveId: row.moveId as string | null, updatedAt: row.updatedAt as number };
}
function safeWarning(value: unknown): value is string {
  return typeof value === "string" && (/^(?:tool-auth|tool-signin|intercom-route|route-unavailable|workspace-|git-)[A-Za-z0-9._:@/-]*$/.test(value) ||
    value === "sparse-cone-defaulted-to-false" || /^[A-Za-z][A-Za-z0-9-]*(?:\.(?:[A-Za-z0-9_-]+|<redacted>))+$/.test(value));
}
export function controlWarningText(value: string): string {
  return value === "tool-auth-unverified" ? "tool-auth-unverified: gh auth status, Git identity, and configured CLIs were not checked." : value;
}
/** Do not serialize arbitrary participant values or error messages at a public boundary. */
export function safeControlOutcome(result: Outcome<unknown> & { refusal?: unknown }, scope?: ControlOutcomeScope): SafeControlOutcome {
  const home = safeHome(result.home);
  const rawRefusal = result.refusal && typeof result.refusal === "object" && !Array.isArray(result.refusal) ? result.refusal as Record<string, unknown> : null;
  const withheld = result.code !== 0 && result.reason === "move-source-home-mismatch" ? parseFirstHomeWithheld(rawRefusal?.firstHomeWithheld) : null;
  const candidate = safeMoveCause(result.causeCode);
  const moveCause = candidate === "move-first-home-withheld" && !withheld ? undefined : candidate;
  const causeCode = moveCause ?? safeCauseCode(result.causeCode);
  // provision.ts is the sole producer of permission repairs and binds them to the destination home.
  const safeRepair = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const command = publicBoxRepairCommand(value);
    return command === "See docs/guide/roaming-upgrade.md" || moveCause === "move-workspace-unmapped" && command === "spider roam repo map <repo> <path>" || /^spider roam (?:doctor|upgrade|forget|disable|enable)(?: [A-Za-z0-9._-]+)?$/.test(command) ||
      /^spider roam upgrade [A-Za-z0-9._-]+ --operation-id [A-Za-z0-9._-]+$/.test(command) ||
      /^spider roam upgrade [A-Za-z0-9._-]+ --replace-core-pin$/.test(command) ||
      result.reason === "destination-permissions-unsafe" && isPermissionRepairCommand(command) ? command : null;
  };
  const repair = safeRepair(result.repairCommand);
  const raw = result.value && typeof result.value === "object" && !Array.isArray(result.value) ? result.value as Record<string, unknown> : null;
  const value: Record<string, unknown> = {};
  if (scope === "removal") {
    if (result.code === 0 && result.reason === "peer-removed" && validEnrollmentAlias(raw?.alias) && isMachineId(raw.machineId)) {
      value.alias = raw.alias;
      value.machineId = raw.machineId;
    }
  } else if (raw) {
    if (scope === "setup" && result.code === 0 && result.reason === "setup-complete" && isMachineId(raw.machineId)) value.machineId = raw.machineId;
    if (scope === "enrollment" && result.code === 0 && ["installed", "installed-hosting-disabled"].includes(result.reason) &&
        validProvisionPath(raw.installedCli)) value.installedCli = raw.installedCli;
    if (result.code === 0 && ["moved", "same-home", "rolled-back"].includes(result.reason) && typeof raw.destinationRoot === "string" && isAbsolute(raw.destinationRoot) && raw.destinationRoot.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(raw.destinationRoot)) value.destinationRoot = raw.destinationRoot;
    if (result.reason === "store-prune-failed" && raw.failure && typeof raw.failure === "object" && !Array.isArray(raw.failure)) {
      const failure = raw.failure as Record<string, unknown>;
      if (typeof failure.check === "string" && /^[a-z][a-z-]{0,63}$/.test(failure.check) && typeof failure.path === "string" && isAbsolute(failure.path))
        value.failure = { check: failure.check, path: failure.path.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 512) };
    }
    if (result.code === 1 && result.reason === "participant-doctor-refused" && Array.isArray(raw.diagnostics)) {
      value.diagnostics = raw.diagnostics.slice(0, 32).flatMap(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const row = item as Record<string, unknown>;
        if (row.severity !== "block" || typeof row.reason !== "string" || !row.reason || row.reason.length > 1024 || /[\u0000-\u001f\u007f]/.test(row.reason)) return [];
        return [{ severity: "block", reason: row.reason, repairCommand: safeRepair(row.repairCommand) }];
      });
    }
    if (raw.sourceCleanup !== undefined) try { value.sourceCleanup = parseSourceCleanup(raw.sourceCleanup); } catch {
      if (result.code === 0) value.sourceCleanup = { status: "pending", reason: "move-journal-invalid", blockers: [validateBlockerId("move-journal-invalid")] } satisfies SourceCleanup;
    }
    for (const key of ["terminal", "intercomAddress"] as const) if (token(raw[key])) value[key] = raw[key];
    if (Array.isArray(raw.warnings)) value.warnings = raw.warnings.filter(safeWarning);
    const pruneEntry = (item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const row = item as Record<string, unknown>;
      return token(row.key) && typeof row.path === "string" && isAbsolute(row.path) && row.path.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(row.path)
        ? { key: row.key as string, path: row.path } : null;
    };
    if (Array.isArray(raw.candidates)) value.candidates = raw.candidates.flatMap(item => token(item) ? [item] : pruneEntry(item) ? [pruneEntry(item)] : []);
    if (Array.isArray(raw.removed)) value.removed = raw.removed.flatMap(item => pruneEntry(item) ? [pruneEntry(item)] : []);
    if (Array.isArray(raw.unavailable)) value.unavailable = raw.unavailable.flatMap(item => {
      const entry = pruneEntry(item);
      if (!entry || !item || typeof item !== "object" || !("check" in item)) return [];
      return [{ ...entry, check: item.check === "session-in-use" ? "session-in-use" : "path-unavailable",
        repair: item.check === "session-in-use" ? "Recover or finish the session action before pruning its workspace." : "Mount or restore the path, then inspect again. Nothing was pruned." }];
    });
    if (raw.presentation === "pending" || raw.presentation === "complete") value.presentation = raw.presentation;
    if (Array.isArray(raw.homes)) {
      const homes = raw.homes.map(safeHome);
      if (homes.every(item => item !== null)) value.homes = homes;
    }
    if (typeof raw.hostingReady === "boolean") value.hostingReady = raw.hostingReady;
    if (result.code === 0 && ["installed", "installed-hosting-disabled"].includes(result.reason) && typeof raw.hostingReady === "boolean" &&
        (raw.permissionTightenings === null || isPermissionTighteningCount(raw.permissionTightenings))) value.permissionTightenings = raw.permissionTightenings;
    if (result.code === 0 && ["installed", "installed-hosting-disabled"].includes(result.reason) && typeof raw.hostingReady === "boolean" &&
        isAgentModeRepairs(raw.privateModeRepairs)) value.privateModeRepairs = raw.privateModeRepairs;
    if (Array.isArray(raw.outcomes)) value.outcomes = raw.outcomes.flatMap(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const row = item as Record<string, unknown>;
      if (![0, 1, 2, 3].includes(row.code as number) || typeof row.reason !== "string") return [];
      const receipt = row.value && typeof row.value === "object" && !Array.isArray(row.value) ? row.value as Record<string, unknown> : null;
      const validReceipt = receipt && token(receipt.batchId) && token(receipt.stream) && Number.isSafeInteger(receipt.through) &&
        typeof receipt.sha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.sha256) &&
        (receipt.applyMs === null || typeof receipt.applyMs === "number" && Number.isFinite(receipt.applyMs) && receipt.applyMs >= 0)
        ? { batchId: receipt.batchId, stream: receipt.stream, through: receipt.through, sha256: receipt.sha256, applyMs: receipt.applyMs === null ? null : Math.round(receipt.applyMs as number) } : null;
      const causeCode = safeCauseCode(row.causeCode), operationKind = row.code === 0 ? undefined : safeAgentOperationKind(row.operationKind);
      return [{ code: row.code, reason: safeReason(row.reason), operationId: token(row.operationId) ?? "", home: safeHome(row.home),
        epoch: Number.isSafeInteger(row.epoch) ? row.epoch : null, repairCommand: safeRepair(row.repairCommand), value: validReceipt,
        ...(causeCode ? { causeCode } : {}), ...(operationKind ? { operationKind } : {}) }];
    });
    if (Array.isArray(raw.information)) value.information = raw.information.flatMap(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const info = item as Record<string, unknown>, machine = token(info.machine), reason = info.reason;
      return machine && typeof reason === "string" && (/^(?:missing|unreadable|corrupt|unsafe|uninspectable):(?:repo|worktree|replica)(?::[A-Za-z0-9._:-]{1,256})?: \/[^\u0000-\u001f\u007f]{1,512}$/.test(reason) || reason === INTERCOM_UNIQUENESS_DESCRIPTION || /^intercom-other-extension: [A-Za-z0-9@._/-]{1,128} \(not classified for intercom\)\.$/.test(reason)) ? [{ machine, reason }] : [];
    });
    if (Array.isArray(raw.issues)) value.issues = raw.issues.flatMap(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const issue = item as Record<string, unknown>, reason = token(issue.reason), repairCommand = safeRepair(issue.repairCommand);
      const hasCause = reason?.endsWith(":agent-operation-failed") || /^preflight-failed:[^:]+:intercom-(?:broker|settings-unique|legacy-drained|link)$/.test(reason ?? "");
      const cause = hasCause ? safeCauseCode(issue.causeCode) : undefined;
      const pairDetail = typeof issue.detail === "string" && (
        /^preflight-failed:[^:]+:intercom-fence-mismatch$/.test(reason ?? "") && /^Pair [A-Za-z0-9][A-Za-z0-9._-]{0,127} does not match the current fence\.$/.test(issue.detail) ||
        /^preflight-failed:[^:]+:intercom-revocation-unconfirmed$/.test(reason ?? "") && /^Pair [A-Za-z0-9][A-Za-z0-9._-]{0,127} has an unconfirmed revocation\.$/.test(issue.detail));
      const legacyLaunchWarning = ["roaming-enabled", "enable-unavailable", "enable-pending"].includes(result.reason) && issue.severity === "warning" &&
        /^(?:exact-launch:[A-Za-z0-9-]+(?::[A-Za-z0-9._-]+)?|legacy-launch-check-unavailable(?::[A-Za-z0-9-]+)?)$/.test(reason ?? "");
      const legacyMoveWarning = ["roaming-disabled", "disable-unavailable", "disable-pending"].includes(result.reason) && issue.severity === "warning" &&
        /^(?:legacy-move-pending:[A-Za-z0-9._-]+|legacy-move-check-unavailable)$/.test(reason ?? "");
      return reason && repairCommand ? [{ reason, repairCommand, ...(cause ? { causeCode: cause } : {}),
        ...(legacyLaunchWarning || legacyMoveWarning ? { severity: "warning" } : {}),
        ...(legacyMoveWarning && typeof issue.detail === "string" && issue.detail.endsWith(LEGACY_MOVE_UPGRADE_ADVICE)
          ? { detail: LEGACY_MOVE_UPGRADE_ADVICE }
          : legacyLaunchWarning && typeof issue.detail === "string" && issue.detail.includes("roaming-upgrade.md#settle-old-work-only-after-approval")
            ? { detail: "For legacy work, see docs/guide/roaming-upgrade.md#settle-old-work-only-after-approval." }
            : pairDetail || issue.detail === "Start Herdr or check hc on this machine." ? { detail: issue.detail } : {}) }] : [];
    });
  }
  const sourceCleanup = value.sourceCleanup as SourceCleanup | undefined;
  const failure = result.code !== 0 && result.reason.startsWith("move-") ||
    result.code === 0 && result.reason === "moved" && sourceCleanup?.status === "pending" ? parseMoveFailure(result.failure) : undefined;
  let refusal: MoveRefusal | undefined;
  if (result.refusal && typeof result.refusal === "object" && !Array.isArray(result.refusal)) {
    const rawRefusal = result.refusal as Record<string, unknown>, code = rawRefusal.code;
    if (typeof code === "string" && Object.hasOwn(MOVE_REFUSAL_MESSAGES, code) && code === result.reason && result.code !== 0 && Array.isArray(rawRefusal.blockers)) {
      const rawWarning = rawRefusal.hostingWarning;
      const warning: HostingWarning | undefined = code === "move-destination-pending" && validHostingWarning(rawWarning)
        ? copyHostingWarning(rawWarning) : undefined;
      const message = MOVE_REFUSAL_MESSAGES[code as MoveRefusalCode] + (moveCause ? ` ${moveFailureRepair(moveCause)}` : "") + (warning ? ` ${hostingWarningText(warning)}` : "");
      if (rawRefusal.message === message) try {
        refusal = { code: code as MoveRefusalCode, message, blockers: rawRefusal.blockers.map(validateBlockerId), ...(warning ? { hostingWarning: warning } : {}),
          ...(moveCause === "move-first-home-withheld" && withheld ? { firstHomeWithheld: withheld } : {}) };
      } catch { /* Invalid blocker identities are never printed. */ }
    }
  }
  const operationId = scope === "removal" && !validProvisionOperationId(result.operationId) ? "" : token(result.operationId) ?? "";
  return { code: [0, 1, 2, 3].includes(result.code) ? result.code : 1, reason: safeReason(result.reason), operationId,
    home, epoch: Number.isSafeInteger(result.epoch) ? result.epoch : null, repairCommand: repair, value: Object.keys(value).length ? value : null,
    ...(causeCode ? { causeCode } : {}), ...(failure ? { failure } : {}),
    ...(result.code !== 0 && safeAgentOperationKind(result.operationKind) ? { operationKind: safeAgentOperationKind(result.operationKind) } : {}),
    ...(refusal ? { refusal } : {}) };
}
export function controlText(result: SafeControlOutcome, destinationAlias?: string): string {
  const value = result.value as { destinationRoot?: string; presentation?: string; terminal?: string; intercomAddress?: string; warnings?: string[]; candidates?: string[]; sourceCleanup?: SourceCleanup; diagnostics?: { reason: string; repairCommand: string | null }[] } | null;
  const failureText = result.failure ? `\nMove step ${result.failure.step}: ${result.failure.code}` : "";
  const movedText = value?.intercomAddress ? `Moved to ${destinationAlias ?? result.home?.machineId ?? "destination"}; terminal ${value.terminal ?? "pending"}; intercom ${value.intercomAddress}.\n${value.destinationRoot ? `Checkout: ${value.destinationRoot}\n` : ""}${value.warnings?.map(controlWarningText).join("\n") ?? ""}\n` : "Moved.\n";
  if (result.code === 0 && value?.sourceCleanup) switch (value.sourceCleanup.status) {
    case 'done': break;
    case 'pending': return `${movedText}Source cleanup pending: ${MOVE_REFUSAL_MESSAGES[value.sourceCleanup.reason].replace(/\.$/, '')}. It finishes on its own; check with \`spider roam status\`.${failureText}\n`;
    default: { const exhaustive: never = value.sourceCleanup; return exhaustive; }
  }
  if (result.code === 0 && value?.presentation === "pending") return "recovered; the pane appears when Herdr opens\n";
  if (result.code === 0 && value?.intercomAddress) return movedText;
  const diagnosticText = value?.diagnostics?.map(row => `\n${row.reason}${row.repairCommand ? `\n${row.repairCommand}` : ""}`).join("") ?? "";
  const explanation = result.refusal?.message, pause = ["destination-unknown", "move-destination-pending"].includes(result.reason) && !explanation?.includes("The source is paused")
    ? "\nThe source is paused to avoid running two copies." : "";
  const withheld = result.causeCode === "move-first-home-withheld" ? result.refusal?.firstHomeWithheld : undefined;
  const withheldText = withheld ? `\nmove-first-home-withheld: ${withheld.machineId} (${withheld.storeKind} store).` : "";
  return `${result.reason === "mac-hub-required" ? "Run this command on the Mac hub." : result.reason}${explanation ? `\n${explanation}` : ""}${withheldText}${failureText}${result.refusal?.blockers.length ? `\nBlockers: ${result.refusal.blockers.join(", ")}` : ""}${result.home ? `\nCurrent home: ${result.home.machineId} (epoch ${result.home.epoch}).` : ""}${pause}${diagnosticText}${result.repairCommand ? `\n${result.repairCommand}` : ""}${value?.candidates?.length ? `\nCandidates: ${value.candidates.join(", ")}` : ""}\n`;
}

export function sourceCleanupStatusText(item: NonNullable<RoamStatus['sourceCleanups']>[number]): string {
  return `Session ${token(item.sessionId) ?? 'unknown'}: source cleanup pending on ${token(item.sourceMachine) ?? 'unknown'}: ${MOVE_REFUSAL_MESSAGES[item.sourceCleanup.reason]}`;
}
