import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import type { StoreLink } from "@spider/db-core/roam/store-links";
import type { MachineId, JsonObject } from "@spider/db-core/roam/types";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { isMachineId } from "../machine-id";
import type { Journal } from "../contracts";
import type { StoreCut } from "../move-store-cuts";
import { arrivalNoteBytes, type ArrivalNoteTarget } from "../session-file";
import { parseMoveStores, type MoveTargetRequest, type NativeOrigin } from "./folder-registry";
import { parseLogicalPath, type FolderIdentity } from "./logical-path";
import { decodeManagedHome, readManagedHome } from "./home";
import { parseWorkspaceConfigChanges } from "./project-config";
import { moveRowKinds } from "./ledger-gate";
import { arrivalState } from "./types";
import type { ArrivalStoreProof, CapturedSession, ContextCapturedSession, ContextInstalledSession, ContextRelocatePlan, InstalledSession, LegacyRelocatePlan, LegacySessionPlacement, PlacementV1, PreparedCaptureV1, RelocateCheckpoint, RelocateId, RelocateHome, RelocateJournal, RelocatePlan, RelocateStep, SessionId, SessionPlacement, SettledHome, StartupRowsProof } from "./types";

function hasPrivateDiagnostic(text: string): boolean {
  const credentialLabel = /(?:^|[^a-z0-9])(?:passwords?|passwd|auth(?:entication|orization)?|bearer|basic|cookies?|credentials?|tokens?|secrets?|(?:api|access|private)[ _-]?key)(?=$|[^a-z0-9])/iu;
  const credentialPrefix = /\b(?:github_pat_|gh[pours]_|npm_|sk-|xox[a-z]-|xapp-|ntn_|(?:AKIA|ASIA)[A-Z0-9]{16}\b)/iu;
  return /[\\/~@=%\p{C}]/u.test(text) || credentialLabel.test(text) || credentialPrefix.test(text);
}
function diagnosticAtom(value: unknown): string | null {
  return typeof value === "string" && /^[a-z0-9_.-]{1,80}$/i.test(value) && !hasPrivateDiagnostic(value) ? value : null;
}
type DiagnosticDetail = { name: string; code: number | string | null; message: string };
export type Diagnostic = DiagnosticDetail & { cause?: DiagnosticDetail };

function diagnosticDetail(error: unknown): DiagnosticDetail {
  const rawCode = error && typeof error === "object" && "code" in error ? error.code : null;
  const code = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : diagnosticAtom(rawCode);
  if (!(error instanceof Error)) return { name: "Error", code, message: "Unknown error" };
  // Child-process errors can include argv and stderr. Omit these and messages
  // that could contain a path or credential instead of guessing at its bounds.
  const message = "stdout" in error || "stderr" in error || error.message.length > 4096 ||
    hasPrivateDiagnostic(error.message) ? "[private error message omitted]" : error.message.slice(0, 512);
  return { name: diagnosticAtom(error.name) ?? "Error", code, message };
}

export function errorDiagnostic(error: unknown): Diagnostic {
  const detail = diagnosticDetail(error);
  return error instanceof Error && error.cause !== undefined ? { ...detail, cause: diagnosticDetail(error.cause) } : detail;
}

