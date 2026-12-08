import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { parseBuildId } from "../../../scripts/build-id.mjs";
import { parsePullRequest } from "@spider/db-core";
import type {
  Outcome, Peer, RoamConfig, SessionRowFleetBuild, SessionRowFleetManifest, SessionRowFleetMember, SessionRowFleetProcessIdentity,
  SessionRowFleetProcessKind, SessionRowReleaseAction, SessionRowReleaseArgs, SessionRowReleaseCommit, SessionRowReleaseDigest,
  SessionRowReleaseHold, SessionRowReleaseHoldCode, SessionRowReleaseOperation, SessionRowReleasePin,
  SessionRowReleaseRequest, SessionRowReleaseResult, Transport,
} from "./contracts";
import { isMachineId } from "./machine-id";
import { parseMoveId } from "./relocate/journal";

export const SESSION_ROW_RELEASE_KIND = "session-row-release";
export const SESSION_ROW_RELEASE_CONTROL_BYTES: number = 512 * 1024;
const PAGE_ROWS = 256;
const FRAME_BYTES = 256 * 1024;
const RECORD_BYTES = 128 * 1024;
const MAX_STEPS = 16_384;
const MAX_DEPTH = 24;

type ObjectValue = Record<string, unknown>;
type Check = (value: unknown) => boolean;
function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function shape(fields: Record<string, Check>): Check {
  const entries = Object.entries(fields);
  return value => object(value) && Object.keys(value).length === entries.length &&
    entries.every(([name, check]) => Object.hasOwn(value, name) && check(value[name]));
}
const oneOf = (...choices: readonly (string | number | null)[]): Check => v => choices.some(choice => v === choice);
const nullable = (check: Check): Check => v => v === null || check(v);
const array = (check: Check): Check => v => Array.isArray(v) && v.length <= PAGE_ROWS && v.every(check);
const nil = oneOf(null), version = oneOf(1);
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0);
const seq = (v: unknown): v is number => integer(v) && v >= 0;
const pos = (v: unknown): v is number => integer(v) && v > 0;
const digest = (v: unknown): v is SessionRowReleaseDigest => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const generation = (v: unknown): boolean => typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
const safeKey = (v: unknown): v is string => validUnicode(v) && v.length > 0 && Buffer.byteLength(v) <= 512 && !/[\u0000-\u001f\u007f]/u.test(v);
function prKey(value: unknown): boolean {
  if (!safeKey(value)) return false;
  const github = /^github:([^/]+\/[^/]+)\/([1-9]\d*)$/.exec(value);
  if (github) return parsePullRequest(`https://github.com/${github[1]}/pull/${github[2]}`)?.key === value;
  const ado = /^ado:([^/]+)\/([^/]+)\/([^/]+)\/([1-9]\d*)$/.exec(value);
  return !!ado && parsePullRequest(`https://dev.azure.com/${ado[1]}/${ado[2]}/_git/${ado[3]}/pullrequest/${ado[4]}`)?.key === value;
}
const session = (v: unknown): boolean => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(v);
const moveId = (v: unknown): boolean => { try { parseMoveId(v); return true; } catch { return false; } };
const linkedKey = (v: unknown): boolean => {
  if (!safeKey(v)) return false;
  try { return storeScope(v) !== "global"; } catch { return false; }
};
const opId = (v: unknown): v is string => typeof v === "string" && /^p-[a-f0-9]{64}$/.test(v);
const store = { machineId: isMachineId, storeKey: linkedKey, streamId: isMachineId };
const pin = shape({ ...store, instanceDigest: digest });
const target = shape({ ...store, instanceDigest: nullable(digest) });
const home = shape({ sessionId: session, machineId: isMachineId, homeEpoch: pos, moveId: nullable(moveId) });
const cut = shape({ source: pin, through: seq, projectionDigest: digest });
const sessionScope = shape({ kind: oneOf("session"), home, departureDigest: digest });
const repoScope = shape({ kind: oneOf("repo-content"), homesDigest: digest, recipientsDigest: digest });
const basis = shape({ scope: v => sessionScope(v) || repoScope(v), sourceCut: cut });
const stepFields = { workId: isMachineId, index: (v: unknown) => seq(v) && v < MAX_STEPS, previousReceiptDigest: nullable(digest) };
const step = shape(stepFields);
const family = oneOf("conversation", "content", "decisions", "status_reports", "status_pull_requests");
const position = (v: unknown): boolean => seq(v) || prKey(v);
const page = shape({ family, after: nullable(position), limit: v => pos(v) && v <= PAGE_ROWS });
const undoFields = { entryId: isMachineId, format: oneOf(1, 2), sha256: digest };
const undo = shape(undoFields);
const bit = oneOf(0, 1), textOrNull = nullable(validUnicode);
const message = shape({ type: oneOf("message"), seq, row_key: safeKey, session_id: session, entry_at: safeKey,
  entry_id: safeKey, part: seq, kind: oneOf("user", "assistant", "tool", "message"), label: textOrNull, text: validUnicode });
