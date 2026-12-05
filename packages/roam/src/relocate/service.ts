import { decodeBoxToHubLinkOperation, type LinkResult } from "@spider/intercom/roam-link";
import { V0_INTERCOM_BYTES, V0_INTERCOM_MS } from "@spider/intercom/roam-v0";
import type { LinkDispatchOperation } from "./intercom";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { isMoveProgress, type MoveProgress } from "../../../herdr/assets/shared/feed.js";
import { assertTestConfigPath } from "@spider/db-core";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import type { ApplyReceipt, MachineId } from "@spider/db-core/roam/types";
import { validUnicode } from "@spider/db-core/roam/hlc";
import type { Outcome } from "../contracts";
import { isMachineId } from "../machine-id";
import { privateDirectory } from "../staging";
import { decodeManagedHome } from "./home";
import { assertPrivateV0Socket, v0SocketPath } from "./control-socket";
import { MOVE_PROGRESS_KIND, requestMoveProgress } from "./move-progress-client";
import { MOVE_PRESENTATION_KIND, isPresentationMoveId, type ConfirmedMoveArrival, type MovePresentationRequest } from "./move-presentation-client";
import { isConfigReviewGeneration, parseWorkspaceConfigHold } from "./project-config";
import type { SettledRelocateOutcome } from "./relocate";
import { isOperationId, isSettleOutcome, type SettleOutcome } from "./operation-settlement";
import type { RelocateRequest, SessionId, SetHomeRequest, SettledHome, V0ControlServices, V0Result } from "./types";
import type { SessionOutcome, SessionStatus, StartRequest, StopRequest } from "./session-stop-types";

export async function runV0Service(start: () => Promise<{ stop(): Promise<void> }>): Promise<void> {
  let signal!: () => void;
  const stopped = new Promise<void>(done => { signal = done; });
  process.once("SIGTERM", signal); process.once("SIGINT", signal);
  let service: { stop(): Promise<void> } | undefined;
  try { service = await start(); await stopped; }
  finally {
    process.off("SIGTERM", signal); process.off("SIGINT", signal);
    await service?.stop();
  }
}

const MAX_REQUEST = 32 * 1024, MAX_REPLY = 1024 * 1024;
// Only the canonical link client may use the higher intercom frame bound.
const INTERCOM_PREFIX = Buffer.from('{"version":1,"kind":"intercom-link","request":');
const CONTROL_TIMEOUT = 30 * 60_000;
type SyncRequest = { machineId?: MachineId };
export type V0SyncOutcome = Outcome<{ outcomes: readonly Outcome<ApplyReceipt>[] }>;
export type V0PlacementControlServices = Omit<V0ControlServices, "relocate" | "setHome"> & {
  relocate(request: RelocateRequest, requestId?: string): Promise<SettledRelocateOutcome>;
  setHome(request: SetHomeRequest): Promise<V0Result<SettledHome>>;
};
export type V0HubControlServices = V0PlacementControlServices & { sync(request: SyncRequest): Promise<V0SyncOutcome> };
export interface V0IntercomControl {
  intercomDispatch(request: LinkDispatchOperation, signal: AbortSignal): Promise<LinkResult>;
  intercomGeneration(machineId: string): string | null;
}
export interface V0SettlementControl {
  settle(request: { operationId: string }): SettleOutcome;
}
export interface V0ProgressControl {
  moveProgress(): readonly MoveProgress[];
  moveProgressForRequest?(requestId: string): MoveProgress | undefined;
}
export interface V0PresentationControl {
  movePresentation(request: MovePresentationRequest): readonly ConfirmedMoveArrival[];
}
export interface V0SessionControlServices {
  stop(request: StopRequest): Promise<SessionOutcome>;
  start(request: StartRequest): Promise<SessionOutcome>;
  sessionStatus(request: { sessionId: SessionId }): Promise<SessionStatus>;
}
export type V0MoveStatus = { requestId: string; moveId: string | null; step?: string; reasonCode?: string } & (
  { state: "running"; outcome: null } | { state: "settled"; outcome: "relocated" | "undone" | "already-home" | "failed" });