export const steps: readonly RelocateStep[] = ["check", "mark-moving", "stop-source", "pull-source", "push-destination", "install-destination", "commit-home", "start-destination", "confirm"];
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Invalid v0 object");
  return value as Record<string, unknown>;
}
export function fields(value: unknown, ...keys: string[]): Record<string, unknown> {
  const row = object(value);
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) throw new Error("Invalid move record fields");
  return row;
}
export function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Invalid v0 text");
}
function integer(value: unknown, min = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < min) throw new Error("Invalid v0 integer");
}
function path(value: unknown): void { text(value); if (!isAbsolute(value)) throw new Error("Invalid v0 path"); }
function machine(value: unknown): void { if (!isMachineId(value)) throw new Error("Invalid v0 machine"); }
function nullableText(value: unknown): void { if (value !== null) text(value); }
function strings(value: unknown): void { if (!Array.isArray(value)) throw new Error("Invalid v0 list"); value.forEach(text); }
export function parseHome(value: unknown): RelocateHome {
  const h = object(value); text(h.sessionId); machine(h.machineId); integer(h.epoch, 1); integer(h.updatedAt); nullableText(h.moveId);
  if (h.state === "moving") { text(h.moveId); machine(h.destination); if (h.destination === h.machineId) throw new Error("Invalid moving home"); }
  else if (!["running", "stopped"].includes(h.state as string) || h.destination !== null) throw new Error("Invalid v0 home");
  return value as RelocateHome;
}
function canonicalPath(value: unknown): asserts value is string {
  path(value);
  if (resolve(value as string) !== value) throw new Error("Invalid move path");
}
const decimal = (value: unknown): boolean => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
export function parseFolderIdentity(value: unknown): FolderIdentity {
  const f = fields(value, "path", "dev", "ino"); canonicalPath(f.path);
  if (!decimal(f.dev) || !decimal(f.ino) || f.ino === "0") throw new Error("Invalid move folder identity");
  return value as FolderIdentity;
}
export function parseNativeOrigin(value: unknown): NativeOrigin {
  const o = fields(value, "machineId", "folder", "file"); machine(o.machineId); parseFolderIdentity(o.folder); canonicalPath(o.file);
  return value as NativeOrigin;
}
export function parseMoveId(value: unknown): asserts value is RelocateId {
  if (typeof value !== "string" || !value.startsWith("v0-") || !isRoamUuid(value.slice(3))) throw new Error("Invalid move ID");
}
function pathSessionId(value: unknown): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value)) throw new Error("Invalid move session ID");
}
export function parseMoveTarget(value: unknown): MoveTargetRequest {
  const r = object(value);
  fields(value, "moveId", "sessionId", "sourceMachine", "expectedEpoch", "logicalPath", "stores",
    ...(Object.hasOwn(r, "verifiedHubProject") ? ["verifiedHubProject"] : []), ...(Object.hasOwn(r, "requireLinks") ? ["requireLinks"] : []),
    ...(Object.hasOwn(r, "historyMachine") ? ["historyMachine"] : []));
  if (Object.hasOwn(r, "requireLinks") && r.requireLinks !== true) throw new Error("Invalid store link requirement");
  parseMoveId(r.moveId); pathSessionId(r.sessionId); machine(r.sourceMachine); integer(r.expectedEpoch, 1);
  if (Object.hasOwn(r, "historyMachine")) machine(r.historyMachine);
  parseMoveStores(r.stores); parseLogicalPath(r.logicalPath);
  if (Object.hasOwn(r, "verifiedHubProject")) parseLogicalPath(r.verifiedHubProject);
  return value as MoveTargetRequest;
}
export function parsePlacementV1(value: unknown): PlacementV1 {
  const p = fields(value, "version", "sessionId", "machineId", "historyMachine", "logicalPath", "cwd", "file", "stores", "nativeOrigin");
  if (p.version !== 1) throw new Error("Invalid move placement version");
  pathSessionId(p.sessionId); machine(p.machineId); machine(p.historyMachine); canonicalPath(p.cwd); canonicalPath(p.file);
  if (p.logicalPath !== null) parseLogicalPath(p.logicalPath);
  parseMoveStores(p.stores);
  if (p.nativeOrigin !== null) {
    const o = parseNativeOrigin(p.nativeOrigin);
    if (o.machineId !== p.machineId || o.folder.path !== p.cwd || o.file !== p.file) throw new Error("Conflicting native origin");
  }
  return value as PlacementV1;
}
export function parseLegacyPlacement(value: unknown): LegacySessionPlacement {
  const p = object(value);
  if (p.version !== undefined) throw new Error("Not a legacy placement"); text(p.sessionId); machine(p.machineId); machine(p.historyMachine); text(p.repoKey); text(p.workspaceId);
  path(p.repository); path(p.cwd); path(p.file);
  if (!Array.isArray(p.stores) || !p.stores.length || new Set(p.stores).size !== p.stores.length) throw new Error("Invalid v0 stores");
  p.stores.forEach(storeScope);
  return value as LegacySessionPlacement;
}
export function parsePlacement(value: unknown): SessionPlacement {
  return object(value).version === 1 ? parsePlacementV1(value) : parseLegacyPlacement(value);
}
export function parseMoveHome(value: unknown): RelocateHome {
  return decodeManagedHome(fields(value, "sessionId", "machineId", "epoch", "state", "destination", "moveId", "updatedAt"));
}
export function parseContextPlan(value: unknown): ContextRelocatePlan {
  const capability = Object.hasOwn(object(value), "startupRows");
  const prepared = Object.hasOwn(object(value), "preparedBase");
  const compare = Object.hasOwn(object(value), "compareRows");
  const relay = Object.hasOwn(object(value), "relay");
  const p = fields(value, "version", "moveId", "source", "sourcePlacement", "destinationPlacement", "startedAt",
    ...(capability ? ["startupRows"] : []), ...(prepared ? ["preparedBase"] : []), ...(compare ? ["compareRows"] : []), ...(relay ? ["relay"] : []));
  if (p.version !== 1 || (capability && p.startupRows !== 1 && p.startupRows !== 2) || (compare && p.compareRows !== true)) throw new Error("Invalid context move version");
  parseMoveId(p.moveId); integer(p.startedAt);
  const h = parseMoveHome(p.source), s = parsePlacementV1(p.sourcePlacement), d = parsePlacementV1(p.destinationPlacement);
  if (h.state === "moving" || h.epoch > Number.MAX_SAFE_INTEGER - 2 || h.sessionId !== s.sessionId || s.sessionId !== d.sessionId ||
      h.machineId !== s.machineId || s.machineId === d.machineId || s.historyMachine !== d.historyMachine ||
      !s.logicalPath || !isDeepStrictEqual(s.logicalPath, d.logicalPath) || !isDeepStrictEqual(s.stores, d.stores))
    throw new Error("Invalid context move plan");
  if (relay) {
    const r = fields(p.relay, "via", "target", "first", "leg", "resume");
    machine(r.via); machine(r.target); parseMoveId(r.first);
    if (typeof r.resume !== "boolean" || r.via === r.target ||
        (r.leg === 1 ? r.first !== p.moveId || s.machineId === r.via || d.machineId !== r.via ||
          r.target === s.machineId || r.resume !== (h.state === "running") :
          r.leg !== 2 || s.machineId !== r.via || d.machineId !== r.target || h.state !== "stopped" || h.moveId === null))
      throw new Error("Invalid relay plan");
  }
  if (prepared) {
    const base = fields(p.preparedBase, "kind", "scope", "generation", "bodyBytes", "bodySha256");
    const scope = fields(base.scope, "moveId", "departure", "sessionId", "historyMachine", "sourceMachine", "sourceEpoch", "destinationMachine", "route");
    parseMoveId(scope.departure); integer(base.bodyBytes, 1);
    if (capability || base.kind !== "parked" || scope.departure !== h.moveId || scope.departure === p.moveId ||
        scope.moveId !== p.moveId || scope.sessionId !== h.sessionId || scope.historyMachine !== s.historyMachine ||
        scope.sourceMachine !== s.machineId || scope.sourceEpoch !== h.epoch || scope.destinationMachine !== d.machineId ||
        ![base.generation, base.bodySha256, scope.route].every(isStartupDigest)) throw new Error("Invalid prepared return scope");
  }
  return value as ContextRelocatePlan;
}
export function parseLegacyPlan(value: unknown): LegacyRelocatePlan {
  const p = object(value); text(p.moveId); if (!(p.moveId as string).startsWith("v0-")) throw new Error("Invalid v0 move");
  const h = parseHome(p.source), s = parseLegacyPlacement(p.sourcePlacement), d = parseLegacyPlacement(p.destinationPlacement);
  if (h.state === "moving" || h.sessionId !== s.sessionId || s.sessionId !== d.sessionId || h.machineId !== s.machineId || s.machineId === d.machineId || s.repoKey !== d.repoKey || s.workspaceId !== d.workspaceId || s.historyMachine !== d.historyMachine) throw new Error("Invalid relocate plan");
  strings(p.destinationPrerequisites); integer(p.startedAt);
  if (p.version !== undefined) throw new Error("Not a legacy move plan");
  return value as LegacyRelocatePlan;
}
export function parsePlan(value: unknown): RelocatePlan {
  return object(value).version === 1 ? parseContextPlan(value) : parseLegacyPlan(value);
}
function manifest(value: unknown): void {
  const m = object(value); path(m.file); text(m.sessionId); path(m.cwd); text(m.leaf); integer(m.size); text(m.artifactId);
  for (const key of ["sha256", "historySha256"]) if (typeof m[key] !== "string" || !/^[a-f0-9]{64}$/.test(m[key])) throw new Error("Invalid session hash");
}
function artifact(value: unknown): void {
  const a = object(value); text(a.id); if (!["session", "workspace"].includes(a.kind as string)) throw new Error("Invalid artifact kind"); integer(a.byteLength);
  if (typeof a.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(a.sha256) || !Array.isArray(a.chunks)) throw new Error("Invalid artifact");
  let length = 0;
  a.chunks.forEach((value, index) => { const c = object(value); if (c.index !== index) throw new Error("Invalid chunk index"); integer(c.rawLength, 1); if (typeof c.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(c.sha256)) throw new Error("Invalid chunk hash"); length += c.rawLength; });
  if (length !== a.byteLength) throw new Error("Invalid artifact length");
}
export function parseCaptured(value: unknown): CapturedSession {
  const c = object(value); manifest(c.session); artifact(c.transcriptArtifact); artifact(c.bundleArtifact);
  const w = object(c.workspace); path(w.root); text(w.repoKey); text(w.workspaceId); text(w.moveId); text(w.head); nullableText(w.branch); text(w.indexTree); text(w.workingTree);
  if (w.stage !== "final" || !["sha1", "sha256"].includes(w.objectFormat as string)) throw new Error("Invalid snapshot");
  if (typeof w.relativeCwd !== "string" || isAbsolute(w.relativeCwd) || w.relativeCwd.split(/[\\/]/).includes("..")) throw new Error("Invalid relative cwd");
  nullableText(w.sparsePatterns); nullableText(w.worktreeConfig); strings(w.droppedConfigKeys); strings(w.refs); strings(w.prerequisites);
  const n = object(w.normalization); nullableText(n.autocrlf); nullableText(n.eol);
  const s = object(w.sparse); if (typeof s.enabled !== "boolean" || !(s.cone === null || typeof s.cone === "boolean")) throw new Error("Invalid sparse state");
  const b = object(w.bundle); if (b.kind !== "ready") throw new Error("Unbundled snapshot"); text(b.artifactId); integer(b.byteLength);
  return value as CapturedSession;
}
export function parseStoreCuts(value: unknown, placement: PlacementV1, sender: MachineId): readonly StoreCut[] {
  if (!Array.isArray(value) || value.length !== placement.stores.length) throw new Error("Missing move store cuts");
  for (const [i, raw] of value.entries()) {
    const cut = fields(raw, "key", "sender", "streamId", "through");
    if (cut.key !== placement.stores[i] || cut.sender !== sender || !isRoamUuid(cut.streamId)) throw new Error("Invalid move store cut identity");
    integer(cut.through);
  }
  return value as readonly StoreCut[];
}
export const sessionArtifactForMove = (moveId: RelocateId): string => `session-${createHash("sha256").update(moveId).digest("hex")}`;
function parseMoveRows(value: unknown): void {
  const rows = fields(value, ...moveRowKinds);
  for (const kind of moveRowKinds) {
    const row = fields(rows[kind], "count", "digest");
    integer(row.count);
    if (!isStartupDigest(row.digest)) throw new Error("Invalid move row digest");
  }
}
export function parseContextCapture(value: unknown, plan: ContextRelocatePlan): ContextCapturedSession {
  const c = fields(value, "session", "transcriptArtifact", "sourceCuts", ...(plan.compareRows ? ["rows"] : []));
  if (plan.compareRows) parseMoveRows(c.rows);
  const session = fields(c.session, "file", "sessionId", "cwd", "leaf", "size", "sha256", "historySha256", "artifactId");
  const transcript = fields(c.transcriptArtifact, "kind", "id", "byteLength", "sha256", "chunks");
  manifest(session); artifact(transcript);
  const source = plan.sourcePlacement;
  if (transcript.kind !== "session" || transcript.id !== sessionArtifactForMove(plan.moveId) || session.sessionId !== source.sessionId ||
      session.file !== source.file || session.cwd !== source.cwd || session.artifactId !== transcript.id ||
      session.size !== transcript.byteLength || session.sha256 !== transcript.sha256)
    throw new Error("Capture does not match the move's source transcript");
  parseStoreCuts(c.sourceCuts, source, source.machineId);
  return value as ContextCapturedSession;
}
export const preparedHeaderLimit: number = 64 * 1024;
export const preparedDeltaLimit: number = 16 * 1024 * 1024; // Includes the header, independently of the full transcript limit.
export const preparedDeltaId = (id: RelocateId): string => `tail-${sessionArtifactForMove(id)}`;
export function parsePreparedCapture(value: unknown, plan: ContextRelocatePlan, captured: ContextCapturedSession): PreparedCaptureV1 {
  const prepared = fields(value, "base", "sourceHeaderBytes", "delta");
  const delta = fields(prepared.delta, "kind", "id", "byteLength", "sha256", "chunks");
  artifact(delta);
  for (const chunk of delta.chunks as unknown[]) fields(chunk, "index", "rawLength", "sha256");
  integer(prepared.sourceHeaderBytes, 1); integer(delta.byteLength, prepared.sourceHeaderBytes);
  const base = plan.preparedBase;
  if (!base || !isDeepStrictEqual(prepared.base, base) || prepared.sourceHeaderBytes > preparedHeaderLimit ||
      delta.kind !== "session" || delta.id !== preparedDeltaId(plan.moveId) || delta.byteLength > preparedDeltaLimit ||
      delta.byteLength !== captured.session.size - base.bodyBytes) throw new Error("Invalid prepared transcript capture");
  return value as PreparedCaptureV1;
}
export function parseMoveStoreLinks(value: unknown, placement: PlacementV1): readonly [StoreLink, StoreLink] {
  if (!Array.isArray(value) || value.length !== placement.stores.length) throw new Error("Missing move store locators");
  for (const [i, raw] of value.entries()) {
    const link = fields(raw, "key", "file", "storage", "machineId", "streamId", "dev", "ino");
    canonicalPath(link.file);
    if (link.key !== placement.stores[i] || link.machineId !== placement.machineId || !isRoamUuid(link.streamId) ||
        !decimal(link.dev) || !decimal(link.ino) || link.ino === "0" || link.storage !== (placement.nativeOrigin ? "native" : "private"))
      throw new Error("Move store locator has a different identity");
  }
  return value as unknown as readonly [StoreLink, StoreLink];
}
export function startupCaptureDigest(captured: ContextCapturedSession): string {
  const { session, sourceCuts } = captured;
  return createHash("sha256").update(canonicalScopedJson([session.artifactId, session.sha256, session.historySha256, session.leaf, sourceCuts])).digest("hex");
}

