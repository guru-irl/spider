import { appendRunEvent, ensurePrivateWorktreeDirectory, openDb, paths, type Db } from "@spider/db-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";
import { AssignmentRefused, isTerminalRunStatus, RunStore, warnAssignmentRefused, type BindRunLedger, type RunRow } from "../run-store";
import { hasOwnership, isLocalRun } from "../roam-origin";
import { runUsageSummary, sumUsage, safelyReportUsage } from "../usage";
import { RunEventTailer } from "../event-tailer";
import { Runner, UNDELIVERED_RUN_QUERY, type Spawner } from "../runner";
import { Value } from "typebox/value";
import { RunLedgerParams, type PipelineStage, type RunLedgerTarget } from "../schemas";
import { PipelineCoordinator } from "../pipeline";
import { getCoordinators, notifyCurrentWait, setupEscalationNotifier, trackChain, type SessionCoordinators } from "../coordinators";
import { runChain } from "../chain";
import { runParallel } from "../parallel";
import { runSingle } from "../single";
import { assignmentResolver, WORKER_PROFILES, type ModelRequest } from "../model-resolve";
import { defaultSpawner } from "../spawn-default";
import { latestRunOutput } from "../completion-output";
import { adoptShared, adoptableFor, CHAIN_STEPS_QUERY, getShared, sharedRegistry, type AdoptResult } from "../child-registry";
import { isShutdownReason } from "../shutdown-reason";
import { discoverDurableChildren } from '../durable-adoption';

export const WARNINGS_QUERY = "SELECT payload FROM run_events WHERE run_id=? AND type='warning'";
export const SUPERVISED_QUERY = "SELECT 1 FROM run_events WHERE run_id=? AND type='child_supervisor' LIMIT 1";
export const CLAIM_COMPLETION_QUERY = `INSERT INTO run_events (run_id,session_id,ts,type)
            SELECT id,session_id,?,'completion_delivered' FROM runs WHERE id=?
            AND NOT EXISTS (SELECT 1 FROM run_events WHERE run_id=? AND type='completion_delivered')`;

// Kept local to avoid a subagents -> UI dependency. Host parity tests cover both formatters.
function formatCompactionCount(compactionCount?: number): string {
  return (compactionCount ?? 0) > 0 ? ` · ${compactionCount} compaction${compactionCount === 1 ? "" : "s"}` : "";
}

