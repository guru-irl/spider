import { appendRunEvent, openForWrite, openProjectReadOnly, type Db } from "@spider/db-core";
import { existsSync } from "node:fs";
import { routedProject } from "../routed-project";
import { sendIntercom } from "../intercom";
import { getChild } from "../coordinators";
import { isLocalRun } from "../roam-origin";
import type { SteerAck } from "../rpc-child";
import { isSlashCommand } from "../steer-text";
import { isTerminalRunStatus } from "../run-store";

interface TargetRun { id: string; name: string | null; agent: string; status: string; session_id: string; child_mode: string; intercom_session: string | null; }
function childTarget(db: Db | undefined, target: string, sessionId: string): TargetRun[] {
  if (!db) return [];
  const prefix = /^[a-f0-9][a-f0-9-]{3,35}$/i.test(target) ? `${target}%` : null;
  const rows = db.prepare(
    "SELECT id,name,agent,status,session_id,child_mode,intercom_session FROM runs WHERE id=? OR (? IS NOT NULL AND id LIKE ?) " +
    "OR (session_id=? AND lower(name)=lower(?))",
  ).all(target, prefix, prefix, sessionId, target) as TargetRun[];
  const exact = rows.find(r => r.id === target);
  return exact ? [exact] : rows;
}

type RunLabel = { runId: string; runName?: string };
const labelFor = (run: TargetRun): RunLabel => ({ runId: run.id, ...(run.name?.trim() ? { runName: run.name } : {}) });
const SLASH_REFUSAL = "Reply text starting with '/' can be expanded by the child as a skill or prompt template, or invoke an extension command; RPC has no literal-text option. Rephrase so it does not start with '/'.";
const MAX_STEER_BYTES = 16 * 1024;

type Delivery = NonNullable<SteerAck["delivery"]>;
type OwnedDisposition = { [D in Delivery]: {
  delivery: D;
  accepted: D extends "refused" | "no reply yet, delivery unknown" ? false : true;
  delivered: D extends "delivered" ? true : false;
} }[Delivery];
export type OwnedSteerReply = OwnedDisposition & Partial<RunLabel> & Omit<SteerAck, keyof OwnedDisposition | "queued"> & {
  queued: boolean; recipientAcknowledged: false; warning?: string;
};
export interface OwnedSteerContext { db?: Db; sessionId: string; isCurrent?(): boolean; openEventWriter?(): Db }
interface OwnedSteerResult { content: string; isError: boolean; details: OwnedSteerReply }

function refusedSteer(error: string, label?: RunLabel): OwnedSteerResult {
  return { content: `Message refused: ${error}`, isError: true,
    details: { error, accepted: false, delivered: false, queued: false, delivery: "refused", recipientAcknowledged: false, ...label } };
}
function runSteerBlock(db: Db, run: TargetRun): string | undefined {
  if (!isLocalRun(db, run.id)) return `Subagent ${run.id} is history from another machine.`;
  if (isTerminalRunStatus(run.status)) return `Subagent ${run.id} is ${run.status}. Messaging cannot resume it. Start a fresh run with the corrected brief.`;
  if (run.status !== "running" && run.status !== "waiting") return `Subagent ${run.id} is ${run.status}. It cannot accept a reply.`;
  if (run.child_mode !== "rpc") return `Subagent ${run.id} is a one-shot headless print-mode child. Messages cannot steer it. Cancel and confirm termination before starting a new run.`;
}
function recordSteer(db: Db, run: TargetRun, text: string, payload: { delivery: string } & Record<string, unknown>, openEventWriter?: () => Db): string | undefined {
  let writer: Db | undefined;
  try {
    writer = openEventWriter?.() ?? db;
    writer.openForWrite?.();
    appendRunEvent(writer, { runId: run.id, sessionId: run.session_id, ts: Date.now(), type: "steer", summary: `Steer ${payload.delivery}: ${text}`, payload });
  }
  catch { return "The steer transport result is unchanged, but its run event could not be recorded."; }
  finally { if (writer && writer !== db) writer.close(); }
}