export const isStartupDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export function parseStartupRowsProof(value: unknown): StartupRowsProof {
  const proof = fields(value, "capture", "digests");
  if (!isStartupDigest(proof.capture) || !Array.isArray(proof.digests) || proof.digests.length !== 2 || !proof.digests.every(isStartupDigest))
    throw new Error("Invalid startup row proof");
  return value as StartupRowsProof;
}

function parseArrivalProof(value: unknown, plan: ContextRelocatePlan, cuts?: readonly StoreCut[]): ArrivalStoreProof {
  const placement = plan.destinationPlacement, sender = plan.source.machineId;
  const scoped = Object.hasOwn(object(value), "startupRows");
  const proof = fields(value, "stores", "sessionId", "originMachine", ...(scoped ? ["startupRows"] : []), ...(plan.compareRows ? ["rows"] : []));
  if (plan.compareRows) parseMoveRows(proof.rows);
  if (proof.sessionId !== placement.sessionId || proof.originMachine !== placement.historyMachine || !Array.isArray(proof.stores))
    throw new Error("Arrival proof has different session identity");
  if (scoped) {
    if (!plan.startupRows) throw new Error("The move did not negotiate startup rows");
    const { cuts: frozen, ...offered } = fields(proof.startupRows, "capture", "digests", "cuts");
    parseStartupRowsProof(offered);
    parseMoveStoreLinks(proof.stores, placement);
    parseStoreCuts(frozen, placement, sender);
    if (cuts && !isDeepStrictEqual(frozen, cuts)) throw new Error("Startup proof names different move cuts");
    return value as ArrivalStoreProof;
  }
  const observedStores = proof.stores.map(raw => {
    const { cursor, ...link } = object(raw);
    return { cursor, link };
  });
  parseMoveStoreLinks(observedStores.map(row => row.link), placement);
  if (sender === placement.machineId) throw new Error("Arrival proof cursor has a local sender");
  const observed = parseStoreCuts(observedStores.map(row => row.cursor), placement, sender);
  if (cuts && observed.some((cursor, i) => cursor.streamId !== cuts[i].streamId || cursor.through < cuts[i].through))
    throw new Error("Arrival proof is below the move cuts");
  return value as ArrivalStoreProof;
}
export function arrivalNoteTarget(moveId: RelocateId, installed: ContextInstalledSession): ArrivalNoteTarget {
  const { session: manifest, arrival: { epoch, timestamp, text }, placement: { sessionId, file, cwd } } = installed;
  return { manifest, file, cwd, moveId, sessionId, epoch, timestamp, text };
}
function parseContextInstalledSession(value: unknown, plan: ContextRelocatePlan, cuts?: readonly StoreCut[]): ContextInstalledSession {
  const i = fields(value, "placement", "session", "proof", "arrival"), expected = plan.destinationPlacement;
  const placement = parsePlacementV1(i.placement);
  if (!isDeepStrictEqual(placement, expected)) throw new Error("Install placement does not match the plan");
  manifest(i.session);
  const session = object(i.session);
  if (session.file !== expected.file || session.cwd !== expected.cwd || session.sessionId !== expected.sessionId || session.artifactId !== plan.moveId)
    throw new Error("Installed transcript differs from the planned destination");
  parseArrivalProof(i.proof, plan, cuts);
  const note = fields(i.arrival, "epoch", "timestamp", "text", "bytes");
  if (note.epoch !== plan.source.epoch + 2 || typeof note.text !== "string" || note.text.length > 8192)
    throw new Error("Invalid saved arrival note");
  const installed = value as ContextInstalledSession;
  const input = arrivalNoteTarget(plan.moveId, installed);
  if (note.bytes !== arrivalNoteBytes({ ...input, leaf: installed.session.leaf })) throw new Error("Saved arrival note bytes differ");
  return installed;
}
export function parseContextInstall(value: unknown, plan: ContextRelocatePlan, captured: ContextCapturedSession,
  cuts: readonly StoreCut[]): ContextInstalledSession {
  const installed = parseContextInstalledSession(value, plan, cuts);
  if (installed.session.leaf !== captured.session.leaf || installed.session.historySha256 !== captured.session.historySha256 ||
      (installed.proof.startupRows && installed.proof.startupRows.capture !== startupCaptureDigest(captured)))
    throw new Error("Installed transcript or startup proof differs from the frozen capture");
  return installed;
}
export function parseCheckpoint(value: unknown): RelocateCheckpoint {
  const c = object(value), p = parsePlan(c.plan);
  if (!Array.isArray(c.completed) || c.completed.some((s, i) => s !== steps[i])) throw new Error("Invalid checkpoint order");
  if (p.version === 1) {
    fields(c, "version", "plan", "completed", "captured", "installed", "terminal", "result", "destinationCuts");
    if (c.version !== 1 || !Array.isArray(c.destinationCuts)) throw new Error("Invalid context move checkpoint");
    const captured = c.captured === null ? null : parseContextCapture(c.captured, p);
    const cuts = c.destinationCuts.length ? parseStoreCuts(c.destinationCuts, p.destinationPlacement, p.source.machineId) : [];
    if (cuts.length && !captured || !!captured !== c.completed.includes("pull-source") ||
        c.completed.includes("push-destination") && !cuts.length || (c.installed !== null) !== c.completed.includes("install-destination"))
      throw new Error("Move checkpoint is missing transfer evidence");
    if (c.installed !== null) {
      if (!captured || !cuts.length) throw new Error("Missing arrival cuts");
      parseContextInstall(c.installed, p, captured, cuts);
    }
  } else {
    if (c.captured !== null) { const captured = parseCaptured(c.captured); if (captured.workspace.moveId !== p.moveId || captured.session.sessionId !== p.source.sessionId) throw new Error("Mismatched capture"); }
    if (c.installed !== null) {
      const installed = object(c.installed); parseLegacyPlacement(installed.placement); manifest(installed.session);
      if (installed.workspaceConfigChanges !== undefined) parseWorkspaceConfigChanges(installed.workspaceConfigChanges);
    }
  }
  nullableText(c.terminal);
  if (c.result !== null) {
    const r = object(c.result), h = parseHome(r.home);
    if (h.sessionId !== p.source.sessionId) throw new Error("Invalid relocate result");
    if (p.version === 1) {
      const final = r.disposition === "undone" ? p.sourcePlacement : p.destinationPlacement;
      if (r.moveId !== p.moveId || h.moveId !== p.moveId || h.epoch !== p.source.epoch + 2 || h.updatedAt !== p.startedAt ||
          h.machineId !== final.machineId || h.state !== (r.disposition === "undone" ? p.source.state : arrivalState(p)) || (h.state === "running" && !isDeepStrictEqual(r.placement, final)))
        throw new Error("Context move result does not match the saved plan");
    }
    if (h.state === "stopped") {
      if (r.moveId !== p.moveId || h.moveId !== p.moveId || !["relocated", "undone"].includes(r.disposition as string)) throw new Error("Invalid relocate result");
    } else {
      parsePlacement(r.placement); nullableText(r.moveId); text(r.terminal);
      if (h.state !== "running" || !["relocated", "already-home", "undone"].includes(r.disposition as string)) throw new Error("Invalid relocate result");
    }
  }
  return value as RelocateCheckpoint;
}
export function json(value: unknown): JsonObject { return JSON.parse(JSON.stringify(value)) as JsonObject; }
const installedAction = "relocate-installed";
export const incomingMoveAction: "relocate-incoming" = "relocate-incoming";
export const transcriptReadyAction = "relocate-transcript-ready";
const finalizedAction = "relocate-arrival-finalized";
const startupSpawnAction = "relocate-startup-spawn";
export function recordInstalledSession(journal: Journal, moveId: RelocateId, installed: InstalledSession): void {
  journal.record(moveId, installedAction, json({ installed }));
}
export function readInstalledPlacement(journal: Journal, moveId: RelocateId): SessionPlacement | undefined {
  const record = journal.read(moveId).findLast(row => row.action === installedAction);
  return record && parsePlacement(object(record.result.installed).placement);
}
export function readArrivalInstall(journal: Journal, plan: ContextRelocatePlan): ContextInstalledSession | undefined {
  const record = journal.read(plan.moveId).findLast(row => row.action === installedAction);
  return record && parseContextInstalledSession(record.result.installed, plan);
}
function arrivalReceipt(installed: ContextInstalledSession): JsonObject {
  const { startupRows } = installed.proof;
  return json({ sessionId: installed.placement.sessionId, leaf: installed.session.leaf, sha256: installed.session.sha256,
    note: installed.arrival, ...(startupRows && { startupRows }) });
}
export function recordFinalizedArrival(journal: Journal, plan: ContextRelocatePlan, installed: ContextInstalledSession): void {
  journal.record(plan.moveId, finalizedAction, arrivalReceipt(installed));
}
export function recordStartupSpawn(journal: Journal, plan: ContextRelocatePlan, installed: ContextInstalledSession): void {
  journal.record(plan.moveId, startupSpawnAction, arrivalReceipt(installed));
}