export interface V0TrackedRelocateClient {
  relocateTracked(request: RelocateRequest): Promise<SettledRelocateOutcome>;
  moveStatus(request: { requestId: string }): Promise<V0MoveStatus | null>;
}
export class V0RelocateRunning extends Error {
  constructor(readonly status: Extract<V0MoveStatus, { state: "running" }>) {
    super("The move is still running");
  }
}
class V0ControlTimeout extends Error {}
class V0TrackingUnsupported extends Error {}
export class V0SessionCallError extends Error {
  constructor(readonly submission: "not-sent" | "unknown", cause: unknown) {
    super(submission === "not-sent" ? "V0 session request was not sent" : "V0 session request outcome is unknown", { cause });
    this.name = "V0SessionCallError";
  }
}

function syncCode(outcomes: readonly Pick<Outcome<ApplyReceipt>, "code">[]): V0SyncOutcome["code"] {
  return outcomes.some(row => row.code === 3) ? 3 : outcomes.some(row => row.code === 1) ? 1 : outcomes.some(row => row.code === 2) ? 2 : 0;
}
export function summarizeSync(outcomes: readonly Outcome<ApplyReceipt>[]): V0SyncOutcome {
  const code = syncCode(outcomes);
  return { code, reason: code === 0 ? "Synchronization complete" : "Synchronization needs attention", operationId: "", home: null,
    epoch: null, repairCommand: null, value: { outcomes } };
}