/** Inject a completion message; retain UI notifications outside the TUI. Best-effort. */
export function makeAsyncNotifier(ctx: { formatRunCost?: (costs: readonly { provider?: string; model?: string; cost: number; usage?: import("../usage").UsageLike; at?: number }[]) => string; [key: string]: any }, ledger?: RunLedgerRuntime): (run: any, status: string, result?: string) => void {
  return (run, status, result) => {
    if (!isTerminalRunStatus(status)) return;
    const local = (row: any): boolean => {
      if (row && hasOwnership(row)) return true;
      try { return !!row && !!ctx.db && isLocalRun(ctx.db, row.id); } catch { return false; }
    };
    if (!local(run)) return;
    // An adopted or self-finalized child can settle without a new local event.
    // Reconciliation is independent of the notification claim and UI delivery.
    try { ledger?.settled(ctx.sessionId, run.id); } catch { /* recover from the saved events later */ }
    // The caller's own kill result already reported this cancellation.
    const completion = result ?? run.result ?? "";
    if (status === "cancelled" && completion.startsWith("killed by spider kill from this session") && !/\d+ steer\(s\) (?:accepted but not confirmed|no reply yet, delivery unknown)\./.test(completion)) return;
    // Written by shutdownReason() (quit and reload kinds): the pi may be going away, so no model turn.
    const shutdown = status === "cancelled" && isShutdownReason(result ?? run.result ?? "");
    try {
      let output = result ?? run.result;
      if (status !== "cancelled") {
        try { output = latestRunOutput(ctx.db, run.id, result); } catch { /* use the saved result when the optional DB is closed */ }
      }
      // Compatibility notes are notification metadata, never stage deliverables.
      // Unknown versions stay in events/tool details only to avoid noisy completions.
      const notes = new Set<string>();
      let interruption: string | undefined;
      let warnings: Array<{ payload: string }> = [];
      try { warnings = ctx.db.prepare(WARNINGS_QUERY).all(run.id); }
      catch { /* optional diagnostics cannot suppress the cancellation cause */ }
      for (const warning of warnings) {
        try {
          const payload = JSON.parse(warning.payload);
          if ((payload.assignmentRefused === true || payload.thinkingNotice === true || payload.reload === true || (payload.launchWarning === true && payload.printFallback === true)) && typeof payload.message === "string") {
            notes.add(payload.message);
            if (payload.chainInterrupted === true) interruption = payload.message;
          }
        } catch { /* malformed diagnostics do not hide completion */ }
      }
      const name = run?.name ?? run?.agent ?? "subagent";
      const agent = run?.agent ?? "worker";
      let chain: { outcome: "running" | "complete" | "stopped"; step: number; total: number; notStarted: string[]; cause?: string } | undefined;
      try {
        const event = ctx.db.prepare(CHAIN_STEPS_QUERY).get(run.id) as { payload: string } | undefined;
        const phase = /^step-(\d+)$/.exec(run.phase ?? "");
        const metadata = event && JSON.parse(event.payload);
        // Main's older chains could continue after failure and did not record the last step.
        if (phase && metadata?.stopOnFailure === true && Array.isArray(metadata.remainingNames)
          && metadata.remainingNames.every((name: unknown) => typeof name === "string")) {
          const step = Number(phase[1]);
          const notStarted: string[] = metadata.remainingNames;
          const outcome = status === "done" ? (notStarted.length ? (interruption ? "stopped" : "running") : "complete")
            : status === "failed" || status === "cancelled" ? "stopped" : undefined;
          if (outcome) {
            const firstLine = ((status === "done" ? interruption : output) || status).split(/\r?\n/, 1)[0].trim() || status;
            const cause = outcome === "stopped" ? (firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine) : undefined;
            chain = { outcome, step, total: step + notStarted.length, notStarted, ...(cause ? { cause } : {}) };
          }
        }
      } catch { /* missing chain metadata cannot suppress the step notice */ }
      if (notes.size) output = [output, ...notes].filter(Boolean).join("\n\n");
      const chainHeadline = chain?.outcome === "complete" ? "chain complete" : chain?.outcome === "stopped"
        ? `chain stopped at step ${chain.step} of ${chain.total}: ${chain.cause}` : undefined;
      const headline = `subagent "${name}" · *${agent}* · ${status}${chainHeadline ? ` · ${chainHeadline}` : ""}`;
      // Carry the COMPLETE curated output in the transcript; the registered renderer collapses
      // it and ctrl+o expands the whole thing. triggerTurn wakes an idle main agent so the
      // conversation continues automatically instead of waiting for the user to send a message.
      const tokenCount = run.token_count ?? 0;
      let cost: number | undefined, costText: string | undefined, compactionCount: number | undefined;
      try {
        const usage = runUsageSummary(ctx.db, run.id);
        cost = sumUsage(usage.usage.map(item => item.usage)).cost.total;
        costText = ctx.formatRunCost ? ctx.formatRunCost(usage.costs)
          : usage.costs.some(item => item.provider === "github-copilot") || !cost ? "" : undefined;
        compactionCount = usage.compactionCount;
      } catch { /* optional usage cannot suppress a completion or cancellation cause */ }
      const usageLine = `${tokenCount.toLocaleString("en-US")} tokens${costText !== undefined ? costText ? ` · ${costText}` : "" : cost === undefined ? "" : ` · $${cost.toFixed(2)}`}${formatCompactionCount(compactionCount)}`;
      const content = `${headline}\n${usageLine}\n\n${output || "(no output)"}`;
      if (!ctx.pi?.sendMessage) return;
      const delivery = shutdown ? { triggerTurn: false, deliverAs: "nextTurn" } : { triggerTurn: true };
      const deliver = () => ctx.pi.sendMessage(
        {
          customType: "spider.subagent_done",
          content,
          display: true,
          details: { runId: run?.id, name, agent: run?.agent, model: run?.model, thinking: run?.thinking, status, output, tokenCount, cost, ...(chain ? { chain } : {}), ...(costText === undefined ? {} : { costText }), ...(compactionCount === undefined ? {} : { compactionCount }) },
        },
        delivery,
      );
      let supervised = false;
      try { supervised = Boolean(ctx.db?.prepare(SUPERVISED_QUERY).get(run.id)); } catch { /* A closed optional DB cannot suppress a legacy shutdown notice. */ }
      if (supervised) {
        const delivered = ctx.db.transaction(() => {
          // Write first so competing activations cannot both deliver the same notice.
          if (!ctx.db.prepare(CLAIM_COMPLETION_QUERY).run(Date.now(), run.id, run.id).changes) return false;
          deliver(); // A synchronous delivery failure rolls the claim back for the next resume.
          return true;
        })();
        if (!ctx.db.prepare(UNDELIVERED_RUN_QUERY).get(run.id)) {
          ctx.db.afterCommit(() => ctx.globalDb?.prepare('DELETE FROM run_routes WHERE run_id=?').run(run.id));
        }
        if (!delivered) return;
      } else deliver();
      if (ctx.mode !== "tui") ctx.ui?.notify?.(`subagent "${name}" ${status}`, status === "failed" ? "error" : "info");
    } catch { /* best-effort; saved completions remain recoverable */ }
  };
}

