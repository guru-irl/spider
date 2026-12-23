import { MoveSetupError } from "@spider/roam/setup-failure";
import { createMoveActivation } from "./roam/move-activation";
import { readLocalIdentity } from "@spider/roam/runtime";
import { hasV0IntercomConfig } from "@spider/roam/relocate/intercom";
import { createHostIntercomLink, readHostIntercomLabels } from "./roam/intercom-link.js";
import { fileURLToPath } from "node:url";
import { registerIntercomOnce, intercomConflict, type IntercomBrokerPort } from "@spider/intercom";
import { localMachineLabel, withIntercomCards } from "./intercom-cards.js";
import { createReportOutbox, executeReportPost, postStatusFile, type ReportAdapters } from "./reports.js";
import { homedir } from "node:os";
import { registerIntercomSessionNames } from "./intercom-session-names.js";
import { readOrganismTranscript, registerHistoryDiagnostics, sessionHistory } from "./session-history.js";
import { withClickExpansion } from "./message-click-expansion.js";
import { ROAM_ARRIVAL_MESSAGE_TYPE, roamArrivalRenderer } from "./roam-arrival-card.js";
import { stripVTControlCharacters } from "node:util";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { bootUsageWorker } from "./usage/worker-entry.js";
import { bootConversationWorker } from "./conversations/worker-entry.js";
import { resolveTarget } from "./conversations/target.js";
import { registerConversations } from "./conversations/runtime.js";
import { isUsageServerMain, runUsageServerEntry } from "./usage/server-entry.js";
import { startUsageServerIngest } from "./usage/server-ingest.js";
export { runUsageServerEntry } from "./usage/server-entry.js";
export { UsageRuntime } from "./usage/runtime.js";
import { mountHerdr, effectiveHerdrConfigPath, standardHerdrConfigPath, type HerdrMount } from "./herdr/mount.js";
import { fileToolError, isFileTool } from "./herdr/file-tools.js";
import type { HostDataSourceOptions } from "./herdr/data-source.js";
import { routeKillAction } from "./herdr/kill-job.js";
import { publishDecisionNotification } from "./decisions/notifications";
import { checkDecisionScope, DECISION_DB_UNAVAILABLE, DECISION_NO_UI, executeDecisionAction, isDecisionDatabaseError, presentDecisionArgs } from "./decisions/actions";
import { registerDecisionScreens } from "./decisions/screens";
import { hasDecisionUi, nativeDecisionCwd, registerDecisionSessions, type DecisionSessionPorts } from "./decisions/session";
import { resolveDecisionProject } from "./decisions/project";
import { DecisionDatabaseError, openDecisionStore } from "./decisions/store";
import { readPullRequestOrigin } from "./decisions/pull-request-fetch";
import { isPullRequestNumber } from "./decisions/pull-requests";
import { installDecisionDelivery } from "./decisions/delivery";
import { installDecisionBlocked } from "./decisions/blocked";
import { installLedgerReminder } from "./decisions/ledger-reminder";
import { registerDecisionAnswerBand } from "./decisions/answer-band";
import { HERDR_NOTICES, herdrErrorNotice } from '@spider/herdr/notices';
import { invokeCli } from '@spider/herdr/client/hc';
import { HerdrError } from '@spider/herdr/client/parse';
import { RemoteRuntimeError } from '@spider/herdr/remote/runtime';
import { reviewerThinkingDiagnostic } from "./reviewer-thinking";
import { skillReviewOptions, piLoadedSkills } from "./skill-reviewer";
import { persistReviewError, scrubSecrets } from "@spider/memory";
import { commandEnv, preflightNativeReload, THINKING_LEVELS } from "@spider/db-core";
import { flushLeft, isAbsolutePathList, isToolSelectorList } from "@spider/ui";
// packages/host/src/extension.ts
// THE single spider pi extension entry. Composes the whole surface:
// one `spider` tool + control routing + every contract hook. Later phases
// attach action handlers via registerAction (re-exported below).
import type { CacheWarmingDecisionEventResult, ContextWithSystemEvent, ExtensionAPI, ExtensionContext, MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/schema";
import { registerLoopSchedule, type SessionScheduler, type LoopArgs, type ScheduleArgs } from "./loop/index";
import { registerAutoReload } from "./auto-reload.js";
import { trackReloadActivity } from "./reload-activity.js";
import { createTimeMath } from "./loop/time-math";
import { registerUsage } from "./usage/mount.js";
import { makeRunCostFormatter } from "./run-credits.js";
import { modelName, modelContextWindow } from "./model-name.js";
import { registerUsageDashboardCommand } from "./usage/dashboard-command.js";
import { backgroundWarning, registerWarningsCommand } from "./warnings/index.js";
import { RETIRED_NOTIFY, dispatch, registerAction as registerGlobalAction, clearActions, type ActionHandler, type ActionCtx, type SpiderArgs } from "./dispatch";
import { registerSlashCommands } from "./slash";
import { removeLegacyTools } from "./legacy-removal";
import { openApprovalSnapshot } from './herdr/memory-review';
import { listPendingWithOrigin, memoryOriginLabels } from './pending-memory';
import { registerHooks } from "./hooks";
import { installCompactionDelivery } from "./compaction/delivery.js";
import { registerCompaction, type CompactionStatusState } from "./compaction/index.js";
import { registerCopyButtons, type CopyButtonsHost } from "./copy-buttons/index.js";
import { registerInputBand, type InputBandHost } from "./input-band/index.js";
import { registerCompactionReader } from "./input-band/compaction-reader.js";
import { registerAccentPicker, sessionAccent } from "./accent/index.js";
import { HostOrganismRuntime } from "./organism-runtime";
import { HostEmbeddingRuntime } from "./embedding-runtime";
import { UsageAccounting } from "./usage-accounting";
import { cwdOf, parentModelOf, sessionIdOf } from "./session-context";
export { cwdOf, sessionIdOf } from "./session-context";
import { callerRunScope, registerContextActions, runSessionSearch, type ExecCtx, type LedgerSearchPort } from "@spider/context";
import { executeLedgerSearch, type SearchHost } from "./ledger/search";
import { toToolResult, rethrowWithMessage, repairBlankToolResults } from "./result";
import { registerStructuredTools, type AdapterTool } from "./structured-results";
import { piSettingsDoctorLines } from "./pi-settings";
import { processToolContent } from "./routing/safety";
import { controlDoctor, controlConfig, embeddingDrainEnabled, controlMigrate, configValues, execEnforcement, globalConfigValue, type ConfigProject } from "./control";
import { LOADED_BUILD, type LoadedBundle } from "./build-id";
import { collectStats } from "./control/stats-cmd";
import { setModelDefault, clearLocalModelDefault, listCatalog, assignedModels } from "./control/models-cmd";
import { applyConfigEdit, applyConfigUnset } from "./control/config-cmd";
import { readInjectionSnapshot, type InjectionSnapshot } from "./injection-snapshot";
import { registerRouting, DEFAULT_ROUTING_CONFIG, type RoutingConfig } from "./routing/index";
import { ContentStore } from "@spider/context";
import { enqueueEmbed } from "@spider/memory";
import * as models from "@spider/models";
import { resolveProject, openGlobal, openGlobalReadOnly, openEmptyStore, openExistingStore, openRepoReadOnly, openProjectReadOnly, paths, readRoamMachineRole, SCHEMA_VERSION, type Db, type ProjectInfo } from "@spider/db-core";
import { readLocalStorePlacement } from "@spider/db-core/roam/store-links";
import {
  reviewedWrite, recall, listPending, approvePending, rejectPending, forgetMemory,
  PeerMemoryApprovalError, type MemoryApprovalRequester,
  activeCharTotal, listActive, getReadyEmbedder, resolveEmbedder, startEmbedderSession, stopEmbedder,
  renderRememberResult, renderRecallResult, renderPending, MEMORY_CONSOLIDATE_RENAMED_MESSAGE,
} from "@spider/memory";
import type { LedgerGrant } from "./ledger/authority";
import { publicationPreview, registerHumanLedger } from "./ledger/human";
import { parsePreferencePatch } from "./ledger/report-preferences";
import { ledgerConstraints, ledgerOperations, ledgerProperties, statusConstraints, statusProperties } from "./ledger/schema";
import { RunLedgerParams, parseWorkerPolicy, WORKER_PROFILES, registerSubagentActions, adoptReloadedChildren, activeChildCount, reloadWouldInterrupt } from "@spider/subagents";
import {
  registerOrganism,
  readOrganismConfig,
  readLastDrainReport,
  readLastDrainReportForWorktree, skillReviewQueueStatus,
  SkillStore,
  skillAction,
  curateAction,
  insightsAction,
  safeError,
  type OrganismActionDeps,
  type SkillActionArgs,
  type DrainReport,
} from "@spider/organism";
import { runUpstreamWatch, type UpstreamWatchReport, markReviewed, prepareManagedGuidance, registerSuperpowers } from "@spider/superpowers";
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { liveStore, openSessionHistoryDb, openSessionRunDb, ownsSessionStore, resolveSessionRunProject, sessionStateProject } from "./session-run-db";
import { registerIntro } from "./intro/index.js";
export { openSessionRunDb } from "./session-run-db";
import { mountAgentsUI, registerDockItems } from "./agents/mount";
import { registerAgentsUI, type RunViewHost } from "./agents/agents-ui";
import { STALE_SHIM_NOTICE } from "./shim-version";
import { upstreamSummary, renderSpiderResult, renderSpiderCall, renderJobDone, renderSubagentDone, renderCommandOutput, renderEscalationMessage, renderOrganismEntry } from "./render-result";
import { memoryReviewerSettings, modelReviewer } from "./memory-reviewer";
import { executeLedger } from "./ledger/action";
import { completedWorkReader } from "./ledger/completed-work";
import { createParentLedger, type ParentLedgerPorts } from "./ledger/parent";
import { createAdmissionPorts, hostTurnAllowed, hostWorkAllowed, protectAdmissionApi, registerAdmission } from "./roam/admission.js";
import { admitDeploy, deployEnrolled, withDeployAdmission as withMaintenanceLock } from "@spider/roam/deploy-admission";
import { prepareMaintenanceSync } from "@spider/roam/maintenance";
import { registerSelfMove } from "./roam/self-move.js";
import { createStopIntent } from "./shutdown-intent.js";
import { ordinaryWorkAllowed as isOrdinaryWorkAllowed } from "./roam/activation.js";
import { createHostIntercomPorts, registerRoamIntercom } from "./roam/intercom.js";

export { registerGlobalAction as registerAction };

/** Needs belongs to Pi's native worktree even when run history is bound elsewhere. */
export function herdrDecisionNeeds(sessions: Pick<ReturnType<typeof registerDecisionSessions>, 'active'>,
  current?: (ctx: ExtensionContext) => LedgerGrant | undefined): NonNullable<HostDataSourceOptions['needs']> {
  const active = (sessionId: string) => {
    const session = sessions.active();
    return session?.sessionId === sessionId ? session : undefined;
  };
  let previous: { source: object; revision?: number } | undefined;
  return {
    read(sessionId, scope) {
      const session = active(sessionId);
      const needs = session?.store.readNeeds();
      if (!session || !needs) return;
      const { status: _retained, ...decisions } = needs;
      // The feed already read its publication in the run-store transaction.
      if (scope === 'decisions') return decisions;
      const status = publicationPreview(current?.(session.ctx));
      return status ? { ...decisions, status } : decisions;
    },
    stamp(sessionId, scope) {
      const session = active(sessionId);
      if (!session) return;
      const stamp = session.store.needsStamp();
      if (scope === 'decisions') return stamp;
      const revision = current?.(session.ctx)?.reader.indexRevision;
      // Decisions can be in a different native store from the Ledger.
      if (!previous || previous.source !== stamp.source || previous.revision !== revision) previous = { source: stamp.source, revision };
      return { ...stamp, source: previous };
    },
    subscribe: (listener: () => void) => sessions.active()?.subscribe(listener) ?? (() => {}),
  };
}

// Hot paths use the shared ready adapter, or FTS while initialization runs.
// The running module owns the comparison location, regardless of session cwd.
export const loadedBundle: LoadedBundle = { identity: LOADED_BUILD, url: import.meta.url };

// Native imports/registration remain inert. A usage worker never invokes the
// extension factory, tools, organism or model runtime, including through pi's shim.
if (!isMainThread && workerData?.spiderUsageWorker === 1 && parentPort) {
  void bootUsageWorker(parentPort, workerData.command).catch(() => {
    try { parentPort?.postMessage({ type: "error", code: "usage-worker-failed" }); } catch { /* parent gone */ }
    parentPort?.close();
  });
}

if (!isMainThread && workerData?.spiderConversationWorker === 1 && parentPort) {
  bootConversationWorker(parentPort, { resolveTarget });
}

if (isUsageServerMain(import.meta.url)) {
  // Resolve packaged assets from this running bundle, never cwd or startup records.
  void runUsageServerEntry(import.meta.url, {
    dashboardDir: fileURLToPath(new URL("./dashboard/", import.meta.url)), startParticipant: startUsageServerIngest,
  });
}

const getEmbedder = async () => getReadyEmbedder();

// Each loaded extension owns its runtime; manual actions reuse its serialized workers.
const organismRuntimes = new WeakMap<object, HostOrganismRuntime>();
const usageRuntimes = new WeakMap<object, UsageAccounting>();
const usageServices = new WeakMap<object, ReturnType<typeof registerUsage>>();
const sessionSchedulers = new WeakMap<object, SessionScheduler>();
const staleShims = new WeakMap<object, { notice: string }>();

// A-M3 (branch-review A-architecture.md): per-pi-instance record of a `registerRouting`
// setup failure, read by doctor so it is surfaced instead of fully swallowed. Mirrors
// `organismRuntimes`'s own WeakMap-per-pi-instance pattern, used for the identical class
// of problem (registerOrganism's own setup-failure reporting).
const routingSetupErrors = new WeakMap<object, { message: string }>();

/** DEFAULT_ROUTING_CONFIG merged with any overrides stored under routing.* keys.
 *  Best-effort: never throws; on any doubt returns a fresh default clone. */
function readRoutingConfig(cwd: ConfigProject): RoutingConfig {
  const cfg: RoutingConfig = { ...DEFAULT_ROUTING_CONFIG };
  try {
    const tracking = controlConfig("get", cwd, "routing.tracking");
    if (typeof tracking === "boolean") cfg.tracking = tracking;
    const secretScrub = controlConfig("get", cwd, "routing.secret_scrub");
    if (typeof secretScrub === "boolean") cfg.secretScrub = secretScrub;
    const injectionScan = controlConfig("get", cwd, "routing.injection_scan");
    if (typeof injectionScan === "boolean") cfg.injectionScan = injectionScan;
    const threshold = controlConfig("get", cwd, "routing.auto_index_threshold");
    if (typeof threshold === "number" && Number.isFinite(threshold)) cfg.autoIndexThreshold = threshold;
  } catch {
    return { ...DEFAULT_ROUTING_CONFIG };
  }
  return cfg;
}

/** Large-output indexer handed to routing: store chunks in the content KB and
 *  enqueue their embeddings. Best-effort; swallows all errors. */
function makeIndexer(db: Db) {
  return (text: string, source: string) => {
    try {
      const store = new ContentStore(db);
      const r = store.indexContent({ content: text, source });
      const sel = db.prepare("SELECT chunk FROM content WHERE id = ?");
      for (const id of r.ids) {
        const row = sel.get(id) as { chunk?: string } | undefined;
        if (row?.chunk) enqueueEmbed(db, "content", String(id), row.chunk);
      }
    } catch {}
  };
}

// Keep the removed names in the tool enum so callers receive this actionable error
// rather than a schema rejection. Only global and repo reach memory storage.
const removedMemoryScope = (a: SpiderArgs): boolean => a.scope === "worktree" || a.scope === "project";
const REMOVED_MEMORY_SCOPE = "worktree memory was removed; use repo (or global for facts true in every repo)";
const scopeOf = (a: SpiderArgs): "global" | "repo" => a.scope === "global" ? "global" : "repo";
const dbFor = (scope: "global" | "repo", ctx: ActionCtx | undefined) =>
  scope === "global" ? ctx!.globalDb : ctx!.repoDb;

interface PiToolAPI {
  registerTool(tool: {
    name: string;
    label?: string;
    description: string;
    parameters: unknown;
    prepareArguments?: (args: unknown) => SpiderArgs;
    outputSchema?: unknown;
    exposure?: "codemode";
    renderResult?: (result: unknown, options: unknown, theme: unknown, context: unknown) => unknown;
    renderCall?: (args: unknown, theme: unknown, context: unknown) => unknown;
    renderShell?: "default" | "self";
    execute(toolCallId: string, params: SpiderArgs, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<unknown>;
  }): void;
  registerCommand?(name: string, def: unknown): void;
  registerMessageRenderer?(customType: string, renderer: MessageRenderer): void;
  registerEntryRenderer?(customType: string, renderer: (entry: unknown, options: unknown, theme: unknown) => unknown): void;
  appendEntry?(customType: string, data?: unknown): void;
  on(name: string, fn: (...args: unknown[]) => unknown): void;
}

const workerProfile: { type: "string"; enum: typeof WORKER_PROFILES; description: string } = {
  type: "string", enum: WORKER_PROFILES,
  description: "Worker only. For eligible sessions with automatic routing enabled, omit profile, model and thinking even for harder work. Explicit regular or complex profiles and model or thinking overrides bypass automatic routing. Use complex for deliberate manual selection or legacy operation; honor explicit overrides. Set profiles on each item for grouped runs.",
};

type Parameter<T extends string, D extends string> = Readonly<{ type: T; description: D }>;
type Choice<Values extends readonly string[], D extends string> = Parameter<"string", D> & { readonly enum: Values };
type StringList<D extends string> = Parameter<"array", D> & { readonly items: { readonly type: "string" } };
type RunFields = Readonly<{
  ledger: typeof RunLedgerParams;
  profile: typeof workerProfile;
  agent: Readonly<{ type: "string" }>;
  name: Parameter<"string", "Display name surfaced in the UI. Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).">;
}>;

type SpiderParameters = Readonly<{
  type: "object";
  allOf: readonly [typeof ledgerConstraints, typeof statusConstraints];
  properties: typeof ledgerProperties & typeof statusProperties & Readonly<{
    action: Choice<readonly ["context", "search", "remember", "recall", "exec", "exec_file", "batch", "index", "fetch", "run", "kill", "ledger", "skill", "import", "message", "notify", "control", "loop", "schedule", "ask", "status", "report"], "The spider verb to run. The old notify verb is retired; use ask post or status set.">;
    command: Parameter<"string", "Sub-command when action='control' (e.g. 'doctor','config','memory','bind','unbind','move-self').">;
    apply: Parameter<"boolean", "control migrate: apply changes (default is a dry-run).">;
    mark: Parameter<"string", "control upstream-watch: mark a reviewed baseline as '<package> <ref>' (run the watch first to fetch the mirror).">;
    force: Parameter<"boolean", "control skill sub=curate: run even when the organism is disabled, the curator is paused, or the minimum interval has not elapsed (decay can mark skills stale/archived). fetch: skip the cache TTL and refetch.">;
    consolidate: Parameter<"boolean", "control skill sub=curate: request aux-model consolidation of eligible agent-created skills when a model and candidates are available; absorbed skills are archived.">;
    op: Choice<readonly ["get", "set", "unset", ...typeof ledgerOperations, "distill", "approve", "reject", "post", "withdraw", "pr", "refresh", "preferences"], `Sub-op. control config: get/set/unset. Ledger: ${string}. ask: post/update/withdraw/list. status: set/view/history/refresh/preferences/pr. report: post. skill: list/view/distill/add/approve/reject; op=add requires final-format SKILL.md with exactly name and a Use when description; STAGES a candidate for review (name+text; never activates); approval/rejection are explicit; an unrecognized op is a host-visible error, never a silent listing.`>;
    key: Parameter<"string", "control config key.">;
    value: Readonly<{ description: "control config value (for op='set')." }>;
    sub: Parameter<"string", "control memory sub-command (pending|approve|reject|status|forget; consolidate is deprecated -> status + forget).">;
    uuid: Parameter<"string", "memory uuid for approve/reject/forget.">;
    on: Parameter<"string", "Destination machine name for exec, exec_file and batch. Remote execution never falls back to local execution.">;
    scope: Choice<readonly ["global", "repo", "worktree", "project"], "control config set/unset: global writes the global config; repo or omitted writes the worktree-local config. Other config scopes are rejected. Memory scope (default repo). \"Is this true in every repo?\" → **global**; otherwise → **repo**. Worktree/project memory was removed; use repo.">;
    cwd: Parameter<"string", "Working-directory override. For run: sets the child's working directory and which project's model defaults apply; the run is still recorded in this session's database (or its /bind target), so kill and message find it without a cwd. Other actions use the override's project database.">;
    query: Parameter<"string", "Search matches any sanitized term. Repo recall ranks all-word matches first (AND), then fills from any-word matches (OR); FTS operators are ignored, and common words are removed unless all terms are common. Global recall matches the whole query as a substring.">;
    category: Parameter<"string", "Memory category (remember) or filter (recall); optional skill category for action='skill' op=add.">;
    limit: Parameter<"number", "Max results for search/recall or Ledger. Ledger and scoped search default to 5, capped at 20 per page.">;
    kinds: Readonly<{ type: "array"; items: Readonly<{ type: "string"; enum: readonly ["memory", "content", "session", "ledger", "status", "run", "conversation"] }>; description: "search: restrict results to these kinds; run is available for session-scoped search; conversation searches earlier messages in this repository." }>;
    around: Parameter<"string", "search: a conversation hit ID; returns the messages around it. limit sets how many (11 by default, 41 at most).">;
    content: Parameter<"string", "Text proposed for action 'remember' (or index/fetch body). Remember is reviewed for durability, overlap and scope before storage; on review failure it stores as requested.">;
    justification: Parameter<"string", "Required for remember: state why the fact is durable (still true and useful after the current task ends), how it helps other agents in this project (repo) or in any repo (global), and why the chosen scope is right (global only if true in every repo; otherwise repo).">;
    link: Parameter<"string", "Optional link/url to attach to a remembered item.">;
    auto: Parameter<"boolean", "Mark a remembered item as auto-captured.">;
    supersedes: StringList<"Remember: active memory UUIDs or unique UUID prefixes in the write scope to replace. Credit their size against the cap and archive atomically with the new entry, including when review is unavailable. Unknown, ambiguous, inactive or cross-scope targets reject without a write. Explicit supersedes is not supported for staged/auto writes.">;
    ledger: typeof RunLedgerParams;
    profile: typeof workerProfile;
    agent: Parameter<"string", "SINGLE-mode agent/role for action 'run' (e.g. 'scout','worker','reviewer'). For a standalone plan, use planner with context fresh and skill writing-plans; give a concrete task and plan path.">;
    name: Parameter<"string", "SINGLE-mode display name for the spawned subagent (surfaced in the UI; defaults to a slug of the task). Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst). loop/schedule: case-sensitive trigger name (1 to 40 letters, digits, dots, underscores or hyphens; start with a letter or digit). Defaults: loop and wakeup. Replaces only that independent name; also the skill name for action='skill' (op add/view/approve/reject).">;
    task: Parameter<"string", "SINGLE-mode task text for action 'run'.">;
    tasks: Readonly<{
      type: "array";
      description: "PARALLEL-mode: subagents to run concurrently. Give each a `name`. Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).";
      items: Readonly<{
        type: "object";
        properties: RunFields & Readonly<{
          task: Readonly<{ type: "string" }>;
          count: Readonly<{ type: "integer"; minimum: 1 }>;
          model: Parameter<"string", "Per-item model override for this task.">;
          thinking: Choice<readonly string[], "Per-item reasoning/thinking level for this task; overrides the resolved model suffix.">;
          context: Readonly<{ type: "string"; enum: readonly ["fresh", "fork"] }>;
        }>;
        required: readonly ["agent", "task"];
      }>;
    }>;
    chain: Readonly<{
      type: "array";
      description: "CHAIN-mode: sequential steps ({previous} passed forward). Returns the first run's ID and later steps as pending. Set `name` on a step to message or kill it by name after it starts; otherwise use the ID in its notice.";
      items: Readonly<{
        type: "object";
        properties: RunFields & Readonly<{
          task: Readonly<{ type: "string" }>;
          model: Parameter<"string", "Per-item model override for this chain step.">;
          thinking: Choice<readonly string[], "Per-item reasoning/thinking level for this chain step; overrides the resolved model suffix.">;
          context: Readonly<{ type: "string"; enum: readonly ["fresh", "fork"] }>;
        }>;
      }>;
    }>;
    handoff: Choice<readonly ["intercom", "wait"], "No effect; accepted for compatibility. Pipeline stages start a fresh child after a done or failed stage with the previous result as {previous}/{handoff}; cancellation ends the pipeline. Neither value sends a mailbox message or waits synchronously.">;
    pipeline: Readonly<{
      type: "array";
      description: "PIPELINE-mode stages (advanced push-based auto-wake).";
      items: Readonly<{
        type: "object";
        properties: RunFields & Readonly<{
          role: Readonly<{ type: "string" }>;
          phase: Readonly<{ type: "string" }>;
          task: Parameter<"string", "Template: {task}, {previous}, {handoff}, {outputs.<as>}.">;
          as: Readonly<{ type: "string" }>;
          model: Parameter<"string", "Per-stage model override for this pipeline stage.">;
          thinking: Choice<readonly string[], "Per-stage reasoning/thinking level for this pipeline stage; overrides the resolved model suffix.">;
          skill: Readonly<{ type: "string" }>;
          context: Readonly<{ type: "string"; enum: readonly ["fresh", "fork"] }>;
          count: Readonly<{ type: "integer"; minimum: 1 }>;
          wakeOn: Readonly<{ type: "string"; enum: readonly ["done", "accepted"] }>;
        }>;
        required: readonly ["agent"];
      }>;
    }>;
    concurrency: Readonly<{ type: "integer"; minimum: 1; description: "PARALLEL max concurrent (default 4)." }>;
    model: Parameter<"string", "SINGLE-mode model override; tasks, chain and pipeline use per-item model fields.">;
    thinking: Choice<readonly string[], "SINGLE-mode reasoning/thinking level; overrides the resolved model suffix. Tasks, chain and pipeline use per-item thinking fields.">;
    skill: Parameter<"string", "Skill the spawned subagent should follow.">;
    context: Choice<readonly ["fresh", "fork"], "Child context: fresh, or fork from this session.">;
    id: Parameter<"string", "Ledger: stable work ID or session number such as L42. Run id/prefix. For ask update/withdraw, use an open ID such as D1. For kill, use an owned remote job ID or unique prefix, a subagent run ID or name, or 'all' for active subagents. A remote job reports cancellation through spider.job_done.">;
    title: Parameter<"string", "ask: one line, up to 60 characters after trimming. report: one line up to 200 characters, no URLs.">;
    why: Parameter<"string", "ask: at least 40 characters. Explain what depends on the answer and what you found.">;
    question: Parameter<"string", "ask: the nonblank question the user needs to answer.">;
    options: Readonly<{
      type: "array";
      description: "ask: 2 to 4 options with unique labels. Other, Type something., and Next are reserved.";
      items: Readonly<{
        type: "object";
        required: readonly ["label", "effect"];
        additionalProperties: false;
        properties: Readonly<{
          label: Parameter<"string", "One line, up to 60 characters.">;
          effect: Parameter<"string", "At least 20 characters explaining what happens and what it costs.">;
          preview: Parameter<"string", "Optional Markdown preview.">;
        }>;
      }>;
    }>;
    recommended: Readonly<{
      description: "ask: give an exact option label and a nonblank reason. Use null in an update to clear it.";
      anyOf: readonly [
        Readonly<{
          type: "object";
          required: readonly ["label", "reason"];
          additionalProperties: false;
          properties: Readonly<{ label: Readonly<{ type: "string" }>; reason: Readonly<{ type: "string" }> }>;
        }>,
        Readonly<{ type: "null" }>,
      ];
    }>;
    multiSelect: Parameter<"boolean", "ask: allow multiple choices. Defaults to false.">;
    waiting: Parameter<"boolean", "ask: true when work has stopped for this decision. Defaults to false.">;
    remove: StringList<"status pr: remove PRs using the same reference forms as add.">;
    timeoutMs: Readonly<{ type: "integer"; minimum: 1; description: "Give up after N ms (message)." }>;
    interval: Parameter<"string", "loop: fixed interval like 5m or 1h (minimum 60 seconds, maximum 24 days), mutually exclusive with cron. Runs immediately, then keeps one busy occurrence due until idle. Omit both for a self-paced loop.">;
    at: Parameter<"string", "schedule: strictly future absolute time YYYY-MM-DDTHH:mm[:ss[.fff]] with Z or ±HH:MM offset; exactly one of at and delaySeconds. Also accepts a matching named self-paced re-arm.">;
    cron: Parameter<"string", "loop: five numeric cron fields (minute hour day-of-month month weekday), mutually exclusive with interval. Starts at its next occurrence, not immediately. Supports stars, ranges, lists and steps.">;
    tz: Parameter<"string", "loop cron: IANA time zone such as Asia/Kolkata. Defaults to the captured machine zone. Applies only with cron and keeps its spelling across reload and resume.">;
    delaySeconds: Parameter<"number", "schedule: seconds before a one-shot wakeup, rounded and clamped to 60–3600; waits for idle. Exactly one of delaySeconds and at. Replaces only the same name, default wakeup.">;
    prompt: Parameter<"string", "loop/schedule: prompt to deliver as a follow-up user message. loop without prompt, interval or cron lists all triggers; timing fields need a prompt. Prompts cannot start with '/' except an exact self-paced /loop <prompt> re-arm with the same name (pass name:\"loop\" for the default loop). For external work (CI, deploys, timers), not polling subagents or remote spider jobs; their completion notices arrive automatically.">;
    reason: Parameter<"string", "Ledger: reason for a change. schedule: why this delay, in one short sentence. ask withdraw: why the decision no longer matters.">;
    noop: Parameter<"boolean", "schedule: label a routine check; the wakeup is still scheduled.">;
    stop: Parameter<"boolean", "loop: stop only the named loop and its re-arm, not an independent one-shot. schedule: cancel only the named one-shot. Defaults: loop and wakeup. No other fields required. Persistent top-level sessions only. Triggers survive /reload and same-session resume; new and fork start empty. Nothing fires during closure or sleep.">;
    to: Parameter<"string", "Target session name or ID for message, or destination machine alias or ID for control move-self.">;
    message: Parameter<"string", "Message body for action 'message'.">;
    kind: Parameter<"string", "message: optional intercom message kind; defaults to 'message'.">;
    text: Parameter<"string", "Skill candidate final-format SKILL.md (YAML frontmatter with exactly name and a Use when description, then concise body; agent limit 1500 words/16 KB) for action='skill' op=add; free-form request for action='skill' op=distill.">;
    session: Parameter<"string", "search: exact session ID for session-owned results. import: single transcript file path, taking precedence over sessions and select.">;
    copy: Readonly<{
      type: "object";
      description: "exec: copy a file to or from the on machine in one call. Use absolute paths; preserves file mode and does not overwrite existing files.";
      properties: Readonly<{ direction: Readonly<{ type: "string"; enum: readonly ["to", "from"] }>; local: Readonly<{ type: "string" }>; remote: Readonly<{ type: "string" }> }>;
      required: readonly ["direction", "local", "remote"];
    }>;
    code: Parameter<"string", "Code to run for action 'exec'/'exec_file'.">;
    language: Parameter<"string", "Language for action 'exec' (javascript, shell, python, ruby, go, rust, php, perl, r, elixir, csharp, typescript).">;
    timeout: Parameter<"number", "Max execution time in ms for action 'exec'/'exec_file'.">;
    background: Parameter<"boolean", "Capture stdout and stderr in durable files from launch. If `timeout` elapses while the process runs, detach with exitCode:null and return log and receipt paths. For remote jobs with `on`, a spider.job_done notice arrives in this session when the job ends; do not poll. Local jobs do not send this notice. Without `timeout`, wait for the real exit. Stopping a foreground command (Escape, timeout, or the output cap) stops its descendants, including those in a new session, so use `background: true` for long-lived servers.">;
    commands: Readonly<{
      type: "array";
      description: "Batch commands for action 'batch': each runs sequentially. Give each {language, code} (+ optional timeout).";
      items: Readonly<{
        type: "object";
        properties: Readonly<{ language: Readonly<{ type: "string" }>; code: Readonly<{ type: "string" }>; timeout: Readonly<{ type: "number" }> }>;
        required: readonly ["language", "code"];
      }>;
    }>;
    url: Parameter<"string", "URL for action 'fetch'.">;
    requests: Readonly<{ type: "array"; items: Readonly<{ type: "object"; properties: Readonly<{ url: Readonly<{ type: "string" }>; source: Readonly<{ type: "string" }> }>; required: readonly ["url"] }>; description: "fetch: batch of {url, source?} requests; when supplied, replaces the single url/source request." }>;
    ttl: Parameter<"number", "fetch: cache lifetime in milliseconds (24 h default); force bypasses this TTL.">;
    source: Parameter<"string", "Source label for action 'index'/'fetch'.">;
    path: Parameter<"string", "File/dir path for action 'index'/'exec_file'. report post: regular .md/.txt file up to 8 MiB, or UTF-8 .html/.htm file up to 2 MiB, relative to the session or absolute.">;
    sessions: StringList<"import: session transcript file paths; used when session is absent.">;
    select: Readonly<{
      type: "object";
      properties: Readonly<{ project: Readonly<{ type: "string" }>; all: Readonly<{ type: "boolean" }>; since: Readonly<{ type: "number" }>; glob: Readonly<{ type: "string" }> }>;
      description: "import: select local pi session transcripts by project path (default cwd); all replaces project and searches all projects. since is an epoch timestamp in milliseconds: include files modified at or after it. glob is a path substring. Filters combine (AND); used when session and sessions are absent.";
    }>;
    commit: Parameter<"boolean", "import: approve staged memory/skill candidates immediately; default leaves them staged.">;
    sourceMode: Choice<readonly ["pi", "hermes-db", "context-db"], "import: only 'pi' session transcripts are implemented; other modes return an error.">;
  }>;
  required: readonly ["action"];
  additionalProperties: true;
}>;

export const SPIDER_PARAMETERS: SpiderParameters = {
  type: "object",
  allOf: [ledgerConstraints, statusConstraints],
  properties: {
    action: {
      type: "string",
      enum: [
        "context", "search", "remember", "recall", "exec", "exec_file", "batch",
        "index", "fetch", "run", "kill", "ledger", "skill", "import", "message", "notify", "control", "loop", "schedule", "ask", "status", "report",
      ],
      description: "The spider verb to run. The old notify verb is retired; use ask post or status set.",
    },
    // control
    command: { type: "string", description: "Sub-command when action='control' (e.g. 'doctor','config','memory','bind','unbind','move-self')." },
    apply: { type: "boolean", description: "control migrate: apply changes (default is a dry-run)." },
    mark: { type: "string", description: "control upstream-watch: mark a reviewed baseline as '<package> <ref>' (run the watch first to fetch the mirror)." },
    force: { type: "boolean", description: "control skill sub=curate: run even when the organism is disabled, the curator is paused, or the minimum interval has not elapsed (decay can mark skills stale/archived). fetch: skip the cache TTL and refetch." },
    consolidate: { type: "boolean", description: "control skill sub=curate: request aux-model consolidation of eligible agent-created skills when a model and candidates are available; absorbed skills are archived." },
    op: { type: "string", enum: ["get", "set", "unset", ...ledgerOperations, "distill", "approve", "reject", "post", "withdraw", "pr", "refresh", "preferences"], description: `Sub-op. control config: get/set/unset. Ledger: ${ledgerOperations.join("/")}. ask: post/update/withdraw/list. status: set/view/history/refresh/preferences/pr. report: post. skill: list/view/distill/add/approve/reject; op=add requires final-format SKILL.md with exactly name and a Use when description; STAGES a candidate for review (name+text; never activates); approval/rejection are explicit; an unrecognized op is a host-visible error, never a silent listing.` },
    key: { type: "string", description: "control config key." },
    value: { description: "control config value (for op='set')." },
    sub: { type: "string", description: "control memory sub-command (pending|approve|reject|status|forget; consolidate is deprecated -> status + forget)." },
    uuid: { type: "string", description: "memory uuid for approve/reject/forget." },
    on: { type: "string", description: "Destination machine name for exec, exec_file and batch. Remote execution never falls back to local execution." },
    // scope / cwd (most actions)
    scope: { type: "string", enum: ["global", "repo", "worktree", "project"], description: "control config set/unset: global writes the global config; repo or omitted writes the worktree-local config. Other config scopes are rejected. Memory scope (default repo). \"Is this true in every repo?\" → **global**; otherwise → **repo**. Worktree/project memory was removed; use repo." },
    cwd: { type: "string", description: "Working-directory override. For run: sets the child's working directory and which project's model defaults apply; the run is still recorded in this session's database (or its /bind target), so kill and message find it without a cwd. Other actions use the override's project database." },
    ...ledgerProperties,
    // search / recall
    query: { type: "string", description: "Search matches any sanitized term. Repo recall ranks all-word matches first (AND), then fills from any-word matches (OR); FTS operators are ignored, and common words are removed unless all terms are common. Global recall matches the whole query as a substring." },
    category: { type: "string", description: "Memory category (remember) or filter (recall); optional skill category for action='skill' op=add." },
    limit: { type: "number", description: "Max results for search/recall or Ledger. Ledger and scoped search default to 5, capped at 20 per page." },
    kinds: { type: "array", items: { type: "string", enum: ["memory", "content", "session", "ledger", "status", "run", "conversation"] }, description: "search: restrict results to these kinds; run is available for session-scoped search; conversation searches earlier messages in this repository." },
    around: { type: "string", description: "search: a conversation hit ID; returns the messages around it. limit sets how many (11 by default, 41 at most)." },
    // remember
    content: { type: "string", description: "Text proposed for action 'remember' (or index/fetch body). Remember is reviewed for durability, overlap and scope before storage; on review failure it stores as requested." },
    justification: { type: "string", description: "Required for remember: state why the fact is durable (still true and useful after the current task ends), how it helps other agents in this project (repo) or in any repo (global), and why the chosen scope is right (global only if true in every repo; otherwise repo)." },
    link: { type: "string", description: "Optional link/url to attach to a remembered item." },
    auto: { type: "boolean", description: "Mark a remembered item as auto-captured." },
    supersedes: { type: "array", items: { type: "string" }, description: "Remember: active memory UUIDs or unique UUID prefixes in the write scope to replace. Credit their size against the cap and archive atomically with the new entry, including when review is unavailable. Unknown, ambiguous, inactive or cross-scope targets reject without a write. Explicit supersedes is not supported for staged/auto writes." },
    // run / subagents
    ledger: RunLedgerParams as typeof RunLedgerParams,
    profile: workerProfile as typeof workerProfile,
    agent: { type: "string", description: "SINGLE-mode agent/role for action 'run' (e.g. 'scout','worker','reviewer'). For a standalone plan, use planner with context fresh and skill writing-plans; give a concrete task and plan path." },
    name: { type: "string", description: "SINGLE-mode display name for the spawned subagent (surfaced in the UI; defaults to a slug of the task). Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst). loop/schedule: case-sensitive trigger name (1 to 40 letters, digits, dots, underscores or hyphens; start with a letter or digit). Defaults: loop and wakeup. Replaces only that independent name; also the skill name for action='skill' (op add/view/approve/reject)." },
    task: { type: "string", description: "SINGLE-mode task text for action 'run'." },
    tasks: {
      type: "array",
      description: "PARALLEL-mode: subagents to run concurrently. Give each a `name`. Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).",
      items: {
        type: "object",
        properties: {
          ledger: RunLedgerParams as typeof RunLedgerParams,
          profile: workerProfile as typeof workerProfile,
          agent: { type: "string" },
          name: { type: "string", description: "Display name surfaced in the UI. Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst)." },
          task: { type: "string" },
          count: { type: "integer", minimum: 1 },
          model: { type: "string", description: "Per-item model override for this task." },
          thinking: { type: "string", enum: THINKING_LEVELS as readonly string[], description: "Per-item reasoning/thinking level for this task; overrides the resolved model suffix." },
          context: { type: "string", enum: ["fresh", "fork"] },
        },
        required: ["agent", "task"],
      },
    },
    chain: {
      type: "array",
      description: "CHAIN-mode: sequential steps ({previous} passed forward). Returns the first run's ID and later steps as pending. Set `name` on a step to message or kill it by name after it starts; otherwise use the ID in its notice.",
      items: {
        type: "object",
        properties: {
          ledger: RunLedgerParams as typeof RunLedgerParams,
          profile: workerProfile as typeof workerProfile,
          agent: { type: "string" },
          name: { type: "string", description: "Display name surfaced in the UI. Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst)." },
          task: { type: "string" },
          model: { type: "string", description: "Per-item model override for this chain step." },
          thinking: { type: "string", enum: THINKING_LEVELS as readonly string[], description: "Per-item reasoning/thinking level for this chain step; overrides the resolved model suffix." },
          context: { type: "string", enum: ["fresh", "fork"] },
        },
      },
    },
    handoff: { type: "string", enum: ["intercom", "wait"], description: "No effect; accepted for compatibility. Pipeline stages start a fresh child after a done or failed stage with the previous result as {previous}/{handoff}; cancellation ends the pipeline. Neither value sends a mailbox message or waits synchronously." },
    pipeline: {
      type: "array", description: "PIPELINE-mode stages (advanced push-based auto-wake).",
      items: { type: "object", properties: {
        ledger: RunLedgerParams as typeof RunLedgerParams,
        profile: workerProfile as typeof workerProfile,
        agent: { type: "string" }, name: { type: "string", description: "Display name surfaced in the UI. Use one or two words that describe the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst)." }, role: { type: "string" }, phase: { type: "string" },
        task: { type: "string", description: "Template: {task}, {previous}, {handoff}, {outputs.<as>}." },
        as: { type: "string" }, model: { type: "string", description: "Per-stage model override for this pipeline stage." }, thinking: { type: "string", enum: THINKING_LEVELS as readonly string[], description: "Per-stage reasoning/thinking level for this pipeline stage; overrides the resolved model suffix." },
        skill: { type: "string" }, context: { type: "string", enum: ["fresh", "fork"] },
        count: { type: "integer", minimum: 1 }, wakeOn: { type: "string", enum: ["done", "accepted"] },
      }, required: ["agent"] },
    },
    concurrency: { type: "integer", minimum: 1, description: "PARALLEL max concurrent (default 4)." },
    model: { type: "string", description: "SINGLE-mode model override; tasks, chain and pipeline use per-item model fields." },
    thinking: { type: "string", enum: THINKING_LEVELS as readonly string[], description: "SINGLE-mode reasoning/thinking level; overrides the resolved model suffix. Tasks, chain and pipeline use per-item thinking fields." },
    skill: { type: "string", description: "Skill the spawned subagent should follow." },
    context: { type: "string", enum: ["fresh", "fork"], description: "Child context: fresh, or fork from this session." },
    id: { type: "string", description: "Ledger: stable work ID or session number such as L42. Run id/prefix. For ask update/withdraw, use an open ID such as D1. For kill, use an owned remote job ID or unique prefix, a subagent run ID or name, or 'all' for active subagents. A remote job reports cancellation through spider.job_done." },
    // ask and status (native session only)
    title: { type: "string", description: "ask: one line, up to 60 characters after trimming. report: one line up to 200 characters, no URLs." },
    why: { type: "string", description: "ask: at least 40 characters. Explain what depends on the answer and what you found." },
    question: { type: "string", description: "ask: the nonblank question the user needs to answer." },
    options: { type: "array", description: "ask: 2 to 4 options with unique labels. Other, Type something., and Next are reserved.", items: {
      type: "object", required: ["label", "effect"], additionalProperties: false, properties: {
        label: { type: "string", description: "One line, up to 60 characters." },
        effect: { type: "string", description: "At least 20 characters explaining what happens and what it costs." },
        preview: { type: "string", description: "Optional Markdown preview." },
      },
    } },
    recommended: { description: "ask: give an exact option label and a nonblank reason. Use null in an update to clear it.", anyOf: [
      { type: "object", required: ["label", "reason"], additionalProperties: false, properties: { label: { type: "string" }, reason: { type: "string" } } }, { type: "null" },
    ] },
    multiSelect: { type: "boolean", description: "ask: allow multiple choices. Defaults to false." },
    waiting: { type: "boolean", description: "ask: true when work has stopped for this decision. Defaults to false." },
    remove: { type: "array", items: { type: "string" }, description: "status pr: remove PRs using the same reference forms as add." },
    ...statusProperties,
    timeoutMs: { type: "integer", minimum: 1, description: "Give up after N ms (message)." },
    // loop / schedule: persistent named session triggers for external work, never subagent polling
    interval: { type: "string", description: "loop: fixed interval like 5m or 1h (minimum 60 seconds, maximum 24 days), mutually exclusive with cron. Runs immediately, then keeps one busy occurrence due until idle. Omit both for a self-paced loop." },
    at: { type: "string", description: "schedule: strictly future absolute time YYYY-MM-DDTHH:mm[:ss[.fff]] with Z or ±HH:MM offset; exactly one of at and delaySeconds. Also accepts a matching named self-paced re-arm." },
    cron: { type: "string", description: "loop: five numeric cron fields (minute hour day-of-month month weekday), mutually exclusive with interval. Starts at its next occurrence, not immediately. Supports stars, ranges, lists and steps." },
    tz: { type: "string", description: "loop cron: IANA time zone such as Asia/Kolkata. Defaults to the captured machine zone. Applies only with cron and keeps its spelling across reload and resume." },
    delaySeconds: { type: "number", description: "schedule: seconds before a one-shot wakeup, rounded and clamped to 60–3600; waits for idle. Exactly one of delaySeconds and at. Replaces only the same name, default wakeup." },
    prompt: { type: "string", description: "loop/schedule: prompt to deliver as a follow-up user message. loop without prompt, interval or cron lists all triggers; timing fields need a prompt. Prompts cannot start with '/' except an exact self-paced /loop <prompt> re-arm with the same name (pass name:\"loop\" for the default loop). For external work (CI, deploys, timers), not polling subagents or remote spider jobs; their completion notices arrive automatically." },
    reason: { type: "string", description: "Ledger: reason for a change. schedule: why this delay, in one short sentence. ask withdraw: why the decision no longer matters." },
    noop: { type: "boolean", description: "schedule: label a routine check; the wakeup is still scheduled." },
    stop: { type: "boolean", description: "loop: stop only the named loop and its re-arm, not an independent one-shot. schedule: cancel only the named one-shot. Defaults: loop and wakeup. No other fields required. Persistent top-level sessions only. Triggers survive /reload and same-session resume; new and fork start empty. Nothing fires during closure or sleep." },
    // message
    to: { type: "string", description: "Target session name or ID for message, or destination machine alias or ID for control move-self." },
    message: { type: "string", description: "Message body for action 'message'." },
    kind: { type: "string", description: "message: optional intercom message kind; defaults to 'message'." },
    // skill / search / import
    text: { type: "string", description: "Skill candidate final-format SKILL.md (YAML frontmatter with exactly name and a Use when description, then concise body; agent limit 1500 words/16 KB) for action='skill' op=add; free-form request for action='skill' op=distill." },
    session: { type: "string", description: "search: exact session ID for session-owned results. import: single transcript file path, taking precedence over sessions and select." },
    // exec
    copy: { type: "object", description: "exec: copy a file to or from the on machine in one call. Use absolute paths; preserves file mode and does not overwrite existing files.", properties: { direction: { type: "string", enum: ["to", "from"] }, local: { type: "string" }, remote: { type: "string" } }, required: ["direction", "local", "remote"] },
    code: { type: "string", description: "Code to run for action 'exec'/'exec_file'." },
    language: { type: "string", description: "Language for action 'exec' (javascript, shell, python, ruby, go, rust, php, perl, r, elixir, csharp, typescript)." },
    timeout: { type: "number", description: "Max execution time in ms for action 'exec'/'exec_file'." },
    background: { type: "boolean", description: "Capture stdout and stderr in durable files from launch. If `timeout` elapses while the process runs, detach with exitCode:null and return log and receipt paths. For remote jobs with `on`, a spider.job_done notice arrives in this session when the job ends; do not poll. Local jobs do not send this notice. Without `timeout`, wait for the real exit. Stopping a foreground command (Escape, timeout, or the output cap) stops its descendants, including those in a new session, so use `background: true` for long-lived servers." },
    commands: {
      type: "array",
      description: "Batch commands for action 'batch': each runs sequentially. Give each {language, code} (+ optional timeout).",
      items: {
        type: "object",
        properties: {
          language: { type: "string" },
          code: { type: "string" },
          timeout: { type: "number" },
        },
        required: ["language", "code"],
      },
    },
    // index / fetch
    url: { type: "string", description: "URL for action 'fetch'." },
    requests: { type: "array", items: { type: "object", properties: { url: { type: "string" }, source: { type: "string" } }, required: ["url"] }, description: "fetch: batch of {url, source?} requests; when supplied, replaces the single url/source request." },
    ttl: { type: "number", description: "fetch: cache lifetime in milliseconds (24 h default); force bypasses this TTL." },
    source: { type: "string", description: "Source label for action 'index'/'fetch'." },
    path: { type: "string", description: "File/dir path for action 'index'/'exec_file'. report post: regular .md/.txt file up to 8 MiB, or UTF-8 .html/.htm file up to 2 MiB, relative to the session or absolute." },
    // import
    sessions: { type: "array", items: { type: "string" }, description: "import: session transcript file paths; used when session is absent." },
    select: { type: "object", properties: { project: { type: "string" }, all: { type: "boolean" }, since: { type: "number" }, glob: { type: "string" } }, description: "import: select local pi session transcripts by project path (default cwd); all replaces project and searches all projects. since is an epoch timestamp in milliseconds: include files modified at or after it. glob is a path substring. Filters combine (AND); used when session and sessions are absent." },
    commit: { type: "boolean", description: "import: approve staged memory/skill candidates immediately; default leaves them staged." },
    sourceMode: { type: "string", enum: ["pi", "hermes-db", "context-db"], description: "import: only 'pi' session transcripts are implemented; other modes return an error." },
  },
  required: ["action"],
  additionalProperties: true,
} as const;

type SpiderToolInput = Readonly<{
  name: "spider";
  parameters: typeof SPIDER_PARAMETERS;
  prepareArguments(args: unknown): SpiderArgs;
}>;

// Pi prepares raw arguments before applying its coercing schema validator.
// Status drafts, selectors and preferences must not be changed into another valid request.
export const SPIDER_TOOL_INPUT: SpiderToolInput = {
  name: "spider",
  parameters: SPIDER_PARAMETERS,
  prepareArguments(args: unknown): SpiderArgs {
    const input = args as Record<string, unknown> | null;
    const preferences = input?.op === "preferences";
    const checkStatus = input?.action === "status" && (preferences || input.op === "view" || input.op === "history" ||
      input.op === "refresh" || input.op === "set");
    if ((checkStatus && !Check(statusConstraints, args)) ||
        (preferences ? input.action !== "status" || !parsePreferencePatch(input) : input?.instructions !== undefined || input?.table !== undefined)) {
      throw new Error("Validation failed for tool \"spider\": invalid status arguments.");
    }
    return args as SpiderArgs;
  },
} as const;

/** Manual and automatic entry points share the same session/project worker. */
function buildOrganismDeps(ctx: ActionCtx): OrganismActionDeps {
  if (process.env.PI_SUBAGENT_CHILD === "1") throw new Error("organism is disabled in subagent sessions");
  const api = ctx.pi as object;
  let runtime = organismRuntimes.get(api);
  if (!runtime) {
    runtime = new HostOrganismRuntime(getEmbedder, undefined, () => piLoadedSkills(ctx.pi), () => ctx.usage ?? (() => undefined));
    organismRuntimes.set(api, runtime);
  }
  return runtime.resolve(ctx);
}

// Test hosts can supply local watch sources without exposing them to JSON tool calls.
export const UPSTREAM_REPOS_FOR_TESTS: unique symbol = Symbol("upstream-repos-for-tests");

/** control routing lives in-host (doctor/config work in Phase 0; memory in Phase 1). */
/** Render a control upstream-watch report as a compact panel string. */
function renderUpstreamReport(report: UpstreamWatchReport): string {
  const lines = [`upstream-watch: ${upstreamSummary(report.packages, ", ")}`];
  for (const p of report.packages) {
    const head = p.head ? ` @ ${p.head.slice(0, 7)}` : "";
    const reason = (p.reason ?? "unknown reason").split("\n")[0];
    if (p.state === "no-baseline") {
      lines.push(`  ${p.package}${head}: NO BASELINE — ${reason}`);
      continue;
    }
    if (p.state === "fetch-failed") {
      lines.push(`  ${p.package}: FETCH FAILED / UNREACHABLE — ${reason}`);
      continue;
    }
    if (p.state === "unreachable") {
      lines.push(`  ${p.package}${head}: UNREACHABLE — ${reason}`);
      continue;
    }
    if (p.state === "up-to-date") {
      lines.push(`  ${p.package}${head}: up to date`);
      continue;
    }
    lines.push(`  ${p.package}${head}: ${p.candidates.length} candidate${p.candidates.length === 1 ? "" : "s"}`);
    for (const candidate of p.candidates) lines.push(`    • ${candidate.commit.slice(0, 7)} ${candidate.subject}`);
  }
  return lines.join("\n");
}

type DoctorActionCtx = Omit<ActionCtx, "db" | "globalDb" | "repoDb"> & { db?: Db; globalDb?: Db; repoDb?: Db };

async function handleControl(args: SpiderArgs, ctx?: DoctorActionCtx, doctorSnapshot?: InjectionSnapshot, doctorSessionId?: string, usageService?: ReturnType<typeof registerUsage>, doctorPi?: PiToolAPI): Promise<unknown> {
  const command = String(args.command ?? "");
  const cwd = String(args.cwd ?? ctx?.cwd ?? process.cwd());
  const fullCtx: ActionCtx | undefined = ctx?.repoDb && ctx.db && ctx.globalDb ? { ...ctx, db: ctx.db, globalDb: ctx.globalDb, repoDb: ctx.repoDb } : undefined;
  const configProject = ctx?.project ?? cwd;
  switch (command) {
    case "doctor": {
      const report = controlDoctor(cwd, ctx?.sessionId ?? doctorSessionId, loadedBundle, await (usageService ?? (ctx ? usageServices.get(ctx.pi as object) : undefined))?.doctor(), ctx?.project);
      report.lines.push(...piSettingsDoctorLines((ctx?.pi ?? doctorPi) as ExtensionAPI, ctx?.parentModel));
      const shim = staleShims.get((ctx?.pi ?? doctorPi) as object);
      if (shim) report.lines.push(`- ${shim.notice}`);
      if (intercomConflict((ctx?.pi ?? doctorPi) as ExtensionAPI)) { report.ok = false; report.lines.push("- intercom-extension-conflict"); }
      if (ctx) {
        // Routing setup failures remain visible independently of organism diagnostics.
        const routingError = routingSetupErrors.get(ctx.pi as object);
        if (routingError) {
          report.ok = false;
          report.lines.push(`- routing: NOT WIRED (registration failed: ${routingError.message})`);
        }
        if (process.env.PI_SUBAGENT_CHILD === "1") {
          report.lines.push("- organism: disabled in subagent sessions");
        } else try {
          const enabled = readOrganismConfig(controlConfig("get", ctx.project)).enabled;
          // Read EXISTING runtime state directly — never create a replacement
          // runtime just to inspect a registration/setup failure.
          const runtime = organismRuntimes.get(ctx.pi as object);
          if (runtime && !runtime.isWired()) {
            report.ok = false;
            report.lines.push("- organism: NOT WIRED (registration failed)");
          }
          const memLast = (() => {
            try {
              if (!ctx.sessionId) throw new Error("Organism needs an active pi session.");
              return runtime?.peekLastDrain(ctx.sessionId, ctx.project);
            } catch (e) {
              // Runtime resolution (e.g. no active session id) must not swallow the
              // remaining independent fallbacks below (P12/F2) — only THIS call is isolated.
              // A-M4: was `String((e as Error)?.message ?? e)` — a raw stringifier, while
              // `safeError` (imported precisely because it redacts credentials and caps
              // length) sat unused on the very next lines. A resolver/config-read failure
              // is a plausible carrier of a token.
              report.ok = false;
              report.lines.push(`- organism runtime unavailable: ${safeError(e)}`);
              return undefined as DrainReport | undefined;
            }
          })();
          const sessionLast = memLast ?? (ctx.db && readLastDrainReport(ctx.db, ctx.sessionId));
          const inMemorySetupFailure = sessionLast ? undefined : runtime?.getSetupFailure(ctx.sessionId);
          const current = sessionLast ?? inMemorySetupFailure;
          const worktreeLast = current || !ctx.db ? undefined : readLastDrainReportForWorktree(ctx.db);
          const last = current ?? worktreeLast;
          const stale = current === undefined && worktreeLast !== undefined;
          const state = enabled
            ? (last
                ? stale
                  ? `last drain in this worktree (session ${last.sessionId}, ${new Date(last.finishedAt).toISOString()}): ${last.status}${last.skipReason ? ` (${last.skipReason})` : ""}`
                  : `${last.status}${last.skipReason ? ` (${last.skipReason})` : ""}`
                : "waiting for compaction or shutdown; no verified drain recorded")
            : "disabled";
          const version = ctx.repoDb && !ctx.repoDb.raw.memory ? Number(ctx.repoDb.pragma("user_version")) : undefined;
          if (version !== undefined && version < SCHEMA_VERSION) {
            report.ok = false;
            report.lines.push(`- repo DB schema v${version} < v${SCHEMA_VERSION}; run spider control migrate with apply=true`);
          } else if (version !== undefined && version > SCHEMA_VERSION) {
            report.ok = false;
            report.lines.push(`- repo DB schema v${version} is newer than this build (v${SCHEMA_VERSION}); proposal counts unavailable`);
          }
          const pendingMemory = ctx.repoDb && version === SCHEMA_VERSION ? listPending(ctx.repoDb, "repo").length : 0;
          const pendingSkills = ctx.repoDb && version === SCHEMA_VERSION ? new SkillStore(ctx.repoDb).list({ status: "staged" }).length : 0;
          const queue = ctx.repoDb && version === SCHEMA_VERSION ? skillReviewQueueStatus(ctx.repoDb) : { pending: 0, recent: [] };
          report.lines.push(`- skill review queue: ${queue.pending}`);
          for (const item of queue.recent) report.lines.push(`- skill review ${item.name}: ${safeError(`${item.verdict}: ${item.reason}`)}`);
          report.lines.push(`- organism: ${state}`);
          if (version === undefined || version === SCHEMA_VERSION) {
            report.lines.push(`- organism proposals awaiting review: ${pendingMemory} memories, ${pendingSkills} skills`);
          } else if (version < SCHEMA_VERSION) {
            report.lines.push("- organism proposal counts unavailable until migrated");
          }
          if (enabled && last && (last.status === "failed" || last.status === "partial" || last.skipReason === "no-model")) report.ok = false;
          for (const reason of last?.skillReviewReasons ?? []) report.lines.push(`- organism skill review: ${safeError(reason)}`);
          if (last?.skillCapDropped) report.lines.push(`- organism skill proposal cap dropped: ${last.skillCapDropped}`);
          for (const error of last?.errors ?? []) report.lines.push(`- organism ${error.phase}: ${error.message}`);
          if (pendingMemory + pendingSkills > 0) report.lines.push("- review proposals: spider control memory sub=pending; spider skill op=list");
        } catch (e) {
          // A-M4: same fix as the inner catch above — was a raw stringifier.
          report.ok = false;
          report.lines.push(`- organism diagnostics unavailable: ${safeError(e)}`);
        }
      }
      {
        try {
          const snap = ctx?.injectionSnapshot ?? doctorSnapshot ?? readInjectionSnapshot(ctx?.injectionCwd ?? cwd, ctx?.sessionId);
          let omitted = 0;
          for (const scope of ["global", "repo"] as const) {
            const error = snap.errors[scope];
            if (error) {
              report.ok = false;
              report.lines.push(`- memory ${scope}: unreadable: ${safeError(error)}`);
            } else {
              const { active, injected } = snap.counts[scope];
              report.lines.push(`- memory ${scope}: active=${active} injected=${injected}`);
              omitted += active - injected;
            }
          }
          if (snap.errors.config) {
            report.ok = false;
            report.lines.push(`- memory ${safeError(snap.errors.config)}`);
          }
          if (omitted) {
            if (!snap.capped) report.ok = false;
            report.lines.push(`- memory WARNING: ${omitted} ${omitted === 1 ? "entry" : "entries"} omitted from injection (memory.snapshotCharCap)`);
          }
        } catch (e) {
          report.ok = false;
          report.lines.push(`- memory diagnostics unavailable: ${safeError(e)}`);
        }
      }
      return report;
    }
    case "config": {
      const op = args.op ?? "get";
      if (op !== "get" && op !== "set" && op !== "unset") {
        return { error: `control config: unsupported op '${String(op)}'; supported ops: get/set/unset` };
      }
      if (op === "set" || op === "unset") {
        if (args.scope !== undefined && args.scope !== "global" && args.scope !== "repo") {
          return { error: "control config: scope must be global or repo (omit scope for local config)" };
        }
        if (!args.key) return { error: `control config ${op}: key required` };
        const scope = args.scope === "global" ? "global" : "local";
        const r = op === "unset"
          ? applyConfigUnset(configProject, String(args.key), scope)
          : applyConfigEdit(configProject, String(args.key), String(args.value), scope);
        if (r.ok) (usageService ?? (ctx ? usageServices.get(ctx.pi as object) : undefined))?.reload();
        return { details: r };
      }
      const { config, sources, errors } = configValues(configProject);
      if (args.key) return { details: { key: args.key, value: config[String(args.key)], source: sources[String(args.key)] ?? "unset", errors } };
      return { details: { config, sources, errors } };
    }
    case "memory": {
      if (removedMemoryScope(args)) return { error: REMOVED_MEMORY_SCOPE };
      const scope = scopeOf(args);
      const db = dbFor(scope, fullCtx);
      switch (args.sub) {
        case "pending": {
          const recs = listPendingWithOrigin(db, scope, memoryOriginLabels(fullCtx!.globalDb))
            .map(({ machineId: _machineId, ...rec }) => rec);
          return { display: renderPending(recs), details: recs };
        }
        case "approve": {
          const uuid = args.uuid as string;
          try {
            const approved = approvePending(db, scope, uuid, fullCtx?.memoryApprovalRequester ?? "agent");
            if (!approved) return { error: `control memory approve: no staged entry '${uuid}' in scope '${scope}'` };
            return { details: approved };
          } catch (error) {
            if (!(error instanceof PeerMemoryApprovalError)) throw error;
            const origin = memoryOriginLabels(fullCtx!.globalDb)(error.origin);
            return { error: `This memory came from ${origin}. Ask the user to approve it in the memory review.` };
          }
        }
        case "reject":
          rejectPending(db, scope, args.uuid as string);
          return { details: { ok: true, uuid: args.uuid } };
        case "status":
          // Read-only report: active entries (with uuids) + char usage for this scope.
          // Pair with `forget <uuid>` to actually free space once the cap is hit.
          return { details: { entries: listActive(db, scope), usage: activeCharTotal(db, scope) } };
        case "consolidate":
          // `consolidate` used to return exactly the same payload as `status` above --
          // a read-only report wearing an action's name. Nothing was ever merged, pruned,
          // or rewritten. Renamed so the name matches the behavior; the old name now
          // fails loudly (this error) instead of silently misleading a caller who expects
          // it to free space.
          return { error: MEMORY_CONSOLIDATE_RENAMED_MESSAGE };
        case "forget": {
          const uuid = args.uuid as string | undefined;
          if (!uuid) return { error: "control memory forget requires a uuid (see control memory status for active uuids)" };
          const removed = forgetMemory(db, scope, uuid);
          if (!removed) return { error: `control memory forget: no entry '${uuid}' in scope '${scope}'` };
          return { details: { ok: true, uuid, scope, removed } };
        }
        default:
          return { error: `control memory sub '${String(args.sub)}' unknown` };
      }
    }
    case "migrate": {
      const apply = Boolean(args.apply);
      const result = controlMigrate({ apply, dryRun: !apply, cwd, project: ctx?.project });
      return { details: result };
    }
    case "skill": {
      if (process.env.PI_SUBAGENT_CHILD === "1") return { error: "organism is disabled in subagent sessions" };
      if (!fullCtx) return { error: "control skill requires an action context" };
      if (args.sub === "curate") {
        return await curateAction(buildOrganismDeps(fullCtx), {
          force: args.force as boolean | undefined,
          consolidate: args.consolidate as boolean | undefined,
        });
      }
      return { error: `control skill sub '${String(args.sub)}' unknown (valid: curate)` };
    }
    case "insights": {
      if (process.env.PI_SUBAGENT_CHILD === "1") return { error: "organism is disabled in subagent sessions" };
      if (!fullCtx) return { error: "control insights requires an action context" };
      return insightsAction(buildOrganismDeps(fullCtx));
    }
    case "stats": {
      if (!fullCtx) return { error: "control stats requires an action context" };
      return { details: collectStats({ worktreeDb: fullCtx.db, repoDb: fullCtx.repoDb }, fullCtx.globalDb) };
    }
    case "models": {
      if (!ctx) return { error: "control models requires an action context" };
      if (args.op === "set") {
        const r = setModelDefault(configProject, String(args.key ?? ""), String(args.value ?? ""), listCatalog(ctx.modelRegistry));
        return { details: { ...r, role: args.key, ref: args.value } };
      }
      if (args.op === "clear") {
        const r = clearLocalModelDefault(configProject, String(args.key ?? ""));
        return { details: { ...r, role: args.key } };
      }
      return { details: assignedModels(configProject, ctx.modelRegistry, ctx.parentModel) };
    }
    case "upstream-watch": {
      if (!fullCtx) return { error: "control upstream-watch requires an action context" };
      const git = (
        repo: string,
        gitArgs: string[],
        options: { timeoutMs: number; env: Readonly<Record<string, string>> },
      ): Promise<string> => new Promise((resolve, reject) => {
        execFile("git", gitArgs, {
          cwd: repo,
          encoding: "utf8",
          timeout: options.timeoutMs,
          env: commandEnv({ ...process.env, ...options.env }),
        }, (error, stdout, stderr) => {
          if (error) {
            Object.assign(error, { stderr });
            reject(error);
          } else {
            resolve(stdout);
          }
        });
      });
      const mirrorRoot = path.join(paths.globalRoot, "upstream");
      const mark = (args as { mark?: unknown }).mark;
      const parts = Array.isArray(mark) ? mark.map(value => String(value).trim())
        : mark == null || mark === false ? [] : String(mark).trim().split(/\s+/).filter(Boolean);
      if (parts.some(Boolean)) {
        const [pkg, ref] = parts;
        if (!pkg || !ref || parts.length !== 2) return { error: "control upstream-watch --mark needs <package> <ref>" };
        try {
          const sha = await markReviewed(fullCtx.globalDb, pkg, ref, { git, mirrorRoot });
          return {
            display: `upstream-watch: marked ${pkg} reviewed @ ${sha}`,
            details: { ok: true, marked: { package: pkg, ref, sha } },
          };
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) };
        }
      }
      const upstreamRepos = (fullCtx.pi as { [UPSTREAM_REPOS_FOR_TESTS]?: Record<string, string> })[UPSTREAM_REPOS_FOR_TESTS];
      const report = await runUpstreamWatch(fullCtx.globalDb, {
        git,
        mirrorRoot,
        upstreamRepos,
        packages: upstreamRepos ? Object.keys(upstreamRepos) : undefined,
      });
      return { display: renderUpstreamReport(report), details: report };
    }
    case "bind": {
      if (!ctx?.globalDb) return { error: "control bind requires an action context" };
      const bindPath = args.path ? String(args.path) : cwd;
      const { controlBind } = await import("./control-bind");
      const result = controlBind(ctx.globalDb, ctx.sessionId, bindPath);
      return { details: result };
    }
    case "unbind": {
      if (!ctx?.globalDb) return { error: "control unbind requires an action context" };
      const { controlUnbind } = await import("./control-bind");
      const result = controlUnbind(ctx.globalDb, ctx.sessionId);
      return { details: result };
    }
    default:
      return { error: `control command '${command}' is not yet implemented (Phase 0)` };
  }
}