const text = (value: unknown): value is string => validUnicode(value) && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function socketPath(root: string): string {
  const path = v0SocketPath(root); assertTestConfigPath(path);
  return path;
}
export async function probeV0Control(root: string, timeoutMs: number): Promise<boolean> {
  const path = socketPath(root);
  try { if (!lstatSync(path).isSocket()) return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  return new Promise<boolean>(done => {
    const socket = createConnection(path);
    const finish = (available: boolean) => { socket.destroy(); done(available); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}
function decode(bytes: Buffer): unknown { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
type Request = { version: 1; kind: "relocate"; request: RelocateRequest } | { version: 1; kind: "set-home"; request: SetHomeRequest }
  | { version: 1; kind: "settle"; request: { operationId: string } }
  | { version: 1; kind: "relocate-tracked"; request: RelocateRequest & { requestId: string } }
  | { version: 1; kind: "move-status"; request: { requestId: string } }
  | { version: 1; kind: "sync"; request: SyncRequest } | { version: 1; kind: "stop"; request: StopRequest }
  | { version: 1; kind: "start"; request: StartRequest } | { version: 1; kind: "session-status"; request: { sessionId: SessionId } }
  | { version: 1; kind: typeof MOVE_PROGRESS_KIND; request: Record<string, never> }
  | { version: 1; kind: typeof MOVE_PRESENTATION_KIND; request: MovePresentationRequest }
  | { version: 1; kind: "intercom-link"; request: LinkDispatchOperation }
  | { version: 1; kind: "intercom-link-generation"; request: { machineId: string } };
const sessionId = (value: unknown): value is SessionId => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function parse(bytes: Buffer): Request {
  const value = decode(bytes);
  if (!object(value) || value.version !== 1 || Object.keys(value).length !== 3 || !object(value.request)) throw new Error("Invalid v0 control");
  const r = value.request;
  if (value.kind === "intercom-link") {
    const request = decodeBoxToHubLinkOperation(r);
    if (request?.kind === "deliver" || request?.kind === "lookup") return { version: 1, kind: value.kind, request };
    throw new Error("Invalid intercom operation");
  }
  if (value.kind === "intercom-link-generation") {
    if (!exactKeys(r, ["machineId"]) || !isMachineId(r.machineId)) throw new Error("Invalid intercom destination");
    return { version: 1, kind: value.kind, request: { machineId: r.machineId } };
  }
  if (value.kind === MOVE_PROGRESS_KIND) {
    if (!exactKeys(r, [])) throw new Error("Invalid move progress request");
    return { version: 1, kind: MOVE_PROGRESS_KIND, request: {} };
  }
  if (value.kind === MOVE_PRESENTATION_KIND) {
    const { moveId, includeUndone } = r;
    if (Object.keys(r).some(key => key !== "moveId" && key !== "includeUndone") ||
        moveId !== undefined && !isPresentationMoveId(moveId) || includeUndone !== undefined && includeUndone !== true)
      throw new Error("Invalid move presentation request");
    return { version: 1, kind: MOVE_PRESENTATION_KIND, request: { moveId, includeUndone } };
  }
  if (value.kind === "relocate-tracked") {
    if (!exactKeys(r, ["requestId", "sessionId", "destinationMachine"]) || !isRoamUuid(r.requestId) ||
        !sessionId(r.sessionId) || !isMachineId(r.destinationMachine)) throw new Error("Invalid tracked relocation");
    return { version: 1, kind: "relocate-tracked", request: { requestId: r.requestId, sessionId: r.sessionId, destinationMachine: r.destinationMachine } };
  }
  if (value.kind === "move-status") {
    if (!exactKeys(r, ["requestId"]) || !isRoamUuid(r.requestId)) throw new Error("Invalid move status request");
    return { version: 1, kind: "move-status", request: { requestId: r.requestId } };
  }
  if (value.kind === "settle") {
    if (!exactKeys(r, ["operationId"]) || !isOperationId(r.operationId)) throw new Error("Invalid operation ID");
    return { version: 1, kind: "settle", request: { operationId: r.operationId } };
  }
  if (value.kind === "sync") {
    const keys = Object.keys(r);
    if (keys.length === 0) return { version: 1, kind: "sync", request: {} };
    if (keys.length === 1 && keys[0] === "machineId" && isMachineId(r.machineId))
      return { version: 1, kind: "sync", request: { machineId: r.machineId } };
    throw new Error("Invalid v0 sync target");
  }
  if (value.kind === "session-status") {
    if (!exactKeys(r, ["sessionId"]) || !sessionId(r.sessionId)) throw new Error("Invalid session status request");
    return value as Request;
  }
  if (value.kind === "stop" || value.kind === "start") {
    const keys = ["operationId", "sessionId", "machineId", "homeEpoch", ...(value.kind === "stop" ? ["mode"] : []),
      ...(value.kind === "start" && Object.hasOwn(r, "configReview") ? ["configReview"] : [])];
    if (!exactKeys(r, keys) || !text(r.operationId) || !r.operationId.trim() || !sessionId(r.sessionId) || !isMachineId(r.machineId) ||
        typeof r.homeEpoch !== "number" || !Number.isSafeInteger(r.homeEpoch) || r.homeEpoch < 1 ||
        value.kind === "stop" && r.mode !== "graceful" && r.mode !== "hard" ||
        value.kind === "start" && Object.hasOwn(r, "configReview") && !isConfigReviewGeneration(r.configReview))
      throw new Error("Invalid session action request");
    return value as Request;
  }
  if (value.kind !== "relocate" && value.kind !== "set-home") throw new Error("Invalid v0 control");
  if (!sessionId(r.sessionId) || !isMachineId(r.destinationMachine)) throw new Error("Invalid v0 target");
  if (value.kind === "relocate" ? Object.keys(r).length !== 2 : Object.keys(r).length !== 4 || r.force !== true || !text(r.confirmation)) throw new Error("Invalid v0 confirmation");
  return value as Request;
}
function isSyncOutcomeRecord(value: unknown): value is Record<string, unknown> & Pick<V0SyncOutcome, "code"> {
  return object(value) && (value.code === 0 || value.code === 1 || value.code === 2 || value.code === 3) && text(value.reason) &&
    (value.operationId === "" || text(value.operationId)) && value.home === null && value.epoch === null && value.repairCommand === null;
}
function isApplyReceipt(value: unknown): boolean {
  return object(value) && text(value.batchId) && text(value.stream) && Number.isSafeInteger(value.through) && Number(value.through) >= 0 &&
    typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256) &&
    (value.applyMs === null || typeof value.applyMs === "number" && Number.isFinite(value.applyMs) && value.applyMs >= 0);
}
function parseSyncReply(result: unknown): V0SyncOutcome {
  if (isSyncOutcomeRecord(result)) {
    const value = result.value;
    if (value === null && result.code !== 0 || object(value) && Object.keys(value).length === 1 && Array.isArray(value.outcomes) &&
        value.outcomes.every(row => isSyncOutcomeRecord(row) && (row.code === 0 ? isApplyReceipt(row.value) : row.value === null)) &&
        result.code === syncCode(value.outcomes)) return result as unknown as V0SyncOutcome;
  }
  throw new Error("Invalid v0 sync reply");
}
function checkRelocateSuccess(value: Record<string, unknown>, request: RelocateRequest): void {
  const invalid = () => new Error("Invalid v0 relocate reply");
  if (!object(value.home)) throw invalid();
  if (value.home.state === "running" && !Object.hasOwn(value, "stop") && text(value.terminal)) return;
  const home = decodeManagedHome(value.home);
  const stop = value.stop;
  if (home.state !== "stopped" || home.sessionId !== request.sessionId || home.machineId !== request.destinationMachine ||
      Object.keys(value).length !== 4 || Object.hasOwn(value, "terminal") || value.moveId !== home.moveId ||
      (value.disposition !== "already-home" && value.disposition !== "relocated" && value.disposition !== "undone") ||
      !object(stop) || !exactKeys(stop, ["sessionId", "machineId", "homeEpoch", "homeState", "status", "reason", "observedAt",
        ...(Object.hasOwn(stop, "workspaceConfigHold") ? ["workspaceConfigHold"] : [])]) ||
      stop.sessionId !== home.sessionId || stop.machineId !== home.machineId ||
      stop.homeEpoch !== home.epoch || stop.homeState !== "stopped" ||
      (stop.status !== "stopped" && stop.status !== "stopping" && stop.status !== "stop-pending") ||
      (stop.reason !== null && !text(stop.reason)) ||
      (stop.observedAt !== null && (typeof stop.observedAt !== "number" || !Number.isSafeInteger(stop.observedAt) || stop.observedAt < 0)) ||
      (stop.status !== "stop-pending" && stop.observedAt === null)) throw invalid();
  if (Object.hasOwn(stop, "workspaceConfigHold")) parseWorkspaceConfigHold(stop.workspaceConfigHold);
}
function parseSessionReply(result: unknown, request: Extract<Request, { kind: "stop" | "start" | "session-status" }>): SessionStatus | SessionOutcome {
  const invalid = () => new Error("Invalid v0 session reply");
  if (!object(result)) throw invalid();
  const action = request.kind !== "session-status", held = Object.hasOwn(result, "workspaceConfigHold");
  if (!exactKeys(result, ["sessionId", "machineId", "homeEpoch", "homeState", "status", "reason", "observedAt",
    ...(action ? ["operationId", "outcome"] : []), ...(held ? ["workspaceConfigHold"] : [])]) || result.sessionId !== request.request.sessionId ||
    result.reason !== null && (!validUnicode(result.reason) || !result.reason.trim() || /[\u0000-\u001f\u007f]/.test(result.reason)) ||
    result.observedAt !== null && (typeof result.observedAt !== "number" || !Number.isSafeInteger(result.observedAt) || result.observedAt < 0)) throw invalid();
  if (result.homeState === null) {
    if (result.machineId !== null || result.homeEpoch !== null || result.status !== null || result.observedAt !== null) throw invalid();
  } else {
    if (!isMachineId(result.machineId) || typeof result.homeEpoch !== "number" || !Number.isSafeInteger(result.homeEpoch) || result.homeEpoch < 1) throw invalid();
    if (result.homeState === "running") {
      if (result.status !== null && result.status !== "running" && result.status !== "starting") throw invalid();
    } else if (result.homeState === "stopped") {
      if (result.status !== "stopped" && result.status !== "stopping" && result.status !== "stop-pending") throw invalid();
    } else if (result.homeState !== "moving" || result.status !== "moving") throw invalid();
    if ((result.status === "running" || result.status === "stopped" || result.status === "stopping") && result.observedAt === null) throw invalid();
    if ((result.status === null || result.status === "starting" || result.status === "moving") && result.observedAt !== null) throw invalid();
  }
  if (held) {
    if (result.homeState !== "stopped") throw invalid();
    parseWorkspaceConfigHold(result.workspaceConfigHold);
  }
  if (action) {
    if (result.operationId !== request.request.operationId ||
      result.outcome !== "complete" && result.outcome !== "pending" && result.outcome !== "refused") throw invalid();
    if (result.outcome === "complete" && result.status !== (request.kind === "stop" ? "stopped" : "running")) throw invalid();
  }
  return result as SessionStatus | SessionOutcome;
}

function isMoveStatus(value: unknown, requestId: string): value is V0MoveStatus {
  return object(value) && Object.keys(value).every(key => ["requestId", "moveId", "state", "outcome", "step", "reasonCode"].includes(key)) &&
    value.requestId === requestId && (value.moveId === null || isOperationId(value.moveId)) &&
    (value.step === undefined || isOperationId(value.step)) && (value.reasonCode === undefined || isOperationId(value.reasonCode)) &&
    (value.state === "running" ? value.outcome === null : value.state === "settled" &&
      ["relocated", "undone", "already-home", "failed"].some(outcome => outcome === value.outcome));
}

async function reclaim(path: string): Promise<void> {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stat.isSocket() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid()) throw new Error("Unsafe v0 socket");
  await new Promise<void>((done, reject) => {
    const socket = createConnection(path); socket.setTimeout(1000, () => { socket.destroy(); reject(new Error("Uncertain v0 socket")); });
    socket.once("connect", () => { socket.destroy(); reject(new Error("V0 socket already active")); });
    socket.once("error", error => { socket.destroy(); if (["ECONNREFUSED", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) done(); else reject(error); });
  });
  const current = lstatSync(path);
  if (!current.isSocket() || current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("V0 socket changed");
  unlinkSync(path);
}
export async function serveV0Control(root: string, services: V0HubControlServices & Partial<V0SessionControlServices & V0ProgressControl & V0PresentationControl & V0IntercomControl & V0SettlementControl>): Promise<{ close(): Promise<void> }> {
  const path = socketPath(root); privateDirectory(dirname(path)); await reclaim(path);
  const sockets = new Set<Socket>(), requests = new Set<Promise<void>>();
  const activeRelocations = new Set<string>();
  const completedRelocations = new Map<string, V0MoveStatus>();
  const intercomLifetime = new AbortController();
  let accepting = true;
  const server = createServer(socket => {
    sockets.add(socket); socket.on("error", () => {}); socket.once("close", () => sockets.delete(socket)); socket.setTimeout(CONTROL_TIMEOUT, () => socket.destroy());
    let bytes = Buffer.alloc(0), received = false;
    socket.on("data", data => {
      if (!accepting) { socket.destroy(); return; }
      if (received) return;
      bytes = Buffer.concat([bytes, data]); const end = bytes.indexOf(10);
      const max = bytes.subarray(0, INTERCOM_PREFIX.length).equals(INTERCOM_PREFIX) ? V0_INTERCOM_BYTES : MAX_REQUEST;
      if (end < 0 && bytes.length < max) return;
      received = true; socket.pause();
      const send = async (value: unknown) => {
        const encoded = JSON.stringify(value) + "\n";
        if (socket.destroyed) return;
        // Drain includes flushing the reply, even if it exceeds the socket's write buffer.
        await new Promise<void>(done => {
          const finish = () => { socket.off("close", finish); done(); };
          socket.once("close", finish);
          socket.end(Buffer.byteLength(encoded) <= MAX_REPLY ? encoded : "{}\n", finish);
        });
      };
      let request: Request;
      try {
        if (end < 0 || end >= max || end !== bytes.length - 1) throw new Error();
        request = parse(bytes.subarray(0, end));
        if (request.kind !== "intercom-link" && end >= MAX_REQUEST) throw new Error();
      }
      catch { void send({ version: 1, error: "invalid-arguments" }); return; }
      const task = (async () => {
        if (request.kind === "intercom-link-generation") {
          await send({ version: 1, kind: request.kind, result: services.intercomGeneration?.(request.request.machineId) ?? null });
          return;
        }
        if (request.kind === "intercom-link") {
          if (!services.intercomDispatch) { await send({ version: 1, error: "unsupported-control" }); return; }
          const conn = new AbortController();
          socket.once("close", () => conn.abort());
          socket.once("end", () => conn.abort());
          socket.resume();
          const signal = AbortSignal.any([conn.signal, intercomLifetime.signal, AbortSignal.timeout(V0_INTERCOM_MS)]);
          const result = await services.intercomDispatch(request.request, signal);
          await send({ version: 1, kind: request.kind, result });
          return;
        }
        if (request.kind === "move-status") {
          const { requestId } = request.request;
          let result = completedRelocations.get(requestId) ?? null;
          if (activeRelocations.has(requestId)) {
            const progress = services.moveProgressForRequest?.(requestId);
            result = { requestId, moveId: progress?.moveId ?? null, state: "running", outcome: null,
              step: progress?.step, reasonCode: progress?.reasonCode };
          }
          await send({ version: 1, kind: request.kind, result });
          return;
        }
        if (request.kind === "relocate-tracked") {
          if (!services.moveProgressForRequest) { await send({ version: 1, error: "unsupported-control" }); return; }
          const { requestId, ...target } = request.request;
          if (activeRelocations.has(requestId) || completedRelocations.has(requestId) || services.moveProgressForRequest(requestId)) {
            await send({ version: 1, error: "request-already-used" }); return;
          }
          // This socket may close at any point. Only the worker settles the request.
          socket.setTimeout(0);
          socket.resume();
          activeRelocations.add(requestId);
          let result: SettledRelocateOutcome | undefined;
          try { result = await services.relocate(target, requestId); }
          finally {
            activeRelocations.delete(requestId);
            completedRelocations.set(requestId, { requestId, state: "settled", moveId: (result?.ok ? result.value.moveId : result?.moveId) ?? null,
              outcome: result?.ok ? result.value.disposition : "failed", ...(result && !result.ok && { step: result.step, reasonCode: result.refusal.code }) });
            if (completedRelocations.size > 64) completedRelocations.delete(completedRelocations.keys().next().value!);
          }
          await send({ version: 1, kind: request.kind, result });
          return;
        }
        if (request.kind === "settle") {
          if (!services.settle) { await send({ version: 1, error: "unsupported-control" }); return; }
          await send({ version: 1, kind: request.kind, result: services.settle(request.request) });
          return;
        }
        if (request.kind === MOVE_PROGRESS_KIND) {
          if (!services.moveProgress) { await send({ version: 1, error: "unsupported-control" }); return; }
          await send({ version: 1, kind: request.kind, result: services.moveProgress().filter(isMoveProgress) });
          return;
        }
        if (request.kind === MOVE_PRESENTATION_KIND) {
          if (!services.movePresentation) { await send({ version: 1, error: "unsupported-control" }); return; }
          await send({ version: 1, kind: request.kind, result: services.movePresentation(request.request) });
          return;
        }
        if (request.kind === "stop" || request.kind === "start" || request.kind === "session-status") {
          const handler = request.kind === "stop" ? services.stop : request.kind === "start" ? services.start : services.sessionStatus;
          if (!handler) { await send({ version: 1, error: "unsupported-control" }); return; }
          const result = request.kind === "stop" ? await services.stop!(request.request)
            : request.kind === "start" ? await services.start!(request.request) : await services.sessionStatus!(request.request);
          await send({ version: 1, kind: request.kind, result });
          return;
        }
        const result = request.kind === "sync" ? await services.sync(request.request)
          : request.kind === "relocate" ? await services.relocate(request.request) : await services.setHome(request.request);
        await send({ version: 1, kind: request.kind, result });
      })().catch(() => send({ version: 1, error: "home-unavailable" })).finally(() => requests.delete(task));
      requests.add(task);
    });
  });
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(path, () => { server.off("error", reject); done(); }); });
  chmodSync(path, 0o600); server.on("error", () => {});
  let closing: Promise<void> | undefined;
  return { close() { return closing ??= (async () => {
    // Wait for relocation effects before releasing its stores. Stop accepting
    // new requests while allowing current clients to receive their result.
    accepting = false;
    intercomLifetime.abort();
    const closed = new Promise<void>(done => server.close(() => done()));
    await Promise.allSettled([...requests]);
    for (const socket of sockets) socket.destroy();
    await closed;
  })(); } };
}
type ExistingRequest = Exclude<Request, { kind: typeof MOVE_PROGRESS_KIND | typeof MOVE_PRESENTATION_KIND | "intercom-link" | "intercom-link-generation" }>;
export function requestV0Services(root: string): V0HubControlServices & V0SessionControlServices & V0TrackedRelocateClient & {
  moveProgress(): Promise<readonly MoveProgress[]>; settle(request: { operationId: string }): Promise<SettleOutcome>;
} {
  async function call(request: ExistingRequest): Promise<unknown> {
    const submission = { attempted: false };
    try { return await callInner(request, submission); }
    catch (error) {
      if (request.kind === "stop" || request.kind === "start" || request.kind === "relocate")
        throw new V0SessionCallError(submission.attempted ? "unknown" : "not-sent", error);
      throw error;
    }
  }
  async function callInner(request: ExistingRequest, submission: { attempted: boolean }): Promise<unknown> {
    const path = socketPath(root);
    assertPrivateV0Socket(path);
    const encoded = Buffer.from(JSON.stringify(request) + "\n"); if (encoded.length > MAX_REQUEST) throw new Error("V0 request too large");
    return new Promise((done, reject) => {
      const socket = createConnection(path); let bytes = Buffer.alloc(0), finished = false;
      const finish = () => { finished = true; clearTimeout(deadline); };
      const fail = (error: unknown) => { if (!finished) { finish(); socket.destroy(); reject(error); } };
      const timeout = () => fail(new V0ControlTimeout("V0 control timed out"));
      const deadline = request.kind === "sync" ? setTimeout(timeout, CONTROL_TIMEOUT) : undefined;
      if (request.kind !== "sync") socket.setTimeout(request.kind === "move-status" ? 2_000 : CONTROL_TIMEOUT, timeout);
      socket.once("error", fail); socket.once("connect", () => {
        submission.attempted = true;
        try { socket.write(encoded); } catch (error) { fail(error); }
      });
      socket.once("close", () => fail(new Error("V0 control closed before its reply")));
      socket.on("data", data => {
        if (bytes.length + data.length > MAX_REPLY) fail(new Error("V0 reply too large"));
        else bytes = Buffer.concat([bytes, data]);
      });
      socket.once("end", () => {
        if (finished) return;
        try {
          const value = decode(bytes);
          if (request.kind === "relocate-tracked" && object(value) && value.version === 1 && exactKeys(value, ["version", "error"]) &&
              (value.error === "invalid-arguments" || value.error === "unsupported-control") && bytes.indexOf(10) === bytes.length - 1)
            throw new V0TrackingUnsupported();
          if (!object(value) || value.version !== 1 || value.kind !== request.kind) throw new Error("Invalid v0 reply");
          if (request.kind === "move-status") {
            if (Object.keys(value).length !== 3 || bytes.indexOf(10) !== bytes.length - 1 ||
                value.result !== null && !isMoveStatus(value.result, request.request.requestId)) throw new Error("Invalid move status reply");
            finish(); done(value.result); return;
          }
          if (request.kind === "settle") {
            if (Object.keys(value).length !== 3 || bytes.indexOf(10) !== bytes.length - 1 ||
                !isSettleOutcome(value.result, request.request.operationId)) throw new Error("Invalid settle reply");
            finish(); done(value.result); return;
          }
          if (request.kind === "sync") {
            if (Object.keys(value).length !== 3 || bytes.length === 0 || bytes.indexOf(10) !== bytes.length - 1) throw new Error("Invalid v0 sync frame");
            const result = parseSyncReply(value.result);
            finish(); done(result); return;
          }
          if (request.kind === "stop" || request.kind === "start" || request.kind === "session-status") {
            if (Object.keys(value).length !== 3 || bytes.length === 0 || bytes.indexOf(10) !== bytes.length - 1) throw new Error("Invalid v0 session frame");
            const result = parseSessionReply(value.result, request);
            finish(); done(result); return;
          }
          if (!object(value.result) || typeof value.result.ok !== "boolean" ||
              (value.result.ok ? !object(value.result.value) : !object(value.result.refusal) || !text(value.result.refusal.code) || !text(value.result.refusal.message) || !text(value.result.refusal.nextStep))) throw new Error("Invalid v0 reply");
          if ((request.kind === "relocate" || request.kind === "relocate-tracked") && value.result.ok === true && object(value.result.value))
            checkRelocateSuccess(value.result.value, request.request);
          finish(); done(value.result);
        } catch (error) { fail(error); }
      });
    });
  }
  const moveStatus: V0TrackedRelocateClient["moveStatus"] = async request =>
    await call({ version: 1, kind: "move-status", request }) as V0MoveStatus | null;
  return {
    moveStatus,
    async relocateTracked(request) {
      const requestId = randomUUID(), submission = { attempted: false };
      try {
        return await callInner({ version: 1, kind: "relocate-tracked", request: { ...request, requestId } }, submission) as SettledRelocateOutcome;
      } catch (error) {
        // Retry only when an older hub explicitly rejected the frame before dispatch.
        if (error instanceof V0TrackingUnsupported) return await call({ version: 1, kind: "relocate", request }) as SettledRelocateOutcome;
        if (submission.attempted && error instanceof V0ControlTimeout) {
          const status = await moveStatus({ requestId }).catch(() => null);
          if (status?.state === "running") throw new V0RelocateRunning(status);
        }
        throw new V0SessionCallError(submission.attempted ? "unknown" : "not-sent", error);
      }
    },
    async settle(request) { return await call({ version: 1, kind: "settle", request }) as SettleOutcome; },
    async sync(request) { return await call({ version: 1, kind: "sync", request }) as V0SyncOutcome; },
    async relocate(request) { return await call({ version: 1, kind: "relocate", request }) as SettledRelocateOutcome; },
    async setHome(request) { return await call({ version: 1, kind: "set-home", request }) as V0Result<SettledHome>; },
    async stop(request) { return await call({ version: 1, kind: "stop", request }) as SessionOutcome; },
    async start(request) { return await call({ version: 1, kind: "start", request }) as SessionOutcome; },
    async sessionStatus(request) { return await call({ version: 1, kind: "session-status", request }) as SessionStatus; },
    async moveProgress() { socketPath(root); return requestMoveProgress(root); },
  };
}