/** An outbound or ordinary home has no incoming authorization for its move ID. */
export function readLocalArrival(journal: Pick<Journal, "read">, home: SettledHome, placement: PlacementV1, convertedLegacy = false): {
  plan: ContextRelocatePlan; installed: ContextInstalledSession; finalized: boolean; startupSpawnProved: boolean;
} | undefined {
  if (!home.moveId) return undefined;
  const rows = journal.read(home.moveId), incoming = rows.find(row => row.action === incomingMoveAction);
  const receipt = rows.findLast(row => row.action === finalizedAction), record = rows.findLast(row => row.action === installedAction);
  if (!incoming && !record && !receipt) return undefined;
  if (convertedLegacy && !receipt && (!incoming || object(incoming.result.plan).version === undefined) &&
      (!record || object(object(record.result.installed).placement).version === undefined)) return undefined;
  const plan = parseContextPlan(incoming?.result.plan);
  if (plan.moveId !== home.moveId || home.sessionId !== placement.sessionId || home.machineId !== placement.machineId ||
      !isDeepStrictEqual(plan.destinationPlacement, placement) || home.epoch < plan.source.epoch + 2 ||
      home.epoch === plan.source.epoch + 2 && (home.state !== arrivalState(plan) || home.updatedAt !== plan.startedAt))
    throw new Error("The local arrival does not match this home");
  const installed = parseContextInstalledSession(record?.result.installed, plan);
  if (receipt && !isDeepStrictEqual(receipt.result, arrivalReceipt(installed))) throw new Error("The arrival read-back differs from the install receipt");
  const startupSpawn = installed.proof.startupRows && rows.findLast(row => row.action === startupSpawnAction);
  if (startupSpawn && (!receipt || !isDeepStrictEqual(startupSpawn.result, receipt.result)))
    throw new Error("The startup spawn proof differs from the finalized arrival");
  return { plan, installed, finalized: receipt !== undefined, startupSpawnProved: Boolean(startupSpawn) };
}