export interface RunLedgerRuntime {
  forDispatch(db: Db, sessionId: string): BindRunLedger;
  settled(sessionId: string, runId: string): void;
}

interface RunDeps {
  ledger?: RunLedgerRuntime;
  bindLedger?: BindRunLedger;
  supervise?: boolean;
  makeStore?: (db: any) => RunStore;
  makeRunner?: (db: any, sessionId: string, cwd: string, deps: any) => any;
  makePipeline?: (deps: any) => any;
  spawner?: Spawner;
  getCoordinators?: (ctx: any) => SessionCoordinators;
}

/** The `run` action handler. Routes by args shape: pipeline > chain > tasks > single. */
export function makeRunHandler(overrides: RunDeps = {}): (args: any, ctx: any) => Promise<{ content: string; details: any }> {
  return async function runHandler(args: any, ctx: any) {
    const groups = [args.tasks, args.chain, args.pipeline].filter(Array.isArray);
    if (groups.length && args.ledger !== undefined) throw Error("Specify ledger on each assigned worker, not on the group.");
    if (groups.length && args.profile !== undefined) throw Error("Specify profile on each worker, not on the group.");
    let assigned = false;
    const revisions = new Map<string, number>();
    const parallelSteps = new Set<string>();
    for (const item of groups.length ? groups.flat() : [args]) {
      if (item.ledger !== undefined) {
        if (!Value.Check(RunLedgerParams, item.ledger)) throw Error("Invalid ledger target. Supply only id, stepId and expectedRevision.");
        if (groups.length > 1) throw Error("Specify one dispatch mode for ledger assignments.");
        assigned = true;
        if (!overrides.ledger && !overrides.bindLedger) throw Error("Ledger assignments are unavailable.");
        const { id, stepId, expectedRevision } = item.ledger;
        if (revisions.has(id) && revisions.get(id) !== expectedRevision) throw Error("Use one Ledger revision per workstream.");
        revisions.set(id, expectedRevision);
        if (Array.isArray(args.tasks)) {
          if (item.count !== undefined && item.count !== 1) throw Error("A Ledger step requires exactly one worker.");
          if (parallelSteps.has(stepId)) throw Error("Assign each Ledger step only once per parallel request.");
          parallelSteps.add(stepId);
        }
      }
      if (item.agent === "worker_complex") throw Error('Use agent "worker" with profile "complex".');
      if (item.profile !== undefined && ((item.agent ?? "worker") !== "worker" || !WORKER_PROFILES.includes(item.profile))) {
        throw Error('Only a worker accepts profile "regular" or "complex".');
      }
    }
    // Use pi's loaded catalog, including resources_discover contributions, rather
    // than guessing skill locations or independently repeating pi's discovery rules.
    const resolveSkill = (name: string | undefined): string | undefined => {
      if (name === undefined) return undefined;
      const pi = ctx.pi as Partial<Pick<ExtensionAPI, "getCommands">> | undefined;
      const command = pi?.getCommands?.().find(command => command.source === "skill" && command.name === `skill:${name}`);
      if (!command) throw new Error(`Unknown skill ${JSON.stringify(name)}. Choose a skill loaded in the parent session.`);
      const skillPath = command.sourceInfo?.path;
      if (!skillPath) throw new Error(`Skill ${JSON.stringify(name)} is unavailable: its catalog entry has no file path.`);
      const absolutePath = resolve(ctx.cwd, skillPath);
      try {
        if (!statSync(absolutePath).isFile()) throw new Error("not a file");
        accessSync(absolutePath, constants.R_OK);
      } catch (error) {
        throw new Error(`Skill ${JSON.stringify(name)} is unavailable at ${absolutePath}: ${String((error as Error)?.message ?? error)}`);
      }
      return absolutePath;
    };
    const skill = resolveSkill(args.skill);
    // Preflight every pipeline stage, including future stages, before starting
    // any child. The stage's advertised skill overrides the dispatch default.
    const stages = Array.isArray(args.pipeline)
      ? args.pipeline.map((stage: any) => ({ ...stage, skill: stage.skill === undefined ? skill : resolveSkill(stage.skill) }))
      : undefined;
    const forkRequested = stages ? stages.some((stage: any) => stage.context === "fork")
      : Array.isArray(args.chain) ? args.chain.some((step: any) => (step.context ?? args.context) === "fork")
      : Array.isArray(args.tasks) ? args.tasks.some((task: any) => (task.context ?? args.context) === "fork")
      : args.context === "fork";
    if (forkRequested && !ctx.parentSessionFile) throw new Error("Cannot fork: parent has no session file. Use context:\"fresh\" for an in-memory parent.");
    const scratchProject = ctx.runScratchProject ?? (ctx.runProject?.storage === "private" ? ctx.runProject : ctx.project?.storage === "private" ? ctx.project : ctx.cwd);
    if (typeof scratchProject !== "string" && scratchProject.storage === "private") {
      ensurePrivateWorktreeDirectory(scratchProject, "agent-tmp");
    }
    const binder = assigned && overrides.ledger ? overrides.ledger.forDispatch(ctx.db, ctx.sessionId) : overrides.bindLedger;
    const deferred = assigned && (Array.isArray(args.chain) || Array.isArray(args.pipeline));
    const bindLedger = deferred && binder?.forDeferred ? binder.forDeferred()
      : parallelSteps.size > 0 && binder?.forParallel ? binder.forParallel() : binder;
    const store = overrides.makeStore?.(ctx.db) ?? new RunStore(ctx.db, ctx.globalDb, bindLedger);
    const coords =
      overrides.getCoordinators?.(ctx) ??
      getCoordinators(ctx.sessionId, () => {
        const t = new RunEventTailer(ctx.db);
        t.start();
        const escalationNotifierCleanup = setupEscalationNotifier(ctx, store);
        return { tailer: t, pipelines: [], children: new Map(), escalationNotifierCleanup };
      });
    const tailer = coords.tailer;
    const spawn = overrides.spawner ?? defaultSpawner;
    const scratchRoot = paths.scratch("project", scratchProject);
    const dbPath = ctx.runDbPath ?? ctx.project?.dbPath ?? "";
    const notify = makeAsyncNotifier(ctx, assigned ? overrides.ledger : undefined);
    // Foreground completion precedes the next bind. Hold the notice until we
    // know whether to report a running chain or a refusal on the previous run.
    let holdNotice = false;
    let pendingNotice: { row: RunRow; result?: string } | undefined;
    const flushNotice = () => {
      const pending = pendingNotice;
      pendingNotice = undefined;
      if (pending) notify(pending.row, "done", pending.result);
    };
    const onComplete = (row: RunRow, status: string, result?: string) => {
      if (holdNotice && status === "done") pendingNotice = { row, result };
      else notify(row, status, result);
    };
    const childMode = ctx.childMode ?? "rpc";
    let warning: string | undefined;
    const thinkingDiagnostics: Array<{ model?: string; requested?: string; effective?: string; notice?: string; step?: number }> = [];
    const withWarning = (details: any) => ({ ...details, ...(warning ? { warning } : {}), ...(thinkingDiagnostics.length ? { thinkingDiagnostics } : {}) });
    const orchestratorTarget = childMode === "rpc" ? process.env.PI_INTERCOM_SESSION_ID ?? ctx.sessionId : undefined;
    const runnerDeps = { supervise: overrides.supervise ?? (!overrides.spawner && !overrides.makeRunner), supervisorHcBinary: ctx.supervisorHcBinary, environmentPolicy: ctx.environmentPolicy, parentSessionFile: ctx.parentSessionFile, modelRegistry: ctx.modelRegistry ?? {}, globalDb: ctx.globalDb, store, tailer, spawn: (spec: Parameters<Spawner>[0]) => {
      if (spec.launchWarning) warning = [...new Set([warning, spec.launchWarning].filter(Boolean))].join("\n");
      return spawn(spec);
    }, scratchRoot, dbPath, onComplete, reportUsage: (run: import("../run-store").RunRow) => safelyReportUsage(ctx.db, run, row => ctx.reportUsage?.(ctx.db, row)), childMode, reviewerExcludeTools: ctx.reviewerExcludeTools, subagentOnlyExtensions: ctx.subagentOnlyExtensions, orchestratorTarget };
    const runner = overrides.makeRunner
      ? overrides.makeRunner(ctx.db, ctx.sessionId, ctx.cwd, runnerDeps)
      : new Runner(ctx.db, ctx.sessionId, ctx.cwd, runnerDeps);

    const resolveAssignment = assignmentResolver(ctx.modelRegistry, ctx.modelDefaults, ctx.parentModel ?? ctx.model?.id);
    const prepare = <T extends ModelRequest & { ledger?: RunLedgerTarget }>(item: T, step?: number) => {
      const { model, resolution, markers } = resolveAssignment(item);
      if (resolution.notice) thinkingDiagnostics.push({ model, ...resolution, ...(step !== undefined ? { step } : {}) });
      // Runner needs the requested level to record adjustment notices in the run log.
      // Deferred stages must keep the target that passed preflight, not a caller's mutable object.
      const launch = { ...item, model, thinking: resolution.requested };
      if (item.ledger) launch.ledger = { ...item.ledger };
      return { launch, card: { ...markers, thinking: resolution.effective } };
    };
    // Ownership evidence is keyed by row identity and must survive DB shutdown.
    // Only pending steps need a predicted thinking level; started rows have their own.
    const markStarted = (row: RunRow, { fallback, override }: { fallback?: boolean; override?: boolean }) =>
      Object.assign(row, { ...(fallback && { fallback }), ...(override && { override }) });
    if (stages) {
      const prepared = (stages as PipelineStage[]).map(stage => prepare(stage));
      const pipeline = prepared.map(item => item.launch);
      const deps = { db: ctx.db, globalDb: ctx.globalDb, store, runner, pi: ctx.pi, sessionId: ctx.sessionId, onDispose: () => {
        const index = coords.pipelines.indexOf(coord);
        if (index >= 0) coords.pipelines.splice(index, 1);
      } };
      const coord: PipelineCoordinator = overrides.makePipeline ? overrides.makePipeline(deps) : new PipelineCoordinator(deps);
      coords.pipelines.push(coord);
      const { pipelineId, firstRunId } = coord.start({ pipeline, handoff: args.handoff ?? "intercom" });
      const first = store.get(firstRunId);
      const runs = prepared.map(({ launch, card }, index) => index === 0 && first ? markStarted(first, card) : {
        agent: launch.agent, name: launch.name, model: launch.model, ...card,
        ...(index === 0 ? { id: firstRunId, status: "running" } : { status: "pending" }),
      });
      return { content: `pipeline ${pipelineId} started (${pipeline.length} stages), first run ${firstRunId}`,
        details: withWarning({ pipelineId, firstRunId, runs }) };
    }
    if (Array.isArray(args.chain)) {
      // Each foreground step reports on exit, including the final chain outcome when applicable.
      const prepared = (args.chain as Parameters<typeof runChain>[1]).map((item, index) => prepare(item, index + 1));
      const chain = prepared.map(item => item.launch);
      if (!chain.length) return { content: "chain has no steps", details: withWarning({ chain: 0, runs: [] }) };
      const releaseChain = trackChain(ctx.sessionId);
      // Dispatch waits for the first row; the chain itself keeps its existing lifetime.
      let lastStarted: RunRow | undefined;
      let position = 0;
      let resolveFirst!: (row: RunRow) => void;
      let rejectFirst!: (error: unknown) => void;
      const firstStarted = new Promise<RunRow>((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
      const onStarted = (row: RunRow) => {
        flushNotice();
        lastStarted = row;
        position++;
        holdNotice = !!chain[position]?.ledger;
      };
      void runChain(runner, chain, { task: args.task ?? "", context: args.context ?? "fresh", skill }, row => {
        onStarted(row);
        resolveFirst(row);
      }, onStarted).then(() => {
        if (!lastStarted) rejectFirst(new Error("Chain ended before the first run was created."));
      }, error => {
        if (!lastStarted) rejectFirst(error);
        else if (error instanceof AssignmentRefused) {
          try { warnAssignmentRefused(ctx.db, lastStarted, "chain", position + 1); }
          catch { /* The prior completion still needs to be reported. */ }
        }
      }).finally(() => { flushNotice(); releaseChain(); });
      const first = await firstStarted;
      const stopped = first.status === "failed" || first.status === "cancelled";
      const pending = !stopped ? chain.slice(1).map((step, index) => ({
        name: step.name, agent: step.agent ?? "worker", status: "pending" as const,
        model: step.model, task: step.task, ...prepared[index + 1].card,
      })) : [];
      const runs = [markStarted(first, prepared[0].card), ...pending];
      const list = runs.map(r => `  • ${r.name ?? r.agent}${"id" in r ? ` — ${r.id}` : ""} (${r.status})`).join("\n");
      const notStarted = stopped && chain.length > 1 ? [`later steps not started: ${chain.slice(1).map(step => step.name ?? step.agent ?? "worker").join(", ")}`] : [];
      return { content: [`chain started: ${chain.length} step(s)`, list, ...notStarted, ...thinkingDiagnostics.map(info => `step ${info.step}: ${info.notice}`)].join("\n"), details: withWarning({ chain: chain.length, first: first.name ?? first.agent, runs }) };
    }
    if (Array.isArray(args.tasks)) {
      const prepared = (args.tasks as Parameters<typeof runParallel>[1]).map(task => prepare(task));
      const tasks = prepared.map(item => item.launch);
      const rows = await runParallel(runner, tasks, { concurrency: args.concurrency, context: args.context ?? "fresh", skill, async: true });
      const cards = prepared.flatMap(({ launch, card }) => Array.from({ length: launch.count ?? 1 }, () => card));
      const list = rows.map((r: any) => `  • ${r.name ?? r.agent} — ${r.id} (${r.status})`).join("\n");
      return { content: `parallel started: ${rows.length} run(s)\n${list}`, details: withWarning({ runs: rows.map((row, i) => markStarted(row, cards[i])) }) };
    }
    const { launch, card } = prepare(args);
    const row: any = await runSingle(runner, { ledger: launch.ledger, agent: args.agent ?? "worker", task: args.task, name: args.name as string | undefined, model: launch.model, skill, thinking: launch.thinking, context: args.context ?? "fresh", async: true });
    return { content: `run "${row?.name ?? row?.agent}" — ${row?.id} (${row?.status})`, details: withWarning({ run: markStarted(row, card) }) };
  };
}

/**
 * Re-adopt this session's children that survived a /reload. Call from the NEW activation's
 * session_start with a fresh action context (its db, pi and session id). Nothing is created
 * unless there is something to adopt. Children owned by another session, or already attached,
 * are refused and left untouched (the registry's TTL reaps anything nobody adopts).
 */
export function adoptReloadedChildren(ctx: any, overrides: RunDeps = {}): AdoptResult {
  discoverDurableChildren(ctx);
  if (!adoptableFor(ctx.sessionId).length) return adoptShared(ctx.sessionId, () => {});
  const store = overrides.makeStore?.(ctx.db) ?? new RunStore(ctx.db, ctx.globalDb);
  const reg = sharedRegistry();
  const cursor = reg.tailCursors.get(ctx.sessionId);
  const coords = getCoordinators(ctx.sessionId, () => {
    const t = new RunEventTailer(ctx.db, cursor === undefined ? {} : { sinceId: cursor });
    t.start();
    return { tailer: t, pipelines: [], children: new Map(), escalationNotifierCleanup: setupEscalationNotifier(ctx, store) };
  });
  reg.tailCursors.delete(ctx.sessionId);
  const currentPath = ctx.runDbPath ?? ctx.project?.dbPath ?? "";
  const resources = new Map<string, { db: Db; store: RunStore; tailer: RunEventTailer }>();
  resources.set(currentPath, { db: ctx.db, store, tailer: coords.tailer });
  const cleanups: Array<() => void> = [];
  const previousCleanup = coords.adoptionCleanup;
  coords.adoptionCleanup = () => {
    previousCleanup?.();
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
  const result = adoptShared(ctx.sessionId, entry => {
    let resource = resources.get(entry.dbPath);
    if (!resource) {
      // /bind or /unbind may have changed the session DB. The live child's recorded path is
      // authoritative; never move its history or cancel bookkeeping into the new session DB.
      const db = openDb(entry.dbPath, { fileMustExist: true });
      try {
        const ownStore = overrides.makeStore?.(db) ?? new RunStore(db, ctx.globalDb);
        const tailer = new RunEventTailer(db, cursor === undefined ? {} : { sinceId: cursor });
        const off = setupEscalationNotifier({ ...ctx, db }, ownStore);
        tailer.start();
        resource = { db, store: ownStore, tailer };
        resources.set(entry.dbPath, resource);
        cleanups.push(() => { tailer.stop(); off(); db.close(); });
      } catch (error) { db.close(); throw error; }
    }
    const runner = new Runner(resource.db, ctx.sessionId, ctx.cwd, {
      globalDb: ctx.globalDb, store: resource.store, tailer: resource.tailer,
      // Adoption never launches; a spawn here is a bug, not a silent child.
      spawn: () => { throw new Error("adopted runner cannot spawn"); },
      scratchRoot: paths.scratch("project", ctx.runScratchProject ?? (ctx.runProject?.storage === "private" ? ctx.runProject : ctx.project?.storage === "private" ? ctx.project : ctx.cwd)), dbPath: entry.dbPath,
      onComplete: makeAsyncNotifier({ ...ctx, db: resource.db }, overrides.ledger), reportUsage: run => safelyReportUsage(resource!.db, run, row => ctx.reportUsage?.(resource!.db, row)), childMode: entry.mode,
    });
    runner.adopt(entry);
    notifyCurrentWait({ ...ctx, db: resource.db }, resource.store, entry.runId);
  });
  reportAdoptionFailures(ctx, result);
  return result;
}

/** Failed adoption is visible in the UI and run history. Legacy children retain their TTL;
 *  supervised children remain independent and must not be described as expiring. */
function reportAdoptionFailures(ctx: any, result: AdoptResult): void {
  for (const { runId, reason } of result.refused) {
    if (!reason.startsWith("adoption failed")) continue;
    const entry = getShared(runId);
    const lifetime = entry?.handle.durable ? "It keeps running independently. Use /doctor to inspect it before retrying."
      : "It is no longer reported and will be stopped if it is not re-adopted soon.";
    const message = `Subagent run ${runId} could not be re-adopted after the reload (${reason}). ${lifetime}`;
    try { ctx.ui?.notify?.(message, "warning"); } catch { /* best-effort */ }
    let db: Db | undefined;
    try {
      if (!entry) continue;
      const runDb: Db = entry.dbPath === (ctx.runDbPath ?? ctx.project?.dbPath ?? ctx.db.raw.name) ? ctx.db : openDb(entry.dbPath, { fileMustExist: true });
      db = runDb;
      // A deleted row is not a run history. Never leave orphan diagnostics in any DB.
      if (!isLocalRun(runDb, runId)) continue;
      appendRunEvent(runDb, { runId, sessionId: entry.sessionId, ts: Date.now(), type: "warning", summary: message, payload: { type: "warning", message, adoptionFailed: true } });
    } catch { /* missing or inaccessible run DB: the UI warning above is still visible */ }
    finally { try { if (db !== ctx.db) db?.close(); } catch { /* best-effort */ } }
  }
}