// enumerate = pi's model surface ∩ availability, read from ExtensionContext.modelRegistry.
// The comment here used to say "VALIDATE-FIRST A6: confirm listModels/availableModels" -- that
// confirmation was never done, and neither method exists on pi, so this always returned [].
export function enumerate(registry: unknown): Array<{ provider: string; id: string; available: boolean; reasoning: boolean; vision: boolean; ctx: number }> {
  const r = registry as { getAll?: () => unknown[]; getAvailable?: () => unknown[] } | undefined;
  if (typeof r?.getAll !== "function") return [];
  const availableKeys = new Set<string>();
  const hasAvailability = typeof r.getAvailable === "function";
  if (hasAvailability) {
    for (const m of (r.getAvailable!() ?? []) as any[]) availableKeys.add(`${m?.provider ?? ""}/${m?.id ?? ""}`);
  }
  return ((r.getAll() ?? []) as any[]).map((m: any) => ({
    provider: String(m?.provider ?? ""), id: String(m?.id ?? ""),
    available: hasAvailability ? availableKeys.has(`${m?.provider ?? ""}/${m?.id ?? ""}`) : true,
    reasoning: !!m?.reasoning,
    vision: Array.isArray(m?.input) ? m.input.map(String).includes("image") : false,
    ctx: Number(m?.contextWindow ?? 0),
  }));
}