type CutoverActions = { action: string; result: Record<string, unknown> }[];
export type JournalCutoverCause = "move-unsettled" | "arrival-unproved";
interface CutoverJournalInventory {
  blocked: Map<string, JournalCutoverCause>;
  globalBlockers: string[];
  pendingArrivals: Set<string>;
  settledLegacy: Map<string, LegacySessionPlacement>;
  supersededLegacy: Map<SessionId, LegacySessionPlacement[]>;
  nativeSources: Map<SessionId, { epoch: number; placement: LegacySessionPlacement | null }>;
  archivalCandidates: string[];
}

const legacyCaptureActions: ReadonlySet<string> = new Set(["workspace-snapshot-refs", "workspace-bundle", "relocate-capture"]);

/** Inspect one operation at a time; even a malformed checkpoint has a local
 * home or a saved plan to which the refusal can usually be attributed. */
export function readCutoverJournal(global: Db, journal: Db | undefined, machine: MachineId): CutoverJournalInventory {
  const blocked = new Map<string, JournalCutoverCause>(), globalBlockers: string[] = [], pendingArrivals = new Set<string>();
  const settledLegacy = new Map<string, LegacySessionPlacement>(), archivalCandidates: string[] = [];
  const nativeSources: CutoverJournalInventory["nativeSources"] = new Map();
  const supersededLegacy: CutoverJournalInventory["supersededLegacy"] = new Map();
  const result = { blocked, globalBlockers, pendingArrivals, settledLegacy, supersededLegacy, nativeSources, archivalCandidates };
  const owners = new Map<string, Set<string>>();
  for (const row of global.prepare("SELECT session_id,move_id FROM session_homes WHERE move_id IS NOT NULL OR state='moving'").all() as { session_id: string; move_id: string | null }[]) {
    if (!row.move_id) { blocked.set(row.session_id, "move-unsettled"); continue; }
    const ids = owners.get(row.move_id) ?? new Set<string>(); ids.add(row.session_id); owners.set(row.move_id, ids);
  }
  if (!journal?.prepare("SELECT 1 FROM sqlite_schema WHERE name='roam_operations' AND type='table'").get()) return result;
  // Report only candidates; never delete journal rows or staged bytes here.
  const archiveIfUnreferenced = (id: string) => {
    if (!owners.has(id) &&
        !global.prepare("SELECT 1 FROM roam_locations WHERE instr(home_json,?)>0 LIMIT 1").get(JSON.stringify(id)) &&
        !global.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND instr(peer_stream,?)>0 LIMIT 1").get(JSON.stringify(id)) &&
        !journal.prepare(`SELECT 1 FROM roam_operations o JOIN roam_operation_actions a USING(operation_id)
          WHERE o.result_json IS NULL AND o.operation_id<>? AND instr(a.result_json,?)>0 LIMIT 1`).get(id, JSON.stringify(id))) archivalCandidates.push(id);
  };
  const actions = journal.prepare("SELECT action,result_json FROM roam_operation_actions WHERE operation_id=? ORDER BY seq");
  const operations = journal.prepare("SELECT operation_id,kind,machine_id,expected_epoch,result_json FROM roam_operations NOT INDEXED WHERE kind IN ('move','relocate-v0') ORDER BY operation_id")
    .all() as { operation_id: string; kind: string; machine_id: string; expected_epoch: number | null; result_json: string | null }[];
  for (const { operation_id: id, kind, machine_id, expected_epoch, result_json } of operations) {
    const ids = new Set(owners.get(id));
    const refused = (cause: JournalCutoverCause = "move-unsettled") => {
      if (!ids.size) globalBlockers.push("unattributed-move-record");
      for (const id of ids) blocked.set(id, cause);
    };
    function identify(value: unknown): void {
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const row = value as Record<string, unknown>;
      if (typeof row.sessionId === "string" && row.sessionId) ids.add(row.sessionId);
      for (const name of ["plan", "source", "home", "captured", "installed", "session", "placement", "checkpoint", "result", "value", "check"])
        identify(row[name]);
    }
    try {
      let broken = false;
      const records: CutoverActions = [];
      for (const row of actions.all(id) as { action: string; result_json: string }[]) {
        try {
          const parsed = object(JSON.parse(row.result_json));
          identify(parsed); records.push({ action: row.action, result: parsed });
        } catch { broken = true; }
      }
      if (result_json !== null) identify(JSON.parse(result_json));
      if (broken || ids.size > 1) { refused(); continue; }
      const checkpoint = records.findLast(row => row.action === "relocate-checkpoint");
      const incoming = records.findLast(row => row.action === incomingMoveAction);
      const install = records.findLast(row => row.action === installedAction);
      const receipt = records.findLast(row => row.action === finalizedAction);
      const contextSource = records.findLast(row => row.action === "relocate-context-source");
      const planValue = incoming?.result.plan ?? (checkpoint && object(checkpoint.result.checkpoint).plan) ?? contextSource?.result.plan;
      const context = planValue !== undefined && object(planValue).version === 1;
      if (context) {
        const plan = parseContextPlan(planValue), sessionId = plan.source.sessionId;
        if (plan.moveId !== id) { refused(); continue; }
        if (checkpoint) parseCheckpoint(checkpoint.result.checkpoint);
        const home = readManagedHome(global, sessionId);
        if (incoming && home && home.state !== "moving" && home.machineId === machine && home.moveId === id) {
          try {
            const arrival = readLocalArrival({ read: () => records.map(row => ({ ...row, result: json(row.result) })) }, home, plan.destinationPlacement);
            if (!arrival?.finalized) pendingArrivals.add(sessionId);
          } catch { pendingArrivals.add(sessionId); refused("arrival-unproved"); }
        } else if (install || receipt) {
          if (!incoming || !install) { pendingArrivals.add(sessionId); refused("arrival-unproved"); continue; }
          const installed = parseContextInstalledSession(install.result.installed, plan);
          if (receipt && !isDeepStrictEqual(receipt.result, arrivalReceipt(installed))) { refused(); continue; }
          // Saved note input belongs to the original arrival, never to a later
          // home. Without the receipt, a later home cannot settle it. An exact
          // source-only rollback did not commit an arrival in the first place.
          const undone = home?.machineId === plan.source.machineId && home.moveId === id &&
            home.epoch === plan.source.epoch + 2 && home.state === plan.source.state && home.updatedAt === plan.startedAt;
          if (!receipt && !undone && home && home.epoch >= plan.source.epoch + 2) { pendingArrivals.add(sessionId); refused("arrival-unproved"); }
        }
        continue;
      }
      if (kind === "move") {
        if (result_json === null || records.some(row => row.action === "move-source-cleanup-pending") &&
            !records.some(row => row.action === "move-action-complete" && row.result.action === "cleanup")) refused();
        continue;
      }
      if (checkpoint) {
        const saved = parseCheckpoint(checkpoint.result.checkpoint);
        if (saved.plan.version === 1 || saved.plan.moveId !== id || result_json === null || !saved.result) { refused(); continue; }
        const placement = saved.result.disposition === "undone" ? saved.plan.sourcePlacement : saved.plan.destinationPlacement;
        if (saved.result.home.machineId !== placement.machineId || saved.result.home.sessionId !== placement.sessionId ||
            saved.result.home.epoch !== saved.plan.source.epoch + 2 || saved.result.home.moveId !== id) { refused(); continue; }
        settledLegacy.set(id, placement);
        const native = saved.plan.sourcePlacement, epoch = saved.plan.source.epoch;
        if (native.machineId === machine && native.machineId === native.historyMachine && machine_id === machine) {
          const first = nativeSources.get(native.sessionId);
          if (!first || epoch < first.epoch) nativeSources.set(native.sessionId, { epoch, placement: native });
          else if (epoch === first.epoch && !isDeepStrictEqual(first.placement, native))
            nativeSources.set(native.sessionId, { epoch, placement: null });
        }
      } else if (incoming && install && !receipt) {
        // Destination journals did not record the hub's done row. Only the
        // exact committed home plus matching old install may settle this copy.
        const plan = parseLegacyPlan(incoming.result.plan), installed = object(install.result.installed);
        const placement = parseLegacyPlacement(installed.placement), session = object(installed.session);
        const home = readManagedHome(global, plan.source.sessionId);
        if (plan.moveId !== id || !home || placement.machineId !== machine || home.epoch < plan.source.epoch + 2 ||
            !isDeepStrictEqual(placement, plan.destinationPlacement) || session.file !== placement.file || session.cwd !== placement.cwd ||
            session.sessionId !== placement.sessionId) { refused(); continue; }
        if (home.moveId !== id) {
          const copies = supersededLegacy.get(placement.sessionId) ?? [];
          copies.push(placement);
          supersededLegacy.set(placement.sessionId, copies);
          archiveIfUnreferenced(id);
          continue;
        }
        if (home.state === "moving" || home.machineId !== machine) { refused(); continue; }
        settledLegacy.set(id, placement);
      } else if (result_json === null || receipt) {
        // A legacy move away from this machine keeps only capture steps here;
        // the hub recorded the result. The synced home settles it when it
        // holds this move at or past its final epoch on another machine, or
        // when a later move has replaced it, even back on this machine and
        // while that later move runs. Any subset of the capture steps
        // qualifies: the home proves the end.
        const [sessionId] = ids;
        if (result_json === null && sessionId !== undefined && expected_epoch !== null &&
            records.every(({ action }) => legacyCaptureActions.has(action))) {
          const home = readManagedHome(global, sessionId as SessionId), final = expected_epoch + 2;
          if (home && (home.moveId === id
            ? home.state !== "moving" && home.epoch >= final && home.machineId !== machine
            : home.epoch > final)) continue;
        }
        refused(); continue;
      }
      if (result_json !== null && records.some(row => row.action === "workspace-bundle" || row.action === "relocate-capture"))
        archiveIfUnreferenced(id);
    } catch { refused(); }
  }
  if (journal.prepare("SELECT 1 FROM sqlite_schema WHERE name='freeze_journal' AND type='table'").get()) {
    for (const { session_id } of journal.prepare("SELECT session_id FROM freeze_journal WHERE state NOT IN ('complete','aborted')").all() as { session_id: string }[]) blocked.set(session_id, "move-unsettled");
  }
  return result;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
}
export function* pendingRelocateCheckpoints(db: Db, hub: MachineId): Iterable<RelocateCheckpoint> {
  // A begin without a checkpoint contains only a digest, not a session ID.
  const rows = db.prepare(`SELECT op.operation_id, action.result_json
    FROM roam_operations op JOIN roam_operation_actions action ON action.seq = (
      SELECT seq FROM roam_operation_actions WHERE operation_id = op.operation_id
        AND action = 'relocate-checkpoint' ORDER BY seq DESC LIMIT 1
    )
    WHERE op.kind = 'relocate-v0' AND op.result_json IS NULL AND op.machine_id = ?
    ORDER BY action.seq DESC`).iterate(hub) as Iterable<{operation_id: string; result_json: string}>;
  for (const row of rows) {
    try {
      const checkpoint = parseCheckpoint(object(JSON.parse(row.result_json)).checkpoint);
      if (checkpoint.plan.moveId === row.operation_id) yield checkpoint;
    } catch { /* Missing or malformed evidence cannot identify a move. */ }
  }
}