const conversationSession = shape({ type: oneOf("session"), session_id: session, rev: seq, started_at: validUnicode,
  name: textOrNull, first_words: textOrNull });
// Labels are display text, not locators. The sender must scrub them before hashing the frame.
const sourceLabel = (value: unknown): boolean => validUnicode(value) && value.trim().length > 0 &&
  !/[\\/\u0000-\u001f\u007f?#]/u.test(value) && !/^(?:~|file:|https?:|[a-z]:)/i.test(value.trimStart());
const contentRow = shape({ sourceIdentityDigest: digest, occurrence: pos, source: sourceLabel, hash: nullable(safeKey),
  heading: textOrNull, chunk: validUnicode, is_code: bit, created_at: integer });
const decisionRow = shape({ session_id: session, number: pos, title: validUnicode, why: validUnicode, question: validUnicode,
  options_json: validUnicode, recommended_json: textOrNull, multi_select: bit, waiting: bit, state: oneOf("open", "answered", "withdrawn"),
  revision: pos, answer_json: textOrNull, note: textOrNull, withdraw_reason: textOrNull, created_at: integer, updated_at: integer,
  answer_seq: nullable(pos), answered_at: nullable(integer), delivered_at: nullable(integer) });
const statusRow = shape({ session_id: session, version: pos, report_json: validUnicode, created_at: integer });
const adoptStatus = shape({ kind: oneOf("adopt-or-fill"), row: statusRow });
const shiftStatus = shape({ kind: oneOf("shift-owner"), fromVersion: pos, toVersion: pos, fingerprint: digest });
const trackedPrFields = shape({ session_id: session, key: prKey, url: safeKey, generation: isMachineId });
const trackedPr = (value: unknown): boolean => {
  if (!trackedPrFields(value)) return false;
  const { key, url } = value as { key: string; url: string };
  const ref = parsePullRequest(url);
  return ref?.key === key && ref.url === url;
};
const frame: Record<string, Check> = {
  conversation: shape({ family: oneOf("conversation"), generation,
    page: shape({ after: seq, through: seq, rows: array(v => message(v) || conversationSession(v)) }) }),
  content: shape({ family: oneOf("content"), rows: array(contentRow) }),
  decisions: shape({ family: oneOf("decisions"), rows: array(decisionRow) }),
  status_reports: shape({ family: oneOf("status_reports"), rows: array(v => adoptStatus(v) || shiftStatus(v)) }),
  status_pull_requests: shape({ family: oneOf("status_pull_requests"), rows: array(trackedPr) }),
};
const action: Record<SessionRowReleaseAction["action"], Check> = {
  "inspect-backfill": shape({ action: oneOf("inspect-backfill"), basis, page, undo: nullable(undo) }),
  "backup-backfill": shape({ action: oneOf("backup-backfill"), basis, planDigest: digest, step }),
  "restore-backfill": shape({ action: oneOf("restore-backfill"), basis, planDigest: digest, backupReceiptDigest: digest,
    inputDigest: digest, step, frame: v => object(v) && tagged(frame, v.family, v) }),
  "verify-backfill": shape({ action: oneOf("verify-backfill"), basis, planDigest: digest, activationDigest: nullable(digest),
    expectedReceiptSetDigest: digest, page }),
  "prepare-store": shape({ action: oneOf("prepare-store"), phase: oneOf("apply", "admit"), activationDigest: digest, step }),
  "seed-store": shape({ action: oneOf("seed-store"), phase: oneOf("apply", "first-home"), activationDigest: digest,
    prepareReceiptDigest: digest, home, seedCut: cut, ownerProofDigest: digest, step }),
  "deactivate-store": shape({ action: oneOf("deactivate-store"), activationDigest: digest, prepareReceiptDigest: digest, step }),
};
function tagged(checks: Record<string, Check>, tag: unknown, v: unknown): boolean {
  return typeof tag === "string" && Object.hasOwn(checks, tag) && checks[tag]!(v);
}
const argsShape = shape({ version, hubMachineId: isMachineId, manifestDigest: digest, releaseId: isMachineId, target,
  request: v => object(v) && tagged(action, v.action, v), requestDigest: digest });
const operationShape = shape({ kind: oneOf(SESSION_ROW_RELEASE_KIND), id: opId, machineId: isMachineId, expectedEpoch: nil, args: argsShape });
const requestShape = shape({ version, kind: oneOf("data"), operation: operationShape });

// Emit keys directly: JSON.stringify on a sorted object reorders integer keys.
function canonical(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) throw new Error("Release JSON depth exceeded");
  if (value === null || typeof value === "boolean" || validUnicode(value) || integer(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new Error("Invalid release JSON array");
    return `[${Array.from({ length: value.length }, (_, i) => {
      if (!Object.hasOwn(value, i)) throw new Error("Invalid release JSON array");
      return canonical(value[i], depth + 1);
    }).join(",")}]`;
  }
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${canonical(key)}:${canonical(value[key], depth + 1)}`).join(",")}}`;
  throw new Error("Invalid release JSON");
}
export { canonical as sessionRowReleaseCanonicalJson, digest as isSessionRowReleaseDigest, MAX_STEPS as SESSION_ROW_RELEASE_MAX_STEPS };

export function isSessionRowReleasePin(value: unknown): value is SessionRowReleasePin { return pin(value); }
export function isSessionRowReleaseHome(value: unknown): boolean { return home(value); }
export function isSessionRowReleaseCut(value: unknown): boolean { return cut(value); }
export function isSessionRowReleaseBasis(value: unknown): boolean { return basis(value); }

export function sessionRowReleaseDigest(domain: string, value: unknown): SessionRowReleaseDigest {
  return createHash("sha256").update(`spider/roam/release-p/v1/${domain}\n${canonical(value)}`).digest("hex") as SessionRowReleaseDigest;
}

const FLEET_SIZE = 8;
export const SESSION_ROW_FLEET_PROCESS_LIMIT = 512;
const processKinds: readonly SessionRowFleetProcessKind[] = ["hub", "supervisor", "top-level-pi", "child", "usage", "other-writer"];
const processKind = oneOf(...processKinds);
const opaqueIdentity = (value: unknown): boolean => safeKey(value) && value.trim().length > 0;
const fleetMachine = { machineId: isMachineId, role: oneOf("hub", "box"), routeDigest: nullable(digest), archiveSha256: digest, cliSha256: digest };
const buildFields = shape({ sha: v => typeof v === "string" && /^[0-9a-f]{7,40}$/.test(v),
  builtAt: v => typeof v === "string" && v.length === 24, version: v => typeof v === "string" && v.length <= 100 });
function cleanBuild(value: unknown): boolean {
  if (!buildFields(value)) return false;
  const { sha, builtAt, version } = value as SessionRowFleetBuild;
  const parsed = parseBuildId(`SPIDER_BUILD_ID=${sha}@${builtAt} v${version}`);
  return parsed?.sha === sha && parsed.builtAt === builtAt && parsed.version === version && !parsed.dirty;
}
const participant = shape({ ...fleetMachine, build: cleanBuild,
  loadedArtifacts: v => object(v) && Object.entries(v).every(([kind, hash]) => processKind(kind) && digest(hash)) });
const fleetManifest = shape({ version, hubMachineId: isMachineId, undoEvidenceManifestDigest: nullable(digest),
  participants: v => Array.isArray(v) && v.length === FLEET_SIZE && Array.from(v).every(participant) });
const identityFields = { kind: processKind, pid: pos, startIdentity: opaqueIdentity };
const processIdentity = shape(identityFields);
const processFact = shape({ ...identityFields, build: cleanBuild, artifactSha256: digest });
const fleetMember = shape({ ...fleetMachine, routeGeneration: nullable(opaqueIdentity), bootIdentity: opaqueIdentity,
  sessionRowReleaseV1: version, censusDigest: digest,
  processes: v => Array.isArray(v) && v.length <= SESSION_ROW_FLEET_PROCESS_LIMIT && Array.from(v).every(processFact) });

export function isSessionRowFleetProcessIdentity(value: unknown): value is SessionRowFleetProcessIdentity {
  return processIdentity(value);
}

export function parseSessionRowFleetManifest(value: unknown): SessionRowFleetManifest | null {
  if (!fleetManifest(value)) return null;
  const manifest = structuredClone(value) as SessionRowFleetManifest;
  const participants = [...manifest.participants].sort((a, b) => a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0);
  return { ...manifest, participants };
}

export function parseSessionRowFleetMember(value: unknown): SessionRowFleetMember | null {
  if (!fleetMember(value)) return null;
  const member = structuredClone(value) as SessionRowFleetMember;
  return { ...member, processes: [...member.processes].sort((a, b) => a.pid - b.pid) };
}
function sameStoreRef(a: SessionRowReleaseHold["target"], b: SessionRowReleaseHold["target"]): boolean {
  return a.machineId === b.machineId && a.storeKey === b.storeKey && a.streamId === b.streamId;
}
export function sameSessionRowReleaseStore(a: SessionRowReleaseArgs["target"], b: SessionRowReleasePin): boolean {
  return pin(b) && sameStoreRef(a, b) && (a.instanceDigest === null || a.instanceDigest === b.instanceDigest);
}
function validPosition(familyName: string, value: unknown): boolean {
  return value === null || (familyName === "status_pull_requests" ? prKey(value) : seq(value));
}
function validBindings(args: SessionRowReleaseArgs): boolean {
  const { request, target: binding } = args;
  if (binding.instanceDigest === null && (request.action !== "inspect-backfill" || request.page.after !== null)) return false;
  if ("step" in request && (request.step.index === 0) !== (request.step.previousReceiptDigest === null)) return false;
  if ("basis" in request) {
    const { scope } = request.basis;
    if (scope.kind === "session" && scope.home.machineId !== binding.machineId) return false;
    if ("page" in request && !validPosition(request.page.family, request.page.after)) return false;
    const forFamily = "page" in request ? request.page.family : "frame" in request ? request.frame.family : null;
    if (scope.kind === "repo-content" && forFamily !== null && forFamily !== "content" ||
        forFamily === "content" && scope.kind !== "repo-content") return false;
    const scopeOfStore = storeScope(binding.storeKey);
    // Repo-content describes the roster, not the physical store that owns content and FTS.
    if (forFamily !== null && scopeOfStore !== (forFamily === "conversation" ? "repo" : "worktree")) return false;
    if (scope.kind === "repo-content" && scopeOfStore !== "worktree") return false;
  } else if (storeScope(binding.storeKey) !== "worktree") return false;
  if ((request.action === "prepare-store" || request.action === "deactivate-store" || request.action === "backup-backfill") && request.step.index !== 0) return false;
  if (request.action === "seed-store" &&
      (request.home.machineId !== binding.machineId || !isDeepStrictEqual(request.seedCut.source, binding))) return false;
  if (request.action !== "restore-backfill") return true;
  if (sessionRowReleaseDigest("frame", request.frame) !== request.inputDigest ||
      Buffer.byteLength(canonical(request.frame)) > FRAME_BYTES) return false;
  const rows = request.frame.family === "conversation" ? request.frame.page.rows : request.frame.rows;
  if (rows.some(row => Buffer.byteLength(canonical(row)) > RECORD_BYTES)) return false;
  if (request.basis.scope.kind === "session") {
    const id = request.basis.scope.home.sessionId;
    if (rows.some(row => "session_id" in row ? row.session_id !== id : "row" in row && row.row.session_id !== id)) return false;
  }
  if (request.frame.family !== "conversation") return true;
  const { after, through, rows: changes } = request.frame.page;
  if (after >= through) return false;
  let previous = after;
  for (const row of changes) {
    const at = row.type === "message" ? row.seq : row.rev;
    if (at <= previous || at > through || (row.type === "message" &&
        (!row.entry_at || !row.entry_id || !row.text || row.row_key !== `${row.entry_at}:${row.entry_id}:${row.part}`)) ||
        (row.type === "session" && !row.started_at)) return false;
    previous = at;
  }
  return true;
}
export function isSessionRowReleaseOperation(value: unknown): boolean {
  return object(value) && value.kind === SESSION_ROW_RELEASE_KIND;
}
export function isSessionRowReleaseEnvelope(value: unknown): value is { operation: unknown } {
  return object(value) && value.kind === "data" && isSessionRowReleaseOperation(value.operation);
}
export function releaseOperationId(value: unknown): string {
  return object(value) && opId(value.id) ? value.id : "";
}
export function parseSessionRowReleaseOperation(value: unknown): SessionRowReleaseOperation | null {
  if (!operationShape(value)) return null;
  try {
    const operation = value as SessionRowReleaseOperation;
    const { requestDigest, ...binding } = operation.args;
    if (operation.machineId !== binding.target.machineId || operation.id !== `p-${requestDigest}` ||
        Buffer.byteLength(canonical(operation)) > SESSION_ROW_RELEASE_CONTROL_BYTES ||
        sessionRowReleaseDigest("request", binding) !== requestDigest || !validBindings(operation.args)) return null;
    return operation;
  } catch { return null; }
}
export function parseSessionRowReleaseRequest(text: string): SessionRowReleaseRequest | null {
  if (Buffer.byteLength(text) > SESSION_ROW_RELEASE_CONTROL_BYTES) return null;
  try {
    const value: unknown = parseRoamJson(text);
    if (!requestShape(value) || !parseSessionRowReleaseOperation((value as SessionRowReleaseRequest).operation)) return null;
    return value as SessionRowReleaseRequest;
  } catch { return null; }
}

const holds = oneOf("unsupported-consumer", "authority-stale", "store-changed", "home-changed", "cut-changed", "step-conflict",
  "layout-drift", "not-prepared", "nonportable-row", "limit-exceeded", "busy", "resource-hold", "backup-unverified",
  "undo-unverified", "archive-mismatch", "feed-collision", "coverage-unproved");
const actionName = (v: unknown): boolean => typeof v === "string" && Object.hasOwn(action, v);
const resultBinding = { version, action: actionName, releaseId: isMachineId, target: pin, requestDigest: digest };
const heldShape = shape({ ...resultBinding, target: shape(store), status: oneOf("held"), code: holds, lastReceiptDigest: nullable(digest),
  feed: nullable(shape({ sessionId: session, cursor: seq, collisionSeq: pos })) });
const layoutProof = shape({ layoutDigest: digest, optionalGroupDigest: nullable(digest), legacyStartupIndexDigest: digest,
  sessionRowsStartupIndexDigest: digest });
const commitBinding = { ...resultBinding, ...stepFields, receiptDigest: digest };
const progress = { status: oneOf("progress", "complete"), boundary: nullable(shape({ family, through: position,
  committedRows: v => seq(v) && v <= PAGE_ROWS })) };
const commitShape: Partial<Record<SessionRowReleaseAction["action"], Check>> = {
  "prepare-store": shape({ ...commitBinding, status: oneOf("complete"), proof: layoutProof }),
  "deactivate-store": shape({ ...commitBinding, status: oneOf("complete"), proof: layoutProof }),
  "backup-backfill": shape({ ...commitBinding, status: oneOf("complete"), proof: shape({ backupId: isMachineId, bytes: pos, sha256: digest }) }),
  "restore-backfill": shape({ ...commitBinding, ...progress, proof: shape({ planDigest: digest, inputDigest: digest, readBackDigest: digest }) }),
  "seed-store": shape({ ...commitBinding, ...progress, proof: shape({ home, sourceCut: cut, seedDigest: digest }) }),
};
const inspectProof = shape({ departureProofDigest: digest, schemaDigest: digest, projectionDigest: digest,
  feed: nullable(shape({ sourceStream: isMachineId, generation, cursor: seq, head: seq, collision: nullable(shape({ seq: pos, through: seq })) })),
  items: array(shape({ keyDigest: digest, ordinal: seq, rowFingerprint: nullable(digest), state: oneOf("present", "deleted", "absent"),
    evidence: oneOf("sql", "undo-1", "undo-2", "feed") })), nextAfter: nullable(position),
  undo: nullable(shape({ ...undoFields, through: seq, tail: oneOf("complete", "sql-proved") })) });
const verifyProof = shape({ planDigest: digest, receiptSetDigest: digest, readBackDigest: digest, keysDigest: digest,
  ftsDigest: nullable(digest), aroundDigest: nullable(digest), statusOrderDigest: nullable(digest), deliveryDigest: nullable(digest),
  prMembershipDigest: nullable(digest), nextAfter: nullable(position) });
const observedShape = (proof: Check): Check => shape({ ...resultBinding, status: oneOf("observed"), proof });
const observedInspect = observedShape(inspectProof), observedVerify = observedShape(verifyProof);

function validCommit(value: unknown, request: SessionRowReleaseArgs, predecessor = false): value is SessionRowReleaseCommit {
  const check = commitShape[request.request.action];
  if (!check?.(value)) return false;
  const result = value as SessionRowReleaseCommit;
  const action = request.request;
  if (!("step" in action) || result.action !== action.action || result.workId !== action.step.workId ||
      result.releaseId !== request.releaseId || !sameSessionRowReleaseStore(request.target, result.target)) return false;
  const { receiptDigest, ...body } = result;
  if (sessionRowReleaseDigest("receipt", body) !== receiptDigest) return false;
  if (predecessor) {
    if (action.step.index < 1 || result.index !== action.step.index - 1 || result.status !== "progress" || receiptDigest !== action.step.previousReceiptDigest) return false;
  } else if (result.index !== action.step.index || result.previousReceiptDigest !== action.step.previousReceiptDigest || result.requestDigest !== request.requestDigest) return false;
  if ("boundary" in result) {
    if (!result.boundary && (result.status === "progress" || result.index !== 0)) return false;
    if (result.boundary && !validPosition(result.boundary.family, result.boundary.through)) return false;
  }
  if (result.action === "prepare-store" || result.action === "deactivate-store") return (result.action === "prepare-store") === (result.proof.optionalGroupDigest !== null);
  if (result.action === "seed-store" && action.action === "seed-store") return isDeepStrictEqual(result.proof.home, action.home) &&
    isDeepStrictEqual(result.proof.sourceCut, action.seedCut) && (!result.boundary || !["conversation", "content"].includes(result.boundary.family));
  if (result.action === "restore-backfill" && action.action === "restore-backfill") return result.proof.planDigest === action.planDigest &&
    (predecessor || result.proof.inputDigest === action.inputDigest && (!result.boundary || result.boundary.family === action.frame.family));
  return true;
}
export function matchesSessionRowReleasePredecessor(value: unknown, request: SessionRowReleaseArgs): value is SessionRowReleaseCommit & { status: "progress" } {
  try { return validCommit(value, request, true); } catch { return false; }
}

type SteppedAction = Extract<SessionRowReleaseAction, { step: unknown }>;
type WithoutStep<T extends SteppedAction> = T extends { action: "restore-backfill" }
  ? Omit<T, "step" | "inputDigest" | "frame"> : Omit<T, "step">;
export type SessionRowReleaseWorkBinding = Omit<SessionRowReleaseArgs, "request" | "requestDigest"> & {
  workId: SteppedAction["step"]["workId"]; binding: WithoutStep<SteppedAction>;
};

// This is a local receipt-table binding, not a new wire field. The restore frame and its
// digest may vary per step; the plan, backup, scope and cut may not.
export function sessionRowReleaseWorkBinding({ request, requestDigest: _, ...identity }: SessionRowReleaseArgs): SessionRowReleaseWorkBinding | null {
  if (!("step" in request)) return null;
  const { step: { workId }, ...action } = request;
  if (action.action === "restore-backfill") {
    const { inputDigest: _input, frame: _frame, ...binding } = action;
    return { ...identity, workId, binding };
  }
  return { ...identity, workId, binding: action };
}
function validObservation(result: SessionRowReleaseResult, { request }: SessionRowReleaseArgs): boolean {
  if (result.status !== "observed") return false;
  if (result.action === "inspect-backfill" && request.action === "inspect-backfill") {
    const { proof } = result;
    if (proof.items.length > request.page.limit || !validPosition(request.page.family, proof.nextAfter) ||
        (request.undo === null) !== (proof.undo === null)) return false;
    if (request.undo && proof.undo && (proof.undo.entryId !== request.undo.entryId || proof.undo.format !== request.undo.format ||
        proof.undo.sha256 !== request.undo.sha256)) return false;
    return request.basis.scope.kind !== "session" || proof.departureProofDigest === request.basis.scope.departureDigest;
  }
  if (result.action !== "verify-backfill" || request.action !== "verify-backfill") return false;
  const { proof } = result;
  if (proof.planDigest !== request.planDigest || proof.receiptSetDigest !== request.expectedReceiptSetDigest ||
      !validPosition(request.page.family, proof.nextAfter)) return false;
  switch (request.page.family) {
    case "conversation": return proof.ftsDigest !== null && proof.aroundDigest !== null;
    case "content": return proof.ftsDigest !== null;
    case "decisions": return proof.deliveryDigest !== null;
    case "status_reports": return proof.statusOrderDigest !== null;
    case "status_pull_requests": return proof.prMembershipDigest !== null;
  }
}
export function parseSessionRowReleaseResult(value: unknown, request: SessionRowReleaseArgs): SessionRowReleaseResult | null {
  try {
    if (!object(value) || value.action !== request.request.action || value.requestDigest !== request.requestDigest || value.releaseId !== request.releaseId) return null;
    if (validCommit(value, request)) return value;
    if (value.status === "held" && heldShape(value)) {
      const result = value as SessionRowReleaseHold;
      const scope = "basis" in request.request ? request.request.basis.scope : null;
      if (!sameStoreRef(result.target, request.target) ||
          (result.code === "feed-collision") !== !!result.feed ||
          result.feed && (scope?.kind !== "session" || result.feed.sessionId !== scope.home.sessionId)) return null;
      return result;
    }
    if (value.action === "inspect-backfill" ? !observedInspect(value) : value.action !== "verify-backfill" || !observedVerify(value)) return null;
    const result = value as Extract<SessionRowReleaseResult, { status: "observed" }>;
    return sameSessionRowReleaseStore(request.target, result.target) && validObservation(result, request) ? result : null;
  } catch { return null; }
}
export function sessionRowReleaseHold(args: SessionRowReleaseArgs, code: SessionRowReleaseHoldCode,
  lastReceiptDigest: SessionRowReleaseDigest | null = null): SessionRowReleaseHold {
  const { machineId, storeKey, streamId } = args.target;
  return { version: 1, action: args.request.action, releaseId: args.releaseId, target: { machineId, storeKey, streamId },
    requestDigest: args.requestDigest, status: "held", code, lastReceiptDigest, feed: null };
}
export class UnadmittedSessionRowRelease extends Error {}

const UNBOUND = "session-row-release-unbound";
const reasons = [SESSION_ROW_RELEASE_KIND, "session-row-release-denied", "session-row-release-invalid", "session-row-release-reconcile"] as const;
export function sessionRowReleaseOutcome(code: Outcome<unknown>["code"], operationId: string,
  value: SessionRowReleaseResult | null = null, unbound = false): Outcome<SessionRowReleaseResult> {
  return { code, reason: unbound ? UNBOUND : reasons[code], operationId, home: null, epoch: null, repairCommand: null, value };
}
export function encodeSessionRowReleaseReply(outcome: Outcome<SessionRowReleaseResult>): string {
  return `${JSON.stringify({ ok: true, value: { version: 1, outcome } })}\n`;
}

// Reserve space for the fixed fields (up to eleven digests, UUIDs, counters and v0 framing),
// the actual escaped keys, and the largest still-unknown continuation position.
export function sessionRowReleaseReplyBound({ target, request }: SessionRowReleaseArgs): number {
  const bytes = (text: string) => Buffer.byteLength(JSON.stringify(text));
  const key = bytes(target.storeKey);
  const fixed = 1536;
  const prPosition = 514; // Canonical PR keys are ASCII without JSON escapes, plus quotes.
  if (request.action === "seed-store") return fixed + key + bytes(request.seedCut.source.storeKey) + bytes(request.home.sessionId) + prPosition;
  const feedId = "basis" in request && request.basis.scope.kind === "session" ? bytes(request.basis.scope.home.sessionId) : 0;
  const position = "page" in request && request.page.family === "status_pull_requests" ||
    "frame" in request && request.frame.family === "status_pull_requests" ? prPosition : 0;
  const items = request.action === "inspect-backfill" ? 512 * request.page.limit : 0;
  return fixed + key + feedId + position + items;
}

export function sessionRowReleaseDeadline(controlMs: number): () => number {
  const limit = Math.min(30_000, controlMs);
  if (!pos(limit)) throw new Error("Invalid release control limit");
  const deadline = performance.now() + limit;
  return () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Release operation timed out");
    return Math.ceil(remaining);
  };
}

