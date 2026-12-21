import { dispatchOptions, dispatchPeers } from "./peer-policy";
import { runLedgerUpgradeCli, type UpgradeCliPorts } from "./ledger-upgrade";
import { runIntercomLinkReceive } from "./relocate/intercom";
import { emitSessionRefusal, parseV0Control, runV0Control, runSessionAction, sessionStatusText, readV0Confirmation } from "./relocate/cli";
import { runIntercomLinkPoll, runIntercomLinkProbe, runV0LinkOnce } from "./relocate/relay-poll";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { readV0Routes } from "./relocate/intercom-routes";
import { RELAY_HOLD_MS, RELAY_POLL_MAX_BYTES } from "@spider/intercom/relay-protocol";
import { parseV0AgentReply, parseV0AgentRequest, parseV0RelayAgentRequest, V0_INTERCOM_BYTES, type V0AgentReply } from "@spider/intercom/roam-v0";
import { readPeerRevocation } from "./revocation";
import { skippedProjectDbNotice, v0SessionCatalog } from "./relocate/session-catalog";
import { requestV0Services, runV0Service, type V0PlacementControlServices } from "./relocate/service";
import { startMaintenanceHub } from "./maintenance-hub";
import { startV0Hub, runV0Agent, V0HubLockRefusal, recoverMacHomeWithoutHub } from "./relocate/runtime";
import type { V0Result } from "./relocate/types";
import { corePinDiagnostics, corePinDiagnosticText } from "./core-pin-diagnostics";
import { inspectSupervisorCorePin } from "./enrollment";
import { HOSTING_WARNING_CODE } from "./hosting-warning";
import { peerEnabledDiagnostics } from "./peer-enabled";
import { boxPiLauncherDiagnostics } from "./box-pi-launcher";
import { readMoveBindingDiagnostics } from "./move-diagnostics";
import { isMoveSetupDiagnostic } from "./setup-diagnostics";
import { controlRefusal, controlText, sourceCleanupStatusText, parseProvisionOptions, parsePublicControl, parseSessionAction, resolveControlMachine, safeControlOutcome, type ControlOutcomeScope } from "./commands";
import type { RunDisabledForget } from "./disabled-forget-contract";
import { ReadinessParseError } from "@spider/db-core/roam/readiness";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { setupBox, setupFailureText, setupHub } from "./setup";
import { validProvisionPath } from "./provision-input";
import { runProvisionCli } from "./provision-cli";
import { removePeer } from "./peer-removal";
import { observeLocalHosting } from "./production-supervisor";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, posix } from "node:path";
import { roamingCliEntry } from "./package-layout";
import { inspectLocalConsumers, isPendingLaunchDiagnostic, localHubServiceDiagnostics, localPendingMoveDiagnostics, localPendingLaunchDiagnostics, localStoreInventoryDiagnostics, localHostingWarningDiagnostics, localMoveSetupDiagnostics, localPublicationDiagnostics, localPrivateTransferDiagnostics, runLocalDoctor, runLocalStatus } from "./local-diagnostics";
import { parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import { mapRepository, RepoMapDirectoryError } from "@spider/db-core/roam/repo-map";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import { tagMemory } from "@spider/memory/tags";
import { MOVE_REFUSAL_MESSAGES, type Operation, type Outcome } from "./contracts";
import { dispatchArtifactCommand, handleAgentOperation } from "./agent";
import { openLocalCore, openLocalRuntime, readLocalIdentity } from "./runtime";
import { listStoreKeys } from "./store-inventory";
import { pruneMissingStores, StorePruneError } from "./store-prune";
import { runSettleCli } from "./store-settle";
import { createStorePort } from "./stores";
import { loadHerdrConfig, startProductionHub } from "./production-hub";
export { startProductionHub } from "./production-hub";
import { createTransport } from "./transport";
import { isPeerFailureReason, peerFailureReason, peerPreflightIssue } from "./peer-errors";
import { remoteDoctor } from "./remote-observations";
import { configureV0Service, forgetV0Peer, type V0ServiceOptions } from "./production-controls";
import { runForeground, runLocalPairCleanup, runLocalPairOperation, createLocalPairRegistry, hasPairConsent, type LocalPairCleanup, type LocalPairOperation, type LocalPairPorts } from "./intercom-local-ops";
import { parseHelperFence, requestHelperFence } from "./intercom-helper";
import { pairScopedRecipe, inspectPairUnit, stoppedPairUnitNeedsRepair } from "./intercom-pair-resources";
import type { IntercomCliOptions } from "./intercom-cli";
import { DEFAULT_SSH, DEFAULT_SSH_KEYGEN, DEFAULT_SSH_KEYSCAN } from "./intercom-ssh-defaults";
import { enrollmentCauseCode } from "./intercom-enrollment";
import { brokerStartupCause, revocationCauseCode } from "./cause-codes";
import { collectToFile, inspectBundleFile } from "./ledger-upgrade-inventory";

const HELP = `Usage: spider <command>

  spider control migrate collect --cohort <name> --sources <file> --out <file>
  spider control migrate inspect --manifest <file> [--plan <plan> --committed-home <file> --out <proof>]
  spider control migrate plan --manifest <file> --limit <negotiated bytes> --out <plan>
  spider control migrate apply --manifest <file> --plan <plan> --cohort <name> --confirm <plan SHA256> [--home-proof <proof>]
  spider roam setup [--hc <absolute path>] [--json]
  spider roam status [--json]
  spider roam sync [machine]
  spider roam preflight --request <file>
  spider roam maintenance pause|resume --run <uuid> --record <file>
  spider roam maintenance status --run <uuid>
  spider roam deploy-policy draft --machine <id> --out <absolute path> [--restarter-unit <name>]...
  spider roam deploy --approve <tarball> [--decision D<number>]
    [--migration ledger-v15 --mode trial|apply <migration scope flags>]
  spider roam deploy --release <tarball> [--migration ledger-v15 [--trial] <migration scope flags>]
  spider roam deploy --status <uuid> | --resume <uuid>
    Migration scope flags: --scope-sha256 <digest> --context-sha256 <digest>
      --environment isolated|live --window-start <epoch-ms> --window-end <epoch-ms>
  spider roam fleet status --run-dir <dir>
  spider roam enable|disable
  spider roam doctor [machine]
  spider roam enroll <alias> --node <path> --hc <path> --box-root <path>
    --npm-prefix <path> --agent-dir <path> --use-destination-auth [--core-unit <name>]
    [--release <tarball>] [--yes] [--operation-id <id>] [--json]
  spider roam enroll <alias> --abandon [--json]
  spider roam upgrade <machine> --use-destination-auth
    [--release <tarball>] [--no-settings] [--yes] [--operation-id <id>] [--node <path>]
    [--core-unit <name>] [--allow-running-pi] [--json]
  spider roam upgrade <machine> [--release <tarball>] [--no-settings] [--skill <name>]...
    [--yes --consent copilot-auth] [--consent-provider <name>]... [--operation-id <id>]
    [--node <path>] [--core-unit <name>] [--allow-running-pi] [--json]
  spider roam upgrade <machine> --replace-core-pin [other upgrade options]
    Node and core-unit overrides apply only to enrolled boxes.
  spider roam intercom enroll --graph <file> [--operation <id>]
  spider roam intercom cancel <pair-id>
  spider roam intercom revoke <pair-id> [--fence-epoch <historical-epoch>] [--json]
  spider roam stop <session> [--now] [--json]
  spider roam start <session> [--json]
  spider roam forget <machine> --confirm "destroyed <machine UUID>"
  spider roam remove <alias> --from <uuid> [--operation-id <id>] [--yes] [--json]
  spider roam stores prune [--confirm]
  spider roam stores retire --expect <file> --protect <file> (--out <file> | --confirm <digest>)
    The protect file must list every active worktree, one absolute path per line.
  spider roam stores settle --paths-file <file> --out <file> [--confirm <digest>]
  spider roam repo map <repo-key> <local-store>
  spider roam memory tag <store-key> <uuid> <machine|all>
  spider roam relocate <session> <machine>
  spider roam set-home <session> <machine> --force

The collect source file is private JSON with all paths absolute and normalized:
  {"version":1,"machine":"<uuid>","globalRoot":"<dir>",
   "projects":[{"path":"<database>","project":"<worktree>"}],
   "repos":[{"path":"<database>","project":"<worktree>"}],
   "transcriptRoots":["<dir>"],
   "additional":[{"path":"<database>","scope":"worktree|repo|global"}]}
Use empty arrays where needed. Place the input, scratch and output outside all source directories.
The output is private evidence and named holds, not permission to migrate.

The private inspect bundle contains:
  {"version":1,"cohort":"<name>","parts":[{"sha256":"<part digest>","content":{...}}],
   "writers":[{"part":"<part digest>","file":"<absolute path>"}],
   "stores":[{"part":"<part digest>","file":"<absolute path>"}],
   "holders":[{"key":"<store key>","parts":["<part digest>"]}],"resolutions":[]}
Use the digest printed by collect and the exact collected JSON as content. Include every store,
writer and holder, including former writers. Use explicit empty arrays where needed.
This release accepts only empty resolutions. Missing or ambiguous transcripts remain held.
Inspect prints candidate findings, not permission to migrate. Input and delivery checks remain unset.

For machine-readable output, --json must come last except with stop and start.
Stop and start accept their flags in any order. Use -- before a session name starting with a dash.
For sync or doctor, use -- <machine> or --machine <machine> for names starting with a dash.
Use enroll to add a box, or upgrade to install or repair an enrolled box.
Enrollment and upgrades carry the hub's active Pi theme files and Spider ui.* settings in every mode.
On upgrade, --no-settings keeps the box's own theme choice.
Use --use-destination-auth --yes to keep the destination's sign-in; only the look is carried.
With --use-destination-auth, --skill has no effect.
Enrollment leaves box enable as a separate local step.
Anyone with the user's shell access can invoke it. While disabled, an upgrade does not enable the box or start hosting.
Before forget, confirm the machine is destroyed. If it can still run, stop its supervisor before reassigning any homes, or two copies can run.
Forget records revocation. It does not change homes or restore files.
Remove clears a forgotten peer's hub entries. It keeps the revocation and leaves the box untouched.
Exit codes: 0 complete, 1 refused, 2 invalid arguments, 3 durable pending, reconciliation needed, or outcome unknown.
`;

function clean(value: string): string { return value.replace(/[\u0000-\u001f\u007f]/g, "?"); }
type CommandIO = { out(text: string): void; err(text: string): void; diagnostic?(message: string): void };
function outcome(code: 0 | 1 | 2 | 3, reason: string, value: unknown = null): Outcome<unknown> {
  return { code, reason, operationId: "", home: null, epoch: null, repairCommand: null, value };
}
function emitOutcome(io: CommandIO, result: Outcome<unknown> & { refusal?: unknown }, json: boolean, text?: string, scope?: ControlOutcomeScope): number {
  const safe = safeControlOutcome(result, scope);
  if (json) io.out(`${JSON.stringify(safe)}\n`);
  else (safe.code === 0 ? io.out : io.err)(text ?? controlText(safe));
  return safe.code;
}
function removalRefusalText(reason: string, machineId: string): string | undefined {
  switch (reason) {
    case "peer-not-revoked":
      return `peer-not-revoked. Confirm the box is destroyed before running: spider roam forget ${machineId} --confirm "destroyed ${machineId}"\n`;
    case "peer-has-homes":
      return "peer-has-homes. Run spider roam status to find homes that still name this UUID. Resolve those homes before removing the box.\n";
    case "peer-operation-incomplete":
      return "peer-operation-incomplete. Run spider roam status to check for unfinished work. An unfinished sync cannot be settled after forget.\n";
    case "peer-move-in-flight":
      return "peer-move-in-flight. Wait for the move to finish before removing the box.\n";
    case "peer-mismatch":
      return "peer-mismatch. Run spider roam status to check the alias and UUID. If they match, run spider roam doctor.\n";
    case "remove-consent-required":
      return "remove-consent-required. Pass --yes to run without a terminal.\n";
    default: return undefined;
  }
}
function positional(value: string | undefined, literal: boolean): boolean {
  return typeof value === "string" && value.length > 0 && (literal || !value.startsWith("-")) && !/[\u0000-\u001f\u007f]/.test(value);
}
function normalize(input: readonly string[]): { args: readonly string[]; literalFrom: number } {
  if (input[0] === "roam" && (input[1] === "sync" || input[1] === "doctor") && input[2] === "--machine" && input.length === 4)
    return { args: [input[0], input[1], input[3]], literalFrom: 2 };
  const end = input.indexOf("--");
  return end < 1 ? { args: input, literalFrom: Infinity } : { args: [...input.slice(0, end), ...input.slice(end + 1)], literalFrom: end };
}
function valid(args: readonly string[], literalFrom: number): boolean {
  const item = (index: number) => positional(args[index], index >= literalFrom);
  if (args[0] === "move") return args.length === 3 && item(1) && item(2);
  if (args[0] !== "roam") return false;
  switch (args[1]) {
    case "status": return args.length === 2 || args.length === 3 && (args[2] === "--json" && literalFrom > 2 || item(2))
      || args.length === 4 && item(2) && args[3] === "--json" && literalFrom > 3;
    case "enable": case "disable": return args.length === 2;
    case "sync": case "doctor": return args.length === 2 || args.length === 3 && item(2);
    case "forget": case "stop": case "resume": return args.length === 3 && item(2);
    case "stores": return args[2] === "prune" && (args.length === 3 || args.length === 4 && args[3] === "--confirm");
    case "repo": return args[2] === "map" && args.length === 5 && item(3) && item(4);
    case "memory": return args[2] === "tag" && args.length === 6 && item(3) && item(4) && item(5);
    default: return false;
  }
}

async function readArtifactInput(limit: number, supplied?: Buffer): Promise<Buffer> {
  if (supplied !== undefined) {
    if (supplied.length > limit) throw new Error("request too large");
    return Buffer.from(supplied);
  }
  if (process.stdin.isTTY) throw new Error("artifact bytes required");
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > limit) { process.stdin.destroy(); throw new Error("request too large"); }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

/** Parse before loading configuration, a database, or a transport. */
function setupPendingCause(error: unknown): { code: string } {
  return { code: enrollmentCauseCode(error) };
}

export async function main(argv: readonly string[], io: CommandIO, options?: { ledgerUpgrade?: UpgradeCliPorts; bundleUrl?: URL; stdin?: Buffer; pairPorts?: LocalPairPorts; fencePort?: typeof requestHelperFence; intercomOptions?: IntercomCliOptions; intercomDoctor?: Parameters<typeof runLocalDoctor>[0]["intercomDoctor"]; runDisabledForget?: RunDisabledForget; retireHolders?: import("./store-retire").RetireHolderPort; moveFactory?: import("./move-runtime-contracts").MoveRuntimeFactory; placementFactory?: import("./contracts").PlacementFactory; v0?: { hub?(root: string): Promise<{ stop(): Promise<void> }>; services?: V0PlacementControlServices; catalog?: readonly { id: string; name: string | null }[]; confirmation?(prompt: string): Promise<string | null>; agent?(input: unknown, root: string): Promise<V0Result<unknown>>; intercom?(input: unknown, root: string): Promise<V0AgentReply | null>; lifecycle?: Partial<V0ServiceOptions> } }): Promise<number> {
  if (argv[0] === "roam" && argv[1] === "stores" && argv[2] === "settle") return runSettleCli(argv.slice(3), io);
  if (options?.ledgerUpgrade && argv[0] === "control" && argv[1] === "migrate") return runLedgerUpgradeCli(argv.slice(2), io, options.ledgerUpgrade);
  if (argv[0] === "control" && argv[1] === "migrate" && argv[2] === "collect") {
    const use = "Use spider control migrate collect --cohort <name> --sources <file> --out <file> [--format 1|2].\n";
    if (argv.length !== 9 && argv.length !== 11) { io.err(use); return 2; }
    const options = new Map<string, string>();
    for (let i = 3; i < argv.length; i += 2) {
      if (!["--cohort", "--sources", "--out", "--format"].includes(argv[i]) || options.has(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith("--")) { io.err(use); return 2; }
      options.set(argv[i], argv[i + 1]);
    }
    if (!["--cohort", "--sources", "--out"].every(key => options.has(key)) ||
        options.has("--format") && !["1", "2"].includes(options.get("--format")!)) { io.err(use); return 2; }
    try {
      const format = options.get("--format") === "2" ? 2 : 1;
      const result = collectToFile(options.get("--cohort")!, options.get("--sources")!, options.get("--out")!, format);
      io.out(`Collected ${result.files} files with ${result.holds} holds. SHA256 ${result.sha256}\n`);
      return 0;
    } catch (error) {
      io.err(`Collection refused: ${clean(error instanceof Error ? error.message : "unavailable evidence")}\n`);
      return 1;
    }
  }
  if (argv[0] === "control" && argv[1] === "migrate" && argv[2] === "inspect" && !argv.includes("--committed-home")) {
    if (argv.length !== 5 || argv[3] !== "--manifest" || !argv[4] || argv[4].startsWith("--")) {
      io.err("Use spider control migrate inspect --manifest <file>.\n"); return 2;
    }
    try {
      io.out(`${JSON.stringify(inspectBundleFile(argv[4]))}\n`);
      return 0;
    } catch (error) {
      io.err(`Inspection refused: ${clean(error instanceof Error ? error.message : "unavailable evidence")}\n`);
      return 1;
    }
  }
  if (argv[0] === "control" && argv[1] === "migrate") return runLedgerUpgradeCli(argv.slice(2), io, options?.ledgerUpgrade);
  let root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
  const privateRoot = argv[0] === "--global-root";
  if (privateRoot) {
    if (!argv[1] || !isAbsolute(argv[1]) || argv[2] !== "roam" || !["agent", "artifact", "observe", "intercom"].includes(argv[3])) {
      io.err("Invalid arguments. Run spider --help for usage.\n"); return 2;
    }
    root = argv[1]; argv = argv.slice(2);
  }
  if (argv.length === 0 || argv.length === 1 && ["--help", "-h", "help"].includes(argv[0]) ||
      argv.length === 2 && argv[0] === "roam" && ["--help", "-h", "help"].includes(argv[1])) {
    io.out(HELP);
    return 0;
  }
  if (argv[0] === "roam" && argv[1] === "deploy-policy") return (await import("./deploy-policy-draft")).runPolicyDraft(root,argv.slice(2),io);
  if (argv[0] === "roam" && argv[1] === "deploy-job") return (await import("./deploy-job")).runDeployJobEntry(argv.slice(2), io, options?.stdin);
  if (argv[0] === "roam" && argv[1] === "deploy") {
    const {installedOwner}=await import('./deploy-hub-install');
    return (await import('./deploy-cli')).runDeploy(root,argv.slice(2),io,installedOwner(root));
  }
  if (argv[0] === "roam" && argv[1] === "preflight") return (await import("./preflight")).runPreflight(argv.slice(2), io);
  if (argv[0] === "roam" && argv[1] === "maintenance") return (await import("./maintenance-cli")).runMaintenance(root, argv.slice(2), io);
  if (argv[0] === "roam" && argv[1] === "fleet") {
    if (argv[2] !== "status") { io.err("Use spider roam fleet status --run-dir <dir>.\n"); return 2; }
    return (await import("./fleet-cli")).runFleet(argv.slice(2), io);
  }
  if (argv[0] === "roam" && argv[1] === "stores" && argv[2] === "retire") {
    const use = "Use spider roam stores retire --expect <file> --protect <file> (--out <file> | --confirm <digest>).\n";
    const flags = new Map<string, string>();
    for (let i = 3; i < argv.length; i += 2) {
      if (!["--expect", "--protect", "--confirm", "--out"].includes(argv[i]) || flags.has(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith("-")) { io.err(use); return 2; }
      flags.set(argv[i], argv[i + 1]);
    }
    if (!flags.has("--expect") || !flags.has("--protect") || flags.has("--confirm") === flags.has("--out")) { io.err(use); return 2; }
    const emptyCounts = () => ({ entries: { "absent-registration": 0, "stub-store": 0, "legacy-store": 0, "stale-binding": 0, "orphan-binding": 0 }, removed: {
      projects: 0, session_bindings: 0, roam_store_links: 0, roam_folder_associations: 0, roam_workspace_maps: 0, roam_repo_maps: 0, roam_cursors: 0,
    } });
    try {
      const { retireStores, writeRetirePlan } = await import("./store-retire");
      const result = await retireStores({ root, expectFile: flags.get("--expect")!, protectFile: flags.get("--protect")!, confirm: flags.get("--confirm"), holders: options?.retireHolders });
      const out = flags.get("--out") ?? null;
      if (out) writeRetirePlan(out, result);
      const counts = emptyCounts();
      for (const entry of result.entries) counts.entries[entry.kind]++;
      for (const name of Object.keys(counts.removed) as Array<keyof typeof counts.removed>) counts.removed[name] = result.plan.removed[name].length;
      io.out(`${JSON.stringify({ digest: result.digest, out, counts, reason: null })}\n`);
      return 0;
    } catch (error) {
      const detail = error instanceof Error && error.message.startsWith("stub-not-empty:") ? error.message.slice("stub-not-empty:".length) : null;
      const message = detail !== null ? /^[A-Za-z0-9_ .-]{1,100}$/.test(detail) ? `stub-not-empty:${detail}` : "stub-not-empty" :
        error instanceof Error && /^[a-z][a-z0-9-]{0,80}$/.test(error.message) ? error.message : "retire-unavailable";
      io.out(`${JSON.stringify({ digest: null, out: null, counts: emptyCounts(), reason: message })}\n`);
      io.err(`Retirement refused: ${message}${detail !== null && message === "stub-not-empty" ? ` (${JSON.stringify(detail)})` : ""}\n`);
      return 1;
    }
  }
  if (argv[0] === "roam" && argv[1] === "setup") {
    const json = argv.at(-1) === "--json", args = argv.slice(2, json ? -1 : undefined);
    const use = "Use spider roam setup [--hc <absolute path>] [--json].\n";
    if (args.length && (args.length !== 2 || args[0] !== "--hc" || !validProvisionPath(args[1]))) {
      return emitOutcome(io, outcome(2, "setup-invalid-arguments"), json, use);
    }
    const result = await setupHub(root, { hc: args[1] });
    const text = result.code === 0 ? "Roaming setup complete. Run spider roam doctor before enabling.\n"
      : result.code === 2 ? use : setupFailureText(result.reason);
    return emitOutcome(io, result, json, text, "setup");
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv[2] === "--v0" && argv[3] === "setup") {
    const invalid = () => { io.err("Invalid private v0 setup request.\n"); return 2; };
    if (!privateRoot || argv.length !== 4) return invalid();
    let input: unknown;
    try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readArtifactInput(16 * 1024, options?.stdin))); }
    catch { return invalid(); }
    const result = await setupBox(root, input, { bundleUrl: options?.bundleUrl });
    if (!result.ok) { io.err(setupFailureText(result.reason)); return result.code; }
    const { version, kind, machineId, hubMachineId, coreId } = result.receipt;
    io.out(`${JSON.stringify({ version, kind, machineId, hubMachineId, coreId })}\n`);
    return 0;
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv[2] === "--v0" && argv[3] === "intercom") {
    try {
      if (argv.length !== 4) throw new Error("Invalid private intercom arguments");
      const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readArtifactInput(V0_INTERCOM_BYTES, options?.stdin)));
      const request = parseV0AgentRequest(input) ?? parseV0RelayAgentRequest(input);
      if (!request) throw new Error("Invalid private intercom request");
      const requestId = request.version === 2 ? request.request.requestId : request.requestId;
      const plain = request.version === 2 ? request.request : request;
      const refuseLegacy = async (): Promise<V0AgentReply> => {
        const config = readLocalIdentity(root);
        let code: "unauthorized" | "unreachable" | "unsupported" = "unauthorized";
        if (config.role === "box" && plain.toMachineId === config.machineId) {
          const { agentDir } = readV0Routes(root, config);
          const ready = await requestLinkBroker(agentDir, { kind: "ready" });
          // Preserve the v0 error vocabulary for old callers. No v0 lookup or delivery runs.
          code = ready.kind === "refused" && ready.code === "unreachable" ? "unreachable" : "unsupported";
        }
        return { version: 1, requestId, machineId: config.machineId, kind: "refused", code };
      };
      const reply = options?.v0?.intercom ? await options.v0.intercom(request, root) : await refuseLegacy();
      const parsed = parseV0AgentReply(reply, request.version === 2 && request.thread?.kind === "reply");
      if (!parsed || parsed.requestId !== requestId) throw new Error("Invalid private intercom reply");
      const output = `${JSON.stringify(parsed)}\n`;
      if (Buffer.byteLength(output) > V0_INTERCOM_BYTES) throw new Error("Private intercom reply too large");
      io.out(output);
      return 0;
    } catch { io.err("Invalid or unavailable private intercom request.\n"); return 2; }
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv[2] === "--v0" && argv[3] === "resident-fence") {
    try {
      if (!privateRoot || argv.length !== 4) throw new Error("An explicit root is required");
      const { callLocalResidentFence, parseResidentFenceRequest, RESIDENT_FENCE_BYTES } = await import("./relocate/adapters");
      const bytes = await readArtifactInput(RESIDENT_FENCE_BYTES, options?.stdin);
      const request = parseResidentFenceRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      const config = readLocalIdentity(root);
      if (!request || !config.enabled || config.role !== "box" || config.machineId === config.hubMachineId ||
          request.sourceMachineId !== config.machineId || request.hubMachineId !== config.hubMachineId) throw new Error("Resident fence refused");
      const result = await callLocalResidentFence(root, request);
      if (result === "unavailable") throw new Error("Resident fence refused");
      io.out(`${JSON.stringify(result === "acknowledged" ? { ...request, ok: true } : { ...request, ok: false, reason: result })}\n`);
      return 0;
    } catch { io.err("Invalid or unavailable private resident fence.\n"); return 2; }
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv[2] === "--v0" && argv[3] === "intercom-link") {
    try {
      if (!privateRoot) throw new Error("An explicit root is required");
      const reply = argv[4] === "probe" && argv.length === 6
        ? await runIntercomLinkProbe(root, argv[5], await readArtifactInput(V0_INTERCOM_BYTES, options?.stdin))
        : argv[4] === "poll" && argv.length === 5
        ? await runIntercomLinkPoll(root, await readArtifactInput(RELAY_POLL_MAX_BYTES, options?.stdin))
        : argv[4] === "receive" && argv.length === 7
        ? await runIntercomLinkReceive(root, argv[5], argv[6], await readArtifactInput(V0_INTERCOM_BYTES, options?.stdin)) : null;
      if (!reply) throw new Error("Invalid private intercom link arguments");
      io.out(reply.toString("utf8"));
      return 0;
    } catch { io.err("Invalid or unavailable private intercom link.\n"); return 2; }
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv[2] === "--v0" && argv[3] === "link") {
    try {
      const holdMs = argv[5] === "0" ? 0 : argv[5] === String(RELAY_HOLD_MS) ? RELAY_HOLD_MS : null;
      if (argv.length !== 6 || argv[4] !== "--hold-ms" || holdMs === null) throw new Error("Invalid private link arguments");
      const input = await readArtifactInput(RELAY_POLL_MAX_BYTES, options?.stdin);
      io.out((await runV0LinkOnce(root, input, holdMs, undefined, true)).toString("utf8"));
      return 0;
    } catch { io.err("Invalid or unavailable private relay poll.\n"); return 2; }
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv[2] === "--v0" && argv[3] === "relay") {
    if (argv.length !== 4) { io.err("Invalid private relay arguments.\n"); return 2; }
    io.err("Intercom links are managed by the running roaming hub. Upgrade both machines.\n");
    return 1;
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv[2] === "--v0") {
    if (argv.length !== 3) { io.out(`${JSON.stringify({ ok: false, refusal: { code: "invalid-arguments", message: "Invalid private v0 request.", nextStep: "Use the private v0 agent protocol." } })}\n`); return 2; }
    let input: unknown;
    try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readArtifactInput(4 * 1024 * 1024, options?.stdin))); }
    catch { io.out(`${JSON.stringify({ ok: false, refusal: { code: "invalid-arguments", message: "Invalid private v0 request.", nextStep: "Send bounded UTF-8 JSON to the private v0 agent." } })}\n`); return 2; }
    const result = await (options?.v0?.agent ?? runV0Agent)(input, root);
    // A valid protocol reply is transport success; callers inspect its refusal.
    io.out(`${JSON.stringify(result)}\n`); return 0;
  }
  if (argv[0] === "roam" && argv[1] === "hub-v0") {
    if(argv.length!==2){io.err("Use spider roam hub-v0.\n");return 2;}
    try{await runV0Service(()=>startMaintenanceHub(root, () => (options?.v0?.hub ?? startV0Hub)(root)));return 0;}
    catch(error){io.err(error instanceof V0HubLockRefusal ? `${error.message}\n` : "The v0 hub could not start. Check the local roaming configuration.\n");return 1;}
  }
  if (argv[0] === "roam" && ["relocate", "set-home"].includes(argv[1])) {
    const control = parseV0Control(argv), json = argv.at(-1) === "--json";
    const refusal = (code: "invalid-arguments" | "home-unavailable", message: string, nextStep: string, exit: number) => {
      const result = { ok: false, refusal: { code, message, nextStep } };
      if (json) io.out(`${JSON.stringify(result)}\n`); else io.err(`${message}\n${nextStep}\n`); return exit;
    };
    if (!control) return refusal("invalid-arguments", "Invalid v0 command arguments.", "Use roam relocate <session> <machine> or roam set-home <session> <machine> --force.", 2);
    let config: ReturnType<typeof readLocalIdentity>;
    try { config = readLocalIdentity(root); }
    catch { return refusal("home-unavailable", "The local roaming configuration could not be read.", "Run spider roam doctor to check the local configuration, then retry.", 1); }
    let catalog = options?.v0?.catalog ?? [];
    if (!options?.v0?.catalog && config.role === "hub" && (config.enabled || control.kind === "set-home")) {
      try {
        const core = openLocalCore(root);
        try {
          const { sessions, skippedProjectDbs } = v0SessionCatalog(core.db);
          catalog = sessions;
          if (skippedProjectDbs > 0) io.err(`${skippedProjectDbNotice(skippedProjectDbs)}\n`);
        } finally { core.close(); }
      } catch { return refusal("home-unavailable", "The local session catalog could not be read safely.", "Run spider roam doctor to check the local databases, then retry.", 1); }
    }
    const confirmation = options?.v0?.confirmation ?? readV0Confirmation;
    const socket = requestV0Services(root);
    const services = options?.v0?.services ?? { ...socket, async setHome(request: Parameters<V0PlacementControlServices["setHome"]>[0]) {
      try { return await socket.setHome(request); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (config.enabled || request.destinationMachine !== config.machineId || code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
        return recoverMacHomeWithoutHub(root, request);
      }
    } };
    return runV0Control(control, config, catalog, services, { ...io, confirmation },
      { json, isForgotten: machineId => readPeerRevocation(root, machineId) });
  }
  if (argv[0] === "move" || argv[0] === "roam" && argv[1] === "move") {
    const json = argv.at(-1) === "--json";
    if (parsePublicControl(argv[0] === "roam" ? argv.slice(1) : argv)?.kind !== "move") {
      return emitOutcome(io, outcome(2, "invalid-arguments"), json, "Invalid arguments. Use spider roam relocate <session> <machine>.\n");
    }
    const message = "The legacy move command was replaced by spider roam relocate. Run spider roam relocate <session> <machine>.";
    if (json) io.out(`${JSON.stringify({ code: 1, reason: "move-replaced", message })}\n`);
    else io.err(`${message}\n`);
    return 1;
  }
  if (argv[0] === "roam" && (argv[1] === "enable" || argv[1] === "disable")) {
    const json = argv.at(-1) === "--json";
    if (argv.length !== (json ? 3 : 2)) return emitOutcome(io, outcome(2, "invalid-arguments"), json, `Use spider roam ${argv[1]} [--json].\n`);
    const result = await configureV0Service(root, argv[1] === "enable", {
      resolveCli: () => roamingCliEntry(options?.bundleUrl ?? new URL(import.meta.url)),
      bundleUrl: options?.bundleUrl, ...options?.v0?.lifecycle,
    });
    if (json && result.reason === "v0-move-in-progress") {
      io.out(`${JSON.stringify({ ...outcome(result.code, result.reason), operationId: result.operationId, nextStep: result.nextStep })}\n`);
      return result.code;
    }
    const value = result.information || result.issues ? { information: result.information, issues: result.issues } : null;
    const message = result.message.split("\n").map(clean).join("\n");
    const response = { ...outcome(result.code, result.reason, value),
      ...(result.repairCommand ? { repairCommand: result.repairCommand } : {}) };
    if (json && result.code !== 0) {
      io.diagnostic?.(message);
      if (argv[1] === "enable") {
        io.out(`${JSON.stringify({ ...safeControlOutcome(response), message: message.slice(0, 4096) })}\n`);
        return result.code;
      }
    }
    return emitOutcome(io, response, json, `${message}\n`);
  }
  if (argv[0] === "roam" && (argv[1] === "stop" || argv[1] === "start")) {
    const { json, control } = parseSessionAction(argv);
    if (!control)
      return emitSessionRefusal(io, "invalid-arguments", json, undefined, 2);
    try {
      const config = readLocalIdentity(root);
      if (config.role !== "hub" || config.machineId !== config.hubMachineId) return emitSessionRefusal(io, "mac-hub-required", json);
      if (!config.enabled) return emitSessionRefusal(io, "roaming-disabled", json);
      const core = openLocalCore(root);
      try { return await runSessionAction(control, config, core.db, requestV0Services(root), { ...io, confirmation: readV0Confirmation }, json); }
      finally { core.close(); }
    } catch { return emitSessionRefusal(io, "home-unavailable", json); }
  }
  const publicInput = argv[0] === "roam" && !["agent", "artifact", "observe", "intercom", "hub"].includes(argv[1]);
  const jsonOutput = publicInput && argv.at(-1) === "--json";
  if (publicInput) {
    const control = parsePublicControl(argv);
    const forgetWarning = (machine: string | null) =>
      `Confirm the box is destroyed. If it can still run, stop its supervisor before reassigning any homes, or two copies can run. Forget records revocation. It does not change homes or restore files. Pass --confirm "destroyed ${machine ?? "<machine UUID>"}" to proceed.`;
    if (!control) {
      if (argv[0] === "roam" && argv[1] === "forget") {
        let machine: string | null = null;
        try { machine = resolveControlMachine(argv[2] ?? "", readLocalIdentity(root)); } catch { /* No identity was proved. */ }
        io.err(`${forgetWarning(machine)}\n`);
        return emitOutcome(io, outcome(2, "destroyed-machine-confirmation-required"), jsonOutput);
      }
      const invalid = argv[1] === "enroll" ? "Invalid enrollment arguments.\n" : argv[1] === "upgrade" ? "Invalid upgrade arguments.\n"
        : argv[1] === "provision" ? "Invalid box operation arguments.\n" : "Invalid arguments. Run spider --help for usage.\n";
      return emitOutcome(io, outcome(2, "invalid-arguments"), jsonOutput, invalid);
    }
    if (control.kind === "repo-map") {
      try {
        if (lstatSync(control.path).isDirectory()) {
          // A box may already have a durable snapshot even if its old source
          // is now a directory. Let mapRepository check that intent first.
          let box = false;
          try { box = readLocalIdentity(root).role === "box"; } catch { /* No box identity was proved. */ }
          if (!box) throw new RepoMapDirectoryError();
        }
      } catch (error) {
        if (error instanceof RepoMapDirectoryError) return emitOutcome(io, outcome(1, "repository-map-directory"), jsonOutput, `${error.message}\n`);
        // Missing and unreadable files keep the normal mapping refusal below.
      }
    }
    let publicConfig: ReturnType<typeof readLocalIdentity> | undefined;
    try {
      publicConfig = readLocalIdentity(root);
      const reason = controlRefusal(control, publicConfig);
      if (reason) {
        const result = { code: 1 as const, reason, operationId: "", home: null, epoch: null, repairCommand: null, value: null };
        return emitOutcome(io, result, jsonOutput);
      }
    } catch {
      if (!["status", "doctor"].includes(control.kind)) return emitOutcome(io, outcome(1, "roaming-config-unavailable"), jsonOutput);
    }
    if (control.kind === "remove") {
      const confirm = options?.v0?.confirmation ?? (process.stdin.isTTY && process.stderr.isTTY ? readV0Confirmation : undefined);
      const result = await removePeer(root, control, confirm);
      const retry = `spider roam remove ${control.alias} --from ${control.from} --operation-id ${result.operationId}${control.yes ? " --yes" : ""}${jsonOutput ? " --json" : ""}`;
      const message = result.code === 0 ? `Removed ${control.alias} from the hub. Its UUID remains revoked.\n`
        : result.reason === "remove-pending" ? `remove-pending. Retry the same request: ${retry}\n`
        : removalRefusalText(result.reason, control.from);
      if (jsonOutput && result.code === 3 && message) io.err(message);
      return emitOutcome(io, result, jsonOutput, message, "removal");
    }
    if (control.kind === "provision") {
      const request = parseProvisionOptions(control.machine, control.options);
      if (!request) return emitOutcome(io, outcome(2, "invalid-arguments"), jsonOutput, "Invalid box operation arguments.\n");
      const provisionIO = jsonOutput ? { out: io.err, err: io.err } : io;
      const result = await runProvisionCli({ root, ...request }, provisionIO, { bundleUrl: options?.bundleUrl });
      if (jsonOutput) return emitOutcome(io, result, true, undefined, request.enroll ? "enrollment" : undefined);
      if (request.enroll) {
        const { globalRoot, npmPrefix, node } = request.enroll;
        const value = safeControlOutcome(result, "enrollment").value as { installedCli?: string } | null;
        if (value?.installedCli) {
          const quote = (path: string) => /^[A-Za-z0-9_./@-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`;
          io.out(`Installed CLI: ${value.installedCli}\n`);
          io.out(`Run this from a terminal of the box's enrolled Herdr core:\n`);
          io.out(`SPIDER_GLOBAL_ROOT=${quote(globalRoot)} SPIDER_ROAM_PI=${quote(posix.join(npmPrefix, "bin/pi"))} ${quote(node)} ${quote(value.installedCli)} roam enable\n`);
        }
      }
      return result.code;
    }
    if (control.kind === "forget" && publicConfig) {
      const machine = resolveControlMachine(control.machine, publicConfig);
      if (!machine || machine === publicConfig.hubMachineId) return emitOutcome(io, outcome(2, "machine-not-enrolled"), jsonOutput);
      if (control.confirmation !== `destroyed ${machine}`) {
        io.err(`${forgetWarning(machine)}\n`);
        return emitOutcome(io, outcome(2, "destroyed-machine-confirmation-required"), jsonOutput);
      }
      if (!publicConfig.enabled && options?.runDisabledForget) {
        try {
          const result = await options.runDisabledForget({ machine, confirmed: true });
          const code = "code" in result ? result.code : 1;
          if (jsonOutput) io.out(`${JSON.stringify(result)}\n`);
          else {
            const pending = "results" in result ? result.results.filter(row => row.reason === "recovery-launch-pending" && row.repairCommand).map(row => `Resume ${clean(row.sessionId)}: ${row.repairCommand}`) : [];
            (code === 0 ? io.out : io.err)(result.ok && result.presentation === "pending" ? "recovered; the pane appears when Herdr opens\n" : `${[clean(result.reason), ...pending].join("\n")}\n`);
          }
          return code;
        } catch { return emitOutcome(io, outcome(3, "disabled-forget-unavailable"), jsonOutput); }
      }
      const result = await forgetV0Peer(root, machine);
      return emitOutcome(io, outcome(result.code, result.reason), jsonOutput, `${result.message}\n`);
    }
    if (jsonOutput) argv = argv.slice(0, -1);
  }
  if (privateRoot && argv.length === 3 && argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "start-broker") {
    try {
      const config = readLocalIdentity(root), agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
      const { assertBrokerStartDirectory, startGuardedIntercomBroker } = await import("./relocate/adapters");
      if (config.role !== "box") throw new Error("unsafe-broker-start");
      assertBrokerStartDirectory(agentDir);
      const doctor = await runLocalDoctor({ root, inspectIntercomDoctor: true,
        ensureIntercomBroker: () => startGuardedIntercomBroker(root, agentDir) });
      io.out(`${JSON.stringify({ version: 1, kind: "intercom-broker-start", ok: true, machineId: config.machineId, doctor })}\n`);
    } catch (error) { io.out(`${JSON.stringify({ version: 1, kind: "intercom-broker-start", ok: false, causeCode: brokerStartupCause(error) })}\n`); }
    return 0;
  }
  if (privateRoot && argv.length === 3 && argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "inspect-units") {
    try {
      const config = readLocalIdentity(root);
      if (config.role !== "box") throw new Error("machine-mismatch");
      const base = options?.pairPorts ?? { machineId: config.machineId, root, home: homedir(), run: runForeground };
      const needsRepair = await stoppedPairUnitNeedsRepair({ ...base, machineId: config.machineId, root, recipe: config.intercom.connector });
      io.out(`${JSON.stringify({ version: 1, kind: "intercom-unit-inspect", ok: true, machineId: config.machineId, needsRepair })}\n`);
    } catch { io.out(`${JSON.stringify({ version: 1, kind: "intercom-unit-inspect", ok: false })}\n`); }
    return 0;
  }
  if (argv.length === 3 && argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "repair-units") {
    io.err("Legacy pair-unit repair is retired. See docs/guide/roaming-upgrade.md.\n");
    return 1;
  }
  if (argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "enroll") {
    let graphFile: string | undefined, operationId: string | undefined;
    for (let i = 3; i < argv.length; i++) {
      if (argv[i] === "--graph" && !graphFile && argv[i + 1]) graphFile = argv[++i];
      else if (argv[i] === "--operation" && !operationId && argv[i + 1]) operationId = argv[++i];
      else { io.err("Usage: spider roam intercom enroll --graph <absolute-private-json> [--operation <id>]\n"); return 2; }
    }
    if (!graphFile) { io.err("Usage: spider roam intercom enroll --graph <absolute-private-json> [--operation <id>]\n"); return 2; }
    const { runIntercomEnrollCli } = await import("./intercom-cli");
    return runIntercomEnrollCli({ root, graphFile, operationId }, io, options?.intercomOptions);
  }
  if (argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "cancel") {
    if (argv.length !== 4 || !positional(argv[3], false)) { io.err("Usage: spider roam intercom cancel <pair-id>\n"); return 2; }
    const { runIntercomCancelCli } = await import("./intercom-cli");
    return runIntercomCancelCli({ root, pairId: argv[3] }, io, options?.intercomOptions);
  }
  if (argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "revoke") {
    const id = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
    const json = argv.at(-1) === "--json", args = json ? argv.slice(0, -1) : argv;
    if (!id(args[3] ?? "") || !(args.length === 4 || args.length === 6 && args[4] === "--fence-epoch" && id(args[5]))) {
      if (json) return emitOutcome(io, outcome(2, "invalid-arguments"), true);
      io.err("Usage: spider roam intercom revoke <pair-id> [--fence-epoch <historical-epoch>] [--json]\n"); return 2;
    }
    const { runIntercomRevokeCli } = await import("./intercom-cli");
    return runIntercomRevokeCli({ root, pairId: args[3], fenceEpoch: args[5], json }, io, options?.intercomOptions);
  }
  if (argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "observe-fence" && argv.length === 3) {
    try {
      const config = readLocalIdentity(root), bytes = await readArtifactInput(4096, options?.stdin);
      const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid-intercom-observation");
      const { pairId, ...body } = raw as Record<string, unknown>;
      if (pairId !== undefined && (typeof pairId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(pairId))) throw new Error("invalid-intercom-observation");
      const input = parseHelperFence(body);
      if (input.machineId !== config.machineId) throw new Error("machine-mismatch");
      const observed = await (options?.fencePort ?? requestHelperFence)(root, input);
      const value = pairId === undefined ? observed : { ...observed, revocationPending: await createLocalPairRegistry({ root,
        machineId: config.machineId, inspectFence: async () => observed }).revocationPending(pairId as string, input.peer) };
      io.out(`${JSON.stringify({ version: 1, kind: "intercom-fence", ok: true, value })}\n`);
    } catch { io.out(`${JSON.stringify({ version: 1, kind: "intercom-fence", ok: false, reason: "intercom-fence-unavailable" })}\n`); }
    return 0;
  }
  if (argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "cleanup-local" && argv.length === 3) {
    try {
      const config = readLocalIdentity(root), bytes = await readArtifactInput(64 * 1024, options?.stdin);
      const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as LocalPairCleanup;

      const base = options?.pairPorts ?? { machineId: config.machineId, root, home: homedir(), node: process.execPath, ssh: DEFAULT_SSH,
        keygen: DEFAULT_SSH_KEYGEN, keyscan: DEFAULT_SSH_KEYSCAN, sshUser: userInfo().username, recipe: config.intercom.connector, run: runForeground };
      const value = await runLocalPairCleanup(input, { ...base, machineId: config.machineId, root });
      io.out(`${JSON.stringify({ version: 1, kind: "intercom-cleanup", ok: true, machineId: config.machineId, value })}\n`);
    } catch (error) { io.out(`${JSON.stringify({ version: 1, kind: "intercom-cleanup", ok: false,
      reason: error instanceof Error && error.message === "intercom-revocation-unconfirmed" ? error.message : "intercom-revocation-cleanup-pending",
      cause: { code: revocationCauseCode(error, "revoke-remote-cleanup") } })}\n`); }
    return 0;
  }
  if (argv[0] === "roam" && argv[1] === "intercom" && argv[2] === "setup-local" && argv.length === 3) {
    try {
      const config = readLocalIdentity(root), bytes = await readArtifactInput(1024 * 1024, options?.stdin);
      const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as LocalPairOperation;
      if (!input?.pair || !hasPairConsent(input.pair, input.approval)) throw new Error("peer-consent-required");
      const base = options?.pairPorts ?? { machineId: config.machineId, root, home: homedir(), node: process.execPath, ssh: DEFAULT_SSH,
        keygen: DEFAULT_SSH_KEYGEN, keyscan: DEFAULT_SSH_KEYSCAN, sshUser: userInfo().username, recipe: config.intercom.connector, run: runForeground };
      if (await createLocalPairRegistry({ ...base, machineId: config.machineId, root }).revocationPending(input.pair.pairId,
          config.machineId === input.pair.source.machineId ? input.pair.target.machineId : input.pair.source.machineId)) throw new Error("revocation-pending");
      if (!["check-connector", "inspect-ssh", "register-pair", "host-connector", "connect-connector"].includes(input?.action) && !pairScopedRecipe(config.intercom.connector ?? base.recipe)) throw new Error("connector-not-pair-scoped");
      if (!["check-connector", "inspect-ssh", "register-pair", "host-connector", "connect-connector"].includes(input?.action)) {
        const side = input.pair?.source?.machineId === config.machineId ? "connect" : "host";
        if (await inspectPairUnit(input.pair as import("./provision-contracts").IntercomEnrollmentPair, side, { ...base, machineId: config.machineId, root }) !== true) throw new Error("connector-not-pair-scoped");
      }
      const value = await runLocalPairOperation(input, { ...base, machineId: config.machineId, root });
      io.out(`${JSON.stringify({ version: 1, kind: "intercom-setup", ok: true, machineId: config.machineId, value })}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const reason = /^(?:intercom-[a-z-]+|revocation-pending|fresh-peer-consent-required|connector-not-pair-scoped|peer-consent-required|machine-mismatch|core-unavailable|unsafe-pair-key|host-key-changed)$/.test(message) ? message : "intercom-setup-pending";
      const safeCause = setupPendingCause(error);
      const cause = reason === "intercom-setup-pending" || safeCause.code !== "unknown" ? safeCause : undefined;
      if (cause) io.err(`${JSON.stringify({ reason, cause })}\n`);
      io.out(`${JSON.stringify({ version: 1, kind: "intercom-setup", ok: false, reason, ...(cause ? { cause } : {}) })}\n`);
    }
    return 0;
  }
  if (argv[0] === "roam" && argv[1] === "observe" && argv[2] === "transfer" && argv.length === 4) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(argv[3])) { io.err("Invalid private diagnostic operation.\n"); return 2; }
    try {
      const value = localPrivateTransferDiagnostics(root, argv[3]);
      io.out(`${JSON.stringify({ version: 1, kind: "private-transfer-diagnostics", value })}\n`);
      return 0;
    } catch { io.err("Cannot inspect private transfer diagnostics.\n"); return 1; }
  }
  if (argv[0] === "roam" && argv[1] === "observe" && argv.length === 3 && ["consumers", "doctor", "hosting"].includes(argv[2])) {
    try {
      const config = readLocalIdentity(root);
      let value: unknown;
      if (argv[2] === "consumers") value = await inspectLocalConsumers(root, config.machineId, options?.bundleUrl,
        config.role === "hub" ? options?.v0?.lifecycle?.launchd?.plistDir : null);
      else if (argv[2] === "hosting") {
        const { warnings, ...observation } = await observeLocalHosting(root);
        const earlyWarnings = warnings?.filter(row => row.count < 3) ?? [];
        value = { ...observation, ...(warnings ? { warnings: warnings.filter(row => row.count === 3) } : {}),
          ...(earlyWarnings.length ? { earlyWarnings } : {}) };
      } else value = await runLocalDoctor({ root, bundleUrl: options?.bundleUrl, inspectCutover: true, inspectIntercomDoctor: true, loginShell: true,
        intercomDoctor: options?.intercomDoctor, hubLaunchd: options?.v0?.lifecycle?.launchd });
      io.out(`${JSON.stringify({ version: 1, machineId: config.machineId, kind: argv[2], value })}\n`);
      return 0;
    } catch (error) { io.err(error instanceof ReadinessParseError ? `${error.reason}\n` : "Cannot inspect local roaming state. No data was changed.\n"); return 1; }
  }
  if (argv[0] === "roam" && argv[1] === "hub" && argv.length === 2) {
    try {
      await runV0Service(() => startMaintenanceHub(root, () => startProductionHub(root, {
        moveFactory: options?.moveFactory, placementFactory: options?.placementFactory,
      })));
      return 0;
    } catch { io.err("Cannot start the roaming hub. Run spider roam doctor.\n"); return 1; }
  }
  if (argv[0] === "roam" && argv[1] === "agent" && argv.length === 3) {
    let operation: unknown;
    try {
      if (Buffer.byteLength(argv[2]) > 1_048_576) throw new Error("request too large");
      operation = parseRoamJson(argv[2]);
    } catch { io.err("Invalid agent request.\n"); return 2; }
    try {
      const runtime = openLocalRuntime(root);
      let result: Awaited<ReturnType<typeof handleAgentOperation>>;
      try {
        if (options?.moveFactory) runtime.agent.move = async op => {
          const sessionId = op.args.sessionId as string;
          const herdr = loadHerdrConfig(root);
          const transport = createTransport(dispatchOptions(runtime.config, herdr.core.binary, process.env));
          const { openFreezeJournal } = await import("./journal");
          const mounted = await options.moveFactory!({ root, globalDb: runtime.db, config: runtime.config, journal: openFreezeJournal(join(root, "roam", "journal.db")), transport, sessionId, operation: op });
          try {
            if (mounted.dispatch) return await mounted.dispatch(op);
            const { handleMoveParticipantOperation } = await import("./move-ports");
            return await handleMoveParticipantOperation(op, runtime.journal, mounted.bindings);
          } finally { await mounted.close(); }
        };
        result = await handleAgentOperation(operation as Operation, runtime.agent);
        const op = operation as Operation, header = op.args?.header;
        if (result.code === 0 && op.kind === "import" && header && typeof header === "object" && !Array.isArray(header) && typeof header.senderMachine === "string") {
          try { const { signalHubRestoration } = await import("./hub-restoration"); signalHubRestoration(root, runtime.config, header.senderMachine); } catch { /* The next verified import retries the restoration feed. */ }
        }
      }
      finally { runtime.close(); }
      io.out(`${JSON.stringify(result)}\n`);
      return 0;
    } catch { io.err("Local roaming agent is unavailable.\n"); return 1; }
  }
  if (argv[0] === "roam" && argv[1] === "artifact" && argv[2] === "receive" && argv.length === 4) {
    let request: unknown;
    try {
      if (Buffer.byteLength(argv[3]) > 1_048_576) throw new Error("request too large");
      request = parseRoamJson(argv[3]);
      if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("invalid request");
    } catch { io.err("Invalid artifact request.\n"); return 2; }
    try {
      const runtime = openLocalRuntime(root);
      let reply: Buffer;
      try {
        // Phase 2 boxes have exactly one enrolled source: their configured hub.
        if (runtime.config.role !== "box") return 1;
        const action = (request as { action?: unknown }).action;
        let stdin: Buffer | undefined;
        try {
          if (action === "page" || action === "chunk") stdin = await readArtifactInput(
            action === "page" ? runtime.config.limits.manifestBytes : runtime.config.limits.chunkBytes, options?.stdin);
        } catch { io.err("Invalid artifact bytes.\n"); return 2; }
        const outcome = await dispatchArtifactCommand(argv, stdin, runtime.config.hubMachineId, runtime.agent);
        if (!outcome) return 2;
        reply = outcome;
      } finally { runtime.close(); }
      io.out(reply.toString("utf8"));
      return 0;
    } catch { io.err("Local roaming agent is unavailable.\n"); return 1; }
  }
  const parsed = normalize(argv);
  argv = parsed.args;
  if (!valid(argv, parsed.literalFrom)) {
    io.err("Invalid arguments. Run spider --help for usage.\n");
    return 2;
  }
  const localBoxControl = argv[0] === "roam" && (argv[1] === "status" || argv[1] === "repo" || argv[1] === "stores" || argv[1] === "doctor" && argv.length === 2);
  if (!localBoxControl) {
    try {
      if (readLocalIdentity(root).role === "box") { io.err("Run this command on the Mac hub.\n"); return 1; }
    } catch { /* The selected command reports its own unavailable or invalid state. */ }
  }
  if (argv[0] === "roam" && argv[1] === "stores" && argv[2] === "prune") {
    try {
      const core = openLocalCore(root);
      const confirm = argv[3] === "--confirm";
      let result: ReturnType<typeof pruneMissingStores>;
      try { result = pruneMissingStores(core.db, confirm); } finally { core.close(); }
      const entries = result.candidates.map(row => `${confirm ? "Removed" : "Candidate"} ${clean(row.key)}: ${clean(row.path)}`);
      entries.push(...result.unavailable.map(row => `Unavailable ${clean(row.key)}: ${clean(row.path)} (${row.check}). ${row.repair}`));
      entries.push(confirm ? `Removed ${result.removed.length} registrations. No store files were deleted.` : "Dry run. Nothing changed. Use --confirm only for confirmed deletions.");
      return emitOutcome(io, outcome(0, confirm ? "stores-pruned" : "stores-prune-preview", result), jsonOutput, entries.join("\n") + "\n");
    } catch (error) {
      const detail = error instanceof StorePruneError ? ` ${error.check}: ${clean(error.path)}` : "";
      return emitOutcome(io, outcome(1, "store-prune-failed", error instanceof StorePruneError ? { failure: { check: error.check, path: error.path } } : null), jsonOutput, `Cannot prune store registrations.${detail} Run spider roam doctor.\n`);
    }
  }
  if (argv[0] === "roam" && argv[1] === "repo" && argv[2] === "map") {
    try {
      const core = openLocalCore(root);
      try { await mapRepository(core.db, { repoKey: argv[3], dbFile: argv[4], role: core.config.role }); }
      finally { core.close(); }
      return emitOutcome(io, outcome(0, "repository-mapped"), jsonOutput, "Repository mapped.\n");
    } catch (error) {
      if (error instanceof RepoMapDirectoryError) return emitOutcome(io, outcome(1, "repository-map-directory"), jsonOutput, `${error.message}\n`);
      return emitOutcome(io, outcome(1, "repository-map-unavailable"), jsonOutput, "Cannot map this repository. Check the local DB file and roaming doctor.\n");
    }
  }
  if (argv[0] === "roam" && argv[1] === "memory" && argv[2] === "tag") {
    let scope: string;
    try { scope = storeScope(argv[3]); } catch { return emitOutcome(io, outcome(2, "invalid-memory-store"), jsonOutput, "Invalid memory store.\n"); }
    if (scope === "worktree") return emitOutcome(io, outcome(2, "invalid-memory-store"), jsonOutput, "Memory tags require a global or repository store.\n");
    try {
      const core = openLocalCore(root);
      try {
        const name = argv[5];
        const machine: MachineId | null | undefined = name === "all" ? null
          : name === core.config.machineId ? core.config.machineId : name === core.config.hubMachineId ? core.config.hubMachineId
          : core.config.peers.find(peer => peer.alias === name || peer.machineId === name)?.machineId;
        if (machine === undefined) return emitOutcome(io, outcome(2, "machine-not-enrolled"), jsonOutput, "Machine is not enrolled.\n");
        if (!listStoreKeys(core.db).includes(argv[3] as StoreKey)) return emitOutcome(io, outcome(1, "memory-store-unavailable"), jsonOutput, "Memory store is unavailable.\n");
        const stores = createStorePort(core.config, core.db, { allowUnassignedGlobal: true });
        try { tagMemory(stores.openStore(argv[3] as StoreKey).db, argv[4], machine); }
        finally { stores.close(); }
      } finally { core.close(); }
      return emitOutcome(io, outcome(0, "memory-tag-updated"), jsonOutput, "Memory tag updated.\n");
    } catch { return emitOutcome(io, outcome(1, "memory-tag-unavailable"), jsonOutput, "Cannot update this memory tag. No other fields were changed.\n"); }
  }
  if (argv[0] === "roam" && argv[1] === "sync") {
    let config;
    try { config = readLocalIdentity(root); }
    catch { return emitOutcome(io, outcome(1, "sync-unavailable"), jsonOutput, "Roaming synchronization is unavailable.\n"); }
    if (config.role !== "hub") return emitOutcome(io, outcome(1, "mac-hub-required"), jsonOutput, "Run this command on the Mac hub.\n");
    if (!config.enabled) return emitOutcome(io, outcome(1, "roaming-disabled"), jsonOutput, "Roaming synchronization is unavailable while disabled.\n");
    const peers = argv[2] === undefined ? [] : dispatchPeers(config).filter(candidate => candidate.alias === argv[2] || candidate.machineId === argv[2]);
    if (argv[2] !== undefined && peers.length !== 1) return emitOutcome(io, outcome(2, "machine-not-enrolled"), jsonOutput, "Machine is not enrolled.\n");
    const peer = peers[0];
    try {
      if (peer && readPeerRevocation(root, peer.machineId)) return emitOutcome(io, outcome(1, "machine-revoked"), jsonOutput, "That machine was forgotten.\n");
      const result = await requestV0Services(root).sync(peer ? { machineId: peer.machineId } : {});
      const safe = safeControlOutcome(result), value = safe.value as { outcomes?: Array<{ code: number; reason: string; operationId: string; operationKind?: string; causeCode?: string }> } | null;
      const outcomes = value?.outcomes ?? [];
      const failure = outcomes.map(row => row.code === 1 && isPeerFailureReason(row.reason) ? row.reason : null).find(Boolean);
      const causes = [...new Set(outcomes.flatMap(row => row.causeCode ? [row.causeCode] : []))].slice(0, 16);
      const operations = [...new Set(outcomes.flatMap(row => row.code !== 0 && row.reason !== failure
        ? [`${row.operationKind ? `${row.operationKind}: ` : ""}${row.reason}${row.causeCode ? ` [${row.causeCode}]` : ""}${row.operationId ? ` (${row.operationId})` : ""}`] : []))].slice(0, 16);
      const text = `${safe.reason}${failure ? `. ${failure}` : ""}${causes.length ? `. Causes: ${causes.join(", ")}` : ""}${operations.length ? `. Operations: ${operations.join(", ")}` : ""}`;
      return emitOutcome(io, result, jsonOutput, `${clean(text)}\n`);
    } catch { return emitOutcome(io, outcome(1, "hub-unavailable"), jsonOutput, "The roaming hub is unavailable.\n"); }
  }
  if (argv[0] === "roam" && argv[1] === "status") {
    try {
      const identity = existsSync(join(root, "roam", "config.json")) ? readLocalIdentity(root) : null;
      // A session-scoped status skips the project inventory and reads at most its bound project.
      const scope = argv[2] !== undefined && argv[2] !== "--json" ? argv[2] : undefined;
      const status = runLocalStatus({ root, ...(scope === undefined ? {} : { sessionId: scope }) });
      if (jsonOutput) {
        const local = identity ? { role: identity.role, hubMachineId: identity.hubMachineId } : {};
        io.out(`${JSON.stringify({ ...status, ...local, ...(status.enabled ? { code: 0, reason: "status-complete", operationId: "", home: null, epoch: null, repairCommand: null } : {}) })}\n`);
      }
      else {
        const number = (value: number | null) => value === null ? "unknown" : String(value);
        const timestamp = (value: number | null) => value === null ? "unknown" : new Date(value).toISOString();
        io.out(`Roaming is ${status.enabled ? "enabled" : "disabled"}. Status is cached${status.complete ? "" : " and incomplete or unavailable"}.\n`);
        for (const home of status.homes) io.out(`Home ${clean(home.sessionId)}: ${clean(home.machineId)} (epoch ${home.epoch}).\n`);
        for (const session of status.sessions) io.out(sessionStatusText(session));
        for (const feed of status.conversationFeeds) {
          const position = feed.state === "blocked" ? feed.position : undefined;
          const conflict = position?.collision
            ? ` (conflict at sequence ${position.collision.seq}; blocked range ${position.cursor + 1}–${position.collision.through})` : "";
          io.out(`Conversation index ${clean(feed.sessionId)}: ${feed.state}${conflict}.\n`);
        }
        for (const session of status.homeConflicts) io.out(`Home conflict: ${clean(session)}.\n`);
        for (const peer of status.peers) io.out(`Peer ${clean(peer.alias)} (${clean(peer.machineId)}): ${peer.connected === null ? "connection unknown" : peer.connected ? "connected" : "disconnected"}; last sync ${timestamp(peer.lastSyncAt)}; observation age ${number(peer.observationAgeMs)} ms; backlog ${number(peer.backlog)}${peer.failure ? `; ${clean(peer.failure)}` : ""}.\n`);
        for (const store of status.stores) {
          io.out(`Store ${clean(store.key)}: head ${store.head}, ${store.changes} changes, log ${number(store.logBytes)} bytes, versions ${number(store.versionBytes)} bytes, ${store.tombstones} tombstones.\n`);
          for (const cursor of store.cursors) io.out(`  Cursor ${clean(cursor.machineId)} / ${clean(cursor.stream)}: ${cursor.through}.\n`);
        }
        for (const warning of status.warnings) io.out(`Warning ${clean(warning.machineId)}: ${clean(warning.kind)}.\n`);
        for (const item of status.suspensions) io.out(`Suspended ${clean(item.sessionId)} on ${clean(item.machineId)} (epoch ${item.epoch}).\n`);
        if (status.sourceCleanups === null) io.out("Source cleanup: unknown.\n");
        else for (const item of status.sourceCleanups) io.out(`${sourceCleanupStatusText(item)}\n`);
        if (status.incompleteOperations === null) io.out("Incomplete operations: unknown.\n");
        else for (const operation of status.incompleteOperations) io.out(`Incomplete ${clean(operation.kind)}: ${clean(operation.id)} on ${clean(operation.machineId)}.\n`);
        for (const diagnostic of status.diagnostics) io.out(`${clean(corePinDiagnosticText(diagnostic.reason))}\n`);
      }
      return 0;
    } catch {
      return emitOutcome(io, outcome(1, "status-unavailable"), jsonOutput, "Cannot inspect local roaming status. No data was changed.\n");
    }
  }
  if (argv[0] === "roam" && argv[1] === "doctor") {
    try {
      if (argv.length === 2) {
        let config: ReturnType<typeof readLocalIdentity> | undefined;
        try {
          if (lstatSync(join(root, "roam", "config.json"), { throwIfNoEntry: false })) config = readLocalIdentity(root);
        }
        catch {
          const reason = "Cannot read the local roaming configuration or machine identity. No data was changed.";
          const diagnostic = { severity: "block", reason, repairCommand: null };
          if (jsonOutput) io.out(`${JSON.stringify(outcome(1, "roaming-config-unavailable", { enabled: null, diagnostics: [diagnostic], consumers: [] }))}\n`);
          else io.out(`${reason}\n`);
          return 1;
        }
        if (!config?.enabled) {
          const rows: Awaited<ReturnType<typeof peerEnabledDiagnostics>> = [];
          if (config?.role === "hub" && dispatchPeers(config).length) {
            try {
              const herdr = loadHerdrConfig(root), transport = createTransport(dispatchOptions(config, herdr.core.binary, process.env));
              rows.push(...await peerEnabledDiagnostics(config, transport));
            } catch { rows.push(...dispatchPeers(config).map(peer => ({ reason: `peer-enabled-unavailable:${peer.machineId}`, severity: "warning" as const, repairCommand: "spider roam doctor" }))); }
          }
          if (config) rows.push(...localStoreInventoryDiagnostics(root), ...await localPendingLaunchDiagnostics({ root, machineId: config.machineId }));
          rows.push(...localHostingWarningDiagnostics(root), ...localMoveSetupDiagnostics(root), ...await localPublicationDiagnostics(root));
          if (config?.role === "hub") rows.push(...localHubServiceDiagnostics(root, options?.v0?.lifecycle?.launchd), ...localPendingMoveDiagnostics(root));
          if (config?.role === "box") {
            rows.push(...boxPiLauncherDiagnostics());
            rows.push(...corePinDiagnostics(inspectSupervisorCorePin(root, process.env), config.machineId));
            rows.push({ severity: "info", reason: `Recorded core unit ${config.coreUnit ?? "unavailable"} (diagnostic only).`, repairCommand: null });
          }
          const code = rows.some(row => row.severity === "block") ? 1 : 0;
          if (jsonOutput) io.out(`${JSON.stringify({ ...outcome(code, code ? "doctor-blocked" : "roaming-disabled"), value: { enabled: false, diagnostics: rows, consumers: [] } })}\n`);
          else {
            io.out(`${MOVE_REFUSAL_MESSAGES["roaming-disabled"]}\n`);
            for (const row of rows) io.out(`${clean(corePinDiagnosticText(row.reason))}\n`);
          }
          return code;
        }
      }
      let report: Awaited<ReturnType<typeof runLocalDoctor>>;
      if (argv.length === 2) report = await runLocalDoctor({ root, bundleUrl: options?.bundleUrl, inspectCutover: true, inspectIntercomDoctor: true,
        publicV0: true, intercomDoctor: options?.intercomDoctor, hubLaunchd: options?.v0?.lifecycle?.launchd });
      else {
        let config: ReturnType<typeof readLocalIdentity>;
        try { config = readLocalIdentity(root); }
        catch {
          return emitOutcome(io, { ...outcome(1, "roaming-config-unavailable"), repairCommand: "spider roam doctor" }, jsonOutput,
            "Remote doctor is unavailable (roaming-config-unavailable). Run spider roam doctor. No data was changed.\n");
        }
        if (config.role !== "hub") return emitOutcome(io, outcome(1, "mac-hub-required"), jsonOutput, "Run remote doctor on the Mac hub.\n");
        const peer = dispatchPeers(config).find(candidate => candidate.alias === argv[2] || candidate.machineId === argv[2]);
        if (!peer) return emitOutcome(io, outcome(2, "machine-not-enrolled"), jsonOutput, "Remote doctor is unavailable (machine-not-enrolled). No data was changed.\n");
        const herdr = loadHerdrConfig(root);
        report = await remoteDoctor(createTransport(dispatchOptions(config, herdr.core.binary, process.env)), peer, config);
        report = { ...report, consumers: report.enabled ? report.consumers : [], diagnostics: [
          ...report.diagnostics.filter(row => !row.reason.startsWith("legacy-upgrade-") && (report.enabled ||
            row.reason.startsWith("core-pin-") || row.reason.startsWith("pi-launcher-") || row.reason.startsWith("store-") || isPendingLaunchDiagnostic(row) ||
            isMoveSetupDiagnostic(row) || row.severity === "info" || row.severity === "warning" && row.code === HOSTING_WARNING_CODE)),
          ...(report.enabled !== config.enabled ? [{ reason: `peer-enabled-mismatch:${peer.machineId}`, severity: "warning" as const,
            repairCommand: config.enabled ? "spider roam enable" : "spider roam disable" }] : []),
        ] };
      }
      if (argv.length === 2) {
        report = { ...report, diagnostics: [...report.diagnostics, ...readMoveBindingDiagnostics(root)] };
        let config: ReturnType<typeof readLocalIdentity> | undefined;
        try { config = readLocalIdentity(root); } catch { /* Local doctor already reports invalid or missing configuration. */ }
        if (config?.role === "hub" && dispatchPeers(config).length) {
          try {
            const herdr = loadHerdrConfig(root), transport = createTransport(dispatchOptions(config, herdr.core.binary, process.env));
            report = { ...report, diagnostics: [...report.diagnostics, ...await peerEnabledDiagnostics(config, transport)] };
          } catch { report = { ...report, diagnostics: [...report.diagnostics, ...dispatchPeers(config).map(peer => ({ reason: `peer-enabled-unavailable:${peer.machineId}`, severity: "warning" as const, repairCommand: "spider roam doctor" }))] }; }
        }
      }
      const code = report.diagnostics.some(diagnostic => diagnostic.severity === "block") ? 1 : 0;
      if (jsonOutput) {
        const value = { enabled: report.enabled, diagnostics: report.diagnostics.map(row => ({ ...row, reason: clean(row.reason),
          repairCommand: row.repairCommand === null ? null : clean(row.repairCommand) })),
          consumers: report.consumers.map(row => ({ ...row, machine: clean(row.machine), build: clean(row.build) })) };
        io.out(`${JSON.stringify({ ...outcome(code, code ? "doctor-blocked" : !report.enabled ? "roaming-disabled" : "doctor-complete"), value })}\n`);
        return code;
      }
      io.out(`${report.enabled ? "Roaming is enabled." : MOVE_REFUSAL_MESSAGES["roaming-disabled"]}\n`);
      for (const consumer of report.consumers) io.out(`${clean(consumer.machine)}: ${consumer.kind} PID ${consumer.pid} loaded build ${clean(consumer.build)}${consumer.roamSchema === null ? "" : `, roaming schema ${consumer.roamSchema}`}.\n`);
      for (const diagnostic of report.diagnostics) io.out(`${clean(corePinDiagnosticText(diagnostic.reason))}\n`);
      return code;
    } catch (error) {
      if (argv.length > 2) {
        const name = clean(argv[2]);
        let argument = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name) ? name : "";
        if (!argument) try { argument = readLocalIdentity(root).peers.find(peer => peer.alias === argv[2] || peer.machineId === argv[2])?.machineId ?? ""; } catch { /* Configuration may be unavailable too. */ }
        const issue = peerPreflightIssue(error, name, argument);
        return emitOutcome(io, { ...outcome(1, issue.reason, { issues: [issue] }), repairCommand: issue.repairCommand }, jsonOutput, `Remote doctor is unavailable (${issue.reason}).${issue.detail ? ` ${issue.detail}` : ""} (${issue.repairCommand}). No data was changed.\n`);
      }
      return emitOutcome(io, outcome(1, "doctor-unavailable"), jsonOutput, "Cannot inspect local roaming state. No data was changed.\n");
    }
  }
  io.err("This roaming command is unavailable in this build.\n");
  return 1;
}