/** realpathSync, degrading to the raw path when it doesn't exist (never throws). */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** True when `target` is `root` itself or nested anywhere underneath it. Path-aware
 *  (via path.relative), NOT a naive string-prefix test — "/repo-2" must never look
 *  "contained" inside "/repo" just because the strings share a prefix. */
function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Build ONE ActionCtx per dispatch (A2): both DBs, the resolved project, and the
 *  @spider/models router. A handler routes via
 *  `ctx.models.pick(ctx.models.catalog(() => enumerate(ctx.pi as PiToolAPI)), profile)`. */
export function buildActionCtx(
  pi: PiToolAPI, args: SpiderArgs, sessionId: string, ctxCwd: string | undefined,
  onPartial: ((text: string) => void) | undefined, modelRegistry: unknown, signal: AbortSignal | undefined,
  parentModel: string | undefined, readOnlyRepo: true, sessionContext?: unknown,
): DoctorActionCtx & { parentModel?: string };
export function buildActionCtx(
  pi: PiToolAPI, args: SpiderArgs, sessionId: string, ctxCwd?: string,
  onPartial?: (text: string) => void, modelRegistry?: unknown, signal?: AbortSignal,
  parentModel?: string, readOnlyRepo?: false, sessionContext?: unknown,
): ActionCtx & { parentModel?: string };
export function buildActionCtx(
  pi: PiToolAPI,
  args: SpiderArgs,
  sessionId: string,
  ctxCwd?: string,
  onPartial?: (text: string) => void,
  modelRegistry?: unknown,
  signal?: AbortSignal,
  parentModel?: string,
  readOnlyRepo = false,
  sessionContext?: unknown,
): (ActionCtx | DoctorActionCtx) & { parentModel?: string } {
  const rawCwd = String((args as { cwd?: unknown }).cwd ?? ctxCwd ?? process.cwd());
  // If args.cwd is provided, it's an explicit user-specified path; otherwise honor bindings
  const explicitCwd = !!(args as { cwd?: unknown }).cwd;
  const project = args.action === "ask" || args.action === "status" ? resolveDecisionProject(rawCwd, sessionId)
    : resolveProject(rawCwd, { sessionId, explicitCwd: explicitCwd || process.env.PI_SUBAGENT_CHILD === "1", mode: "read-only" });
  // resolveProject may have selected a different worktree than rawCwd (a session binding
  // pointing at another tree entirely). An explicit args.cwd is always honored verbatim.
  // Otherwise: if rawCwd is still inside the selected WORKTREE (including nested
  // subdirectories — a binding to an ancestor, no binding at all, or a binding to a
  // *sibling* subdirectory of the same tree), keep rawCwd so callers running from a
  // subdirectory stay there. Only when rawCwd falls OUTSIDE the selected worktree (the
  // binding moved execution to a genuinely different tree) do we adopt project.realPath
  // (the bound destination, which may itself be a subdirectory), so DB writes and the
  // returned cwd agree on which worktree is live. Containment is judged against
  // project.projectKey (the worktree ROOT), not project.realPath — realPath can be a
  // bound subdirectory, and anchoring containment on it would wrongly treat a sibling
  // subdirectory of the SAME tree as "outside" and discard the caller's actual target.
  // Containment itself is path-aware (path.relative), never a naive string-prefix test
  // (e.g. "/repo-2" must not look "contained" in "/repo"). One consequence worth
  // naming explicitly: a binding to a SUBDIRECTORY of the SAME tree never forces a
  // chdir into that subdirectory — if rawCwd is anywhere inside project.projectKey,
  // including the tree's own root, rawCwd wins verbatim and the bound subdirectory is
  // only adopted when execution is actually moving to a DIFFERENT tree.
  const cwd = explicitCwd || project.storage === "private" || isPathInside(project.worktreeRoot, safeRealpath(rawCwd))
    ? rawCwd
    : project.realPath;
  const settings = configValues(project);
  const configuredExtensions = settings.config["subagents.extensions"];
  const extensionsFile = settings.globalFile;
  const validExtensions = isAbsolutePathList(configuredExtensions);
  if (args.action === "run" && !validExtensions) throw new Error(`invalid subagents.extensions in ${extensionsFile}: expected a JSON array of absolute file paths`);
  const subagentOnlyExtensions = validExtensions ? configuredExtensions as string[] : [];
  const configuredReviewerTools = settings.config["subagents.profiles.reviewer.excludeTools"];
  const validReviewerTools = isToolSelectorList(configuredReviewerTools);
  if (args.action === "run" && !validReviewerTools) throw new Error(`invalid subagents.profiles.reviewer.excludeTools in ${settings.globalFile}: expected a JSON array of nonempty tool selectors without whitespace or commas`);
  const reviewerExcludeTools = validReviewerTools ? [...configuredReviewerTools] : undefined;
  // Run records are owned by the dispatching session, not by the child's cwd.
  // Keep `project`, `cwd`, repoDb and modelDefaults tied to the target as before.
  const runRecordAction = args.action === "run" || args.action === "kill" || args.action === "message";
  // With no explicit override, this resolution also identifies the session-owned DB.
  const sessionRun = runRecordAction ? openSessionRunDb(ctxCwd ?? process.cwd(), sessionId, !explicitCwd ? project : undefined, "deferred", sessionContext) : undefined;
  let runScratchProject: ProjectInfo | string | undefined;
  if (args.action === "run" && sessionRun) {
    try {
      const state = sessionStateProject(ctxCwd ?? process.cwd(), sessionId, sessionRun.project);
      runScratchProject = typeof state !== "string" && state.storage === "private" ? state
        : explicitCwd && project.storage === "private" ? project : cwd;
    } catch (error) { sessionRun.db.close(); throw error; }
  }
  // Tag failures from actual DB opens, not from resolving the cwd or loading config.
  const decisionDbs: Db[] | undefined = args.action === "ask" || args.action === "status" ? [] : undefined;
  function open<T extends Db | undefined>(fn: () => T): T {
    if (!decisionDbs) return fn();
    try {
      const db = fn();
      if (db) decisionDbs.push(db);
      return db;
    } catch (error) {
      for (const db of decisionDbs) {
        try { db.close(); } catch { /* preserve the open error */ }
      }
      throw new DecisionDatabaseError(DECISION_DB_UNAVAILABLE, { cause: error });
    }
  }
  const decisionOwner = (args.action === "ask" || args.action === "status") && ownsSessionStore(project, ctxCwd ?? rawCwd, sessionId);
  const owner = process.env.PI_SUBAGENT_CHILD === "1" || (explicitCwd && !decisionOwner) ? undefined : sessionId;
  const worktreeDb = sessionRun?.db ?? open(() => readOnlyRepo ? openProjectReadOnly(project)
    : args.action === "search" ? openExistingStore(project, "worktree") ?? openEmptyStore("worktree")
    : liveStore(project, "worktree", owner, sessionContext));
  const repoDb = open(() => readOnlyRepo ? openRepoReadOnly(project) : liveStore(project, "repo", owner, sessionContext));
  // Resolved once per dispatch so packages/subagents/src/actions/run.ts (which cannot
  // import @spider/host to read config itself) can apply the models.defaults[<role>]
  // precedence without ever touching the config file directly.
  const configuredModels = (settings.config["models.defaults"] as Record<string, string> | undefined) ?? {};
  const modelDefaults = args.action === "run" ? models.resolveRoleDefaults(listCatalog(modelRegistry), configuredModels) : configuredModels;
  const routing = args.action === "run" ? {
    configuredModels,
    workerPolicy: settings.globalReadFailed
      ? { kind: "invalid" as const, reason: "Cannot verify worker routing: check the global config file." }
      : parseWorkerPolicy(settings.config["models.workerRouting"], settings.config["models.workerPremiumLimit"]),
  } : undefined;
  const configuredChildMode = settings.config["subagents.childMode"];
  if (args.action === "run" && configuredChildMode !== "rpc" && configuredChildMode !== "print") throw new Error("subagents.childMode must be rpc or print");
  const childMode = configuredChildMode === "print" ? "print" : "rpc";
  const accounting = usageRuntimes.get(pi);
  const searchSettings = args.action === "search" ? { conversations: settings.config["conversations.enabled"] !== false } : undefined;
  return { formatRunCost: makeRunCostFormatter(() => usageServices.get(pi)?.snapshot()), usage: accounting?.factory(sessionId), reportUsage: accounting ? (db, run) => accounting.reportRun(db, run) : undefined, db: worktreeDb, runDbPath: sessionRun?.dbPath, runProject: sessionRun?.project, runScratchProject, repoDb, globalDb: open(() => readOnlyRepo ? openGlobalReadOnly() : openGlobal()), project, sessionId, cwd, injectionCwd: ctxCwd ?? rawCwd, pi, models, onPartial, modelRegistry, modelDefaults, signal, parentModel, childMode, reviewerExcludeTools, subagentOnlyExtensions, ...searchSettings, ...routing };
}