const replyShape = shape({ ok: v => v === true, value: shape({ version, outcome: shape({
  code: oneOf(0, 1, 2, 3), reason: oneOf(...reasons, UNBOUND), operationId: opId, home: nil, epoch: nil, repairCommand: nil, value: () => true,
}) }) });
function releaseReply(bytes: Buffer, maxBytes: number, operation: SessionRowReleaseOperation): Outcome<SessionRowReleaseResult> {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes) throw new Error("Invalid release reply size");
  const reply: unknown = parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!replyShape(reply)) throw new Error("Invalid release reply envelope");
  const { outcome } = (reply as { value: { outcome: Outcome<unknown> } }).value;
  if (outcome.operationId !== operation.id || outcome.reason !== reasons[outcome.code] && !(outcome.code === 1 && outcome.reason === UNBOUND))
    throw new Error("Mismatched release reply");
  if (outcome.code !== 0) {
    if (outcome.value !== null) throw new Error("Refused release reply carried a result");
    return { ...outcome, value: null };
  }
  const result = parseSessionRowReleaseResult(outcome.value, operation.args);
  if (!result) throw new Error("Invalid release result binding");
  return { ...outcome, value: result };
}

/** Inactive caller helper. Admission checks the exact resolved route, including revocation and capability. */
export async function exchangeSessionRowRelease(config: RoamConfig, transport: Transport, request: SessionRowReleaseRequest,
  admit: (peer: Peer, args: SessionRowReleaseArgs, remainingMs: number) => Promise<boolean>): Promise<Outcome<SessionRowReleaseResult>> {
  const remaining = sessionRowReleaseDeadline(config.limits.controlMs);
  const stdin = Buffer.from(JSON.stringify(request));
  const parsed = parseSessionRowReleaseRequest(stdin.toString("utf8"));
  const maxBytes = Math.min(SESSION_ROW_RELEASE_CONTROL_BYTES, config.limits.replyBytes);
  if (!parsed || !config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId ||
      parsed.operation.args.hubMachineId !== config.machineId || parsed.operation.machineId === config.machineId ||
      !pos(maxBytes) || maxBytes < sessionRowReleaseReplyBound(parsed.operation.args)) throw new Error("Invalid release exchange");
  const enrolled = config.peers.filter(peer => peer.machineId === parsed.operation.machineId);
  if (enrolled.length !== 1) throw new Error("Release target is not enrolled");
  const peer = await transport.resolve(enrolled[0]!, { timeoutMs: remaining() });
  if (!isDeepStrictEqual(peer, enrolled[0]) || !await admit(peer, structuredClone(parsed.operation.args), remaining()))
    throw new Error("Release target is not admitted");
  const bytes = await transport.exec(peer, ["roam", "agent", "--v0"], { stdin, timeoutMs: remaining(), maxBytes });
  return releaseReply(bytes, maxBytes, parsed.operation);
}