export function* landedRelayCheckpoints(db: Db, hub: MachineId): Iterable<RelocateCheckpoint> {
  const rows = db.prepare(`SELECT op.operation_id, action.result_json
    FROM roam_operations op JOIN roam_operation_actions action ON action.seq = (
      SELECT seq FROM roam_operation_actions WHERE operation_id = op.operation_id
        AND action = 'relocate-checkpoint' ORDER BY seq DESC LIMIT 1
    )
    WHERE op.machine_id = ? AND op.kind = 'relocate-v0' AND op.result_json IS NOT NULL
      AND CASE WHEN json_valid(action.result_json) THEN json_extract(action.result_json, '$.checkpoint.plan.relay.leg') END IN (1, 2)
    ORDER BY action.seq DESC`).iterate(hub) as Iterable<{operation_id: string; result_json: string}>;
  for (const row of rows) {
    try {
      const checkpoint = parseCheckpoint(object(JSON.parse(row.result_json)).checkpoint);
      const plan = checkpoint.plan;
      if (plan.moveId === row.operation_id && plan.version === 1 && plan.relay?.resume &&
          checkpoint.result?.disposition === (plan.relay.leg === 1 ? "relocated" : "undone") && checkpoint.result.home.state === "stopped") yield checkpoint;
    } catch { /* Missing or malformed evidence cannot identify a relay. */ }
  }
}