function readSessionSearch(params: SpiderArgs, ctx: unknown, callerOnly: boolean, ledgerSearch?: LedgerSearchPort) {
  const sessionId = sessionIdOf(ctx);
  if (params.on !== undefined) throw new Error("Session search does not support remote execution");
  const args = callerOnly ? { ...params, session: sessionId || undefined, kinds: ["run"] } : params;
  if (args.session === undefined) return runSessionSearch(args, undefined);
  const global = openGlobalReadOnly();
  let worktree: Db | undefined, repo: Db | undefined;
  try {
    const sessionCwd = cwdOf(ctx) ?? process.cwd();
    const cwd = String(params.cwd ?? sessionCwd);
    let project: ProjectInfo | undefined;
    const selectedProject = () => project ??= resolveProject(cwd, { sessionId, explicitCwd: params.cwd !== undefined, mode: "read-only" });
    const openWorktree = () => worktree = openProjectReadOnly(callerOnly
      ? resolveSessionRunProject(sessionCwd, sessionId, "read-only") : selectedProject());
    // Match openSessionHistoryDb: a linked placement takes priority over
    // the catalog's first store. Proof errors must not fall back to it.
    if (callerOnly && global && readLocalStorePlacement(global, sessionId)?.kind === "linked") {
      const linked = openWorktree();
      return linked ? runSessionSearch(args, undefined, linked) : runSessionSearch(args, global);
    }
    const openRepoForSearch = callerOnly || globalConfigValue(cwd, "conversations.enabled").value === false
      ? undefined : () => repo = openRepoReadOnly(selectedProject());
    return runSessionSearch(args, global, openWorktree, openRepoForSearch, ledgerSearch);
  } finally { worktree?.close(); repo?.close(); global?.close(); }
}

