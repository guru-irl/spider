import { randomUUID } from "node:crypto";
import { appendRunEvent, bus } from "@spider/db-core";
import type { Db, RunEvent } from "@spider/db-core";
import { AssignmentRefused, RunStore, warnAssignmentRefused, type RunRow } from "./run-store";
import { emitHandoff } from "./run-events";
import { checkedLaunch, exactAssignment } from "./worker-policy";
import type { PipelineStage, RunPipelineArgs } from "./schemas";

/**
 * First-class pipeline auto-wake coordinator for `run {pipeline, handoff:"intercom"}`.
 * Spawns stage 0 async, then advances stage-by-stage when the previous stage's run
 * reaches a terminal status on the bus: records a `handoff` run_event edge and
 * spawns a fresh child pre-wired with the prior result as {previous}/{handoff}.
 * `handoff:"intercom"` remains accepted for compatibility. The expanded task is
 * the actual handoff; a duplicate broker message is not needed. Cancellation
 * ends the pipeline without launching another stage. No blocking wait.
 *
 * NOTE: `stage.count > 1` fan-out (advance only when ALL N terminal) and
 * `wakeOn:"accepted"` (acceptance ledger, Phase 8) are deferred — the single-worker
 * path is implemented; `wakeOn:"accepted"` is treated as `"done"`.
 */
/** Shown to the parent in the stage's completion notice (see makeAsyncNotifier). */
export const PIPELINE_RELOAD_NOTE = "Pipeline stopped after this stage because the extension reloaded; the remaining stages were not started. Re-dispatch them to continue.";

export class PipelineCoordinator {
  private off: (() => void) | null = null;
  private stageIndex = 0;
  private pipelineId = randomUUID();
  private stages: PipelineStage[] = [];
  private lastRun: RunRow | null = null;
  private baseTask = "";
  constructor(private deps: { db: Db; globalDb: Db; store: RunStore; runner: any; pi: any; sessionId: string; onDispose?: () => void }) {}

  private interpolate(tmpl: string, previous: string): string {
    return tmpl.replace(/\{task\}/g, this.baseTask).replace(/\{previous\}/g, previous).replace(/\{handoff\}/g, previous);
  }

  start(args: RunPipelineArgs): { pipelineId: string; firstRunId: string } {
    this.stages = args.pipeline;
    this.stageIndex = 0;
    this.baseTask = args.pipeline[0]?.task ?? "";
    try {
      const first = this.spawnStage(0, "");
      if (!this.lastRun) return { pipelineId: this.pipelineId, firstRunId: first.id };
      this.off = bus.on((e: RunEvent) => {
        if (e.type !== "status") return;
        const status = (e.payload as any)?.status;
        if (e.runId && e.runId === this.lastRun?.id && (status === "done" || status === "failed" || status === "cancelled")) {
          this.onRunTerminal(e.runId);
        }
      });
      return { pipelineId: this.pipelineId, firstRunId: first.id };
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private spawnStage(index: number, previous: string): RunRow {
    const stage = this.stages[index];
    const task = this.interpolate(stage.task ?? (index === 0 ? "{task}" : "{previous}"), previous);
    const parentRunId = this.lastRun?.id;
    const row: RunRow = this.deps.runner.runAsync({
      binding: stage.ledger && { stageId: `stage-${index}`, target: stage.ledger },
      agent: stage.agent, role: stage.role, name: stage.name, task, model: stage.model, thinking: stage.thinking, skill: stage.skill,
      ...checkedLaunch(stage), context: stage.context ?? "fresh", phase: stage.phase ?? `stage-${index}`, parentRunId,
      orchestratorTarget: undefined, intercomSessionName: undefined, async: true,
    });
    // Launch failure was already published before this row could become
    // the active stage. Only later child failures should advance a checked run.
    if (stage[exactAssignment] && row.status === "failed") {
      this.dispose();
      return row;
    }
    this.lastRun = row;
    this.stageIndex = index;
    return row;
  }

  onRunTerminal(runId: string): void {
    const finished = this.deps.store.get(runId);
    const nextIndex = this.stageIndex + 1;
    if (!finished || finished.status === "cancelled" || nextIndex >= this.stages.length) { this.dispose(); return; }
    const previous = finished.result ?? "";
    const nextStage = this.stages[nextIndex];
    let next: RunRow;
    try {
      // Spawn first so the durable handoff edge can identify the new process.
      next = this.spawnStage(nextIndex, previous);
    } catch (error) {
      this.dispose();
      if (error instanceof AssignmentRefused) {
        warnAssignmentRefused(this.deps.db, finished, "pipeline", nextIndex + 1);
        return;
      }
      throw error;
    }
    emitHandoff(this.deps.db, { runId: finished.id, sessionId: this.deps.sessionId, toRunId: next.id, phase: nextStage.phase, summary: `${finished.role ?? finished.agent}\u2192${nextStage.role ?? nextStage.agent}` });
  }

  pending(): { pipelineId: string; sessionId: string } | undefined {
    if (!this.off || !this.lastRun || this.stageIndex + 1 >= this.stages.length) return undefined;
    const status = this.deps.store.get(this.lastRun.id)?.status;
    if (status !== "done" && status !== "failed") return undefined;
    return { pipelineId: this.pipelineId, sessionId: this.deps.sessionId };
  }

  isActive(): boolean { return this.off !== null; }

  dispose(): void {
    this.off?.(); this.off = null;
    this.stages = []; this.lastRun = null; this.baseTask = "";
    const onDispose = this.deps.onDispose;
    this.deps.onDispose = undefined;
    onDispose?.();
  }

  /** Reload ends coordination (the coordinator is activation-local). The in-flight stage child
   *  keeps running and notifies, but later stages will not start: say so on its run. */
  abandonForReload(): void {
    const stage = this.lastRun;
    if (this.off && stage && this.stageIndex + 1 < this.stages.length) {
      try {
        appendRunEvent(this.deps.db, { runId: stage.id, sessionId: this.deps.sessionId, ts: Date.now(), type: "warning",
          summary: PIPELINE_RELOAD_NOTE, payload: { reload: true, message: PIPELINE_RELOAD_NOTE } });
      } catch { /* best-effort diagnostic */ }
    }
    this.dispose();
  }
}