export function createRelocateJournal(journal: Journal, hubMachineId: MachineId): RelocateJournal {
  function load(moveId: string): RelocateCheckpoint | null {
    const rows = journal.read(moveId).filter(row => row.action === "relocate-checkpoint");
    if (!rows.length) return null;
    let previous: RelocateCheckpoint | null = null;
    for (const row of rows) {
      const checkpoint = parseCheckpoint(row.result.checkpoint);
      if (checkpoint.plan.moveId !== moveId || previous && canonical(previous.plan) !== canonical(checkpoint.plan)) throw new Error("Conflicting journal plan");
      previous = checkpoint;
    }
    return previous;
  }
  return {
    async load(moveId) { return load(moveId); },
    async finishRefusal(moveId, refusal) {
      journal.record(moveId, "done", json({ refusal }));
    },
    async save(value, timing) {
      const checkpoint = parseCheckpoint(value), plan = checkpoint.plan;
      const begun = journal.begin({id:plan.moveId,machineId:hubMachineId,expectedEpoch:plan.source.epoch,kind:"relocate-v0",args:json({plan})});
      const previous = load(plan.moveId);
      if (previous && canonical(previous) === canonical(checkpoint)) return;
      if (begun.kind === "done") throw new Error("Relocate operation already completed");
      if (previous && (canonical(previous.plan) !== canonical(plan) || previous.completed.length > checkpoint.completed.length ||
          plan.version === 1 && ((previous.destinationCuts?.length && canonical(previous.destinationCuts) !== canonical(checkpoint.destinationCuts)) ||
            previous.captured && canonical(previous.captured) !== canonical(checkpoint.captured)))) throw new Error("Conflicting checkpoint");
      journal.record(plan.moveId,"relocate-checkpoint",json({checkpoint,timing}));
      if (checkpoint.result) journal.record(plan.moveId,"done",json({result:checkpoint.result}));
    },
  };
}