/** Send to an exact run in its active owning session. Never resolve a peer or a run prefix. */
export async function steerOwnedRun(runId: string, text: string, ctx: OwnedSteerContext): Promise<OwnedSteerResult> {
  let label: RunLabel = { runId };
  const refuse = (error: string) => refusedSteer(error, label);
  try {
    if (ctx.isCurrent?.() === false) return refuse("The owning session is no longer active.");
    const db = ctx.db;
    const run = db?.prepare("SELECT id,name,agent,status,session_id,child_mode,intercom_session FROM runs WHERE id=? AND session_id=?")
      .get(runId, ctx.sessionId) as TargetRun | undefined;
    if (!db || !run || !ctx.sessionId) return refuse("Run is not owned by this session.");
    label = labelFor(run);
    const blocked = runSteerBlock(db, run);
    if (blocked) return refuse(blocked);
    if (!text.trim()) return refuse("Steer text must not be blank.");
    if (Buffer.byteLength(text, "utf8") > MAX_STEER_BYTES) return refuse("Steer text exceeds 16 KiB.");
    if (isSlashCommand(text)) {
      recordSteer(db, run, text, { accepted: false, delivered: false, delivery: "refused", error: SLASH_REFUSAL }, ctx.openEventWriter);
      return refuse(SLASH_REFUSAL);
    }
    const child = getChild(ctx.sessionId, run.id);
    if (!child?.steer || child.cancellationReason || (run.status === "waiting" && child.isAttached?.() === false)) return refuse(`Subagent ${run.id} has no live RPC pipe in its owning session. Check whether it is still attached to this session.`);
    const ack = await child.steer(text);
    const delivery = ack.delivery === "consumed by an extension, not delivered" ? ack.delivery : ack.delivered ? "delivered" : ack.delivery === "no reply yet, delivery unknown" ? ack.delivery : ack.accepted || ack.childAccepted ? "accepted but not confirmed" : "refused";
    const warning = recordSteer(db, run, text, { transport: "rpc", ...ack, delivery }, ctx.openEventWriter);
    const savedStatus = () => {
      try { return (db.prepare("SELECT status FROM runs WHERE id=?").get(run.id) as { status: string } | undefined)?.status; }
      catch { return undefined; } // The message may already be written, so a closed database must not read as a refusal.
    };
    const retryHint = () => savedStatus() === "waiting" ? " The child is waiting for your reply. Send another reply, or use spider kill to stop it." : "";
    if (delivery === "refused") {
      const error = ack.error?.startsWith("Not sent:")
        ? `Steer to Subagent ${run.id} was not sent: ${ack.error.slice("Not sent:".length).trim()}`
        : `Subagent ${run.id} did not confirm steering acceptance: ${ack.error ?? "unconfirmed"}`;
      return refuse(error + retryHint());
    }
    const queuedGuidance = delivery === "accepted but not confirmed" && ack.queued && !ack.error
      ? " It is queued in the child. pi delivers it at the child's next turn boundary unless the run ends first. The final state appears in the run's events and completion summary; do not resend."
      : "";
    const status = delivery === "no reply yet, delivery unknown" ? savedStatus() : undefined;
    const guidance = delivery === "consumed by an extension, not delivered"
      ? ` The input was consumed in the child, not delivered to the model.${retryHint()}`
      : delivery !== "no reply yet, delivery unknown" ? queuedGuidance
      : status === "cancelled" ? " The run was cancelled. Make sure that it has stopped before you start a new one."
      : isTerminalRunStatus(status) ? ` The run has ended (saved status: ${status}). Start a fresh run if the instruction still matters.`
      : ` The saved run status is ${status ?? "unavailable"}; do not resend.`;
    return { content: `Message to child ${run.id}: ${delivery}.${guidance}${ack.transformed ? " Child input transformed the text." : ""}${ack.error ? ` ${ack.error}` : ""}`, isError: false,
      details: { ...ack, ...label, accepted: delivery !== "no reply yet, delivery unknown", delivered: ack.delivered === true, queued: ack.queued === true && !ack.error, delivery, recipientAcknowledged: false, ...(warning ? { warning } : {}) } as OwnedSteerReply };
  } catch (error) {
    return refuse(`message failed: ${String((error as Error)?.message ?? error)}`);
  }
}