async function dispatchWithDoctorSnapshot(
  pi: PiToolAPI, params: SpiderArgs, ctx: unknown, ownedActions: ReadonlyMap<string, ActionHandler>,
  memoryApprovalRequester: MemoryApprovalRequester,
  onPartial?: (text: string) => void, signal?: AbortSignal, onSessionProject?: (project: ProjectInfo) => void, toolCallId?: string,
  decisions?: ReturnType<typeof registerDecisionSessions>,
  queueNotification?: (sessionId: string) => void,
): Promise<unknown> {
  if (params.action === "ask" || params.action === "status") {
    if (process.env.PI_SUBAGENT_CHILD === "1") return { error: "Report the question or status to your parent instead." };
    const sessionId = sessionIdOf(ctx);
    const cwd = nativeDecisionCwd(ctx);
    if (!sessionId || !cwd) return { error: "Decisions and status require a native Pi session." };
    const local = presentDecisionArgs(params);
    const invalid = checkDecisionScope(local);
    if (invalid) return invalid;
    const canPost = decisions?.canPost(ctx, sessionId) === true;
    if (local.action === "ask" && local.op === "post" && !canPost) {
      const capable = hasDecisionUi(ctx) && "sendMessage" in pi && typeof pi.sendMessage === "function" &&
        decisions?.active()?.sessionId === sessionId;
      return { error: capable ? "Decisions are not available yet. Ask in your final reply instead." : DECISION_NO_UI };
    }
    const usesOrigin = local.action === "status" && local.op === "pr" &&
      [local.add, local.remove].some(refs => Array.isArray(refs) && refs.some(isPullRequestNumber));
    const origin = usesOrigin ? await readPullRequestOrigin(cwd) : undefined;
    if (sessionIdOf(ctx) !== sessionId || nativeDecisionCwd(ctx) !== cwd) {
      return { error: "The active session changed. Run the command again in the session that owns the report." };
    }
    let actionCtx: ActionCtx;
    try { actionCtx = buildActionCtx(pi, { ...local, cwd }, sessionId, cwd, undefined, undefined, undefined, undefined, false, ctx); }
    catch (error) {
      if (isDecisionDatabaseError(error)) return { error: DECISION_DB_UNAVAILABLE };
      throw error;
    }
    try {
      const store = openDecisionStore(actionCtx.db, sessionId);
      actionCtx.decisionAccess = {
        store, canPost,
        pullRequests: {
          origin,
          edited(added) {
            const active = decisions?.active();
            if (active?.sessionId !== sessionId) return;
            active.notify({ kind: "pull-requests" });
            if (added) active.refreshPullRequests(false);
          },
          refresh() {
            const active = decisions?.active();
            if (active?.sessionId === sessionId) active.refreshPullRequests();
          },
        },
        onChange(change) {
          const active = decisions?.active();
          if (active?.sessionId === sessionId) active.notify(change);
          if (!queueNotification) return;
          // Notices are best effort after the action commits. Never ask an agent to
          // retry a write that already succeeded because presentation failed.
          try {
            if (change.kind === "withdrawn" || (toolCallId && publishDecisionNotification(change, store, {
              cwd, sessionId, toolCallId, sessionName: (pi as unknown as ExtensionAPI).getSessionName?.(),
            }))) queueNotification(sessionId);
          } catch { /* the decision or report is already saved */ }
        },
      };
      return await dispatch(local, actionCtx, ownedActions);
    } finally {
      for (const db of [actionCtx.db, actionCtx.repoDb, actionCtx.globalDb]) {
        try { db.close(); } catch { /* closing must not mask a committed write */ }
      }
    }
  }
  // Timers belong to the pi session, not a cwd or database binding. Refuse
  // one-shot calls here too, before project resolution can mask the diagnostic.
  if (params.action === "loop" || params.action === "schedule") {
    const scheduler = sessionSchedulers.get(pi);
    if (!scheduler) throw new Error("Session scheduler is not registered in this extension instance.");
    return params.action === "loop"
      ? scheduler.loop(params as LoopArgs, ctx as ExtensionContext)
      : scheduler.schedule(params as ScheduleArgs, ctx as ExtensionContext);
  }
  const sessionId = sessionIdOf(ctx);
  if (params.action === "report" && (!sessionId || !cwdOf(ctx) || params.cwd !== undefined || params.on !== undefined)) {
    return { error: "Publish reports from the current Pi session without cwd or on." };
  }
  const runScope = params.action === "search" ? callerRunScope(params) : undefined;
  if (runScope === "only" || (params.action === "search" && params.session !== undefined && params.around === undefined)) {
    return readSessionSearch(params, ctx, runScope === "only");
  }
  const injectionSnapshot = params.action === "control" && params.command === "doctor"
    ? readInjectionSnapshot(String(params.cwd ?? cwdOf(ctx) ?? process.cwd()), params.cwd === undefined ? sessionId : undefined) : undefined;
  try {
    if (injectionSnapshot) {
      const actionCtx = buildActionCtx(pi, params, sessionId, cwdOf(ctx), onPartial,
        (ctx as { modelRegistry?: unknown })?.modelRegistry, signal, parentModelOf(ctx), true);
      actionCtx.injectionSnapshot = injectionSnapshot;
      // An older schema can still be inspected, but a corrupt file must retain
      // the existing action-context fallback rather than hiding the open error.
      try {
        if (injectionSnapshot.errors.repo && actionCtx.repoDb) actionCtx.repoDb.pragma("user_version");
        return await handleControl(params, actionCtx);
      } finally { for (const db of [actionCtx.db, actionCtx.repoDb, actionCtx.globalDb]) db?.close(); }
    }
    if (params.action === "control" && params.command === "migrate") {
      const cwd = String(params.cwd ?? cwdOf(ctx) ?? process.cwd());
      const project = resolveProject(cwd, { sessionId, explicitCwd: params.cwd !== undefined, mode: "read-only" });
      const apply = Boolean(params.apply);
      return { details: controlMigrate({ apply, cwd, project }) };
    }
    // Run history is optional for a mixed search. Keep the ordinary cwd/repo hits if its read fails.
    let callerRuns: ReturnType<typeof runSessionSearch> | undefined;
    if (runScope === "mixed") {
      try { callerRuns = readSessionSearch(params, ctx, true); }
      catch (error) {
        // JSON parse errors can quote the damaged record itself.
        const reason = error instanceof SyntaxError ? "invalid roaming catalog data"
          : stripVTControlCharacters(safeError(error)).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trim() || "could not read the run store";
        callerRuns = { text: `run history unavailable: ${reason}`, details: [], unavailable: true };
      }
    }
    const actionCtx = {
      ...buildActionCtx(pi, params, sessionId, cwdOf(ctx), onPartial,
        (ctx as { modelRegistry?: unknown })?.modelRegistry, signal, parentModelOf(ctx), false, ctx),
      callerRuns,
      toolCallId,
      memoryApprovalRequester,
      parentSessionFile: params.action === "run"
        ? (ctx as Partial<ExtensionContext> | undefined)?.sessionManager?.getSessionFile?.() : undefined,
      sessionDirectory: params.action === "import"
        ? (ctx as Partial<ExtensionContext> | undefined)?.sessionManager?.getSessionDir?.() : undefined,
      sessionDirectoryCwd: params.action === "import" ? cwdOf(ctx) : undefined,
    };
    if (!params.cwd) onSessionProject?.(actionCtx.project);
    return await dispatch(params, actionCtx, ownedActions);
  } catch (e) {
    if (!injectionSnapshot) throw e;
    const report = await handleControl({ ...params, cwd: params.cwd ?? cwdOf(ctx) ?? process.cwd() }, undefined, injectionSnapshot, sessionId, usageServices.get(pi), pi) as { ok: boolean; lines: string[] };
    report.ok = false;
    report.lines.push(`- action context unavailable: ${safeError(e)}`);
    return report;
  }
}

type LinkIntercomFactory = { hasConfig(root: string): boolean; create: typeof createHostIntercomLink };

