import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openDbReadOnly, openForWrite, paths, type Db } from "@spider/db-core";
import { openSessionRunDb, resolveSessionRunProject } from "../session-run-db";
import { openRoamPathReadOnly } from "@spider/db-core/roam/reads";
import { listStoreLinks, privateStateRoot } from "@spider/db-core/roam/store-links";
import type { MachineId } from "@spider/db-core/roam/types";
import type { invokeCli } from "@spider/herdr/client/hc";
import { object } from "@spider/herdr/client/parse";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { bootIdChanged, inspectIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { needsFailedCleanup } from "@spider/herdr/jobs/cleanup";
import { jobJournalRoot } from "@spider/herdr/jobs/store";
import { resolveControlMachine } from "@spider/roam/commands";
import type { RoamConfig } from "@spider/roam/contracts";
import { parseV0Control } from "@spider/roam/relocate/cli";
import { readExactHome, sameManagedHome } from "@spider/roam/relocate/home";
import { localHerdrConnection } from "@spider/roam/relocate/local";
import { inspectBackgroundScratch, runBlocksMove, runWriterFields, type RunWriterRow } from "@spider/roam/relocate/local-writers";
import { requestV0Services, V0SessionCallError } from "@spider/roam/relocate/service";
import type { RunningHome, SessionId } from "@spider/roam/relocate/types";
import { readLocalIdentity } from "@spider/roam/runtime";
import { listPendingPipelines, listSessionBlockers } from "@spider/subagents";
import { dirname, isAbsolute, join } from "node:path";
import type { SpiderArgs } from "../dispatch";
import { localMachineLabel } from "../intercom-cards";
import { backgroundWarning } from "../warnings/index";
import { localProcessTree } from "@spider/roam/relocate/local-process";
import type { Admission } from "./admission";
import { readHostJobJournals } from "./evidence";

type WorktreeKey = Parameters<typeof privateStateRoot>[1];
type SelfMoveRefusal = { code: string; error: string };
type SelfMoveQueued = { text: string; details: { queued: true; destinationMachine: string } };

const refusal = (code: string, error: string): SelfMoveRefusal => ({ code, error });
const notLocal = refusal("not-local-home", "This session's roaming state can't be verified for a self-move. Run spider roam status, or move it with spider roam relocate from the Mac.");
const paneRequired = refusal("herdr-pane-required", "For a first self-move, Pi must be admitted and running with its interactive UI in a Herdr pane. Close Pi, then run spider roam relocate <session> <machine> from the Mac.");
const homeChanged = refusal("home-changed", "The session home changed before the move could start.");
const runningSubagents = refusal("subagents-running", "Wait for the session's subagents and their completion notices before moving.");
const runningJobs = refusal("background-jobs-running", "Wait for the session's background jobs before moving.");
const unavailable = refusal("work-unavailable", "Could not check the session's home or running work. Run spider roam doctor before trying again.");
const readDb = (file: string) => openRoamPathReadOnly(file, path => openDbReadOnly(path, { busyTimeoutMs: 1_000 }));
const warnMove = (ctx: ExtensionContext, message: string) => {
  if (ctx.hasUI) backgroundWarning(ctx, message, "roam");
  else process.stderr.write(message + "\n");
};

async function checkWork(catalog: Db, root: string, sessionId: SessionId, config: RoamConfig, warnRemote?: () => void) {
  if (listPendingPipelines(sessionId).length) return runningSubagents;
  // Runs carry a local route even if the session changed its worktree binding.
  const routes = catalog.prepare("SELECT DISTINCT db_path FROM run_routes WHERE session_id=?").all(sessionId) as { db_path: string }[];
  for (const { db_path } of routes) {
    const db = readDb(db_path);
    if (!db) continue;
    try {
      const blockers = listSessionBlockers(db, sessionId);
      const readRun = db.prepare(`SELECT ${runWriterFields(db)} FROM runs r WHERE r.id=? AND r.session_id=?`);
      if (blockers.some(blocker => {
        if (blocker.kind !== "run") return true;
        const row = readRun.get(blocker.id, sessionId) as RunWriterRow | undefined;
        return !row || !["queued", "running", "paused", "waiting"].includes(row.status) || runBlocksMove(row);
      })) return runningSubagents;
    } finally { db.close(); }
  }
  const { top, children } = await readHostJobJournals([jobJournalRoot(root)], sessionId);
  let remoteUnknown = false;
  for (const job of [...top, ...children]) {
    if (job.evidenceConflict) return runningJobs;
    const machine = resolveControlMachine(job.machine, config);
    if (machine && machine !== config.machineId && (job.phase.kind === "disconnected" ||
        job.phase.kind === "finished" && job.phase.result.reason === "unknown")) {
      remoteUnknown = true;
      continue;
    }
    if (job.uncertain || needsFailedCleanup(job) ||
        (job.phase.kind === "finished" ? job.phase.result.reason === "unknown" : job.phase.kind !== "launch-failed")) return runningJobs;
  }

  // Local exec with an explicit cwd can detach in any registered project.
  const roots = new Set([join(root, "scratch")]);
  const projects = catalog.prepare("SELECT DISTINCT db_path FROM projects").all() as { db_path: string }[];
  for (const { db_path } of projects) {
    if (!isAbsolute(db_path)) return unavailable;
    roots.add(join(dirname(db_path), "scratch"));
  }
  for (const link of listStoreLinks(catalog)) {
    if (!link.key.startsWith("worktree:")) continue;
    roots.add(link.storage === "private" ? join(privateStateRoot(catalog, link.key as WorktreeKey), "agent-tmp")
      : join(dirname(link.file), "scratch"));
  }
  for (const scratch of roots) {
    if ((await inspectBackgroundScratch(sessionId, scratch, true)).length) return runningJobs;
  }
  if (remoteUnknown) warnRemote?.();
}

type CheckedHome = { kind: "homed"; home: RunningHome } | { kind: "unhomed" };

function sameCheckedHome(current: CheckedHome | null, expected: CheckedHome): boolean {
  if (!current) return false;
  return expected.kind === "unhomed" ? current.kind === "unhomed"
    : current.kind === "homed" && sameManagedHome(current.home, expected.home);
}

type PendingMove = {
  checkedHome: CheckedHome;
  sessionId: SessionId;
  sourceMachine: MachineId;
  file: string;
  destinationMachine: MachineId;
  phase: "queued" | "ended" | "submitting";
};

export function registerSelfMove(pi: ExtensionAPI, inspectAdmission: () => Admission, invokeHerdr: typeof invokeCli) {
  const root = paths.globalRoot;
  let pending: PendingMove | undefined;
  let generation = 0;
  const reset = () => { ++generation; pending = undefined; };
  const sessionMatches = (ctx: ExtensionContext, id: SessionId, file: string) =>
    ctx.sessionManager.getSessionId() === id && ctx.sessionManager.getSessionFile() === file;

  async function canStopUnhomed(ctx: ExtensionContext, signal?: AbortSignal): Promise<boolean> {
    const address = process.env.HC_TERMINAL_ID;
    if (ctx.mode !== "tui" || !ctx.hasUI || !address || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(address)) return false;
    try {
      const { binary, env } = localHerdrConnection(root);
      const pane = object(await invokeHerdr(binary, ["get", address, "--json"], env, undefined, undefined, { timeoutMs: 5_000, signal }));
      if (pane.address !== address || pane.state !== "live") return false;
      if (pane.pid === process.pid) return true;
      if (typeof pane.pid !== "number" || !Number.isSafeInteger(pane.pid) || pane.pid <= 1) return false;
      const id = ctx.sessionManager.getSessionId(), lockRoot = join(root, "herdr");
      const lock = await inspectIdLock(lockRoot, id), birth = processStartIdentity(process.pid);
      if (!lock || lock.pendingOperationId !== null || lock.identity.pid !== process.pid || !birth ||
          lock.identity.startIdentity !== birth || bootIdChanged(lock.bootId, await localBootId())) return false;
      const tree = await localProcessTree(pane.pid, { verifyAncestry: true, targetPid: process.pid, allowSelf: true });
      const current = await inspectIdLock(lockRoot, id);
      return tree.descendants.some(child => child.pid === process.pid && child.startIdentity === birth && child.ancestryVerified !== false) &&
        current?.pendingOperationId === null && current.identity.pid === process.pid && current.identity.startIdentity === birth &&
        current.bootId === lock.bootId && processStartIdentity(process.pid) === birth;
    } catch { return false; }
  }

  async function check(config: RoamConfig, sessionId: SessionId, expected?: CheckedHome, warnRemote?: () => void) {
    let catalog: Db | undefined;
    try {
      catalog = readDb(join(root, "spider.db"));
      if (!catalog || !catalog.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND machine_id=? AND (store_key='global' OR store_key IS NULL)").get(config.machineId))
        return unavailable;
      const db = catalog;
      const localHome = (): CheckedHome | null => {
        const { kind, home: admitted } = inspectAdmission();
        if (kind !== "ordinary") return null;
        const record = readExactHome(db, sessionId);
        if (record.kind === "absent") return admitted === null ? { kind: "unhomed" } : null;
        const home = record.home;
        return home?.state === "running" && home.machineId === config.machineId &&
          admitted?.sessionId === home.sessionId && admitted.machineId === home.machineId && admitted.epoch === home.epoch &&
          admitted.moveId === home.moveId && "state" in admitted && admitted.state === "running" ? { kind: "homed", home } : null;
      };
      const checkedHome = localHome();
      if (!checkedHome || expected && !sameCheckedHome(checkedHome, expected)) return expected ? homeChanged : notLocal;
      const blocked = await checkWork(catalog, root, sessionId, config, warnRemote);
      if (blocked) return blocked;
      return sameCheckedHome(localHome(), checkedHome) ? { checkedHome } : homeChanged;
    } catch { return unavailable; }
    finally { catalog?.close(); }
  }

  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.on("agent_end", (_event, ctx) => {
    if (pending?.phase === "queued" && sessionMatches(ctx, pending.sessionId, pending.file)) pending.phase = "ended";
  });
  pi.on("before_agent_start", (_event, ctx) => {
    if (pending?.phase !== "submitting" || !sessionMatches(ctx, pending.sessionId, pending.file)) return;
    ctx.abort();
    warnMove(ctx, "This session is moving. Check spider roam status before starting more work.");
  });
  pi.on("agent_settled", async (event, ctx) => {
    const move = pending;
    if (!move || move.phase === "submitting") return;
    const { checkedHome, sessionId, sourceMachine, file, destinationMachine } = move;
    if (event.aborted || move.phase !== "ended" || !sessionMatches(ctx, sessionId, file)) { pending = undefined; return; }
    move.phase = "submitting";
    const warn = (message: string) => { if (pending === move) warnMove(ctx, message); };
    try {
      const config = readLocalIdentity(root);
      const checked = config.enabled && config.role === "hub" && config.machineId === sourceMachine &&
        resolveControlMachine(destinationMachine, config) === destinationMachine ? await check(config, sessionId, checkedHome) : homeChanged;
      if (pending !== move) return;
      if ("error" in checked || !ctx.isIdle() || ctx.hasPendingMessages() || !sessionMatches(ctx, sessionId, file)) {
        warn("error" in checked ? checked.error : "Self-move cancelled because the session is no longer idle.");
        pending = undefined;
        return;
      }
      // Relocate stops this process. Do not keep a Pi lifecycle hook waiting
      // for a hub reply that depends on Pi finishing its shutdown.
      void requestV0Services(root).relocate({ sessionId, destinationMachine }).then(result => {
        if (!result.ok) warn(`${result.refusal.message} ${result.refusal.nextStep}`);
      }, error => {
        warn(error instanceof V0SessionCallError && error.submission === "unknown"
          ? "The move outcome is unknown. Check spider roam status before retrying."
          : "Could not contact the Mac hub. Run spider roam doctor before trying again.");
      }).finally(() => { if (pending === move) pending = undefined; });
    } catch {
      warn(unavailable.error);
      if (pending === move) pending = undefined;
    }
  });

  return async function request(args: SpiderArgs, ctx: ExtensionContext, signal?: AbortSignal): Promise<SelfMoveRefusal | SelfMoveQueued> {
    if (process.env.PI_SUBAGENT_CHILD === "1" || !["tui", "rpc"].includes(ctx?.mode) || ctx.isIdle())
      return refusal("not-active-session", "Only a running top-level Pi session can ask to move itself after the turn.");
    const id = ctx.sessionManager.getSessionId(), file = ctx.sessionManager.getSessionFile();
    if (!file) return notLocal;
    const control = typeof args.to === "string" && parseV0Control(["roam", "relocate", id, args.to]);
    if (!control || control.kind !== "relocate" || control.check || !control.machine ||
        args.id !== undefined || args.session !== undefined || args.cwd !== undefined || args.on !== undefined)
      return refusal("invalid-arguments", "Pass only the destination machine in to. The request moves the calling session.");
    const sessionId = control.session as SessionId;
    let config: RoamConfig;
    try { config = readLocalIdentity(root); } catch { return notLocal; }
    if (config.role === "box") {
      const label = (config.intercom.machineAlias ?? localMachineLabel()).replace(/[\p{C}\u2028\u2029]/gu, "?").slice(0, 128);
      return refusal("mac-hub-required", `This session is on ${label}. Move it from the Mac: spider roam relocate ${sessionId} ${control.machine}.`);
    }
    if (!config.enabled) return refusal("roaming-disabled", "Enable roaming on the Mac before asking to move this session.");
    const destinationMachine = resolveControlMachine(control.machine, config);
    if (!destinationMachine || destinationMachine === config.machineId)
      return refusal("invalid-destination", "Choose a configured destination other than this Mac.");
    if (pending) return refusal("move-already-requested", "A self-move is already queued or in progress.");
    const ticket = generation;
    const ended = () => ticket !== generation || signal?.aborted;
    const changed = () => refusal("session-changed", "The session changed before the move could be queued.");
    const checked = await check(config, sessionId, undefined, () => warnMove(ctx, "A remote job is disconnected or its result is unknown. Its completion notice may be delayed."));
    if (ended()) return changed();
    if ("error" in checked) return checked;
    if (checked.checkedHome.kind === "unhomed") {
      const canStop = await canStopUnhomed(ctx, signal);
      if (ended()) return changed();
      if (!canStop) return paneRequired;
    }
    if (ctx.isIdle() || !sessionMatches(ctx, sessionId, file)) return changed();
    if (pending) return refusal("move-already-requested", "A self-move is already queued or in progress.");
    if (checked.checkedHome.kind === "unhomed") {
      try {
        const project = resolveSessionRunProject(ctx.cwd, sessionId);
        if (project.storage !== "native") return notLocal;
        openSessionRunDb(ctx.cwd, sessionId, project, "write", ctx).db.close();
        openForWrite(project, "repo", sessionId).close();
      } catch { return unavailable; }
    }
    pending = { checkedHome: checked.checkedHome, sessionId, sourceMachine: config.machineId, file, destinationMachine, phase: "queued" };
    return { text: `Move to ${control.machine} queued for after this turn.`, details: { queued: true, destinationMachine } };
  };
}