/** Peer transport resolves its route before persistence. Live RPC children use their owner's stdin directly. */
export function makeMessageHandler(): (args: any, ctx: any) => Promise<{ content: string; isError: boolean; details: any }> {
  return async function messageHandler(args: any, ctx: any) {
    let runLabel: RunLabel | undefined;
    const refuse = (error: string) => refusedSteer(error, runLabel);
    let remoteDb: Db | undefined;
    let openEventWriter: (() => Db) | undefined;
    try {
      const to = typeof args.to === "string" ? args.to.trim() : "";
      if (!to || typeof args.message !== "string" || !args.message.trim()) throw new Error("message requires a non-empty session or run target and message");
      let eventDb: Db = ctx.db;
      let matches = childTarget(ctx.db, to, ctx.sessionId ?? "");
      if (matches.length === 0 && ctx.globalDb) {
        const prefix = /^[a-f0-9][a-f0-9-]{3,35}$/i.test(to) ? `${to}%` : null;
        const routes = ctx.globalDb.prepare("SELECT run_id, db_path FROM run_routes WHERE run_id=? OR (? IS NOT NULL AND run_id LIKE ?)")
          .all(to, prefix, prefix) as Array<{ run_id: string; db_path: string }>;
        const exact = routes.find(r => r.run_id === to);
        const selected = exact ? [exact] : routes;
        if (selected.length > 1) return refuse(`Target '${to}' matches multiple subagent runs. Use a full run ID.`);
        if (selected.length === 1) {
          const route = selected[0];
          runLabel = { runId: route.run_id };
          if (!existsSync(route.db_path)) return refuse(`Subagent ${route.run_id}'s owning database is unavailable; steering was not attempted.`);
          const project = routedProject(ctx.globalDb, route.db_path);
          if (!project) return refuse(`Subagent ${route.run_id}'s owning project cannot be verified; steering was not attempted.`);
          remoteDb = openProjectReadOnly(project);
          if (!remoteDb) return refuse(`Subagent ${route.run_id}'s owning database is unavailable; steering was not attempted.`);
          eventDb = remoteDb;
          openEventWriter = () => openForWrite(project, "worktree");
          matches = childTarget(remoteDb, route.run_id, ctx.sessionId ?? "");
          if (matches.length === 0) return refuse(`Subagent ${route.run_id}'s launch record is unavailable; steering was not attempted.`);
        }
      }
      let destination = to;
      let run: TargetRun | undefined;
      if (matches.length > 1) return refuse(`Target '${to}' matches multiple subagent runs. Use a full run ID.`);
      if (matches.length === 1) {
        run = matches[0];
        runLabel = labelFor(run);
        if (run.session_id === ctx.sessionId) return await steerOwnedRun(run.id, args.message, { db: eventDb, sessionId: ctx.sessionId, openEventWriter });
        const blocked = runSteerBlock(eventDb, run);
        if (blocked) return refuse(blocked);
        if (run.status === "waiting") return refuse(`Subagent ${run.id} is waiting for a reply from its owning session ${run.session_id}.`);
        if (isSlashCommand(args.message)) {
          recordSteer(eventDb, run, args.message, { accepted: false, delivered: false, delivery: "refused", error: SLASH_REFUSAL }, openEventWriter);
          return refuse(SLASH_REFUSAL);
        }
        if (!run.intercom_session) return refuse(`This run is owned by session ${run.session_id}; steer it from there, or check bundled intercom readiness.`);
        destination = run.intercom_session;
      }
      const res = await sendIntercom(ctx.pi, ctx.globalDb, {
        to: destination, message: args.message, fromSession: ctx.sessionId,
        kind: args.kind, timeoutMs: args.timeoutMs, ephemeral: !!run,
      });
      const warning = run && recordSteer(eventDb, run, args.message, { transport: "intercom", ...res, accepted: res.acceptance.accepted, delivered: false, delivery: res.delivered ? "accepted but not confirmed" : res.deliveryState === "unknown" && !res.brokerRefused ? "no reply yet, delivery unknown" : "refused" }, openEventWriter);
      if (run && (res.timedOut || res.deliveryState === "unknown" && !res.brokerRefused)) return { content: `Message to child ${run.id}: no reply yet, delivery unknown. The steer may still be delivered; do not resend. ${res.error ?? ""}`, isError: false,
        details: { ...res, accepted: res.acceptance.accepted, delivered: false, delivery: "no reply yet, delivery unknown", ...runLabel, ...(warning ? { warning } : {}) } };
      if (run && res.delivered) return { content: `Message to child ${run.id}: accepted but not confirmed. Broker acceptance is not evidence of conversation entry.`, isError: false,
        details: { ...res, accepted: true, delivered: false, delivery: "broker-accepted", ...runLabel, ...(warning ? { warning } : {}) } };
      if (!run && res.delivery === "unknown") return { content: `Message to ${destination}: delivery is unknown. ${res.acceptance.accepted ? "Durable acceptance is known; do not resend." : "Acceptance is unconfirmed; do not resend with a new message ID."}`, isError: false, details: res };
      if (!run && res.delivery === "failed") return { content: `Message to ${destination} was refused. ${res.error ?? "No message was accepted."}`, isError: true, details: res };
      if (!run && res.delivery === "queued" && res.mirrorId === undefined && res.acceptance.accepted) return { content: `Message durably queued for ${destination}; conversation entry is unconfirmed.`, isError: false, details: res };
      if (res.delivered) {
        return { content: `Broker accepted the message for ${destination}; recipient acknowledgement is unconfirmed.${res.error ? ` ${res.error}` : ""}`, isError: false, details: { ...res, ...(warning ? { warning } : {}) } };
      }
      if (run) {
        const failure = refuse(`${res.brokerRefused ? "The broker did not accept" : "The broker has not confirmed acceptance of"} the steer for child ${run.id}. ${res.error ?? "No broker delivery confirmation."} Steer from its owning session.`);
        return { ...failure, details: { ...res, ...failure.details } };
      }
      return { content: `message queued for ${destination}; ${res.brokerRefused ? "delivery was not accepted by the broker" : "delivery is unconfirmed"}. ${res.error ?? "No broker delivery confirmation."}`, isError: false, details: res };
    } catch (err: unknown) {
      const error = String((err as Error)?.message ?? err);
      return refuse(`message failed: ${error}`);
    } finally {
      remoteDb?.close();
    }
  };
}