export default function spiderExtension(hostPi: PiToolAPI, ports: { intercomBroker?: IntercomBrokerPort; bootId?: () => Promise<string>; copyButtons?: { host: CopyButtonsHost; copy: (text: string) => Promise<void> }; inputBand?: InputBandHost; runView?: RunViewHost; piVersion?: string; linkIntercom?: LinkIntercomFactory; decisions?: DecisionSessionPorts; reports?: Pick<ReportAdapters, "deliver" | "readQueued">; ledger?: ParentLedgerPorts; ledgerCurrent?: SearchHost["current"] } = {}): Promise<void> {
  const launchFile = process.env.SPIDER_DEPLOY_LAUNCH_FILE ?? null;
  delete process.env.SPIDER_DEPLOY_LAUNCH_FILE;
  // Admission must be the first session_start registration, before any producer opens a writer.
  const stopIntent = createStopIntent();
  const admissionPorts = createAdmissionPorts(ports.bootId ? { bootId: ports.bootId } : {}, stopIntent.request);
  let activationContext: ExtensionContext | undefined;
  let moveActivation: Awaited<ReturnType<typeof createMoveActivation>>;
  let conversations: ReturnType<typeof registerConversations> = false;
  const setAdmissionContext = admissionPorts.setContext.bind(admissionPorts), lockAdmission = admissionPorts.lock.bind(admissionPorts), readyAdmission = admissionPorts.ready?.bind(admissionPorts);
  admissionPorts.setContext = ctx => { activationContext = ctx; setAdmissionContext(ctx); };
  const admission = registerAdmission(hostPi as unknown as ExtensionAPI, admissionPorts, stopIntent.request, launchFile);
  const accounting = new UsageAccounting();
  const ledger = process.env.PI_SUBAGENT_CHILD === "1" ? undefined
    : createParentLedger(() => activationContext, admission,
      { ...ports.ledger, usage: id => accounting.factory(id), appendEntry: (type, data) => pi.appendEntry?.(type, data),
        share: ports.ledger?.share ?? (async file => {
          const remote = process.platform !== "darwin" || machineRole() === "box";
          await postStatusFile(file, reportDestination(file.sessionId, remote), ports.reports ?? createReportOutbox(homedir()));
        }) },
      (): void => human.reconcile());
  admissionPorts.lock = async (sessionId, file) => {
    try { return await lockAdmission(sessionId, file); }
    catch (error) { throw new MoveSetupError("ownership", error); }
  };
  admissionPorts.activate = async (sessionId, file) => {
    moveActivation = await createMoveActivation({ root: paths.globalRoot, sessionId, file, context: () => activationContext, gate: admission, requestStop: stopIntent.request,
      ...(ports.bootId ? { bootId: ports.bootId } : {}), usage: usageService, embeddings, organism,
      activity: { busy: () => activity.ordinaryCommandActive!() || activity.overlayActive(), bashRunning: () => { const ctx = activationContext; if (!ctx) throw new Error("context-unavailable"); return autoReload.activity.bashRunning(ctx); }, promptOpen: () => autoReload.activity.promptOpen() },
      others: [...(ledger ? [ledger] : []), { async pause() { if (!herdr?.drainRoamFeeds) throw new Error("producer-evidence-unavailable"); await herdr.drainRoamFeeds(); }, async resume() {} }, ...(conversations ? [conversations] : [])] });
    const mounted = moveActivation;
    return async () => { try { await mounted?.close(); } finally { if (moveActivation === mounted) moveActivation = null; } };
  };
  admissionPorts.ready = async (id, file, epoch, home) => { await readyAdmission?.(id, file, epoch, home); await moveActivation?.ready(file, epoch, home); };
  const ordinaryWorkAllowed = () => hostWorkAllowed(admission);
  const activeTurnAllowed = () => hostTurnAllowed(admission);
  const sessionPresenceAllowed = () => isOrdinaryWorkAllowed(admission.inspect()) && admitDeploy(paths.globalRoot, 'session', activationContext?.sessionManager?.getSessionId());
  const activity = trackReloadActivity(hostPi as unknown as ExtensionAPI);
  const delivery = installCompactionDelivery(activity.pi, () => !!activationContext && ordinaryWorkAllowed(),
    () => decisionDelivery.steered(), () => intercom?.observeDelivery());
  // Pi awaits each hook, even a synchronous one. Retire delivery and fence
  // embedding writes in the same turn, before provider setup can resume.
  activity.pi.on("session_shutdown", async event => {
    try { delivery.retireSession(event); }
    finally {
      try { await embeddings.stop(); }
      finally { intercomSessionNames?.dispose(); }
    }
  });
  admissionPorts.onOrdinary = delivery.ready;
  if (ledger) {
    let ledgerReason: string | undefined;
    const resumeLedger = async () => {
      await ledger.pause();
      try {
        await withMaintenanceLock(paths.globalRoot, async () => {
          if (hostWorkAllowed(admission)) await ledger.resume(ledgerReason);
        });
      } catch { /* An unverifiable fence never authorizes a ledger open. */ }
    };
    hostPi.on("session_start", event => { ledgerReason = (event as { reason?: string })?.reason; return resumeLedger(); });
    hostPi.on("session_shutdown", () => ledger.dispose());
    // A restored store or late admission may first be available on the next turn.
    hostPi.on("before_agent_start", () => { if (hostWorkAllowed(admission) && !ledger.current()) return resumeLedger(); });
  }
  const pi = protectAdmissionApi(delivery.pi, admission) as unknown as PiToolAPI;
  const compactionStatus: CompactionStatusState = {};
  registerCompactionReader(pi as unknown as ExtensionAPI);
  if (ports.inputBand) {
    let bandConfig: Record<string, unknown> | undefined;
    registerInputBand(pi as unknown as ExtensionAPI, { ...ports.inputBand, piVersion: ports.piVersion }, cwd => {
      const { config } = configValues(cwd);
      return bandConfig = { "ui.inputBand": config["ui.inputBand"], "ui.icons": config["ui.icons"] };
    }, compactionStatus);
    if (typeof pi.registerMessageRenderer === "function") registerDecisionAnswerBand(pi as unknown as ExtensionAPI, {
      iconStyle: () => bandConfig?.["ui.icons"] === "nerd" ? "nerd" : "text",
      inputBand: () => bandConfig?.["ui.inputBand"] !== false,
    });
  }
  if (ports.copyButtons) registerCopyButtons(pi as unknown as ExtensionAPI, ports.copyButtons.host,
    cwd => {
      const values = configValues(cwd);
      return { "copyButtons.enabled": values.config["copyButtons.enabled"], "ui.icons": values.config["ui.icons"] };
    }, ports.copyButtons.copy);
  let roamingEnabled = false, legacyIntercomEnabled = true, hasRoamIdentity = false;
  try {
    const config = readLocalIdentity(paths.globalRoot);
    roamingEnabled = config.enabled;
    legacyIntercomEnabled = config.intercom.enabled;
    hasRoamIdentity = true;
  } catch { /* Missing or unreadable configuration leaves roaming disabled. */ }
  let intercom: ReturnType<typeof registerIntercomOnce> | undefined;
  let intercomSessionNames: ReturnType<typeof registerIntercomSessionNames> | undefined;
  const sessionTargetName = (target: string) => intercomSessionNames?.lookup(target);
  // Cards outlive their session. Pi retires the context after session_shutdown, then can
  // still redraw the old transcript while /resume loads the next session or a signal quit
  // stops. So the accent lookup keeps plain values, never the context. Each extension
  // instance serves one session, so the values stay valid for its old cards.
  let ownSession: { id: string; accent?: string } | undefined;
  try {
    intercomSessionNames = registerIntercomSessionNames(activity.pi.events);
    hostPi.on("session_start", (_event, ctx) => {
      const context = ctx as ExtensionContext;
      ownSession = { id: sessionIdOf(context), accent: sessionAccent(context.sessionManager)?.hex };
    });
    const linkFactory = ports.linkIntercom ?? { hasConfig: hasV0IntercomConfig, create: createHostIntercomLink };
    const v0Configured = hasRoamIdentity && !legacyIntercomEnabled && linkFactory.hasConfig(paths.globalRoot);
    const link = v0Configured && roamingEnabled ? {
      forSession: (source: Parameters<typeof createHostIntercomLink>[1]) => linkFactory.create(paths.globalRoot, source),
      machineLabels: () => readHostIntercomLabels(paths.globalRoot),
      registerLink: ordinaryWorkAllowed,
      homeEpoch(sessionId: string): number | undefined {
        if (process.env.PI_SUBAGENT_CHILD === "1") return undefined;
        const current = admission.inspect(), home = current.home;
        return current.kind === "ordinary" && home?.sessionId === sessionId && "state" in home && home.state === "running" &&
          Number.isSafeInteger(home.epoch) && home.epoch > 0 ? home.epoch : undefined;
      },
    } : undefined;
    if (!v0Configured) registerRoamIntercom(pi as unknown as ExtensionAPI, createHostIntercomPorts(admission));
    const broker: IntercomBrokerPort = async connect => {
      const root = paths.globalRoot;
      const allowed = () => paths.globalRoot === root && !admission.sessionEnded?.() && hostWorkAllowed(admission, root);
      if (!allowed()) throw Error('maintenance-paused');
      // Broker readiness uses its own spawn lock and does not register a Pi.
      // Only registration must hold the maintenance lock through the broker ack.
      await (ports.intercomBroker ?? (start => start()))(() => connect(register => withMaintenanceLock(root, async () => {
        if (!allowed()) throw Error('maintenance-paused');
        await register();
      })));
    };
    const mailbox = protectAdmissionApi(delivery.pi, admission, 'intercom');
    intercom = registerIntercomOnce(withIntercomCards(mailbox, () => iconStyle(), localMachineLabel(), sessionTargetName, ({ id, name, remote }) => {
      if (remote === true) return undefined;
      const own = ownSession;
      // List rows marked [self] supply a disambiguated prefix rather than a full ID.
      if (own && id && (id === own.id || (remote === false && id.length >= 8 && own.id.startsWith(id)))) return own.accent;
      return intercomSessionNames?.accent(id ?? name ?? "");
    }), broker, link,
      (ctx, text) => backgroundWarning(ctx, text, "intercom"), {
        compacting: delivery.blocked, expireDeferred: delivery.expireIntercom,
        inboundAllowed: () => hostWorkAllowed(admission),
        inboundReplyAllowed: () => hostTurnAllowed(admission),
        accent: ctx => sessionAccent(ctx.sessionManager)?.hex,
        onPeerSession: session => intercomSessionNames?.observe(session),
      }, sessionHistory);
  } catch {
    intercomSessionNames?.dispose();
    intercomSessionNames = undefined;
    hostPi.on("session_start", (_event, ctx) => {
      const message = "Intercom is unavailable in this session. Spider's other features still work.";
      const context = ctx as ExtensionContext;
      if (context.hasUI) context.ui.notify(message, "error");
      else process.stderr.write(message + "\n");
    });
  }
  if (pi.registerCommand) registerAccentPicker(pi as unknown as ExtensionAPI, (ctx, hex) => {
    if (ownSession) ownSession = { ...ownSession, accent: hex };
    intercom?.setAccent(hex);
    return herdr?.publishSessionAccent?.(ctx.sessionManager.getSessionId(), hex);
  });
  let scheduler: SessionScheduler | undefined;
  const autoReload = registerAutoReload(pi as unknown as ExtensionAPI, loadedBundle, cwd => controlConfig("get", cwd, "reload.auto") !== false, ordinaryWorkAllowed, reloadWouldInterrupt,
    () => delivery.blocked() || activity.busy() || !!intercom?.hasPendingInboundAsks() || !!scheduler?.blocksReload() || organism.blocksReload(), activity, preflightNativeReload);
  const setForHost = <T>(map: WeakMap<object, T>, value: T) => { map.set(hostPi, value); map.set(pi, value); };
  const clearForHost = <T>(map: WeakMap<object, T>, value: T) => { for (const key of [hostPi, pi]) if (map.get(key) === value) map.delete(key); };
  const staleShim = ports.piVersion === undefined ? { notice: STALE_SHIM_NOTICE } : undefined;
  if (staleShim) {
    setForHost(staleShims, staleShim);
    let reported = false;
    pi.on("session_start", (_event, ctx) => {
      if (reported) return;
      reported = true;
      const context = ctx as ExtensionContext;
      if (context?.hasUI) backgroundWarning(context, staleShim.notice, "spider");
      else process.stderr.write(`${staleShim.notice}\n`);
    });
  }
  const loopCommand = registerLoopSchedule(pi as unknown as ExtensionAPI, createTimeMath(), ordinaryWorkAllowed, delivery.blocked);
  scheduler = loopCommand.scheduler;
  setForHost(sessionSchedulers, loopCommand.scheduler);
  let herdr: HerdrMount | undefined;
  setForHost(usageRuntimes, accounting);
  const ownedActions = new Map<string, ActionHandler>();
  const commands = new Map<string, (args: SpiderArgs, ctx: ExecCtx) => unknown>();
  const executionFor = (args: SpiderArgs) => {
    if (!activeTurnAllowed()) throw new Error("Session ownership is not available; run /spider roam doctor.");
    if (args.on !== undefined && !herdr?.enabled()) throw Object.assign(new Error(herdr?.execution().remoteUnavailableReason ?? HERDR_NOTICES.remoteDisabled.text), { code: 'herdr-unavailable' });
    return herdr?.execution();
  };
  const registerAction = (name: string, handler: ActionHandler) => {
    // Context packages reuse module-level functions. Wrap even those handlers so
    // registry identity always identifies one activation, not a shared function.
    const invoke: ActionHandler = (args, ctx) => handler(args, { ...ctx, ...executionFor(args) });
    const ownedHandler = name === 'kill' ? routeKillAction(() => herdr, invoke) : invoke;
    ownedActions.set(name, ownedHandler);
    registerGlobalAction(name, ownedHandler, true);
  };
  const agentsUI = registerAgentsUI(pi as any);
  // Empty successful reads are valid. Repair errors without moving system updates.
  pi.on("context_with_system", (event: unknown) => {
    // Repair is read-only and must preserve the same prefix when admission changes.
    try { return repairBlankToolResults((event as ContextWithSystemEvent)?.messages ?? []); }
    catch { return undefined; }
  });
  const organism = new HostOrganismRuntime(getEmbedder, report => {
    const meaningful = report.status === "failed" || report.status === "partial" ||
      report.memoryStaged + report.skillsStaged + (report.skillsQueued ?? 0) > 0;
    if (meaningful && ordinaryWorkAllowed()) pi.appendEntry?.("spider.organism", report);
  }, () => piLoadedSkills(pi), sessionId => accounting.factory(sessionId), ordinaryWorkAllowed,
    completedWorkReader(() => ledger?.current(), () => ledger?.project));
  setForHost(organismRuntimes, organism);
  let currentContext: unknown;
  const displayModel = (ref: string) => modelName((currentContext as ExtensionContext | undefined)?.modelRegistry, ref);
  const iconStyle = (cwd?: string) => {
    try { return controlConfig("get", cwd ?? cwdOf(currentContext) ?? process.cwd(), "ui.icons") === "nerd" ? "nerd" as const : "text" as const; }
    catch { return "text" as const; } // A config read failure must not break TUI rendering.
  };
  let currentSessionId = "";
  const embeddings = new HostEmbeddingRuntime(() => currentContext, resolveEmbedder, { admitted: ordinaryWorkAllowed, enabled: project => embeddingDrainEnabled(project.stateRoot) });
  const dockItems = registerDockItems(pi as unknown as ExtensionAPI);
  const routingDbs = new Map<string, Db>();
  const routingProject = () => resolveSessionRunProject(cwdOf(currentContext) ?? process.cwd(), sessionIdOf(currentContext));
  const routingDb = () => {
    const project = routingProject();
    let db = routingDbs.get(project.dbPath);
    if (!db && existsSync(project.dbPath)) {
      const sessionId = sessionIdOf(currentContext);
      db = liveStore(project, "worktree", process.env.PI_SUBAGENT_CHILD === "1" ? undefined : sessionId, currentContext);
      routingDbs.set(project.dbPath, db);
    }
    return db;
  };
  // control is owned by the host from Phase 0; ctx is threaded for memory routing.
  registerAction("control", async (args, ctx) => {
    const result = await handleControl(args, ctx);
    if (args.command === "bind" || args.command === "unbind") await ledger?.refresh();
    return result;
  });

  // in-process exec/exec_file/batch handlers (Phase 2 Task 4).
  // Strangler: spider owns exec/exec_file/batch/index/fetch/search/import in-process; legacy context-mode ctx_* MCP tools are deprecated (spider does not register them).
  registerContextActions((name, handler) => {
    if (name === "exec" || name === "exec_file" || name === "batch") commands.set(name, handler);
    registerAction(name, name !== "import" ? handler : async (args, ctx) => {
      const result = await handler(args, ctx);
      await ledger?.recover();
      return result;
    });
  });
  // End owner streams before child cancellation can look like ordinary run completion.
  // Quit keeps its final feed publication after cancellation; reload keeps its handoff.
  (pi as unknown as ExtensionAPI).on('session_shutdown', async event => {
    if (event?.reason === 'quit') await herdr?.prepareSessionQuit?.();
    else if (event?.reason === 'new' || event?.reason === 'resume' || event?.reason === 'fork') await herdr?.prepareSessionReplacement?.();
  });
  // subagents runtime: run/message (child-guard + shutdown teardown handled inside).
  if (ledger) registerSubagentActions({ registerAction }, pi, ledger.runs);
  else registerSubagentActions({ registerAction }, pi);

  // A child completion will request a parent turn. Keep that parent's cache warm
  // using the live session-owned handles, never a runs-table scan. Past the idle
  // limit a cache rewrite costs less than more warming, so pi decides again.
  if (process.env.PI_SUBAGENT_CHILD !== "1") {
    const idleSince = new Map<string, number>();
    const sessionOf = (ctx: unknown) => { try { return sessionIdOf(ctx as never); } catch { return undefined; } };
    pi.on("agent_start", (_event, ctx) => { const sessionId = sessionOf(ctx); if (sessionId) idleSince.delete(sessionId); });
    pi.on("agent_end", (_event, ctx) => { const sessionId = sessionOf(ctx); if (sessionId) idleSince.set(sessionId, Date.now()); });
    pi.on("cache_warming_decision", (_event, ctx): CacheWarmingDecisionEventResult | undefined => {
      try {
        if (!ordinaryWorkAllowed() || process.env.PI_SUBAGENT_CHILD === "1") return undefined;
        const sessionId = sessionIdOf(ctx);
        if (!sessionId || activeChildCount(sessionId) === 0) return undefined;
        const cwd = cwdOf(ctx) ?? process.cwd();
        if (controlConfig("get", cwd, "subagents.keepCacheWarm") !== true) return undefined;
        const now = Date.now();
        if (!idleSince.has(sessionId)) idleSince.set(sessionId, now);
        const configured = controlConfig("get", cwd, "subagents.keepCacheWarmMaxIdleMinutes");
        const limitMinutes = typeof configured === "number" && Number.isFinite(configured) && configured > 0 ? configured : 60;
        if (now - idleSince.get(sessionId)! >= limitMinutes * 60_000) return undefined;
        return { action: "warm" };
      } catch { return undefined; }
    });
  }

  // memory verbs (ctx-native): use the per-call ActionCtx DBs buildActionCtx resolved.
  registerAction("remember", async (args, ctx) => {
    if (removedMemoryScope(args)) return { error: REMOVED_MEMORY_SCOPE };
    const scope = scopeOf(args);
    // Justification is deterministic, even when the model is disabled or unavailable.
    if (typeof args.justification !== "string" || !args.justification.trim()) {
      return { error: "justification required: say why the fact is durable after this task, how it helps other agents, and why the chosen scope is right (global in every repo, otherwise repo)" };
    }
    const { enabled, modelRef, thinking, timeoutMs } = memoryReviewerSettings(ctx.project);
    const thinkingDiagnostics: import("@spider/db-core").ThinkingResolution[] = [];
    // Keep the configured label in memory diagnostics even when the model uses its default.
    const recordThinking = reviewerThinkingDiagnostic(ctx.project.realPath, "memory", String(controlConfig("get", ctx.project, "memory.reviewer.model")));
    const r = await reviewedWrite({ repo: ctx.repoDb, global: ctx.globalDb }, scope, {
      category: args.category as any,
      content: args.content as string,
      link: (args.link as string | null) ?? null,
      source: args.auto ? "auto" : "user",
    }, args.justification, {
      supersedes: args.supersedes as string[] | undefined,
      reviewer: enabled ? modelReviewer(modelRef, ctx.modelRegistry, thinking, info => { thinkingDiagnostics.push(info); recordThinking(info); }, ctx.usage) : undefined,
      skipReason: "reviewer disabled",
      timeoutMs: timeoutMs as number,
      signal: ctx.signal,
      repoAvailable: Boolean(ctx.project.repoKey),
      onReviewError: (error, raw) => persistReviewError(ctx.project.realPath, "memory", error, raw),
    });
    // Carry the saved content/category/scope on BOTH the rendered panel and the serialized
    // details payload, so a programmatic caller gets back what was actually remembered.
    const details = { ...r, content: args.content as string, category: args.category as any, justification: args.justification, thinkingDiagnostics };
    const notes = thinkingDiagnostics.filter(info => info.effective === "off" || info.requested !== info.effective).map(info => info.notice).filter(Boolean).join("\n");
    return { text: [r.message, notes].filter(Boolean).join("\n"), display: [renderRememberResult(details), notes].filter(Boolean).join("\n"), details };
  });

  registerAction("recall", async (args, ctx) => {
    if (removedMemoryScope(args)) return { error: REMOVED_MEMORY_SCOPE };
    const scope = scopeOf(args);
    const embedder = scope === "repo" && typeof args.query === "string" && args.query ? getReadyEmbedder() : null;
    const recs = await recall(dbFor(scope, ctx), scope, args.query as string, embedder, {
      category: args.category as any,
      limit: args.limit as number | undefined,
    });
    return { display: renderRecallResult(recs), details: recs };
  });

  const decisionApi = pi as unknown as ExtensionAPI;
  const queueDecisionNotice = (sessionId: string) => {
    try { herdr?.queueNotification(sessionId as Parameters<HerdrMount["queueNotification"]>[0]); }
    catch { /* the committed rows still drive the next feed */ }
  };
  let disposeAgentsUI: (() => void) | undefined;
  const decisions = registerDecisionSessions(decisionApi, ordinaryWorkAllowed, {
    ...ports.decisions,
    canPost: () => ports.decisions?.canPost?.() ?? (decisionScreens.ready() && disposeAgentsUI !== undefined),
  }, () => {
    decisionDelivery.wake();
    const sessionId = decisions.active()?.sessionId;
    if (sessionId) queueDecisionNotice(sessionId);
  });
  let decisionKey: unknown, statusKey: unknown;
  try {
    const cwd = process.cwd();
    decisionKey = controlConfig("get", cwd, "decisions.openKey");
    statusKey = controlConfig("get", cwd, "decisions.statusKey");
  } catch { /* The commands and default shortcuts remain available. */ }
  const initialIconStyle = iconStyle();
  const currentLedger = (ctx: ExtensionContext) => ledger?.matches(ctx) ? ledger.current() : undefined;
  const human = registerHumanLedger({
    // Only expose the command to Pi, not the trusted work-navigation port.
    registerCommand: (_, { description, handler }) => pi.registerCommand?.("ledger", { description, handler }),
  }, currentLedger, decisions.active, initialIconStyle, () => ledger?.reportTable ?? false);
  pi.on("session_shutdown", human.dispose);
  const decisionScreens = registerDecisionScreens(decisionApi, decisions.active, {
    shortcut: decisionKey, statusShortcut: statusKey, iconStyle, status: human.status,
  });
  const decisionDelivery = installDecisionDelivery(decisionApi, decisions.active, delivery.blocked);
  // Register after delivery reconciles saved answers. The invisible placeholder
  // uses Pi's raw UI, so it does not count as a visible overlay for Move or reload.
  const disposeDecisionBlocked = installDecisionBlocked(decisionApi, {
    active: decisions.active, piVersion: ports.piVersion,
    passiveUi: sessionId => activationContext && sessionIdOf(activationContext) === sessionId && hasDecisionUi(activationContext)
      ? activationContext.ui : undefined,
  });
  // Decision sessions never open in a subagent child, so the reminder has nothing to do there.
  const disposeLedgerReminder = process.env.PI_SUBAGENT_CHILD === "1"
    ? () => {}
    : installLedgerReminder(decisionApi, { active: decisions.active });
  const decisionHandler: ActionHandler = (args, ctx) => {
    if (args.action === "status" && args.op !== "pr") return { error: "Reports require the active Ledger session." };
    return ctx.decisionAccess ? executeDecisionAction(args, ctx.decisionAccess)
      : { error: "Decisions and status require a native Pi session." };
  };
  registerAction("ask", decisionHandler);
  registerAction("status", decisionHandler);
  function machineRole() {
    const handle = openGlobalReadOnly();
    try { return readRoamMachineRole(handle, paths.globalRoot); }
    finally { handle?.close(); }
  }
  function reportDestination(sessionId: string, remote: boolean) {
    const agent = (pi as unknown as ExtensionAPI).getSessionName?.() || sessionTargetName(sessionId);
    return { root: paths.globalRoot, sessionId, agent, remote, owner: remote ? herdr?.owner() : null,
      space: async () => herdr?.ownerSpace?.(sessionId) ?? null };
  }
  registerAction("report", async (args, ctx) => {
    const remote = process.platform !== "darwin" || readRoamMachineRole(ctx.globalDb, paths.globalRoot) === "box";
    return executeReportPost(args, {
      ...reportDestination(ctx.sessionId, remote), toolCallId: ctx.toolCallId, cwd: ctx.injectionCwd ?? ctx.cwd,
    }, ports.reports ?? createReportOutbox(homedir()));
  });

  // Explicit staging is foreground review, including in children. It never
  // constructs a background organism, learner or drain.
  registerAction("skill", (args, ctx) => {
    if (process.env.PI_SUBAGENT_CHILD === "1" && ["distill", "approve", "reject"].includes(String(args.op))) {
      return { error: "organism is disabled in subagent sessions" };
    }
    return skillAction({ db: ctx.repoDb, project: ctx.project,
      skillReview: skillReviewOptions(ctx.project, ctx.modelRegistry, ctx.signal, piLoadedSkills(ctx.pi), ctx.usage) }, args as SkillActionArgs);
  });
  registerSlashCommands(pi as any, {
    run: (a, ctx) =>
      dispatchWithDoctorSnapshot(pi, a as SpiderArgs, ctx, ownedActions, "user") as Promise<{
        content: string;
        details?: unknown;
      }>,
    alreadyRegistered: new Set(["ledger", "agents", "decisions", "status"]),
    iconStyle: initialIconStyle,
    ordinaryWorkAllowed,
    waitForAdmission: () => admission.whenSettled(),
    async roamDoctor(args) {
      const bundle = fileURLToPath(loadedBundle.url);
      const directory = loadedBundle.url.includes("/packages/host/src/")
        ? path.resolve(path.dirname(bundle), "../../../dist") : path.dirname(bundle);
      const cli = path.join(directory, "roam", "cli.mjs");
      return new Promise(resolve => execFile(process.execPath, [cli, ...args], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
        (error, stdout, stderr) => resolve({
          text: stdout + stderr || "Roaming doctor is unavailable. No data was changed.\n",
          code: error ? typeof error.code === "number" ? error.code : 1 : 0,
        })));
    },
  });

  // User-only /exec-enforce command (bypasses model-facing guard)
  const enforcementProblems = (diagnostics: string[]) => diagnostics.map(error =>
    error.replace(/^cannot parse config file /, "config file does not parse: ")
      .replace(/^invalid models\.defaults in /, "invalid value for models.defaults in ")
  ).join("; ");
  pi.registerCommand?.("exec-enforce", {
    description: "Control bash enforcement (user only)",
    handler: async (args: string, ctx: unknown) => {
      const cwd = cwdOf(ctx) ?? process.cwd();
      const arg = typeof args === "string" ? args.trim().toLowerCase() : "";
      
      // No argument: report current state
      if (!arg) {
        const { current, errors, diagnostics } = execEnforcement(cwd);
        const state = errors.length === 0 && current === false ? "OFF" : "ON";
        const text = `exec.enforce is ${state} (default: ON${diagnostics.length ? `; config problems: ${enforcementProblems(diagnostics)}` : ""})`;
        
        if (typeof (pi as any).sendMessage === "function") {
          (pi as any).sendMessage({
            customType: "spider.command",
            content: text,
            display: true,
            details: { args: { command: "exec-enforce" }, result: { text, current } },
          });
        } else {
          const notify = (ctx as { ui?: { notify?: (t: string, k?: string) => void } })?.ui?.notify;
          if (typeof notify === "function") notify(text, "info");
        }
        return;
      }
      
      // Parse on/off/true/false/1/0
      let value: boolean;
      if (["on", "true", "1"].includes(arg)) {
        value = true;
      } else if (["off", "false", "0"].includes(arg)) {
        value = false;
      } else {
        const text = `Invalid argument: "${arg}". Use: on|off|true|false`;
        if (typeof (pi as any).sendMessage === "function") {
          (pi as any).sendMessage({
            customType: "spider.command",
            content: text,
            display: true,
            details: { args: { command: "exec-enforce", arg }, result: { error: text } },
          });
        } else {
          const notify = (ctx as { ui?: { notify?: (t: string, k?: string) => void } })?.ui?.notify;
          if (typeof notify === "function") notify(text, "error");
        }
        return;
      }
      
      // Set via controlConfig directly (bypasses the model-facing guard)
      controlConfig("set", cwd, "exec.enforce", value);
      const { errors, diagnostics } = execEnforcement(cwd);
      const text = errors.length
        ? `exec.enforce remains ON (config problems: ${enforcementProblems(diagnostics)})`
        : `exec.enforce set to ${value ? "ON" : "OFF"}${diagnostics.length ? ` (config problems: ${enforcementProblems(diagnostics)})` : ""}`;
      
      if (typeof (pi as any).sendMessage === "function") {
        (pi as any).sendMessage({
          customType: "spider.command",
          content: text,
          display: true,
          details: { args: { command: "exec-enforce", arg, value }, result: { text, value } },
        });
      } else {
        const notify = (ctx as { ui?: { notify?: (t: string, k?: string) => void } })?.ui?.notify;
        if (typeof notify === "function") notify(text, "info");
      }
    },
  });

  // User-only /bind command
  pi.registerCommand?.("bind", {
    description: "Bind session to a worktree path",
    handler: async (args: string, ctx: unknown) => {
      const cwd = cwdOf(ctx) ?? process.cwd();
      const sessionId = sessionIdOf(ctx);
      const path = typeof args === "string" ? args.trim() : cwd;
      
      const { controlBind } = await import("./control-bind");
      const result = controlBind(openGlobal(), sessionId, path || cwd);
      if (result.ok) await ledger?.refresh();
      
      const text = result.message ?? (result.ok ? "Session bound" : "Failed to bind");
      
      if (typeof (pi as any).sendMessage === "function") {
        (pi as any).sendMessage({
          customType: "spider.command",
          content: text,
          display: true,
          details: { args: { command: "bind", path }, result },
        });
      } else {
        const notify = (ctx as { ui?: { notify?: (t: string, k?: string) => void } })?.ui?.notify;
        if (typeof notify === "function") notify(text, result.ok ? "info" : "error");
      }
    },
  });

  // Embedding maintenance starts lazily on parent session_start, not registration.
  // It is independent of optional organism learning and never runs in children.

  const requestSelfMove = registerSelfMove(pi as unknown as ExtensionAPI, () => admission.inspect(), invokeCli);
  const spiderTool: Parameters<PiToolAPI["registerTool"]>[0] = {
    ...SPIDER_TOOL_INPUT,
    label: "spider",
    description:
      "spider: unified memory, context/search, Ledger, and subagents on one shared DB. Set `action` to the verb. Key params by action: context→no arguments, read live tokens, contextWindow, percent used (null if unknown), thresholds and stage. On a warning, checkpoint progress, open tasks and next step. Pi resumes the tool run after compaction without a timer; search/recall→query; exec→{on,copy:{direction,local,remote}} for file transfer; remember→content+category+required justification, optional supersedes:[uuid or unique prefix] for atomic same-scope replacement with cap credit (foreground only; reviewer still checks durability, usefulness and scope and may skip storage, change scope or archive replaced entries); run→ SINGLE {agent,task} · PARALLEL {tasks:[{agent,task}]} · CHAIN {chain:[{agent,task}]}; for eligible workers with automatic routing enabled omit profile, model and thinking, even for harder work. Explicit profiles or model and thinking overrides bypass routing; use complex for deliberate manual selection or legacy operation and honor explicit overrides. For a standalone plan use planner with fresh context and writing-plans; never copy remembered model pins. Subagents ALWAYS run in the background and report back when done; a supervised child can wait for its parent instead of completing. Reply to its run ID with message→{to,message} (owned RPC run: delivered only after observed conversation entry, otherwise accepted but not confirmed, no reply yet with delivery unknown, or refused; slash-prefixed steers are refused); ask list reads decisions. Where the Decisions screen is available, use ask post. Post a decision instead of asking the same question in chat. Write why and each effect so the user can decide without scrolling. Keep working if you can; otherwise set waiting and end your turn with one line saying what you are waiting on. report post {title,path} publishes locally or queues a remote snapshot without opening it. Queued is not published until acknowledged. HTML needs a confirmed preview. status view/history read published reports, at most five rows by default; history is newest first. Repeat the operation and selector with each cursor and never auto-page. A history row ID is a report ID; a view row ID is a section ID. Keep details.rows[].text fragments intact and join them by section before parsing JSON. Reports show UTC publication dates and newer facts. status preferences reads settings for this session. Supply instructions for future automatic drafts or table for full views, or both. Empty instructions and table:false reset them without requesting a report. status refresh requests an update; each intent uses a fresh host call ID, and retries reuse it. status set requests publication of a complete structured draft with ownerRevision and parts, plus optional corrects. It must include one overview and every required work ID with its revision and explicit evidence IDs, or an unchanged paused part; each part fits 8192 encoded bytes. details.requested is a request receipt, not proof of publication. Check status view for the result. Add pull requests when you open them with status op:\"pr\" add:[…]; remove them with remove:[…]. Spider drops merged or closed requests. Request a status update when work starts, reaches a milestone, or when asked for progress. Answer progress questions from the published report. Use plain words without hashes or jargon. A decision post notifies the user; a status notice follows a successful publication, not a request; kill→{id} for an owned remote job or subagent; loop→{name?,interval?|cron?,tz?,prompt} (no definition lists all triggers), schedule→{name?,delaySeconds|at,prompt,reason?,noop?}; independent names replace only themselves (defaults loop and wakeup); stop:true affects only the named kind; exact named self-paced re-arms retain origin; loop/schedule wait on external work (CI, deploys, timers), not for polling subagents or remote spider jobs whose completion notices arrive automatically; top-level persistent sessions only; triggers survive /reload and same-session resume, new and fork start empty; cron uses a captured IANA zone and has no immediate first prompt; nothing fires while closed or asleep; ledger→add with goal, doneWhen and next. Other work changes need id and expectedRevision. Record a checkpoint with record. Deliver only after checking outcome and verification. Use list for active work, id for view/history/steps/evidence/field. Bind a run with ledger:{id,stepId,expectedRevision} on a single run or on each assigned item in tasks, chain or pipeline; control→command('doctor'|'config'|'models'|'memory'|'bind'|'unbind'). Every `run` needs a concrete `task` string; never call run without one."
      + " To move only the calling session after its turn, use control with command='move-self' and to=<machine>. Works on the Mac, not on a box or while subagents or background jobs run. A first self-move requires interactive Pi as the program Herdr started in the pane, not Pi started from a shell in that pane. Otherwise, close Pi and run spider roam relocate <session> <machine> from the Mac.",
    renderCall: (args: any, theme: any, context: any) => flushLeft(renderSpiderCall(args, theme, { ...context, iconStyle: iconStyle() })),
    renderResult: (result: any, options: any, theme: any, context: any) => flushLeft(renderSpiderResult(result, options, theme,
      { ...context, iconStyle: iconStyle(), modelName: displayModel, sessionTargetName, formatRunCost: makeRunCostFormatter(() => usageServices.get(pi)?.snapshot()) }), context?.args?.action === "run"),
    async execute(toolCallId, args, signal, onUpdate, ctx) {
      if (args?.action === "context") return toToolResult(readContext(ctx as ExtensionContext));
      if (args?.action === "notify") return toToolResult({ error: RETIRED_NOTIFY });
      if (args?.action === "control" && args.command === "move-self")
        return toToolResult(await requestSelfMove(args, ctx as ExtensionContext, signal instanceof AbortSignal ? signal : undefined));
      if (!ordinaryWorkAllowed()) throw new Error("Session ownership is not available; run /spider roam doctor.");
      // Callers can bypass Pi validation. Reject retired actions before resolving paths.
      const rawAction = args?.action;
      const action = String(rawAction ?? "");
      if (action === "todo") {
        const error = "unknown action: todo";
        return toToolResult({ isError: true, details: { error }, text: `Error: ${error}. Use spider ledger instead.` });
      }
      // Only a literal import reaches the importer, which formats arrays like strings in errors.
      if (rawAction === "import") {
        const mode = args.sourceMode;
        if (mode === "todos-db" || (Array.isArray(mode) && String(mode) === "todos-db")) {
          throw new Error("source mode 'todos-db' not yet implemented");
        }
      }
      if (!(signal instanceof AbortSignal && signal.aborted) && (action === "search" || action === "ledger" || (action === "status" && args.op !== "pr"))) {
        await ledger?.prepare(ctx, args, toolCallId);
      }
      if (action === "search") {
        const page = await executeLedgerSearch(args, {
          empty: ledger?.empty(ctx),
          current: ports.ledgerCurrent ?? (() => ledger?.matches(ctx) ? ledger.current() : undefined),
          get sessionId() { return sessionIdOf(ctx); },
          session: (params, callerOnly, port) => readSessionSearch(params, ctx, callerOnly, port),
          repository() { return buildActionCtx(pi, args, this.sessionId, cwdOf(ctx)); },
        });
        if (page) return page;
      }
      const nativeDecisionAction = action === "ask" || action === "status";
      if (ctx && !nativeDecisionAction && action !== "ledger") { currentContext = ctx; accounting.activate(ctx); }
      // Stream partial output the way pi's built-in bash tool does. The FIRST call is an
      // empty update fired before any output exists: it materialises the result section
      // immediately, so a long command shows a live (and ctrl+o-expandable) result instead
      // of nothing until exit. Subsequent calls carry cumulative, capped snapshots.
      const emit = typeof onUpdate === "function" ? (onUpdate as (u: unknown) => void) : undefined;
      const command = commands.get(rawAction);
      if (emit && command) emit({ content: [], details: undefined });
      const onPartial = emit && command
        ? (text: string) => {
            try {
              const config = readRoutingConfig(String(args.cwd ?? cwdOf(ctx) ?? process.cwd()));
              const safe = processToolContent(text, { ...config, injectionScan: false });
              emit({ content: [{ type: "text", text: safe.content }], details: undefined, isPartial: true });
            } catch { /* UI only */ }
          }
        : undefined;

      // pi's real ToolDefinition.execute supplies a genuine `AbortSignal | undefined`
      // (types.d.ts:361) and fires it on Escape mid-run. Guard with `instanceof` so a
      // caller/test that passes a bare object (or omits it) degrades to "no signal"
      // instead of crashing on .aborted/.addEventListener — same defensive shape as the
      // `typeof onUpdate === "function"` guard just above.
      const abortSignal = signal instanceof AbortSignal ? signal : undefined;

      // Report requests own their transaction and notification. Only PRs
      // still use the decision store, its scope checks and origin lookup.
      if (action === "status" && args.op !== "pr") {
        const report = abortSignal?.aborted ? undefined : ledger?.status(ctx, args, toolCallId);
        const text = ledger ? "Status access unavailable for this session." : "Report the question or status to your parent instead.";
        return toToolResult(report ?? { text, details: { rows: [] }, isError: true });
      }

      // Ledger already budgets the complete Pi reply. Do not resolve an action
      // cwd, normalize the reply again, or append fallback usage to this page.
      if (action === "ledger") {
        if (!ledger?.matches(ctx)) return executeLedger({ authorize: () => undefined, emptySessionId: ledger?.empty(ctx) ? sessionIdOf(ctx) : undefined }, args, toolCallId, abortSignal);
        const caller = ctx as ExtensionContext;
        accounting.activate(caller);
        return executeLedger({ authorize: ledger.current, project: ledger.project,
          registry: caller.modelRegistry, usage: accounting.factory(sessionIdOf(caller)) }, args, toolCallId, abortSignal);
      }

      // Normalize the handler result into pi's AgentToolResult shape (content = model-facing
      // text blocks, details = structured payload). TUI Component rendering is separate
      // (renderResult, wired in the UI phase).
      let r: unknown;
      // Reuse only this call's non-explicit resolution, never a prior binding or cwd.
      let sessionProject: ProjectInfo | undefined;
      try {
        if (command && args.cwd) {
          // A command target selects the working and scratch directories, not a
          // new session. Leave post-command accounting with the caller below.
          const cwd = String(args.cwd);
          const project = resolveProject(cwd, { explicitCwd: true, mode: "read-only" });
          if (project.catalogUnavailable) throw new Error("Cannot verify the command target while the project catalog is unavailable.");
          r = await command(args, { cwd, project, sessionId: sessionIdOf(ctx), onPartial, signal: abortSignal, ...executionFor(args) });
        } else {
          r = await dispatchWithDoctorSnapshot(pi, args as SpiderArgs, ctx, ownedActions, "agent", onPartial, abortSignal, project => { sessionProject = project; }, toolCallId, decisions, queueDecisionNotice);
        }
      } catch (error) {
        if (args.on !== undefined && (error instanceof HerdrError || error instanceof RemoteRuntimeError)) {
          const detail = error instanceof HerdrError ? error : new HerdrError(error.code, error.message);
          const safe = scrubSecrets(stripVTControlCharacters(error.message).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ')).text;
          throw Object.assign(new Error(`${herdrErrorNotice(detail)} Details: ${safe}`), { code: error.code });
        }
        rethrowWithMessage(error, `spider ${action || "call"}`);
      }
      const result = toToolResult(r);
      if (nativeDecisionAction) {
        // Unlike older actions, an empty status read explicitly returns null details.
        return (r as { details?: unknown } | undefined)?.details === null ? { ...result, details: null } : result;
      }
      const sessionId = sessionIdOf(ctx);
      // Defer usage accounting to the next eligible call so caller run searches stay read-only.
      if (!(action === "search" && callerRunScope(args)) && action !== "loop" && action !== "schedule" && !(action === "control" && ["doctor", "migrate"].includes(String(args.command))) && sessionId && process.env.PI_SUBAGENT_CHILD !== "1") {
        try {
          const { db } = openSessionRunDb(cwdOf(ctx) ?? process.cwd(), sessionId,
            sessionProject && existsSync(sessionProject.projectKey) ? sessionProject : undefined, "deferred", ctx);
          try {
            const usage = accounting.takeFallback(db, sessionId);
            if (usage) return { ...result, usage };
          } finally { db.close(); }
        } catch { /* accounting must not replace the action's result, including doctor on a broken DB */ }
      }
      return result;
    },
  };
  pi.registerTool(spiderTool);
  let structuredToolsRegistered = false;

  try {
    removeLegacyTools(pi as any);
  } catch {
    /* best-effort cutover; never break load */
  }

  pi.registerMessageRenderer?.("spider.job_done", withClickExpansion((message, options, theme) =>
    renderJobDone(message, options, theme, iconStyle()),
  ));

  // Expand a completion card to see the full curated output.
  pi.registerMessageRenderer?.("spider.subagent_done", withClickExpansion((message, options, theme) =>
    renderSubagentDone(message, options, theme, iconStyle(), displayModel),
  ));

  // Slash commands (/spider, /doctor, /stats, …) emit a spider.command message; render its
  // output lines themed in the transcript instead of an ephemeral toast.
  pi.registerMessageRenderer?.("spider.command", withClickExpansion((message, options, theme) =>
    renderCommandOutput(message, options, theme, iconStyle(), displayModel, sessionTargetName),
  ));

  pi.registerEntryRenderer?.("spider.organism", (entry: unknown, options: any, theme: unknown) =>
    renderOrganismEntry(entry, options, theme, iconStyle()),
  );

  // Escalations always show the full summary, so they don't claim clicks.
  pi.registerMessageRenderer?.("spider.escalation", (message, options, theme) =>
    renderEscalationMessage(message, options, theme, iconStyle()),
  );
  pi.registerMessageRenderer?.(ROAM_ARRIVAL_MESSAGE_TYPE, roamArrivalRenderer(iconStyle));

  const herdrPackageRoot = path.resolve(path.dirname(new URL(loadedBundle.url).pathname), loadedBundle.url.includes('/packages/host/src/') ? '../../..' : '..');
  pi.registerCommand?.("herdr-setup", {
    description: "Herdr setup hint (run setup from a plain shell)",
    handler: async (args: string, ctx: unknown) => {
      const cwd = cwdOf(ctx) ?? process.cwd();
      const file = args.trim() ? path.resolve(cwd, args.trim()) : effectiveHerdrConfigPath(cwd) ?? standardHerdrConfigPath();
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      const cli = quote(path.join(herdrPackageRoot, 'dist/herdr/cli.mjs')), node = quote(process.execPath), config = quote(file);
      const content = `From a plain shell:\n1. Save selected sessions. /reload old pi sessions so setup can identify them.\n2. Close selected sessions and any unknown PIDs reported by setup.\n3. Run: ${node} ${cli} setup --config ${config}\n4. Setup disables core notes and opens fresh leased terminals; never reuse retired terminals.\n5. Run: ${node} ${cli} doctor --config ${config}\nThis command only prints instructions; it never launches or writes.`;
      (pi as unknown as ExtensionAPI).sendMessage?.({ customType: "spider.command", content, display: true, details: { args: { command: "herdr-setup" }, result: { text: content } } });
    },
  });
  registerHooks(pi, event => isFileTool(event.toolName) ? Promise.resolve(undefined) : herdr?.guard(event) ?? Promise.resolve(undefined), activeTurnAllowed);
  pi.on("session_start", (_event: unknown, ctx: unknown) => {
    if (!ordinaryWorkAllowed() || structuredToolsRegistered || controlConfig("get", cwdOf(ctx) ?? process.cwd(), "tools.structured") !== true) return;
    registerStructuredTools(pi, spiderTool as AdapterTool, (args, callCtx) =>
      readRoutingConfig(String(args.cwd ?? cwdOf(callCtx) ?? process.cwd())));
    structuredToolsRegistered = true;
  });
  // Bind the zero-argument intro ports to the admitted visit, never a cached grant.
  let introContext: ExtensionContext | undefined;
  const introGrant = (): LedgerGrant | undefined => introContext && introContext === activationContext
    ? currentLedger(introContext) : undefined;
  registerIntro(pi as unknown as ExtensionAPI, { admitted: ordinaryWorkAllowed, piVersion: ports.piVersion, iconStyle,
    ledgerGrant: introGrant,
    subscribeLedger(refresh) {
      introContext = activationContext;
      const stop = human.subscribeIntro(refresh, introGrant);
      return () => { stop(); introContext = undefined; };
    },
    interactiveMode: ports.inputBand?.InteractiveMode });
  if (pi.registerCommand) registerWarningsCommand(pi as unknown as ExtensionAPI);
  const usageCommand = registerUsageDashboardCommand(pi as unknown as ExtensionAPI, loadedBundle.url);
  const usageService = registerUsage(pi as unknown as ExtensionAPI, loadedBundle.url, ordinaryWorkAllowed);
  registerHistoryDiagnostics(pi as unknown as ExtensionAPI, (ctx, text) => {
    if (ctx.hasUI) backgroundWarning(ctx, text, "history");
    else process.stderr.write(`${text}\n`);
  });
  conversations = registerConversations(pi as unknown as ExtensionAPI, {
    bundleUrl: loadedBundle.url, admitted: ordinaryWorkAllowed,
    machineRole,
  });
  setForHost(usageServices, usageService);
  const viewerCreditFactor = () => {
    const calibration = usageServices.get(pi)?.snapshot()?.calibration;
    return calibration?.status === 'calibrated' && typeof calibration.factor === 'number'
      && Number.isFinite(calibration.factor) && calibration.factor >= 0 ? calibration.factor : null;
  };

  // Register session-gated superpowers after admission. The machine-level AGENTS.md
  // block was prepared before Pi loaded context; skill discovery is provided by hooks.ts.
  // Best-effort — never break extension load.
  pi.on("session_start", () => {
    if (!ordinaryWorkAllowed()) return;
    try { registerSuperpowers({ registerAction }, pi, { skipAgentsMd: process.env.VITEST === "true" }); }
    catch { /* superpowers registration is best-effort; never break session start */ }
  });

  // Keep the mutable session id fresh: tool_call/tool_result events carry no
  // sessionId, so routing reads it via getSessionId() over this ref. pi.on
  // chains, so hooks.ts's own session_start handler still runs too.
  pi.on("session_start", (_event: any, ctx?: unknown) => {
    currentContext = ctx;
    currentSessionId = sessionIdOf(ctx);
    if (!ordinaryWorkAllowed()) return undefined;
    accounting.activate(ctx);
    startEmbedderSession();
    embeddings.start();
    if (currentSessionId && process.env.PI_SUBAGENT_CHILD !== "1") {
      try {
        const { db } = openSessionRunDb(cwdOf(ctx) ?? process.cwd(), currentSessionId, undefined, "deferred", ctx);
        try { accounting.restore(db, currentSessionId); } finally { db.close(); }
      } catch { /* usage restoration is best effort, even when the project DB is broken */ }
    }
    return undefined;
  });

  // Mount the agents dock, table, and run view on session_start.
  // pi.on chains, so this runs alongside the currentSessionId updater above. The
  // mount is best-effort — never break the session if the UI can't initialize.
  pi.on("session_start", (_event: any, ctx: any) => {
    try {
      disposeAgentsUI?.(); disposeAgentsUI = undefined;
      if (!ordinaryWorkAllowed() || !ctx?.hasUI || typeof ctx.ui?.setWidget !== "function" || process.env.PI_SUBAGENT_CHILD === "1") return undefined;
      const cwd = cwdOf(ctx) ?? process.cwd();
      const sessionId = sessionIdOf(ctx) || currentSessionId;
      const { db, project } = openSessionRunDb(cwd, sessionId, undefined, "deferred");
      disposeAgentsUI = mountAgentsUI(pi as any, ctx as any, {
        db,
        project,
        sessionId,
        cwd,
        registration: agentsUI,
        dockItems,
        decisionDock: decisionScreens.ready() && typeof ctx.ui?.setWidget === "function" ? decisionScreens : undefined,
        admitted: ordinaryWorkAllowed,
        piVersion: ports.piVersion,
        runView: ports.runView,
        ownerName: ctx.sessionManager?.getSessionName?.(),
        modelContextWindow: ref => modelContextWindow(ctx.modelRegistry, ref),
        creditFactor: viewerCreditFactor,
        formatRunCost: makeRunCostFormatter(() => usageServices.get(pi)?.snapshot()),
        modelName: displayModel,
        dispatch: (action, args) => {
          if (!ordinaryWorkAllowed()) throw new Error("Session ownership is not available; run /spider roam doctor.");
          return dispatch({ action, ...args } as SpiderArgs, buildActionCtx(pi, { action, ...args } as SpiderArgs, sessionId, cwd, undefined, ctx.modelRegistry, undefined, parentModelOf(ctx)), ownedActions);
        },
      });
    } catch { /* UI mount best-effort; never break the session */ }
    return undefined;
  });
  // A /reload keeps this session's async subagents running (see subagents/child-registry.ts).
  // The reloaded activation takes them over here, against ITS pi, db and notifier. Runs on any
  // session_start reason and only does work when this session has detached children waiting.
  pi.on("session_start", (_event: any, ctx: any) => {
    try {
      if (!ordinaryWorkAllowed() || process.env.PI_SUBAGENT_CHILD === "1") return undefined;
      const sessionId = sessionIdOf(ctx);
      if (!sessionId) return undefined;
      const cwd = cwdOf(ctx) ?? process.cwd();
      const actionCtx = buildActionCtx(pi, { action: "kill" } as SpiderArgs, sessionId, cwd, undefined, ctx.modelRegistry, undefined, parentModelOf(ctx));
      // The action ctx has no UI; hand over the session's for adoption failures and RPC notices.
      adoptReloadedChildren({ ...actionCtx, ui: ctx.ui, mode: ctx.mode }, { ledger: ledger?.runs });
    } catch (error) {
      // Best-effort, but never silent: the registry TTL will stop whatever is left detached.
      try { ctx.ui?.notify?.(`Subagents could not be re-adopted after the reload: ${String((error as Error)?.message ?? error)}. Detached runs will be stopped shortly.`, "warning"); } catch { /* no UI */ }
    }
    return undefined;
  });
  pi.on("session_shutdown", () => {
    try { disposeAgentsUI?.(); disposeAgentsUI = undefined; } catch {}
    return undefined;
  });

  // Register tools now, but resolve their DB/CWD only when a session uses them.
  // Getters keep /bind and session replacement from sending activity to the
  // directory in which this extension happened to be loaded.
  let routingSetupError: { message: string } | undefined;
  try {
    registerRouting(pi as any, {
      get db() { return routingDb(); },
      getSessionId: () => sessionIdOf(currentContext) || currentSessionId,
      getCwd: () => { const project = routingProject(); return project.storage === "private" ? project.cwd : project.realPath; },
      get config() { return readRoutingConfig(routingProject()); },
      indexLargeOutput: (text, source) => { const db = routingDb(); if (db) makeIndexer(db)(text, source); },
      admitted: ordinaryWorkAllowed,
      async runRemoteFile(on, request, signal) {
        return herdr?.remoteFile?.(on, request, signal) ?? fileToolError(on, request, HERDR_NOTICES.remoteDisabled.text);
      },
    });
  } catch (e) {
    // A-M3: previously fully swallowed with nothing anywhere reporting it. Extension
    // load still must not throw (routing is best-effort against the rest of the
    // session), but the failure is now recorded per pi-instance and surfaced by
    // doctor above.
    routingSetupError = { message: safeError(e) };
    setForHost(routingSetupErrors, routingSetupError);
  }

  // Cancel storage maintenance and reviewers before any shutdown learning drain starts.
  pi.on("session_shutdown", async () => { await organism.stopSkillReviews(); });
  if (process.env.PI_SUBAGENT_CHILD !== "1") {
    registerOrganism(pi, pi, ctx => organism.fromContext(ctx).worker,
      (phase, error, ctx) => organism.recordSetupFailure(phase, error, ctx), ordinaryWorkAllowed,
      autoReload.isAutomaticReload, readOrganismTranscript);
  }

  try {
    herdr = mountHerdr(protectAdmissionApi(delivery.pi, admission, 'herdr'), {
      ...(process.env.PI_SUBAGENT_CHILD === '1' ? { reportError: (error: unknown, notice?: string) => { process.stderr.write((notice ?? herdrErrorNotice(error)) + '\n'); } } : {}),
      packageRoot: herdrPackageRoot,
      admitted: sessionPresenceAllowed,
      stopRequested: stopIntent.requested,
      notificationScreens: {
        openStatus() {
          if (!decisionScreens.ready()) throw new HerdrError('unavailable', 'Status screen unavailable');
          decisionScreens.openStatus();
        },
        openDecisions() {
          if (!decisionScreens.ready()) throw new HerdrError('unavailable', 'Decisions screen unavailable');
          decisionScreens.openDecision();
        },
      },
      viewerCreditFactor,
      actionContext: ctx => buildActionCtx(pi, { action: "message" }, sessionIdOf(ctx), cwdOf(ctx) ?? process.cwd(), undefined, ctx.modelRegistry, undefined, parentModelOf(ctx)),
      killAction: (ctx, id) => {
        const args: SpiderArgs = { action: "kill", id };
        return dispatch(args, buildActionCtx(pi, args, sessionIdOf(ctx), cwdOf(ctx) ?? process.cwd(), undefined, ctx.modelRegistry, undefined, parentModelOf(ctx)), ownedActions);
      },
      views: { agents: agentsUI, ledger: human.command, usage: usageCommand,
        memory: async ctx => {
          const actionCtx = buildActionCtx(pi, { action: "control", command: "memory", sub: "pending" }, sessionIdOf(ctx), cwdOf(ctx) ?? process.cwd(), undefined, ctx.modelRegistry, undefined, parentModelOf(ctx));
          const result = await handleControl({ action: "control", command: "memory", sub: "pending" }, actionCtx);
          ctx.ui.notify(toToolResult(result).content.filter(block => block.type === "text").map(block => (block as { text: string }).text).join("\n"), "info");
        },
        loop: loopCommand,
      },
      dataSource: {
        resolveRunDb: owner => {
          const grant = activationContext && ledger?.matches(activationContext) &&
            owner.cwd === activationContext.cwd && owner.sessionId === sessionIdOf(activationContext) ? ledger.current() : undefined;
          const history = openSessionHistoryDb(owner.cwd, owner.sessionId);
          const ledgerOwner = grant && history.dbPath === grant.db.raw.name ? grant.owner : null;
          const emptyContext = activationContext && owner.cwd === activationContext.cwd && owner.sessionId === sessionIdOf(activationContext)
            && history.db.raw.memory && ledger?.empty(activationContext) ? activationContext : undefined;
          // The owner object belongs to this binding, even across same-path reopens.
          return { ...history, ledgerOwner, ledgerEmpty: !!emptyContext, ledgerCurrent: () => emptyContext
            ? activationContext === emptyContext && !existsSync(history.dbPath) && ledger?.empty(emptyContext) === true
            : !!ledgerOwner && ledger?.current()?.owner === ledgerOwner };
        },
        needs: herdrDecisionNeeds(decisions, currentLedger),
        openApprovalDbs: openApprovalSnapshot,
        scheduler: sessionSchedulers.get(pi)!,
        readUsage: async (now, owner) => {
          const budget = controlConfig("get", cwdOf(currentContext) ?? process.cwd(), "usage.monthlyBudget") as number | undefined;
          const reading = await usageServices.get(pi)?.readPanel(now, owner.sessionId, budget);
          if (!reading) throw new Error('usage-panel-unavailable');
          return reading;
        },
      },
    });
  } catch (error) {
    // Herdr is optional: a mount failure must leave the rest of spider loaded.
    let reported = false;
    (pi as unknown as ExtensionAPI).on('session_start', (_event, ctx) => {
      if (reported) return;
      reported = true;
      const message = HERDR_NOTICES.activationProblem.text;
      if (ctx.hasUI) backgroundWarning(ctx, message, 'herdr');
      else process.stderr.write(`${message}\n`);
    });
  }

  // Pi keeps the last truthy before-compact result. The organism returns undefined;
  // register the managed summary after it, for both parent and child activations.
  const readContext = registerCompaction(pi as unknown as ExtensionAPI, {
    readConfig: cwd => configValues(cwd).config, status: compactionStatus,
    beginManaged: delivery.beginManaged, admitted: ordinaryWorkAllowed, onBusyCompaction: conversations ? conversations.catchUp : undefined,
  });
  pi.on("session_start", delivery.ready);
  // Registered LAST: shutdown awaits the worker before closing its resources.
  pi.on("session_shutdown", async (event: any) => {
    try {
      await organism.stopSkillReviews();
      organism.dispose();
      for (const db of routingDbs.values()) db.close();
    } finally {
      // Reflection can use the ready worker until its shutdown drain completes.
      await stopEmbedder();
      // The organism's earlier handler has completed drain and curate. Invalidate only
      // now so shutdown calls count, but responses still in flight cannot append later.
      accounting.shutdown();
      // Node retains the module record after a rebuilt reload. Release its heavy
      // references only after the earlier organism shutdown handler has drained.
      clearActions(ownedActions);
      ownedActions.clear();
      commands.clear();
      clearForHost(organismRuntimes, organism);
      clearForHost(usageRuntimes, accounting);
      clearForHost(usageServices, usageService);
      clearForHost(sessionSchedulers, loopCommand.scheduler);
      if (staleShim) clearForHost(staleShims, staleShim);
      if (routingSetupError) clearForHost(routingSetupErrors, routingSetupError);
      routingDbs.clear();
      currentContext = undefined;
      currentSessionId = "";
      // /reload retains process-owned locks, not the old control service.
      if (event?.reason === "quit" || event?.reason === "reload") {
        decisionDelivery.dispose();
        disposeDecisionBlocked();
        disposeLedgerReminder();
      }
      if (event?.reason === "reload") {
        const mounted = moveActivation; moveActivation = null;
        await mounted?.close();
      } else await admission.close();
    }
  });
  // Pi awaits extension factories before reading context files.
  if (process.env.VITEST === "true") return Promise.resolve();
  const root = paths.globalRoot;
  try { if (deployEnrolled(root)) prepareMaintenanceSync(root); }
  catch { return Promise.resolve(); }
  return withMaintenanceLock(root, async () => {
    if (admitDeploy(root, 'work')) prepareManagedGuidance();
  }).catch(() => { /* An unverifiable fence never authorizes a guidance write. */ });
}
