import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, statfsSync, writeFileSync,
  type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { openDbReadOnly, openSqliteRaw, parsePullRequest, SCHEMA_VERSION, type Db } from "@spider/db-core";
import { isRoamUuid, parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import {
  applyConversationPage, decodeConversationPage, isConversationGeneration,
  type ConversationFeedHead, type ConversationFeedPosition,
} from "@spider/db-core/roam/conversation-feed";
import { GENERATED_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { withStoreLinkFence } from "@spider/db-core/roam/store-links";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import { parseMoveStores } from "./relocate/folder-registry";
import { parseMoveId } from "./relocate/journal";
import type { HomeStore, RelocateId, SessionId } from "./relocate/types";

// The inspect slice of the approved B-P-v1.1 contract. B2 owns wire parsing,
// authenticated route admission, and the checked transport port.
export type BackfillDigest = string & { readonly __backfillDigest: unique symbol };
type LinkedKey = Exclude<StoreKey, "global">;
type Store = { machineId: MachineId; storeKey: LinkedKey; streamId: string };
export type BackfillPin = Store & { instanceDigest: BackfillDigest };
type Target = Store & { instanceDigest: BackfillDigest | null };
type Home = { sessionId: SessionId; machineId: MachineId; homeEpoch: number; moveId: RelocateId | null };
type AwayHome = Home & { moveId: RelocateId };
type Cut = { source: BackfillPin; through: number; projectionDigest: BackfillDigest };
export type BackfillSessionScope = { kind: "session"; home: Home; departureDigest: BackfillDigest };
type ContentScope = { kind: "repo-content"; homesDigest: BackfillDigest; recipientsDigest: BackfillDigest };
export type BackfillBasis = { scope: BackfillSessionScope | ContentScope; sourceCut: Cut };
type ContentBasis = BackfillBasis & { scope: ContentScope };
type SessionBasis = BackfillBasis & { scope: BackfillSessionScope };
type ContentHome = readonly [home: Home, departureDigest: BackfillDigest];
/** Recomputed at the admitted receiver, never taken from the request. */
export type BackfillContentAdmission = { homes: readonly ContentHome[]; recipientsDigest: BackfillDigest };
type Family = "conversation" | "content" | "decisions" | "status_reports" | "status_pull_requests";
type Position = number | string | null;
type Page = { family: Family; after: Position; limit: number };
type Undo = { entryId: string; format: 1 | 2; sha256: BackfillDigest };
/** Private projection of one checked step 0 entry and its admitted linked pair. */
export type BackfillUndoEntry = Undo & { file: string; bytes: number; sessionId: string;
  stores: { project: BackfillPin; repo: BackfillPin } };
type Inspect = { action: "inspect-backfill"; basis: BackfillBasis; page: Page; undo: Undo | null };
export type BackfillInspectionArgs = { version: 1; hubMachineId: MachineId; manifestDigest: BackfillDigest;
  releaseId: string; target: Target; request: Inspect; requestDigest: BackfillDigest };
type Feed = ConversationFeedPosition & { sourceStream: string; generation: string };
type Item = { keyDigest: BackfillDigest; ordinal: number; rowFingerprint: BackfillDigest | null;
  state: "present" | "deleted" | "absent"; evidence: "sql" | "undo-1" | "undo-2" | "feed" };
export type BackfillInspection = { departureProofDigest: BackfillDigest; schemaDigest: BackfillDigest;
  projectionDigest: BackfillDigest; feed: Feed | null; items: readonly Item[]; nextAfter: Position;
  undo: (Undo & { through: number; tail: "complete" | "sql-proved" }) | null };
const holdCodes = ["unsupported-consumer", "authority-stale", "store-changed", "home-changed", "cut-changed",
  "step-conflict", "layout-drift", "not-prepared", "nonportable-row", "limit-exceeded", "busy",
  "resource-hold", "backup-unverified", "undo-unverified", "archive-mismatch", "feed-collision", "coverage-unproved"] as const;
type HoldCode = typeof holdCodes[number];
const knownHold = (value: unknown): HoldCode => holdCodes.find(code => code === value) ?? "coverage-unproved";
type FeedHold = { sessionId: SessionId; cursor: number; collisionSeq: number };
type InspectionBase = { version: 1; action: "inspect-backfill"; releaseId: string; requestDigest: BackfillDigest };
export type BackfillInspectionResult = InspectionBase & (
  | { status: "observed"; target: BackfillPin; proof: BackfillInspection }
  | { status: "held"; target: Store; code: HoldCode; lastReceiptDigest: BackfillDigest | null; feed: FeedHold | null });

type Pair = { target: BackfillPin; sourceCut: Cut; undos: readonly Undo[] };
/** Hub projection of a finalized departure and its proved store pair, not CLI input. */
export type BackfillDeparture = { scope: BackfillSessionScope; repo: Pair; worktree: Pair;
  content: { sourceCut: Cut; recipientsDigest: BackfillDigest } | null };
export type BackfillUndoManifestEntry = Undo & { sessionId: SessionId; stores: { project: Store; repo: Store };
  previousEntryId: string | null };
export type BackfillApproval = { hubMachineId: MachineId; releaseId: string; manifestDigest: BackfillDigest;
  /** B2 projects this complete list after verifying the release manifest and its pinned step 0 bytes. */
  undoEvidence: { manifestDigest: BackfillDigest; entries: readonly BackfillUndoManifestEntry[] };
  historicalCandidates?: readonly SessionId[] };
type Held = { status: "held"; code: HoldCode; feed?: FeedHold };
type ContentRow = { sourceIdentityDigest: BackfillDigest; occurrence: number; source: string;
  hash: string | null; heading: string | null; chunk: string; is_code: 0 | 1; created_at: number };
type ContentFrame = { family: "content"; rows: readonly ContentRow[] };
type ContentMatch = { ordinal: number; rowFingerprint: BackfillDigest };
/** The adoption map stays private. Only frame has the approved wire shape. */
export type BackfillContentBatch = { frame: ContentFrame; adopt: readonly (ContentMatch | null)[] };
export type BackfillStatusRow = { session_id: SessionId; version: number; report_json: string; created_at: number };
type StatusShift = { kind: "shift-owner"; fromVersion: number; toVersion: number; fingerprint: BackfillDigest };
type StatusAction = StatusShift | { kind: "adopt-or-fill"; row: BackfillStatusRow };
type StatusFrame = { family: "status_reports"; rows: readonly StatusAction[] };
type StatusFact = readonly [version: number, fingerprint: BackfillDigest | null];
/** Only frame travels on the wire. Before and pruned are evidence for the private plan. */
export type BackfillStatusBatch = { frame: StatusFrame; before: readonly StatusFact[]; pruned: readonly number[] };
type SourceObservation = { status: "observed"; cut: Cut; conversation: ConversationFeedHead | null;
  content?: readonly ContentFrame[]; statusReports?: readonly BackfillStatusRow[] };
type ContentSource = SourceObservation & { conversation: null; content: readonly ContentFrame[] };

export interface BackfillPorts {
  /** The hub's complete managed home view, not the responding peers' view. */
  homes: Pick<HomeStore, "list">;
  /** Validate the finalized checkpoint, installed links and cut before projecting them. */
  readDeparture(moveId: RelocateId): Promise<BackfillDeparture | null>;
  /** Recompute history and check trigger absence in the pinned hub read snapshot.
   * Bind the conversation offer or worktree status rows in that same snapshot. */
  readSourceCut(basis: BackfillBasis): Promise<SourceObservation | Held>;
  /** B2's checked inspect-only caller on the existing enrolled hub route. */
  inspect(args: BackfillInspectionArgs): Promise<BackfillInspectionResult>;
}
type SqlKey = string | number;
type ReadSqlite = { prepare(sql: string): { get(...params: SqlKey[]): unknown; all(...params: SqlKey[]): unknown[] } };
type InspectionStore = { pin: BackfillPin; db: ReadSqlite; readProof(request: Inspect): Omit<BackfillInspection, "feed" | "undo">;
  undoEvidence?: { manifestDigest: BackfillDigest; entries: readonly BackfillUndoEntry[] };
  contentApproval?: BackfillContentAdmission };
type ConversationPage = ReturnType<typeof decodeConversationPage>;
type BackfillBinding = { releaseId: string; manifestDigest: BackfillDigest; target: BackfillPin;
  basis: BackfillBasis; planDigest: BackfillDigest };
type BackupAction = { action: "backup-backfill"; basis: BackfillBasis; planDigest: BackfillDigest;
  step: { workId: string; index: number; previousReceiptDigest: BackfillDigest | null } };
export type BackfillBackupArgs = Omit<BackfillInspectionArgs, "target" | "request"> & { target: BackfillPin; request: BackupAction };
type BackupBase = { version: 1; action: "backup-backfill"; releaseId: string; requestDigest: BackfillDigest };
type BackupComplete = BackupBase & { status: "complete"; target: BackfillPin; workId: string; index: 0;
  previousReceiptDigest: null; receiptDigest: BackfillDigest; proof: { backupId: string; bytes: number; sha256: BackfillDigest } };
export type BackfillBackupResult = BackupComplete | (BackupBase & { status: "held"; target: Store; code: HoldCode;
  lastReceiptDigest: null; feed: null });
type BackupStore = {
  /** Private settings from the admitted receiver, never request fields. */
  backup: { directory: string; maxBytes: number; minFreeBytes: number };
  /** Recheck the accepted plan's scope, home, source cut and current receiver authority. */
  checkCurrent(binding: BackfillBinding): Held | null;
  /** Open the exact proved link, without migration or sidecar creation. Caller closes the handle. */
  openReadOnly(target: BackfillPin): { pin: BackfillPin; db: Db };
};
type ConversationWork = BackfillBinding & { basis: SessionBasis;
  backupReceiptDigest: BackfillDigest; feed: Feed; frame: { family: "conversation"; generation: string; page: ConversationPage } };
type ContentWork = BackfillBinding & { basis: ContentBasis; backupReceiptDigest: BackfillDigest; batch: BackfillContentBatch };
type StatusWork = BackfillBinding & { basis: SessionBasis; backupReceiptDigest: BackfillDigest; batch: BackfillStatusBatch };
type WriteStore<Work> = BackupStore & { catalog: Db;
  /** Check exact frame and work admission under the current catalog and local owner fences. */
  withVerifiedWrite<T>(work: Work, run: (db: Db) => T): T | Held };
type PlannedScope = { target: BackfillPin; basis: BackfillBasis; destinationProjectionDigest: BackfillDigest; workDigest: BackfillDigest };
type WorkGroup = { target: BackfillPin; sourceCut: Cut; scopes: readonly PlannedScope[] };
export type ContextBackfillPlan = Held | { status: "planned"; planDigest: BackfillDigest;
  scopes: readonly PlannedScope[]; groups: readonly WorkGroup[]; unprovedCandidates: readonly SessionId[];
  /** Zero-based positions in the supplied hint list. Unsafe IDs are not echoed. */
  invalidCandidatePositions?: readonly number[] };

const MAX_SCOPES = 4096, MAX_PAGES = 16_384, MAX_PAGE_ITEMS = 256, MAX_PAGE_BYTES = 256 * 1024;
const MAX_FRAME_ROW_BYTES = 128 * 1024;
const MAX_CONTENT_ROWS = 65_536, MAX_CONTENT_BYTES = 128 * 1024 * 1024;
const MAX_UNDO_BYTES = 64 * 1024 * 1024, MAX_UNDO_LINE_BYTES = 256 * 1024, LEGACY_BATCH_ROWS = 500;
const MAX_BACKUP_BYTES = 1024 * 1024 * 1024, MAX_BACKUP_RECEIPT_BYTES = 4096;
const PROOF_ALLOWANCE_MS = 30_000;
const worktreeFamilies = ["decisions", "status_reports", "status_pull_requests"] as const;
const triggerNames = GENERATED_SESSION_ROW_TRIGGERS.map(trigger => trigger.name);
const held = (code: HoldCode): Held => ({ status: "held", code });
const isDigest = (value: unknown): value is BackfillDigest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isSeq = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const isSession = (value: unknown): value is SessionId => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);

function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || validUnicode(value) ||
      typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map(key => `${canonical(key)}:${canonical(row[key])}`).join(",")}}`;
  }
  throw new Error("Invalid release proof value");
}

const digest = (domain: string, value: unknown): BackfillDigest => createHash("sha256")
  .update(`spider/roam/release-p/v1/${domain}\n`).update(canonical(value)).digest("hex") as BackfillDigest;
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
function sortedSet<T>(items: readonly T[]): T[] {
  const keyed = new Map(items.map(item => [canonical(item), item]));
  if (keyed.size !== items.length) throw new Error("Duplicate release scope");
  return [...keyed.keys()].sort().map(key => keyed.get(key)!);
}

function storeRef({ machineId, storeKey, streamId }: Store): Store { return { machineId, storeKey, streamId }; }
function validPin(pin: BackfillPin, machineId: MachineId): boolean {
  return Object.keys(pin).length === 4 && pin.machineId === machineId && isRoamUuid(pin.streamId) &&
    isDigest(pin.instanceDigest) && validUnicode(pin.storeKey) && Buffer.byteLength(pin.storeKey) <= 512 &&
    !/[\\/\x00-\x20\x7f]/.test(pin.storeKey);
}
function validCut(cut: Cut, hub: MachineId): boolean {
  return Object.keys(cut).length === 3 && validPin(cut.source, hub) && isSeq(cut.through) && isDigest(cut.projectionDigest);
}
function validUndos(undos: readonly Undo[]): boolean {
  return Array.isArray(undos) && undos.length <= MAX_SCOPES && new Set(undos.map(undo => undo?.entryId)).size === undos.length &&
    undos.every(undo => undo && Object.keys(undo).length === 3 && isRoamUuid(undo.entryId) &&
      (undo.format === 1 || undo.format === 2) && isDigest(undo.sha256));
}

const undoRef = ({ entryId, format, sha256 }: Undo): Undo => ({ entryId, format, sha256 });

function manifestHistory(approval: BackfillApproval): Map<SessionId, BackfillUndoManifestEntry[]> | null {
  const evidence = approval.undoEvidence;
  if (evidence?.manifestDigest !== approval.manifestDigest || !Array.isArray(evidence.entries) ||
      evidence.entries.length > MAX_SCOPES) return null;
  const sessions = new Map<SessionId, BackfillUndoManifestEntry[]>(), ids = new Set<string>();
  for (const entry of evidence.entries) {
    if (!entry || !isSession(entry.sessionId) || !validUndos([undoRef(entry)]) || ids.has(entry.entryId) ||
        !entry.stores?.project || !entry.stores.repo || entry.previousEntryId !== null && !isRoamUuid(entry.previousEntryId)) return null;
    const { project, repo } = entry.stores;
    if (!isRoamUuid(project.machineId) || repo.machineId !== project.machineId ||
        !isRoamUuid(project.streamId) || !isRoamUuid(repo.streamId)) return null;
    try { parseMoveStores([project.storeKey, repo.storeKey]); }
    catch { return null; }
    ids.add(entry.entryId);
    const group = sessions.get(entry.sessionId) ?? [];
    group.push(entry);
    sessions.set(entry.sessionId, group);
  }
  for (const [session, group] of sessions) {
    // Previous-entry links specify attempt order without comparing IDs or clocks.
    const byPrevious = new Map(group.map(entry => [entry.previousEntryId, entry]));
    if (byPrevious.size !== group.length) return null;
    const ordered: BackfillUndoManifestEntry[] = [];
    let item = byPrevious.get(null);
    while (item && ordered.length < group.length) {
      ordered.push(item);
      item = byPrevious.get(item.entryId);
    }
    if (item || ordered.length !== group.length) return null;
    sessions.set(session, ordered);
  }
  return sessions;
}

async function awayHomes(hub: MachineId, homes: BackfillPorts["homes"]): Promise<AwayHome[] | Held> {
  const away: AwayHome[] = [], seen = new Set<SessionId>();
  for (const { sessionId, machineId, epoch, moveId, state } of await homes.list()) {
    if (seen.has(sessionId) || state === "moving") return held("home-changed");
    seen.add(sessionId);
    if (machineId === hub) continue;
    if (!isSession(sessionId) || !isRoamUuid(machineId) || !isSeq(epoch) || epoch === 0 || moveId === null)
      return held("coverage-unproved");
    parseMoveId(moveId);
    away.push({ sessionId, machineId, homeEpoch: epoch, moveId });
    if (away.length > MAX_SCOPES) return held("limit-exceeded");
  }
  return sortedSet(away);
}

type InspectionWork = { target: BackfillPin; basis: BackfillBasis; families: readonly Family[]; undos: readonly Undo[] };
function groupKey(target: BackfillPin, sourceCut: Cut): string { return canonical([target, sourceCut]); }

async function enumerateWork(hub: MachineId, roster: readonly AwayHome[], history: ReadonlyMap<SessionId, readonly BackfillUndoManifestEntry[]>,
  ports: BackfillPorts): Promise<InspectionWork[] | Held> {
  const work: InspectionWork[] = [], pins = new Map<string, BackfillPin>();
  const content = new Map<string, { target: BackfillPin; sourceCut: Cut; recipientsDigest: BackfillDigest;
    homes: ContentHome[]; undos: Undo[] }>();
  for (const home of roster) {
    const departure = await ports.readDeparture(home.moveId);
    if (!departure) return held("coverage-unproved");
    const { scope, repo, worktree } = departure;
    if (scope.kind !== "session" || !same(scope.home, home) || !isDigest(scope.departureDigest)) return held("home-changed");
    for (const { target, sourceCut, undos } of [repo, worktree]) {
      if (!validPin(target, home.machineId) || !validCut(sourceCut, hub) || target.storeKey !== sourceCut.source.storeKey)
        return held("store-changed");
      if (!validUndos(undos)) return held("undo-unverified");
      for (const pin of [target, sourceCut.source]) {
        const key = canonical([pin.machineId, pin.storeKey]);
        const prior = pins.get(key);
        if (prior && !same(prior, pin)) return held("store-changed");
        pins.set(key, pin);
      }
    }
    try { parseMoveStores([worktree.target.storeKey, repo.target.storeKey]); }
    catch { return held("store-changed"); }
    const entries = history.get(home.sessionId) ?? [];
    const pair = { repo: storeRef(repo.target), project: storeRef(worktree.target) };
    if (entries.some(entry => !same(entry.stores, pair))) return held("undo-unverified");
    const undos = entries.map(undoRef), expected = sortedSet(undos);
    if (!same(sortedSet(repo.undos), expected) || !same(sortedSet(worktree.undos), expected)) return held("undo-unverified");
    // Construct the wire scope from the current home and proved departure, not a caller object.
    const session: BackfillSessionScope = { kind: "session", home, departureDigest: scope.departureDigest };
    work.push({ target: repo.target, basis: { scope: session, sourceCut: repo.sourceCut }, families: ["conversation"], undos },
      { target: worktree.target, basis: { scope: session, sourceCut: worktree.sourceCut }, families: worktreeFamilies, undos });

    if (departure.content !== null) {
      const { sourceCut, recipientsDigest } = departure.content;
      // Repo scope limits sharing. The physical content and FTS tables are worktree-only.
      if (!validCut(sourceCut, hub) || !same(sourceCut.source, worktree.sourceCut.source)) return held("store-changed");
      if (!isDigest(recipientsDigest)) return held("coverage-unproved");
      const key = groupKey(worktree.target, sourceCut);
      const group = content.get(key) ?? { target: worktree.target, sourceCut, recipientsDigest, homes: [], undos: [] };
      if (group.recipientsDigest !== recipientsDigest) return held("coverage-unproved");
      group.homes.push([home, scope.departureDigest]);
      group.undos.push(...undos);
      content.set(key, group);
    }
    if (work.length + content.size > MAX_SCOPES) return held("limit-exceeded");
  }
  for (const { target, sourceCut, recipientsDigest, homes, undos } of content.values()) {
    const scope: ContentScope = { kind: "repo-content", recipientsDigest, homesDigest: digest("homes", sortedSet(homes)) };
    work.push({ target, basis: { scope, sourceCut }, families: ["content"], undos });
  }
  return work;
}

function feedHold(sessionId: SessionId, feed: Feed): Held | null {
  const { generation, cursor, head, collision } = feed;
  if (!isConversationGeneration(generation) || !isSeq(cursor) || !isSeq(head) || head < cursor) return held("coverage-unproved");
  if (collision === null) return null;
  if (!isSeq(collision.seq) || !isSeq(collision.through) || collision.seq <= cursor || collision.through < collision.seq || collision.through > head)
    return held("coverage-unproved");
  return { status: "held", code: "feed-collision", feed: { sessionId, cursor, collisionSeq: collision.seq } };
}

/** The search status reader can fall back to repo coverage. Backfill cannot. */
function recordedFeed(db: ReadSqlite, sessionId: SessionId, sourceStream: string, targetStream: string): Feed | Held | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_feed'").get()) return null;
  const row = db.prepare(`SELECT scope,source_stream AS sourceStream,target_stream AS targetStream,generation,cursor,head,
    collision,blocked_through AS blockedThrough FROM conversation_feed WHERE active=1 AND scope IN ('',?) ORDER BY scope LIMIT 1`)
    .get(sessionId) as (ConversationFeedHead & { scope: string; sourceStream: string; targetStream: string; cursor: number;
      collision: number | null; blockedThrough: number | null }) | undefined;
  if (!row) return null;
  if (row.scope !== sessionId || (row.collision === null) !== (row.blockedThrough === null)) return held("coverage-unproved");
  if (row.targetStream !== targetStream) return held("store-changed");
  if (row.sourceStream !== sourceStream) return held("cut-changed");
  return { sourceStream, generation: row.generation, cursor: row.cursor, head: row.head,
    collision: row.collision === null ? null : { seq: row.collision, through: row.blockedThrough! } };
}

function inspectionHold(request: Inspect, proof: BackfillInspection): Held | null {
  const { scope, sourceCut } = request.basis;
  if (proof.departureProofDigest !== (scope.kind === "session" ? scope.departureDigest : scope.homesDigest)) return held("home-changed");
  if (!isDigest(proof.schemaDigest) || !isDigest(proof.projectionDigest)) return held("coverage-unproved");
  const undo = proof.undo;
  if (request.undo === null ? undo !== null : undo === null || undo.entryId !== request.undo.entryId ||
      undo.format !== request.undo.format || undo.sha256 !== request.undo.sha256 || !isSeq(undo.through) ||
      undo.tail !== "complete" && undo.tail !== "sql-proved") return held("undo-unverified");
  if (!proof.feed) return null;
  if (scope.kind !== "session" || request.page.family !== "conversation" || proof.feed.sourceStream !== sourceCut.source.streamId)
    return held("cut-changed");
  return feedHold(scope.home.sessionId, proof.feed);
}

function progress(page: Page, proof: BackfillInspection): boolean {
  const { nextAfter, items } = proof;
  if (nextAfter === null) return true;
  if (!items.length) return false;
  // The checked wire boundary validates canonical PR keys; here bind their order.
  if (page.family === "status_pull_requests") return typeof nextAfter === "string" &&
    (page.after === null || typeof page.after === "string" && nextAfter > page.after);
  return isSeq(nextAfter) && nextAfter === items.at(-1)?.ordinal &&
    (page.after === null || typeof page.after === "number" && nextAfter > page.after);
}

/** Check the actual SQLite schema, including partial or renamed capture triggers. */
export function backfillLayoutInactive(db: ReadSqlite): boolean {
  const parameters = triggerNames.map(() => "?").join(",");
  return !db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND
    (tbl_name COLLATE NOCASE IN (?,?,?) OR name COLLATE NOCASE IN (${parameters})) LIMIT 1`).get(...worktreeFamilies, ...triggerNames);
}

class BackfillRefusal extends Error {
  constructor(readonly code: HoldCode) { super(code); }
}
function refuseUnless(condition: unknown, code: HoldCode): asserts condition {
  if (!condition) throw new BackfillRefusal(code);
}
function problemCode(error: unknown, otherwise: HoldCode): HoldCode {
  if (error instanceof BackfillRefusal) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code) ? "busy" : otherwise;
}

function checkPrivateDirectory(directory: string): void {
  if (!isAbsolute(directory) || resolve(directory) !== directory || realpathSync(directory) !== directory)
    throw new Error("Unsafe evidence directory");
  const info = lstatSync(directory, { bigint: true });
  if (!info.isDirectory() || !privateMode(info, 0o700n)) throw new Error("Unsafe evidence directory");
}
function privateMode(info: BigIntStats, mode: bigint): boolean {
  return (info.mode & 0o7777n) === mode && (process.getuid === undefined || info.uid === BigInt(process.getuid()));
}
function stamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mode, info.uid, info.nlink, info.mtimeNs, info.ctimeNs].join(":");
}

/** Only for immutable evidence and completed private backups. Never pass a linked SQLite file. */
function hashPrivateFile(file: string, maxBytes: number, deadline: number, use?: (chunk: Buffer) => void) {
  checkPrivateDirectory(dirname(file));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || !privateMode(info, 0o600n) || info.nlink !== 1n || info.size <= 0n || info.size > BigInt(maxBytes))
      throw new Error("Unsafe or oversized evidence file");
    const bytes = Number(info.size), hash = createHash("sha256"), block = Buffer.allocUnsafe(64 * 1024);
    for (let offset = 0; offset < bytes;) {
      if (performance.now() >= deadline) throw new Error("Evidence read deadline");
      const count = readSync(fd, block, 0, Math.min(block.length, bytes - offset), offset);
      if (!count) throw new Error("Evidence file truncated");
      const chunk = block.subarray(0, count);
      hash.update(chunk);
      use?.(chunk);
      offset += count;
    }
    const original = stamp(info);
    if (original !== stamp(fstatSync(fd, { bigint: true })) || original !== stamp(lstatSync(file, { bigint: true })))
      throw new Error("Evidence file changed");
    return { bytes, sha256: hash.digest("hex") as BackfillDigest, stamp: original };
  } finally { closeSync(fd); }
}

function exactObject<T extends string>(value: unknown, ...keys: T[]): value is Record<T, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Legacy fingerprint order is not the current portable row projection. In
// particular, these rows include local-only columns and omit generated keys.
const legacyTables = {
  conversation_sessions: { scope: "repo", key: ["session_id"], fields: "session_id rev started_at name first_words" },
  conversation_messages: { scope: "repo", key: ["id"], fields: "seq row_key session_id entry_at entry_id part kind label text" },
  content: { scope: "worktree", key: ["id"], fields: "source path hash heading chunk is_code created_at" },
  status_reports: { scope: "worktree", key: ["session_id", "version"], fields: "session_id version report_json created_at" },
  status_pull_requests: { scope: "worktree", key: ["session_id", "key"], fields: "session_id key url generation title state last_attempt rate_limited" },
  decisions: { scope: "worktree", key: ["session_id", "number"], fields: "session_id number title why question options_json recommended_json multi_select waiting state revision seen_revision answer_json note withdraw_reason created_at updated_at answer_seq answered_at delivered_at" },
  sessions_fts: { scope: "worktree", key: ["rowid"], fields: "id name summary content" },
} as const;
type LegacyTable = keyof typeof legacyTables;
type LegacyKey = { table: LegacyTable; key: SqlKey[] };
type LegacyRecord = LegacyKey & { fingerprint: BackfillDigest; fromVersion?: number };
const legacyFts = {
  conversation_fts: "usingfts5(text,content='conversation_messages',content_rowid='id',tokenize='porterunicode61')",
  content_fts: "usingfts5(source,heading,chunk)",
  sessions_fts: "usingfts5(idunindexed,name,summary,content)",
} as const;
const integerKeyColumns = new Set(["id", "rowid", "number", "version"]);
const quoteColumn = (value: string) => `"${value}"`; // only called with the fixed column lists above
const positiveKey = (value: unknown): value is number => isSeq(value) && value > 0;
const storeKind = (pin: BackfillPin) => pin.storeKey.startsWith("repo:") ? "repo" : "worktree";

function checkBackfillIdentity(db: ReadSqlite, pin: BackfillPin): void {
  refuseUnless(db.prepare("SELECT 1 FROM main.roam_meta WHERE id=1 AND machine_id=? AND store_key=? AND stream_id=?")
    .get(pin.machineId, pin.storeKey, pin.streamId), "store-changed");
}

function backfillSchemaDigest(db: ReadSqlite, pin: BackfillPin): BackfillDigest {
  const layout = (condition: unknown) => refuseUnless(condition, "layout-drift");
  layout(backfillLayoutInactive(db));
  const kind = storeKind(pin);
  const fts = kind === "repo" ? ["conversation_fts"] as const : ["content_fts", "sessions_fts"] as const;
  const tables = Object.entries(legacyTables).filter(([, table]) => table.scope === kind);
  const targets = new Set<string>([...tables.map(([name]) => name), ...fts]);
  const affects = (name: string) => targets.has(name.toLowerCase()) || fts.some(index => name.toLowerCase().startsWith(index + "_"));
  const schema = db.prepare(`SELECT type,name,tbl_name AS owner,sql FROM main.sqlite_schema
    ORDER BY type,name LIMIT 4097`).all() as { type: string; name: string; owner: string; sql: string | null }[];
  layout(schema.length <= 4096 && !schema.some(row => row.type === "trigger" && affects(row.owner)));
  const definitions = schema.filter(row => affects(row.owner));
  const tableTypes = new Map((db.prepare("SELECT name,type FROM pragma_table_list() WHERE schema='main'").all() as
    { name: string; type: string }[]).map(row => [row.name, row.type]));
  const columns = tables.map(([name, table]) => {
    const virtual = name === "sessions_fts";
    layout(tableTypes.get(name) === (virtual ? "virtual" : "table"));
    const info = db.prepare(`SELECT name,type,"notnull" AS required,dflt_value AS defaultValue,pk
      FROM pragma_table_info(?, 'main') ORDER BY cid`).all(name) as
      { name: string; type: string; required: number; defaultValue: string | null; pk: number }[];
    const expected = new Set([...table.fields.split(" "), ...table.key.filter(column => column !== "rowid")]);
    const pk = info.filter(col => col.pk).sort((a, b) => a.pk - b.pk).map(col => col.name);
    layout(info.length === expected.size && info.every(col => expected.has(col.name)) &&
      same(pk, virtual ? [] : table.key) && (virtual || !table.key.some(key => integerKeyColumns.has(key) &&
        info.find(col => col.name === key)?.type.toUpperCase() !== "INTEGER")));
    return [name, info.map(col => [col.name, col.type, col.required, col.defaultValue, col.pk])];
  });
  for (const index of fts) {
    const ddl = definitions.find(row => row.type === "table" && row.name === index)?.sql;
    layout(tableTypes.get(index) === "virtual" && ddl?.toLowerCase().replace(/\s+/g, "").replaceAll('"', "'").endsWith(legacyFts[index]));
  }
  // A foreign key to or from a legacy target changes what a later write could affect.
  const foreignKeys = db.prepare(`SELECT DISTINCT listed.name AS owner,fk."table" AS target
    FROM pragma_table_list() AS listed JOIN pragma_foreign_key_list(listed.name, 'main') AS fk
    WHERE listed.schema='main' AND listed.type='table' LIMIT 4097`).all() as { owner: string; target: string }[];
  layout(foreignKeys.length <= 4096 && !foreignKeys.some(fk => affects(fk.owner) || affects(fk.target)));
  const { user_version: version } = db.prepare("PRAGMA main.user_version").get() as { user_version: number };
  const { encoding } = db.prepare("PRAGMA main.encoding").get() as { encoding: string };
  layout(version === SCHEMA_VERSION && encoding === "UTF-8");
  return digest("backfill-schema", [version, definitions.map(row => [row.type, row.name, row.owner, row.sql]), columns]);
}

function approvedUndo(args: BackfillInspectionArgs, store: InspectionStore, undo: Undo,
  hasHome: (sessionId: string) => boolean): BackfillUndoEntry {
  const { undoEvidence: approval, pin } = store;
  refuseUnless(approval?.manifestDigest === args.manifestDigest, "undo-unverified");
  const matches = approval.entries.filter(entry => entry.entryId === undo.entryId);
  const [entry] = matches;
  refuseUnless(matches.length === 1 && isRoamUuid(undo.entryId) && isDigest(undo.sha256) &&
    entry.format === undo.format && entry.sha256 === undo.sha256 && hasHome(entry.sessionId) &&
    entry.stores.repo.machineId === pin.machineId && entry.stores.project.machineId === pin.machineId &&
    same(entry.stores[storeKind(pin) === "repo" ? "repo" : "project"], pin), "undo-unverified");
  try { parseMoveStores([entry.stores.project.storeKey, entry.stores.repo.storeKey]); }
  catch { throw new BackfillRefusal("undo-unverified"); }
  return entry;
}

function checkUndoHeader(header: unknown, entry: BackfillUndoEntry): void {
  const { format, sessionId } = entry;
  const valid = (condition: unknown) => refuseUnless(condition, "undo-unverified");
  if (format === 2) {
    refuseUnless(exactObject(header, "format", "stores", "schemas", "session"), "undo-unverified");
    valid(header.session === sessionId && exactObject(header.schemas, "project", "repo") &&
      isDigest(header.schemas.project) && isDigest(header.schemas.repo));
  } else refuseUnless(exactObject(header, "format", "stores"), "undo-unverified");
  refuseUnless(header.format === format && exactObject(header.stores, "project", "repo"), "undo-unverified");
  for (const name of ["project", "repo"] as const) {
    const original = header.stores[name], pin = entry.stores[name];
    // Historical locator is not a current link, nor even used as a path.
    valid(Array.isArray(original) && original.length === 2 && validUnicode(original[0]) && isAbsolute(original[0]) &&
      Array.isArray(original[1]) && original[1].length === 3 &&
      original[1][0] === pin.machineId && original[1][1] === pin.streamId && original[1][2] === pin.storeKey);
  }
}

function undoTuple(value: unknown, sessionId: string): LegacyRecord {
  refuseUnless(Array.isArray(value) && (value.length === 3 || value.length === 4), "undo-unverified");
  const [table, key, fingerprint, fromVersion] = value as unknown[];
  refuseUnless(typeof table === "string" && Object.hasOwn(legacyTables, table) && Array.isArray(key) && isDigest(fingerprint), "undo-unverified");
  const name = table as LegacyTable, spec = legacyTables[name];
  refuseUnless(key.length === spec.key.length && spec.key.every((column, index) => integerKeyColumns.has(column) ? positiveKey(key[index]) :
    validUnicode(key[index]) && key[index].length > 0 && (column !== "session_id" || spec.scope === "repo" || key[index] === sessionId)), "undo-unverified");
  if (value.length === 3) return { table: name, key, fingerprint };
  refuseUnless(name === "status_reports" && positiveKey(fromVersion) && key[1] > fromVersion, "undo-unverified");
  return { table: name, key, fingerprint, fromVersion };
}

const legacyLocator = ({ table, key }: LegacyKey) => JSON.stringify([table, key]);

function scanUndo(entry: BackfillUndoEntry, wants: (record: LegacyRecord) => boolean, deadline: number) {
  const line = Buffer.allocUnsafe(MAX_UNDO_LINE_BYTES), decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const selected = new Map<string, LegacyRecord>();
  let used = 0;
  const state: { header: boolean; done: boolean; through: number; pending: LegacyRecord[] | null; last: LegacyRecord[] | null } =
    { header: false, done: false, through: 0, pending: null, last: null };
  function select(batch: readonly LegacyRecord[]): void {
    for (const record of batch) {
      if (!wants(record)) continue;
      const locator = legacyLocator(record);
      refuseUnless(!selected.has(locator) && selected.size < MAX_PAGE_ITEMS, "undo-unverified");
      selected.set(locator, record);
    }
  }
  function consume(item: unknown): void {
    if (!state.header) { checkUndoHeader(item, entry); state.header = true; return; }
    refuseUnless(!state.done, "undo-unverified");
    if (state.pending) {
      refuseUnless(exactObject(item, "commit") && item.commit === true, "undo-unverified");
      select(state.pending);
      state.last = state.pending;
      state.pending = null;
      state.through++;
    } else if (exactObject(item, "done") && item.done === true) {
      state.done = true;
    } else {
      refuseUnless(exactObject(item, "prepare") && Array.isArray(item.prepare) &&
        item.prepare.length > 0 && item.prepare.length <= LEGACY_BATCH_ROWS, "undo-unverified");
      const batch = item.prepare.map(value => undoTuple(value, entry.sessionId));
      refuseUnless(batch.every(row => row.table === batch[0].table) && new Set(batch.map(legacyLocator)).size === batch.length, "undo-unverified");
      state.pending = batch;
    }
  }
  const actual = hashPrivateFile(entry.file, MAX_UNDO_BYTES, deadline, chunk => {
    for (let at = 0; at < chunk.length;) {
      const newline = chunk.indexOf(0x0a, at), end = newline < 0 ? chunk.length : newline;
      refuseUnless(used + end - at <= line.length, "undo-unverified");
      chunk.copy(line, used, at, end);
      used += end - at;
      if (newline < 0) break;
      consume(parseRoamJson(decoder.decode(line.subarray(0, used))));
      used = 0;
      at = end + 1;
    }
  });
  const { header, done, pending, last } = state;
  let { through } = state;
  refuseUnless(header && actual.bytes === entry.bytes && actual.sha256 === entry.sha256, "undo-unverified");
  if (used) {
    // A fragment is never a record. Only a torn marker after a full prepare or
    // full pair has a known SQL read-back boundary. A torn prepare must hold.
    const marker = pending ? '{"commit":true}' : '{"done":true}';
    refuseUnless(!done && used >= 3 && used <= marker.length && marker.startsWith(decoder.decode(line.subarray(0, used))), "undo-unverified");
  }
  const complete = done || entry.format === 1 && through > 0 && !used && !pending;
  const tail = complete ? null : pending ?? last;
  refuseUnless(complete || tail, "undo-unverified");
  if (pending) { select(pending); through++; }
  return { selected, through, tail };
}

type LegacyScalar = SqlKey | null;
function legacyRowReader(db: ReadSqlite, table: LegacyTable, sessionId: string) {
  const spec = legacyTables[table];
  const cols = spec.fields.split(" "), fields = cols.map(quoteColumn);
  const where = spec.key.map(column => `${quoteColumn(column)}=?`);
  const extra = table === "content" ? [] : [sessionId];
  if (extra.length) where.push(table === "sessions_fts" ? '"id"=?' : '"session_id"=?');
  const bytes = fields.map(field => `coalesce(length(CAST(${field} AS BLOB)),0)`).join(" + ");
  // Tell SQLite to return raw bytes for TEXT so invalid UTF-8 cannot be
  // replaced by U+FFFD before the fingerprint. Legacy tuples have no BLOBs or REALs.
  const projections = fields.map(field => `CASE WHEN typeof(${field})='text' THEN CAST(${field} AS BLOB) ELSE ${field} END AS ${field}`);
  const types = fields.map(field => `typeof(${field}) IN ('integer','text','null')`).join(" AND ");
  const stmt = db.prepare(`SELECT ${projections.join(",")} FROM main.${table} WHERE ${where.join(" AND ")}
    AND (${bytes})<=? AND ${types}`);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return (key: readonly SqlKey[]): LegacyScalar[] | undefined => {
    const row = stmt.get(...key, ...extra, MAX_UNDO_LINE_BYTES) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const values = cols.map(name => row[name] instanceof Uint8Array ? decoder.decode(row[name] as Uint8Array) : row[name]);
    refuseUnless(values.every(value => value === null || validUnicode(value) || typeof value === "number" && Number.isSafeInteger(value)), "undo-unverified");
    return values as LegacyScalar[];
  };
}

function readLegacyRow(db: ReadSqlite, entry: LegacyKey, sessionId: string): LegacyScalar[] | undefined {
  return legacyRowReader(db, entry.table, sessionId)(entry.key);
}

function legacyFingerprint(row: readonly LegacyScalar[]): BackfillDigest {
  // Python json.dumps(ensure_ascii=True, separators=(',', ':')) also escapes
  // DEL and emits a pair of lowercase escapes for supplementary characters.
  const ascii = JSON.stringify(row).replace(/[\u007f-\uffff]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return createHash("sha256").update(ascii, "ascii").digest("hex") as BackfillDigest;
}

function undoPageKeys(db: ReadSqlite, page: Page, sessionId: string): { rows: (LegacyKey & { ordinal: number })[]; nextAfter: Position } {
  refuseUnless(positiveKey(page.limit) && page.limit <= MAX_PAGE_ITEMS, "limit-exceeded");
  if (page.family === "conversation") {
    refuseUnless(page.after === null || isSeq(page.after), "coverage-unproved");
    const after = page.after ?? 0;
    const rows = db.prepare(`SELECT 'conversation_messages' AS kind,id AS key,seq AS ordinal
      FROM main.conversation_messages WHERE session_id=? AND seq>?
      UNION ALL SELECT 'conversation_sessions',session_id,rev FROM main.conversation_sessions WHERE session_id=? AND rev>?
      ORDER BY ordinal LIMIT ?`).all(sessionId, after, sessionId, after, page.limit + 1) as
      { kind: "conversation_messages" | "conversation_sessions"; key: SqlKey; ordinal: number }[];
    refuseUnless(rows.every((row, i) => positiveKey(row.ordinal) && row.ordinal > (rows[i - 1]?.ordinal ?? after) &&
      (row.kind === "conversation_messages" ? positiveKey(row.key) : row.key === sessionId)), "coverage-unproved");
    return { rows: rows.slice(0, page.limit).map(row => ({ table: row.kind, key: [row.key], ordinal: row.ordinal })),
      nextAfter: rows.length > page.limit ? rows[page.limit - 1].ordinal : null };
  }
  // Historical content lives in a legacy project store. Its authorized repo
  // scope and occurrence proof are handled by E's content reconciliation.
  refuseUnless(page.family !== "content", "coverage-unproved");
  const table = page.family, key = legacyTables[table].key[1];
  const strings = table === "status_pull_requests";
  const after = page.after ?? (strings ? "" : 0);
  refuseUnless(strings ? validUnicode(after) : isSeq(after), "coverage-unproved");
  const rows = db.prepare(`SELECT ${quoteColumn(key)} AS key${strings ? ",url" : ""} FROM main.${table} WHERE session_id=?
    AND ${quoteColumn(key)} COLLATE BINARY>? ORDER BY ${quoteColumn(key)} COLLATE BINARY LIMIT ?`)
    .all(sessionId, after, page.limit + 1) as { key: SqlKey; url?: string }[];
  refuseUnless(rows.every(row => strings ? parsePullRequest(row.url)?.key === row.key : positiveKey(row.key)), "nonportable-row");
  return { rows: rows.slice(0, page.limit).map(row => ({ table, key: [sessionId, row.key], ordinal: strings ? 0 : Number(row.key) })),
    nextAfter: rows.length > page.limit ? rows[page.limit - 1].key : null };
}

function proveUndoTail(db: ReadSqlite, pin: BackfillPin, sessionId: string, tail: readonly LegacyRecord[] | null,
  pageKeys: readonly LegacyKey[] = []): Map<string, LegacyScalar[]> {
  const exact = new Map<string, LegacyScalar[]>();
  if (!tail) return exact;
  // Only a complete read-back of this batch in its admitted store can prove it.
  refuseUnless(new Set([...pageKeys, ...tail].map(legacyLocator)).size <= MAX_PAGE_ITEMS && tail.every(row =>
    legacyTables[row.table].scope === storeKind(pin) && row.table !== "content"), "undo-unverified");
  const inserts = new Set<string>();
  for (const record of tail) {
    const values = readLegacyRow(db, record, sessionId), locator = legacyLocator(record);
    refuseUnless(values && legacyFingerprint(values) === record.fingerprint, "undo-unverified");
    exact.set(locator, values);
    if (record.fromVersion === undefined) inserts.add(locator);
  }
  for (const { fromVersion, key, fingerprint } of tail) {
    if (fromVersion === undefined) continue;
    const from: LegacyKey = { table: "status_reports", key: [sessionId, fromVersion] };
    const old = db.prepare("SELECT 1 FROM main.status_reports WHERE session_id=? AND version=?").get(sessionId, fromVersion);
    if (!old) continue;
    // The same batch can fill the vacated ordinal with a different, proved report.
    const locator = legacyLocator(from), replacement = exact.get(locator);
    refuseUnless(inserts.has(locator) && replacement &&
      legacyFingerprint([sessionId, key[1], replacement[2], replacement[3]]) !== fingerprint, "undo-unverified");
  }
  return exact;
}

function proveUndoPage(db: ReadSqlite, pin: BackfillPin, page: Page, entry: BackfillUndoEntry) {
  const deadline = performance.now() + PROOF_ALLOWANCE_MS, { sessionId } = entry;
  const { rows, nextAfter } = undoPageKeys(db, page, sessionId);
  const wanted = new Set(rows.map(legacyLocator));
  const scan = scanUndo(entry, record => wanted.has(legacyLocator(record)), deadline);
  const exact = proveUndoTail(db, pin, sessionId, scan.tail, rows);
  const items = rows.map((row): Item => {
    refuseUnless(performance.now() < deadline, "limit-exceeded");
    const locator = legacyLocator(row), recorded = scan.selected.get(locator);
    const actual = exact.get(locator) ?? readLegacyRow(db, row, sessionId);
    refuseUnless(actual, "undo-unverified");
    const rowFingerprint = legacyFingerprint(actual);
    refuseUnless(!recorded || rowFingerprint === recorded.fingerprint, "undo-unverified");
    // The legacy message ID locates the SQL row. Its actual stable key and seq
    // prove identity; we never export the local ID or a ledger body.
    const key = row.table === "conversation_messages" ? [actual[2], actual[1], actual[0]] : row.key;
    return { keyDigest: digest("history-key", [row.table, key]), ordinal: row.ordinal, rowFingerprint,
      state: "present", evidence: recorded ? entry.format === 1 ? "undo-1" : "undo-2" : "sql" };
  });
  const { entryId, format, sha256 } = entry;
  const undo: BackfillInspection["undo"] = { entryId, format, sha256, through: scan.through, tail: scan.tail ? "sql-proved" : "complete" };
  return { items, nextAfter, undo };
}

// Same ordinal window as the normal status writer. It is not a count of
// imported rows, and running the restore does not apply the writer's prune.
const STATUS_RETENTION = 5;
const statusValues = ({ session_id, version, report_json, created_at }: BackfillStatusRow) =>
  [session_id, version, report_json, created_at] as const;
const statusFingerprint = ({ session_id, report_json, created_at }: BackfillStatusRow) =>
  digest("status-owner-row", [session_id, report_json, created_at]);
const statusShiftKey = (sessionId: SessionId, version: number) => digest("status-shift-key", [sessionId, version]);
const statusKey = (sessionId: SessionId, version: number) => digest("history-key", ["status_reports", [sessionId, version]]);

function checkStatusTarget(target: BackfillPin, basis: SessionBasis): void {
  refuseUnless(basis.scope.kind === "session" && isSession(basis.scope.home.sessionId), "coverage-unproved");
  refuseUnless(storeScope(target.storeKey) === "worktree" && target.storeKey === basis.sourceCut.source.storeKey &&
    target.machineId === basis.scope.home.machineId, "store-changed");
}

function readStatusRows(db: ReadSqlite, sessionId: SessionId): BackfillStatusRow[] {
  const keys = db.prepare(`SELECT version FROM main.status_reports WHERE session_id=? ORDER BY version LIMIT ?`)
    .all(sessionId, MAX_PAGE_ITEMS + 1) as { version: unknown }[];
  refuseUnless(keys.length <= MAX_PAGE_ITEMS, "limit-exceeded");
  const read = legacyRowReader(db, "status_reports", sessionId);
  return keys.map(({ version }) => {
    refuseUnless(positiveKey(version), "nonportable-row");
    const values = read([sessionId, version]);
    const report_json = values?.[2], created_at = values?.[3];
    refuseUnless(values?.[0] === sessionId && values[1] === version && validUnicode(report_json) && isSeq(created_at), "nonportable-row");
    return { session_id: sessionId, version, report_json, created_at };
  });
}

/** The hub includes these exact rows in the accepted worktree source cut. */
export function readBackfillStatusSource(db: Db, pin: BackfillPin, sessionId: SessionId): readonly BackfillStatusRow[] | Held {
  try {
    refuseUnless(db.raw.readonly && storeScope(pin.storeKey) === "worktree", "store-changed");
    refuseUnless(isSession(sessionId), "coverage-unproved");
    return db.raw.transaction(() => {
      checkBackfillIdentity(db, pin);
      backfillSchemaDigest(db, pin);
      return readStatusRows(db, sessionId);
    }).deferred();
  } catch (error) { return held(problemCode(error, "coverage-unproved")); }
}

function statusSnapshot(db: ReadSqlite, target: BackfillPin, sessionId: SessionId) {
  const rows = readStatusRows(db, sessionId);
  const facts = new Map<number, BackfillDigest | null>(rows.map(row => [row.version, legacyFingerprint(statusValues(row))]));
  // Slash is forbidden in session IDs. This range reads just this session's
  // deterministic report keys using the (entity,row_key) index.
  const prefix = `${sessionId}/`;
  const deletes = db.prepare(`SELECT row_key,origin_machine,origin_stream FROM main.roam_versions
    WHERE entity='status_reports' AND row_key>=? AND row_key<? AND deleted=1 LIMIT ?`)
    .all(prefix, `${sessionId}0`, MAX_PAGE_ITEMS + 1) as { row_key: string; origin_machine: string; origin_stream: string }[];
  refuseUnless(rows.length + deletes.length <= MAX_PAGE_ITEMS, "limit-exceeded");
  for (const { row_key, origin_machine, origin_stream } of deletes) {
    const key = row_key.slice(prefix.length), version = Number(key);
    refuseUnless(positiveKey(version) && String(version) === key && !facts.has(version) &&
      origin_machine === target.machineId && origin_stream === target.streamId, "coverage-unproved");
    facts.set(version, null);
  }
  return { rows, facts: [...facts].sort(([a], [b]) => a - b) };
}

const statusShiftTable = "roam_history_status_shifts_v1";
const statusShiftSchema = `CREATE TABLE ${statusShiftTable} (
  binding_digest TEXT NOT NULL,
  from_version INTEGER NOT NULL CHECK (from_version > 0),
  to_version INTEGER NOT NULL CHECK (to_version > from_version),
  row_fingerprint TEXT NOT NULL,
  PRIMARY KEY (binding_digest, from_version),
  UNIQUE (binding_digest, to_version)
) STRICT, WITHOUT ROWID`;
type SavedStatusShift = { from_version: number; to_version: number; row_fingerprint: BackfillDigest };
// A new plan or release ID cannot make this home's saved ordinal movable again.
const statusShiftBinding = (target: BackfillPin, scope: BackfillSessionScope) => digest("status-shift-binding", { target, scope });

function readStatusShifts(db: ReadSqlite, binding: BackfillDigest): SavedStatusShift[] | null {
  const table = db.prepare(`SELECT type,sql FROM main.sqlite_schema WHERE name=? COLLATE NOCASE`).get(statusShiftTable) as
    { type: string; sql: string | null } | undefined;
  if (!table) return null;
  refuseUnless(table.type === "table" && table.sql === statusShiftSchema && !db.prepare(`SELECT 1 FROM main.sqlite_schema
    WHERE type='trigger' AND tbl_name=? COLLATE NOCASE LIMIT 1`).get(statusShiftTable), "layout-drift");
  const shifts = db.prepare(`SELECT from_version,to_version,row_fingerprint FROM main.${statusShiftTable}
    WHERE binding_digest=? ORDER BY from_version LIMIT ?`).all(binding, MAX_PAGE_ITEMS + 1) as SavedStatusShift[];
  refuseUnless(shifts.length <= MAX_PAGE_ITEMS, "limit-exceeded");
  refuseUnless(shifts.every(row => positiveKey(row.from_version) && positiveKey(row.to_version) &&
    row.to_version > row.from_version && isDigest(row.row_fingerprint)), "step-conflict");
  return shifts;
}

type StatusClaim = { fingerprint: BackfillDigest; fromVersion?: number; evidence: Item["evidence"] };
function inspectStatusPage(db: ReadSqlite, target: BackfillPin, scope: BackfillSessionScope, page: Page, entry: BackfillUndoEntry | null) {
  const { sessionId } = scope.home;
  refuseUnless(page.after === null || isSeq(page.after), "coverage-unproved");
  refuseUnless(positiveKey(page.limit) && page.limit <= MAX_PAGE_ITEMS, "limit-exceeded");
  const { rows, facts } = statusSnapshot(db, target, sessionId);
  const current = new Map(rows.map(row => [row.version, row]));
  const claims = new Map<number, StatusClaim>();
  let undo: BackfillInspection["undo"] = null;
  if (entry) {
    try {
      const scan = scanUndo(entry, record => record.table === "status_reports", performance.now() + PROOF_ALLOWANCE_MS);
      proveUndoTail(db, target, sessionId, scan.tail);
      for (const { key, fingerprint, fromVersion } of scan.selected.values())
        claims.set(Number(key[1]), { fingerprint, fromVersion, evidence: entry.format === 1 ? "undo-1" : "undo-2" });
      undo = { ...undoRef(entry), through: scan.through, tail: scan.tail ? "sql-proved" : "complete" };
    } catch (error) { throw new BackfillRefusal(problemCode(error, "undo-unverified")); }
  }
  for (const { from_version, to_version, row_fingerprint } of readStatusShifts(db, statusShiftBinding(target, scope)) ?? []) {
    refuseUnless(!claims.has(to_version), "step-conflict");
    claims.set(to_version, { fromVersion: from_version, fingerprint: row_fingerprint, evidence: "sql" });
  }
  const byVersion = new Map(facts);
  const versions = [...new Set([...byVersion.keys(), ...claims.keys()])].sort((a, b) => a - b);
  refuseUnless(versions.length <= MAX_PAGE_ITEMS, "limit-exceeded");
  const retentionThrough = (rows.at(-1)?.version ?? 0) - STATUS_RETENTION;
  const all = versions.map((ordinal): Item => {
    const claim = claims.get(ordinal), row = current.get(ordinal), fingerprint = byVersion.get(ordinal);
    if (claim) {
      const code = claim.evidence === "sql" ? "step-conflict" : "undo-unverified";
      refuseUnless(row ? fingerprint === claim.fingerprint : fingerprint === null || ordinal <= retentionThrough, code);
      const original = claim.fromVersion === undefined ? undefined : current.get(claim.fromVersion);
      refuseUnless(!original || legacyFingerprint(statusValues({ ...original, version: ordinal })) !== claim.fingerprint, code);
    }
    // For a present, unshifted report, the logical key excludes version so it
    // can bind an owner shift. The full row fingerprint still binds the SQL key.
    const keyDigest = claim?.fromVersion !== undefined ? statusShiftKey(sessionId, ordinal) :
      row ? statusFingerprint(row) : statusKey(sessionId, ordinal);
    return { keyDigest, ordinal, rowFingerprint: fingerprint === undefined ? claim!.fingerprint : fingerprint,
      state: row ? "present" : "deleted", evidence: fingerprint === null ? "sql" : claim?.evidence ?? "sql" };
  });
  const after = page.after ?? 0, remaining = all.filter(item => item.ordinal > after);
  const items = remaining.slice(0, page.limit);
  // Every page from an entry binds the same full status inventory and any old-to-new claims.
  return { items, nextAfter: remaining.length > page.limit ? items[items.length - 1].ordinal : null, undo,
    projectionDigest: digest("status-inspection", [all, versions.flatMap(version => {
      const claim = claims.get(version);
      return claim?.fromVersion === undefined ? [] : [[claim.fromVersion, version, claim.fingerprint]];
    })]) };
}

const contentLabel = (identity: BackfillDigest) => `historical content ${identity}`;
const projectedIdentity = /^historical content ([a-f0-9]{64})$/;
const contentIdentity = (source: string) => digest("content-source", source);
const contentKey = ({ sourceIdentityDigest, hash, heading, chunk, is_code }: Omit<ContentRow, "occurrence">) =>
  digest("content-key", [sourceIdentityDigest, hash, heading, chunk, is_code]);
const nullableText = (value: unknown): value is string | null => value === null || validUnicode(value);
const contentFrameOverhead = Buffer.byteLength('{"family":"content","rows":[]}');

type StoredContent = [source: string, path: string | null, hash: string | null, heading: string | null,
  chunk: string, is_code: 0 | 1, created_at: number];
function contentReader(db: ReadSqlite): (id: number) => StoredContent {
  const read = legacyRowReader(db, "content", "");
  return id => {
    const values = read([id]);
    refuseUnless(values, "nonportable-row");
    const [source, path, hash, heading, chunk, isCode, createdAt] = values;
    refuseUnless(validUnicode(source) && source.length > 0 && nullableText(path) && nullableText(hash) && nullableText(heading) &&
      validUnicode(chunk) && (isCode === 0 || isCode === 1) && typeof createdAt === "number", "nonportable-row");
    return [source, path, hash, heading, chunk, isCode, createdAt];
  };
}
function contentValues([source, , hash, heading, chunk, is_code, created_at]: StoredContent): Omit<ContentRow, "occurrence"> {
  // The legacy key uses the exact label under which the source was indexed.
  // Hash it privately rather than collapsing distinct URLs or resolving paths.
  // Recognize the reserved label on destination rows so a later plan cannot
  // mistake an unreceipted historical insert for missing data.
  const sourceIdentityDigest = (projectedIdentity.exec(source)?.[1] as BackfillDigest | undefined) ?? contentIdentity(source);
  return { sourceIdentityDigest, source: contentLabel(sourceIdentityDigest), hash, heading, chunk, is_code, created_at };
}
function contentIds(db: ReadSqlite, after: Position, limit: number): { ids: number[]; nextAfter: number | null } {
  refuseUnless(positiveKey(limit) && limit <= MAX_PAGE_ITEMS, "limit-exceeded");
  refuseUnless(after === null || isSeq(after), "coverage-unproved");
  const keys = (after === null ? db.prepare("SELECT id FROM main.content ORDER BY id LIMIT ?").all(limit + 1) :
    db.prepare("SELECT id FROM main.content WHERE id>? ORDER BY id LIMIT ?").all(after, limit + 1)) as { id: number }[];
  const ids = keys.map(row => row.id);
  refuseUnless(ids.every((id, index) => positiveKey(id) && id > (ids[index - 1] ?? after ?? 0)), "nonportable-row");
  return { ids: ids.slice(0, limit), nextAfter: ids.length > limit ? ids[limit - 1] : null };
}
function contentFtsReader(db: ReadSqlite): (id: number) => void {
  const joined = db.prepare(`SELECT 1 FROM main.content c JOIN main.content_fts f ON f.rowid=c.id
    JOIN main.content_fts_docsize d ON d.id=c.id
    WHERE c.id=? AND f.source IS c.source COLLATE BINARY AND f.heading IS c.heading COLLATE BINARY AND f.chunk IS c.chunk COLLATE BINARY`);
  return id => refuseUnless(joined.get(id), "coverage-unproved");
}
function checkContentTarget(target: BackfillPin, basis: BackfillBasis): asserts basis is ContentBasis {
  refuseUnless(storeScope(target.storeKey) === "worktree" && target.storeKey === basis.sourceCut.source.storeKey, "store-changed");
  refuseUnless(basis.scope.kind === "repo-content", "coverage-unproved");
}

function inspectContent(args: BackfillInspectionArgs, store: InspectionStore): BackfillInspection {
  const { pin, db, contentApproval } = store;
  const { basis, page, undo: reference } = args.request;
  checkContentTarget(pin, basis);
  const { scope } = basis;
  refuseUnless(page.family === "content" && validCut(basis.sourceCut, args.hubMachineId) && contentApproval &&
    contentApproval.recipientsDigest === scope.recipientsDigest && isDigest(scope.recipientsDigest) &&
    contentApproval.homes.length > 0 && contentApproval.homes.length <= MAX_SCOPES, "coverage-unproved");
  const sessions = new Set<string>();
  for (const [home, departure] of contentApproval.homes) {
    refuseUnless(home.machineId === pin.machineId && isSession(home.sessionId) && positiveKey(home.homeEpoch) && home.moveId !== null &&
      isDigest(departure) && !sessions.has(home.sessionId), "home-changed");
    sessions.add(home.sessionId);
  }
  refuseUnless(digest("homes", sortedSet(contentApproval.homes)) === scope.homesDigest, "home-changed");
  checkBackfillIdentity(db, pin);
  const schemaDigest = backfillSchemaDigest(db, pin), { ids, nextAfter } = contentIds(db, page.after, page.limit);
  const read = contentReader(db), checkFts = contentFtsReader(db);
  const deadline = performance.now() + PROOF_ALLOWANCE_MS;
  let undo: BackfillInspection["undo"] = null;
  let claims = new Map<string, LegacyRecord>();
  if (reference) {
    const entry = approvedUndo(args, store, reference, sessionId => sessions.has(sessionId));
    let scan: ReturnType<typeof scanUndo>;
    try {
      // Include missing IDs in the page interval. Reindexing or deletion of
      // a claimed row must not look like new, uncovered history.
      scan = scanUndo(entry, record => record.table === "content" && (page.after === null || Number(record.key[0]) > Number(page.after)) &&
        (nextAfter === null || Number(record.key[0]) <= nextAfter), deadline);
    } catch (error) { throw new BackfillRefusal(problemCode(error, "undo-unverified")); }
    if (scan.tail) {
      const inspected = new Set([...ids, ...scan.tail.map(record => Number(record.key[0]))]);
      refuseUnless(inspected.size <= MAX_PAGE_ITEMS && scan.tail.every(record => record.table === "content"), "undo-unverified");
      for (const record of scan.tail) {
        const id = Number(record.key[0]);
        refuseUnless(legacyFingerprint(read(id)) === record.fingerprint, "undo-unverified");
        checkFts(id);
      }
    }
    claims = scan.selected;
    const present = new Set(ids);
    refuseUnless([...claims.values()].every(record => present.has(Number(record.key[0]))), "undo-unverified");
    undo = { ...undoRef(entry), through: scan.through, tail: scan.tail ? "sql-proved" : "complete" };
  } else {
    refuseUnless(!store.undoEvidence?.entries.some(entry => sessions.has(entry.sessionId) &&
      entry.stores.project.machineId === pin.machineId && entry.stores.project.storeKey === pin.storeKey), "undo-unverified");
  }
  const items = ids.map((ordinal): Item => {
    refuseUnless(performance.now() < deadline, "limit-exceeded");
    const stored = read(ordinal), rowFingerprint = legacyFingerprint(stored);
    const claim = claims.get(legacyLocator({ table: "content", key: [ordinal] }));
    refuseUnless(!claim || claim.fingerprint === rowFingerprint && !projectedIdentity.test(stored[0]), "undo-unverified");
    if (claim) checkFts(ordinal);
    return { keyDigest: contentKey(contentValues(stored)), ordinal, rowFingerprint, state: "present",
      evidence: claim ? undo?.format === 1 ? "undo-1" : "undo-2" : "sql" };
  });
  return { departureProofDigest: scope.homesDigest, schemaDigest, projectionDigest: digest("content-inspection", items),
    items, nextAfter, undo, feed: null };
}

const contentSourceDigest = (frames: readonly ContentFrame[]) => digest("content-source-cut",
  frames.flatMap(frame => frame.rows.map(row => digest("content-source-row", row))));

/** Hub projection from a proved, read-only worktree. Frames are private to the planner. */
export function readBackfillContentSource(db: Db, pin: BackfillPin, through: number, limit: number = MAX_PAGE_ITEMS): ContentSource | Held {
  try {
    refuseUnless(db.raw.readonly && storeScope(pin.storeKey) === "worktree", "store-changed");
    refuseUnless(isSeq(through), "cut-changed");
    return db.raw.transaction((): ContentSource => {
      checkBackfillIdentity(db, pin);
      backfillSchemaDigest(db, pin);
      const deadline = performance.now() + PROOF_ALLOWANCE_MS;
      const read = contentReader(db), checkFts = contentFtsReader(db);
      const occurrences = new Map<BackfillDigest, number>(), content: ContentFrame[] = [];
      let after: number | null = null, totalRows = 0, totalBytes = 0;
      let rows: ContentRow[] = [], frameBytes = contentFrameOverhead;
      function flush(): void {
        if (rows.length) content.push({ family: "content", rows });
        rows = [];
        frameBytes = contentFrameOverhead;
      }
      do {
        const { ids, nextAfter } = contentIds(db, after, limit);
        for (const id of ids) {
          refuseUnless(++totalRows <= MAX_CONTENT_ROWS && performance.now() < deadline, "limit-exceeded");
          const stored = read(id);
          // The reserved namespace is destination metadata, not an eligible raw hub label.
          refuseUnless(!projectedIdentity.test(stored[0]), "nonportable-row");
          checkFts(id);
          const values = contentValues(stored), key = contentKey(values), occurrence = (occurrences.get(key) ?? 0) + 1;
          occurrences.set(key, occurrence);
          const row = { ...values, occurrence }, bytes = Buffer.byteLength(canonical(row));
          refuseUnless(bytes <= MAX_FRAME_ROW_BYTES, "limit-exceeded");
          if (rows.length === limit || frameBytes + bytes + 1 > MAX_PAGE_BYTES) flush();
          totalBytes += bytes + (rows.length ? 1 : contentFrameOverhead);
          refuseUnless(totalBytes <= MAX_CONTENT_BYTES, "limit-exceeded");
          frameBytes += bytes + (rows.length ? 1 : 0);
          rows.push(row);
        }
        after = nextAfter;
      } while (after !== null);
      flush();
      const projectionDigest = contentSourceDigest(content);
      refuseUnless(performance.now() < deadline, "limit-exceeded");
      return { status: "observed", cut: { source: pin, through, projectionDigest }, conversation: null, content };
    }).deferred();
  } catch (error) { return held(problemCode(error, "coverage-unproved")); }
}

function validateContentFrame(frame: ContentFrame): number {
  refuseUnless(exactObject(frame, "family", "rows") && frame.family === "content" && Array.isArray(frame.rows) &&
    frame.rows.length > 0, "nonportable-row");
  refuseUnless(frame.rows.length <= MAX_PAGE_ITEMS, "limit-exceeded");
  let bytes = contentFrameOverhead;
  for (const [i, row] of frame.rows.entries()) {
    refuseUnless(exactObject(row, "sourceIdentityDigest", "occurrence", "source", "hash", "heading", "chunk", "is_code", "created_at") &&
      isDigest(row.sourceIdentityDigest) && row.source === contentLabel(row.sourceIdentityDigest) && positiveKey(row.occurrence) &&
      nullableText(row.hash) && nullableText(row.heading) && validUnicode(row.chunk) && (row.is_code === 0 || row.is_code === 1) &&
      typeof row.created_at === "number" && Number.isSafeInteger(row.created_at) && !Object.is(row.created_at, -0), "nonportable-row");
    const size = Buffer.byteLength(canonical(row));
    refuseUnless(size <= MAX_FRAME_ROW_BYTES, "limit-exceeded");
    bytes += size + (i > 0 ? 1 : 0);
  }
  refuseUnless(bytes <= MAX_PAGE_BYTES, "limit-exceeded");
  return bytes;
}

/** Match proved rows one-to-one before authorizing any insert. Scan IDs never define identity. */
export function planBackfillContent(frames: readonly ContentFrame[], destination: readonly Item[]): readonly BackfillContentBatch[] | Held {
  try {
    const wanted = new Map<BackfillDigest, { count: number; createdAt: number; mixedTimes: boolean; matches: ContentMatch[] }>();
    let total = 0, bytes = 0;
    const keys = frames.map(frame => {
      bytes += validateContentFrame(frame);
      total += frame.rows.length;
      refuseUnless(total <= MAX_CONTENT_ROWS && bytes <= MAX_CONTENT_BYTES, "limit-exceeded");
      return frame.rows.map(row => {
        const key = contentKey(row), group = wanted.get(key) ?? { count: 0, createdAt: row.created_at, mixedTimes: false, matches: [] };
        refuseUnless(row.occurrence === ++group.count, "coverage-unproved");
        group.mixedTimes ||= group.createdAt !== row.created_at;
        wanted.set(key, group);
        return key;
      });
    });
    refuseUnless(destination.length <= MAX_CONTENT_ROWS, "limit-exceeded");
    let after = 0;
    for (const item of destination) {
      refuseUnless(positiveKey(item.ordinal) && item.ordinal > after && item.state === "present" && isDigest(item.keyDigest) &&
        isDigest(item.rowFingerprint), "coverage-unproved");
      after = item.ordinal;
      const group = wanted.get(item.keyDigest);
      if (!group) continue;
      refuseUnless((item.evidence === "undo-1" || item.evidence === "undo-2") && group.matches.length < group.count, "coverage-unproved");
      group.matches.push({ ordinal: item.ordinal, rowFingerprint: item.rowFingerprint });
    }
    for (const group of wanted.values()) {
      // Equal content can carry different creation metadata. A partial match
      // cannot tell us which source occurrence keeps its original metadata.
      refuseUnless(!group.mixedTimes || !group.matches.length || group.matches.length === group.count, "coverage-unproved");
    }
    return frames.map((frame, j) => ({ frame, adopt: frame.rows.map((row, i) => wanted.get(keys[j][i])!.matches[row.occurrence - 1] ?? null) }));
  } catch (error) { return held(problemCode(error, "coverage-unproved")); }
}

function checkStatusRow(row: unknown, sessionId: SessionId): asserts row is BackfillStatusRow {
  refuseUnless(exactObject(row, "session_id", "version", "report_json", "created_at") && row.session_id === sessionId &&
    positiveKey(row.version) && isSeq(row.created_at) && validUnicode(row.report_json), "nonportable-row");
}

function checkStatusFrame(frame: StatusFrame, sessionId: SessionId): void {
  refuseUnless(exactObject(frame, "family", "rows") && frame.family === "status_reports" && Array.isArray(frame.rows), "nonportable-row");
  refuseUnless(frame.rows.length <= MAX_PAGE_ITEMS, "limit-exceeded");
  let from = 0, to = 0, fill = 0, bytes = Buffer.byteLength('{"family":"status_reports","rows":[]}');
  for (const [index, action] of frame.rows.entries()) {
    if (action?.kind === "shift-owner") {
      refuseUnless(exactObject(action, "kind", "fromVersion", "toVersion", "fingerprint") &&
        positiveKey(action.fromVersion) && positiveKey(action.toVersion) && isDigest(action.fingerprint) &&
        !fill && action.fromVersion > from && action.toVersion > to && action.toVersion > action.fromVersion, "nonportable-row");
      from = action.fromVersion;
      to = action.toVersion;
    } else {
      refuseUnless(exactObject(action, "kind", "row") && action.kind === "adopt-or-fill", "nonportable-row");
      checkStatusRow(action.row, sessionId);
      refuseUnless(action.row.version > fill, "nonportable-row");
      fill = action.row.version;
    }
    const size = Buffer.byteLength(canonical(action));
    refuseUnless(size <= MAX_FRAME_ROW_BYTES, "limit-exceeded");
    bytes += size + (index ? 1 : 0);
    refuseUnless(bytes <= MAX_PAGE_BYTES, "limit-exceeded");
  }
}

function statusFacts(items: readonly Item[]): StatusFact[] {
  return items.filter(item => item.state === "present" || item.rowFingerprint === null)
    .map(({ ordinal, rowFingerprint }) => [ordinal, rowFingerprint]);
}

/** The status family fits one transaction: move divergent owner rows out of
 * the historical range before filling it. None of this uses wall-clock order. */
export function planBackfillStatus(sessionId: SessionId, source: readonly BackfillStatusRow[], destination: readonly Item[]): BackfillStatusBatch | Held {
  try {
    refuseUnless(isSession(sessionId), "coverage-unproved");
    refuseUnless(source.length <= MAX_PAGE_ITEMS && destination.length <= MAX_PAGE_ITEMS, "limit-exceeded");
    const hub = new Map<number, BackfillDigest>(), owner = new Map<number, Item>();
    let hubMax = 0, ownerMax = 0, last = 0;
    for (const row of source) {
      checkStatusRow(row, sessionId);
      refuseUnless(row.version > hubMax, "coverage-unproved");
      hubMax = row.version;
      hub.set(row.version, legacyFingerprint(statusValues(row)));
    }
    for (const item of destination) {
      refuseUnless(positiveKey(item.ordinal) && item.ordinal > last && isDigest(item.keyDigest) &&
        (item.state === "present" && isDigest(item.rowFingerprint) || item.state === "deleted" &&
          (item.rowFingerprint === null || isDigest(item.rowFingerprint))) &&
        (item.evidence === "sql" || item.evidence === "undo-1" || item.evidence === "undo-2"), "coverage-unproved");
      last = item.ordinal;
      if (item.state === "present") ownerMax = last;
      owner.set(last, item);
    }
    const shifted = (item: Item) => item.keyDigest === statusShiftKey(sessionId, item.ordinal);
    const matches = new Set(destination.filter(item => item.state === "present" && hub.get(item.ordinal) === item.rowFingerprint)
      .map(item => item.ordinal));
    const retentionThrough = ownerMax - STATUS_RETENTION;
    const sharedSuffix = [...matches].some(version => version > retentionThrough);
    const pruned: number[] = [], fills: StatusAction[] = [];
    for (const row of source) {
      const { version } = row, existing = owner.get(version);
      if (matches.has(version)) continue;
      if (existing?.state === "deleted") {
        refuseUnless(existing.rowFingerprint === null || hub.get(version) === existing.rowFingerprint, "coverage-unproved");
        pruned.push(version);
        continue;
      }
      if (version <= retentionThrough) {
        // A high ordinal on a divergent lineage does not establish which
        // history was retained. Do not guess or insert a report below it.
        refuseUnless(!existing && sharedSuffix, "coverage-unproved");
        pruned.push(version);
        continue;
      }
      refuseUnless(!existing || existing.evidence === "sql" && !shifted(existing), "coverage-unproved");
      fills.push({ kind: "adopt-or-fill", row: { ...row } });
    }
    refuseUnless(destination.length + fills.length <= MAX_PAGE_ITEMS, "limit-exceeded");
    const divergent = destination.filter(item => item.state === "present" && !matches.has(item.ordinal) &&
      (item.evidence === "sql" || shifted(item)));
    const shifts: StatusShift[] = [];
    if (divergent.some(item => item.ordinal <= hubMax)) {
      // Assign one ascending block above both sides to preserve the owner's
      // whole divergent order without updating onto a still-occupied key.
      let next = Math.max(hubMax, last);
      for (const item of divergent) {
        refuseUnless(!shifted(item), "coverage-unproved");
        refuseUnless(positiveKey(++next), "limit-exceeded");
        shifts.push({ kind: "shift-owner", fromVersion: item.ordinal, toVersion: next, fingerprint: item.keyDigest });
      }
    }
    const frame: StatusFrame = { family: "status_reports", rows: [...shifts, ...fills] };
    checkStatusFrame(frame, sessionId);
    return { frame, before: statusFacts(destination), pruned };
  } catch (error) { return held(problemCode(error, "coverage-unproved")); }
}

/** B2 must pass a proved read-only store and a proof reader in the same read snapshot. */
export function inspectBackfill(args: BackfillInspectionArgs, store: InspectionStore): BackfillInspectionResult {
  const target = storeRef(args.target);
  const base: InspectionBase = { version: 1, action: "inspect-backfill", releaseId: args.releaseId, requestDigest: args.requestDigest };
  const refuse = (code: HoldCode, feed: FeedHold | null = null): BackfillInspectionResult => ({ ...base,
    status: "held", target, code, lastReceiptDigest: null, feed });
  try {
    if (!same(target, storeRef(store.pin)) || args.target.instanceDigest !== null && args.target.instanceDigest !== store.pin.instanceDigest)
      return refuse("store-changed");
    const { basis: { scope, sourceCut }, page } = args.request;
    if (scope.kind === "repo-content" || page.family === "content") {
      const proof = inspectContent(args, store);
      const problem = inspectionHold(args.request, proof);
      return problem ? refuse(problem.code) : { ...base, status: "observed", target: store.pin, proof };
    }
    if (!backfillLayoutInactive(store.db)) return refuse("layout-drift");
    const feed = scope.kind === "session" && page.family === "conversation"
      ? recordedFeed(store.db, scope.home.sessionId, sourceCut.source.streamId, target.streamId) : null;
    if (feed && "status" in feed) return refuse(feed.code);
    if (args.request.undo === null && scope.kind === "session" && store.undoEvidence?.entries.some(entry =>
      entry.sessionId === scope.home.sessionId && [entry.stores.project, entry.stores.repo].some(pin =>
        pin.machineId === target.machineId && pin.storeKey === target.storeKey))) return refuse("undo-unverified");
    const { departureProofDigest, schemaDigest: observedSchema, projectionDigest, items, nextAfter } = store.readProof(args.request);
    let proof: BackfillInspection = { departureProofDigest, schemaDigest: observedSchema, projectionDigest, items, nextAfter, feed, undo: null };
    const entry = args.request.undo === null ? null : approvedUndo(args, store, args.request.undo,
      sessionId => sessionId === scope.home.sessionId && scope.home.machineId === target.machineId);
    if (page.family === "status_reports") {
      checkStatusTarget(store.pin, { scope, sourceCut });
      checkBackfillIdentity(store.db, store.pin);
      const schemaDigest = entry ? backfillSchemaDigest(store.db, store.pin) : observedSchema;
      proof = { ...proof, ...inspectStatusPage(store.db, store.pin, scope, page, entry), schemaDigest };
    } else if (entry) {
      if ((page.family === "conversation") !== (storeKind(store.pin) === "repo"))
        return refuse("coverage-unproved");
      checkBackfillIdentity(store.db, store.pin);
      const schemaDigest = backfillSchemaDigest(store.db, store.pin);
      let history: ReturnType<typeof proveUndoPage>;
      try { history = proveUndoPage(store.db, store.pin, page, entry); }
      catch (error) { return refuse(problemCode(error, "undo-unverified")); }
      proof = { ...proof, ...history, schemaDigest,
        projectionDigest: digest("undo-projection", [projectionDigest, history]) };
    }
    const problem = inspectionHold(args.request, proof);
    if (problem) return refuse(problem.code, problem.feed);
    return { ...base, status: "observed", target: store.pin, proof };
  } catch (error) { return refuse(problemCode(error, "coverage-unproved")); }
}

function inspectArgs(approval: BackfillApproval, work: InspectionWork, page: Page, undo: Undo | null, pinned: boolean): BackfillInspectionArgs {
  const { hubMachineId, releaseId, manifestDigest } = approval;
  const { basis, target } = work;
  const args = { version: 1 as const, hubMachineId, manifestDigest, releaseId,
    target: { ...target, instanceDigest: pinned ? target.instanceDigest : null },
    request: { action: "inspect-backfill" as const, basis, page, undo } };
  return { ...args, requestDigest: digest("request", args) };
}

function checkedReply(args: BackfillInspectionArgs, expected: BackfillPin, reply: BackfillInspectionResult): BackfillInspection | Held {
  if (reply.version !== 1 || reply.action !== args.request.action || reply.releaseId !== args.releaseId ||
      reply.requestDigest !== args.requestDigest) return held("coverage-unproved");
  if (!same(storeRef(reply.target), storeRef(expected))) return held("store-changed");
  if (reply.status === "observed") return same(reply.target, expected) ? inspectionHold(args.request, reply.proof) ?? reply.proof : held("store-changed");
  if (reply.status !== "held") return held("coverage-unproved");
  if (reply.code !== "feed-collision") return held(knownHold(reply.code));
  const { scope } = args.request.basis;
  if (scope.kind !== "session" || args.request.page.family !== "conversation" || !reply.feed ||
      reply.feed.sessionId !== scope.home.sessionId || !isSeq(reply.feed.cursor) || !isSeq(reply.feed.collisionSeq) ||
      reply.feed.collisionSeq <= reply.feed.cursor) return held("coverage-unproved");
  const { sessionId, cursor, collisionSeq } = reply.feed;
  return { ...held("feed-collision"), feed: { sessionId, cursor, collisionSeq } };
}

function mergeContentInspection(base: Item[], observed: readonly Item[]): Held | null {
  if (base.length !== observed.length) return held("cut-changed");
  for (let i = 0; i < base.length; i++) {
    const a = base[i], b = observed[i];
    if (a.ordinal !== b.ordinal || a.keyDigest !== b.keyDigest || a.rowFingerprint !== b.rowFingerprint || a.state !== b.state)
      return held("cut-changed");
    // A physical row can witness at most one historical import occurrence.
    if (b.evidence !== "sql") {
      if (a.evidence !== "sql") return held("undo-unverified");
      base[i] = b;
    }
  }
  return null;
}

function mergeStatusInspection(base: readonly Item[], observed: readonly Item[]): Item[] | Held {
  if (!same(statusFacts(base), statusFacts(observed))) return held("cut-changed");
  const joined = new Map(base.map(item => [item.ordinal, item]));
  for (const item of observed) {
    const prior = joined.get(item.ordinal);
    if (!prior) joined.set(item.ordinal, item);
    else if (!same(prior, item)) {
      if (prior.state !== item.state || prior.rowFingerprint !== item.rowFingerprint) return held("cut-changed");
      if (prior.evidence === item.evidence || prior.evidence !== "sql" && item.evidence !== "sql") return held("undo-unverified");
      if (prior.evidence === "sql") joined.set(item.ordinal, item);
    }
  }
  return [...joined.values()].sort((a, b) => a.ordinal - b.ordinal);
}

/** Read the hub's roster and inspect only its proved store and scope pairs. */
export async function planContextBackfill(approval: BackfillApproval, ports: BackfillPorts, pageLimit: number = MAX_PAGE_ITEMS): Promise<ContextBackfillPlan> {
  try {
    if (!isRoamUuid(approval.hubMachineId) || !isRoamUuid(approval.releaseId) || !isDigest(approval.manifestDigest)) return held("authority-stale");
    if (!isSeq(pageLimit) || pageLimit === 0 || pageLimit > MAX_PAGE_ITEMS) return held("limit-exceeded");
    const candidates = approval.historicalCandidates ?? [];
    if (!Array.isArray(candidates)) return held("coverage-unproved");
    if (candidates.length > MAX_SCOPES) return held("limit-exceeded");
    const history = manifestHistory(approval);
    if (!history) return held("undo-unverified");
    const roster = await awayHomes(approval.hubMachineId, ports.homes);
    if (!Array.isArray(roster)) return roster;
    const work = await enumerateWork(approval.hubMachineId, roster, history, ports);
    if (!Array.isArray(work)) return work;
    const scopes: PlannedScope[] = [], pinned = new Set<string>();
    let remaining = MAX_PAGES;
    for (const item of work) {
      const { target, basis, families } = item;
      const source = await ports.readSourceCut(basis);
      if (source.status === "held") return held(knownHold(source.code));
      if (!same(source.cut, basis.sourceCut)) return held("cut-changed");
      const content = basis.scope.kind === "repo-content";
      if (content && !source.content) return held("coverage-unproved");
      let inventory: Item[] | undefined, statusInventory: Item[] | undefined;
      const projections: BackfillDigest[] = [], facts: BackfillDigest[] = [];
      const pin = canonical(target);
      let schema: BackfillDigest | undefined;
      for (const family of families) {
        let after: Position = null;
        let feed: Feed | null | undefined;
        for (const undo of item.undos.length ? item.undos : [null]) {
          const observed: Item[] = [];
          let statusProjection: BackfillDigest | undefined;
          do {
            if (remaining-- === 0) return held("limit-exceeded");
            const page: Page = { family, after, limit: pageLimit };
            const args = inspectArgs(approval, item, page, undo, pinned.has(pin));
            const proof = checkedReply(args, target, await ports.inspect(args));
            if ("status" in proof) return proof;
            if (family === "conversation") {
              const from = source.conversation;
              if (!from || !isConversationGeneration(from.generation) || !isSeq(from.head)) return held("coverage-unproved");
              if (!proof.feed && from.head !== 0) return held("coverage-unproved");
              if (proof.feed && (proof.feed.generation !== from.generation || proof.feed.head !== from.head)) return held("cut-changed");
            }
            if (proof.items.length > pageLimit || Buffer.byteLength(canonical(proof)) > MAX_PAGE_BYTES) return held("limit-exceeded");
            if (!progress(page, proof)) return held("coverage-unproved");
            if (content) {
              if (observed.length + proof.items.length > MAX_CONTENT_ROWS) return held("limit-exceeded");
              if (proof.items.some(row => row.evidence !== "sql" && (!undo || row.evidence !== `undo-${undo.format}`)))
                return held("undo-unverified");
              observed.push(...proof.items);
            } else if (family === "status_reports") {
              if (statusProjection !== undefined && statusProjection !== proof.projectionDigest) return held("cut-changed");
              statusProjection = proof.projectionDigest;
              if (observed.length + proof.items.length > MAX_PAGE_ITEMS) return held("limit-exceeded");
              if (proof.items.some(row => row.evidence !== "sql" && (!undo || row.evidence !== `undo-${undo.format}`)))
                return held("undo-unverified");
              observed.push(...proof.items);
            }
            if (schema !== undefined && schema !== proof.schemaDigest) return held("layout-drift");
            if (feed !== undefined && !same(feed, proof.feed)) return held("cut-changed");
            schema = proof.schemaDigest;
            feed = proof.feed;
            pinned.add(pin);
            projections.push(proof.projectionDigest);
            facts.push(digest("inspection", { family, after, proof }));
            after = proof.nextAfter;
          } while (after !== null);
          if (content) {
            if (!inventory) inventory = observed;
            else {
              const problem = mergeContentInspection(inventory, observed);
              if (problem) return problem;
            }
          } else if (family === "status_reports") {
            const merged = statusInventory ? mergeStatusInspection(statusInventory, observed) : observed;
            if (!Array.isArray(merged)) return merged;
            if (merged.length > MAX_PAGE_ITEMS) return held("limit-exceeded");
            statusInventory = merged;
          }
        }
      }
      if (families.includes("status_reports")) {
        if (basis.scope.kind !== "session" || !source.statusReports || !statusInventory) return held("coverage-unproved");
        const statusWork = planBackfillStatus(basis.scope.home.sessionId, source.statusReports, statusInventory);
        if ("status" in statusWork) return statusWork;
        facts.push(digest("status-work", [source.statusReports.map(statusValues), statusWork]));
      }
      if (content) {
        const frames = source.content;
        if (!frames || !inventory) return held("coverage-unproved");
        const batches = planBackfillContent(frames, inventory);
        if ("status" in batches) return batches;
        if (contentSourceDigest(frames) !== basis.sourceCut.projectionDigest) return held("cut-changed");
        facts.push(digest("content-work", batches.map(({ frame, adopt }) => [digest("frame", frame), adopt])));
      }
      scopes.push({ target, basis, destinationProjectionDigest: digest("destination-projection", projections), workDigest: digest("work", facts) });
    }

    const current = await awayHomes(approval.hubMachineId, ports.homes);
    if (!Array.isArray(current) || !same(roster, current)) return held("home-changed");
    const ordered = sortedSet(scopes), groups = new Map<string, WorkGroup & { scopes: PlannedScope[] }>();
    for (const scope of ordered) {
      const { target, basis: { sourceCut } } = scope;
      const key = groupKey(target, sourceCut), group = groups.get(key) ?? { target, sourceCut, scopes: [] };
      group.scopes.push(scope);
      groups.set(key, group);
    }
    const proved = new Set(roster.map(home => home.sessionId));
    const unproved = new Set(history.keys()), invalidCandidatePositions: number[] = [];
    for (const [index, id] of candidates.entries()) {
      if (isSession(id)) unproved.add(id);
      else invalidCandidatePositions.push(index);
    }
    const unprovedCandidates = [...unproved].filter(id => !proved.has(id)).sort();
    return { status: "planned", planDigest: digest("plan", { manifestDigest: approval.manifestDigest, scopes: ordered }),
      scopes: ordered, groups: [...groups.values()], unprovedCandidates,
      ...(invalidCandidatePositions.length ? { invalidCandidatePositions } : {}) };
  } catch { return held("coverage-unproved"); }
}

function backupBinding(args: BackfillBackupArgs): BackfillBinding {
  const { releaseId, manifestDigest, target, request: { basis, planDigest } } = args;
  return { releaseId, manifestDigest, target, basis, planDigest };
}
function backupGroup({ releaseId, manifestDigest, target, basis: { sourceCut }, planDigest }: BackfillBinding) {
  return { releaseId, manifestDigest, target, sourceCut, planDigest };
}
function backupPath(binding: BackfillBinding, store: BackupStore): string {
  checkPrivateDirectory(store.backup.directory);
  return join(store.backup.directory, digest("backup-binding", backupGroup(binding)));
}
function maxBackupBytes(store: BackupStore): number {
  refuseUnless(positiveKey(store.backup.maxBytes) && isSeq(store.backup.minFreeBytes), "resource-hold");
  return Math.min(MAX_BACKUP_BYTES, store.backup.maxBytes);
}
function checkBackupSpace(store: BackupStore, bytes: number, deadline: number): void {
  refuseUnless(performance.now() < deadline, "resource-hold");
  refuseUnless(positiveKey(bytes) && bytes <= maxBackupBytes(store), "limit-exceeded");
  const { bavail, bsize } = statfsSync(store.backup.directory, { bigint: true });
  refuseUnless(bavail * bsize >= BigInt(bytes) + BigInt(store.backup.minFreeBytes), "resource-hold");
}
function checkCurrent(store: BackupStore, binding: BackfillBinding): void {
  const problem = store.checkCurrent(binding);
  if (problem) throw new BackfillRefusal(problem.code);
}
function openBackfillRead(store: BackupStore, target: BackfillPin): Db {
  const { db, pin } = store.openReadOnly(target);
  try {
    refuseUnless(db.raw.readonly && !db.raw.inTransaction && same(pin, target), "store-changed");
    return db;
  } catch (error) { db.close(); throw error; }
}
function receiptForBackup(args: BackfillBackupArgs, proof: BackupComplete["proof"]): BackupComplete {
  const { releaseId, requestDigest, target, request: { step: { workId } } } = args;
  const receipt = { version: 1, action: "backup-backfill", status: "complete", releaseId, target, requestDigest,
    workId, index: 0, previousReceiptDigest: null, proof } as const;
  return { ...receipt, receiptDigest: digest("receipt", receipt) };
}
function validBackupRequest(args: BackfillBackupArgs): boolean {
  const { requestDigest, ...body } = args;
  return args.version === 1 && args.request.action === "backup-backfill" && args.request.step.index === 0 &&
    args.request.step.previousReceiptDigest === null && isRoamUuid(args.request.step.workId) &&
    isRoamUuid(args.releaseId) && isDigest(args.manifestDigest) && isDigest(args.request.planDigest) &&
    requestDigest === digest("request", body);
}
function checkStandaloneCopy(file: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"])
    refuseUnless(!lstatSync(file + suffix, { throwIfNoEntry: false }), "backup-unverified");
}
function verifyBackupDb(file: string, pin: BackfillPin, fileStamp: string): BackfillDigest {
  checkStandaloneCopy(file);
  const db = openDbReadOnly(file, { busyTimeoutMs: 0 });
  refuseUnless(db, "backup-unverified");
  try {
    checkBackfillIdentity(db, pin);
    const result = db.prepare("PRAGMA main.quick_check(1)").pluck().all();
    refuseUnless(result.length === 1 && result[0] === "ok", "backup-unverified");
    return backfillSchemaDigest(db, pin);
  } finally {
    db.close();
    checkStandaloneCopy(file);
    refuseUnless(stamp(lstatSync(file, { bigint: true })) === fileStamp, "backup-unverified");
  }
}
function readVerifiedBackup(binding: BackfillBinding, store: BackupStore, deadline: number,
  expected: { receiptDigest: BackfillDigest } | { requestDigest: BackfillDigest }) {
  try {
    const directory = backupPath(binding, store);
    const file = join(directory, "snapshot.db"), meta = join(directory, "verified.json");
    const chunks: Buffer[] = [];
    const receiptFile = hashPrivateFile(meta, MAX_BACKUP_RECEIPT_BYTES, deadline, chunk => chunks.push(Buffer.from(chunk)));
    const metadata = parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    refuseUnless(exactObject(metadata, "args", "receipt") && exactObject(metadata.receipt, "version", "action", "status",
      "releaseId", "target", "requestDigest", "workId", "index", "previousReceiptDigest", "proof", "receiptDigest") &&
      exactObject(metadata.receipt.proof, "bytes", "sha256", "backupId"), "backup-unverified");
    const { args: savedArgs } = metadata as { args: BackfillBackupArgs };
    const { proof } = metadata.receipt;
    refuseUnless(isRoamUuid(proof.backupId) && positiveKey(proof.bytes) && isDigest(proof.sha256) &&
      validBackupRequest(savedArgs) && same(backupGroup(backupBinding(savedArgs)), backupGroup(binding)), "backup-unverified");
    const receipt = receiptForBackup(savedArgs, { backupId: proof.backupId, bytes: proof.bytes, sha256: proof.sha256 });
    refuseUnless(same(receipt, metadata.receipt) && ("receiptDigest" in expected ? receipt.receiptDigest === expected.receiptDigest :
      receipt.requestDigest === expected.requestDigest), "backup-unverified");
    const copy = hashPrivateFile(file, Math.min(maxBackupBytes(store), receipt.proof.bytes), deadline);
    refuseUnless(copy.bytes === receipt.proof.bytes && copy.sha256 === receipt.proof.sha256, "backup-unverified");
    const schemaDigest = verifyBackupDb(file, binding.target, copy.stamp);
    refuseUnless(performance.now() < deadline, "resource-hold");
    return { receipt, schemaDigest, stillCurrent() {
      checkPrivateDirectory(directory);
      checkStandaloneCopy(file);
      refuseUnless(stamp(lstatSync(file, { bigint: true })) === copy.stamp && stamp(lstatSync(meta, { bigint: true })) === receiptFile.stamp,
        "backup-unverified");
    } };
  } catch (error) {
    const code = problemCode(error, "backup-unverified");
    // A bad copy is not evidence of layout or authority drift in the live store.
    throw new BackfillRefusal(code === "resource-hold" || code === "busy" ? code : "backup-unverified");
  }
}

function flushArtifact(path: string, flags = 0): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** One private, receipted SQLite copy for a plan, target pin and source cut.
 * The caller already admitted the exact action through the release port. */
export async function backupBackfill(args: BackfillBackupArgs, store: BackupStore): Promise<BackfillBackupResult> {
  const binding = backupBinding(args), { target, basis } = binding;
  const base: BackupBase = { version: 1, action: "backup-backfill", releaseId: args.releaseId, requestDigest: args.requestDigest };
  const deadline = performance.now() + PROOF_ALLOWANCE_MS;
  try {
    refuseUnless(validBackupRequest(args), "step-conflict");
    refuseUnless(target.storeKey === basis.sourceCut.source.storeKey &&
      (basis.scope.kind === "session" ? basis.scope.home.machineId === target.machineId : storeScope(target.storeKey) === "worktree"), "store-changed");
    checkCurrent(store, binding);
    const directory = backupPath(binding, store), file = join(directory, "snapshot.db");
    const source = openBackfillRead(store, target);
    let schemaDigest: BackfillDigest;
    try {
      source.raw.exec("BEGIN");
      checkBackfillIdentity(source, target);
      schemaDigest = backfillSchemaDigest(source, target);
      if (!lstatSync(directory, { throwIfNoEntry: false })) {
        const pageSize = Number(source.raw.pragma("main.page_size", { simple: true }));
        const pageCount = Number(source.raw.pragma("main.page_count", { simple: true }));
        checkBackupSpace(store, pageCount * pageSize, deadline);
        // An orphan directory is an unknown outcome. Never replace it blindly.
        mkdirSync(directory, { mode: 0o700 });
        closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
        let previous: number | undefined;
        await source.raw.backup(file, { progress({ totalPages, remainingPages }) {
          // better-sqlite3 reports BUSY as lack of progress. Do not extend the
          // busy timeout or keep retrying a stuck copy.
          refuseUnless(positiveKey(totalPages) && (previous === undefined || remainingPages < previous), "busy");
          checkBackupSpace(store, totalPages * pageSize, deadline);
          previous = remainingPages;
          return 64;
        } });
        // SQLite's online backup preserves a WAL source's header. Normalize
        // only this new private copy so later proof reads need no sidecars.
        const independent = openSqliteRaw(file, { fileMustExist: true, timeout: 0 });
        try { refuseUnless(independent.pragma("journal_mode = DELETE", { simple: true }) === "delete", "backup-unverified"); }
        finally { independent.close(); }
        const copy = hashPrivateFile(file, maxBackupBytes(store), deadline);
        refuseUnless(verifyBackupDb(file, target, copy.stamp) === schemaDigest, "backup-unverified");
        flushArtifact(file);
        checkCurrent(store, binding);
        refuseUnless(performance.now() < deadline, "resource-hold");
        const receipt = receiptForBackup(args, { backupId: randomUUID(), bytes: copy.bytes, sha256: copy.sha256 });
        const temp = join(directory, "verified.new"), meta = join(directory, "verified.json");
        const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, canonical({ args, receipt })); fsyncSync(fd); }
        finally { closeSync(fd); }
        renameSync(temp, meta);
      }
    } finally { source.close(); }
    // Flush the directory entries even when an earlier reply was lost after
    // publication. Read the exact persisted receipt and copy back before replying.
    checkPrivateDirectory(directory);
    flushArtifact(directory, constants.O_DIRECTORY);
    flushArtifact(store.backup.directory, constants.O_DIRECTORY);
    const verified = readVerifiedBackup(binding, store, deadline, { requestDigest: args.requestDigest });
    checkCurrent(store, binding);
    refuseUnless(verified.schemaDigest === schemaDigest, "layout-drift");
    verified.stillCurrent();
    return verified.receipt;
  } catch (error) {
    return { ...base, target: storeRef(target), status: "held", code: problemCode(error, "backup-unverified"), lastReceiptDigest: null, feed: null };
  }
}

function withBackfillWrite<Work extends BackfillBinding & { backupReceiptDigest: BackfillDigest }, Result>(
  work: Work, store: WriteStore<Work>, run: (db: Db) => Result): Result | Held {
  try {
    checkCurrent(store, work);
    refuseUnless(isDigest(work.backupReceiptDigest), "backup-unverified");
    // Hash and check the private copy outside the writer fence. Recheck its file
    // identity, authority, and the actual layout at the effect boundary.
    const backup = readVerifiedBackup(work, store, performance.now() + PROOF_ALLOWANCE_MS,
      { receiptDigest: work.backupReceiptDigest });
    return withStoreLinkFence(store.catalog, () => {
      checkCurrent(store, work);
      const current = openBackfillRead(store, work.target);
      try {
        current.raw.transaction(() => {
          checkBackfillIdentity(current, work.target);
          refuseUnless(backfillSchemaDigest(current, work.target) === backup.schemaDigest, "layout-drift");
        }).deferred();
      } finally { current.close(); }
      backup.stillCurrent();
      return store.withVerifiedWrite(work, db => db.raw.transaction(() => {
        checkCurrent(store, work);
        checkBackfillIdentity(db, work.target);
        refuseUnless(backfillSchemaDigest(db, work.target) === backup.schemaDigest, "layout-drift");
        return run(db);
      }).immediate());
    });
  } catch (error) { return held(problemCode(error, "coverage-unproved")); }
}

type CheckedContent = { status: "checked"; keysDigest: BackfillDigest; ftsDigest: BackfillDigest; readBackDigest: BackfillDigest };

/** One admitted content batch. The admission port must prove the exact plan and
 * unchanged destination or approved prefix. This is read-back, not a durable
 * step receipt. Do not bind retry or release completion to it alone. */
export function applyBackfillContentBatch(work: ContentWork, store: WriteStore<ContentWork>): Held | CheckedContent {
  const { batch: { frame, adopt }, target, basis } = work;
  try {
    checkContentTarget(target, basis);
    validateContentFrame(frame);
    refuseUnless(adopt.length === frame.rows.length, "coverage-unproved");
    const keys = frame.rows.map(row => contentKey(row));
    const occurrences = frame.rows.map((row, i) => digest("content-occurrence", [keys[i], row.occurrence]));
    const adoptedIds = new Set<number>();
    refuseUnless(new Set(occurrences).size === occurrences.length, "coverage-unproved");
    for (const match of adopt) {
      if (match === null) continue;
      refuseUnless(positiveKey(match.ordinal) && isDigest(match.rowFingerprint) && !adoptedIds.has(match.ordinal), "coverage-unproved");
      adoptedIds.add(match.ordinal);
    }
    return withBackfillWrite(work, store, db => {
      const read = contentReader(db), checkFts = contentFtsReader(db);
      const insert = db.prepare("INSERT INTO main.content (source,path,hash,heading,chunk,is_code,created_at) VALUES (?,NULL,?,?,?,?,?)");
      const index = db.prepare("INSERT INTO main.content_fts (rowid,source,heading,chunk) VALUES (?,?,?,?)");
      const occupied = db.prepare("SELECT 1 FROM main.content_fts_docsize WHERE id=? UNION ALL SELECT 1 FROM main.content_fts WHERE rowid=? LIMIT 1");
      const fingerprints: BackfillDigest[] = [], fts: BackfillDigest[] = [];
      for (const [i, row] of frame.rows.entries()) {
        const match = adopt[i];
        let id: number;
        if (match) id = match.ordinal;
        else {
          const created = insert.run(row.source, row.hash, row.heading, row.chunk, row.is_code, row.created_at);
          id = Number(created.lastInsertRowid);
          refuseUnless(created.changes === 1 && positiveKey(id) && !occupied.get(id, id), "coverage-unproved");
          index.run(id, row.source, row.heading, row.chunk);
        }
        const stored = read(id), fingerprint = legacyFingerprint(stored);
        refuseUnless(contentKey(contentValues(stored)) === keys[i], "cut-changed");
        if (match) refuseUnless(fingerprint === match.rowFingerprint, "cut-changed");
        else refuseUnless(same(stored, [row.source, null, row.hash, row.heading, row.chunk, row.is_code, row.created_at]), "cut-changed");
        checkFts(id);
        fingerprints.push(digest("content-read-back", [occurrences[i], id, fingerprint]));
        fts.push(digest("content-fts-row", [occurrences[i], id, stored[0], stored[3], stored[4]]));
      }
      return { status: "checked" as const, keysDigest: digest("content-keys", occurrences),
        ftsDigest: digest("content-fts", fts), readBackDigest: digest("content-read-back-set", fingerprints) };
    });
  } catch (error) { return held(problemCode(error, "coverage-unproved")); }
}

type CheckedStatus = { status: "checked"; statusOrderDigest: BackfillDigest; readBackDigest: BackfillDigest };

/** One admitted status batch. The caller proves the exact frame and current
 * source cut. This commits row and shift proofs, not a release step receipt. */
export function applyBackfillStatusBatch(work: StatusWork, store: WriteStore<StatusWork>): Held | CheckedStatus {
  try {
    const { target, basis, batch: { frame, before, pruned } } = work;
    checkStatusTarget(target, basis);
    const { sessionId } = basis.scope.home;
    checkStatusFrame(frame, sessionId);
    // Adopted and pruned history needs only read-back, not a writable handle.
    refuseUnless(frame.rows.length > 0, "coverage-unproved");
    const binding = statusShiftBinding(target, basis.scope);
    return withBackfillWrite(work, store, db => {
      const snapshot = statusSnapshot(db, target, sessionId);
      refuseUnless(same(snapshot.facts, before), "cut-changed");
      const expected = new Map(snapshot.rows.map(row => [row.version, row]));
      const excluded = new Set([...pruned, ...snapshot.facts.filter(([, fingerprint]) => fingerprint === null).map(([version]) => version)]);
      const prior = readStatusShifts(db, binding), mapping = [...(prior ?? [])];
      const fromUsed = new Set(mapping.map(row => row.from_version)), toUsed = new Set(mapping.map(row => row.to_version));
      const floor = Math.max(snapshot.facts.at(-1)?.[0] ?? 0,
        ...frame.rows.map(action => action.kind === "adopt-or-fill" ? action.row.version : 0));
      const update = db.prepare("UPDATE main.status_reports SET version=? WHERE session_id=? AND version=?");
      const insert = db.prepare("INSERT INTO main.status_reports (session_id,version,report_json,created_at) VALUES (?,?,?,?)");
      for (const action of frame.rows) {
        if (action.kind === "shift-owner") {
          const { fromVersion, toVersion, fingerprint } = action, old = expected.get(fromVersion);
          refuseUnless(old && statusFingerprint(old) === fingerprint, "cut-changed");
          refuseUnless(toVersion > floor && !toUsed.has(fromVersion) && !fromUsed.has(fromVersion) && !toUsed.has(toVersion) &&
            !excluded.has(toVersion), "step-conflict");
          const next = { ...old, version: toVersion };
          refuseUnless(update.run(toVersion, sessionId, fromVersion).changes === 1, "cut-changed");
          expected.delete(fromVersion);
          expected.set(toVersion, next);
          mapping.push({ from_version: fromVersion, to_version: toVersion, row_fingerprint: legacyFingerprint(statusValues(next)) });
        } else {
          const { row } = action, current = expected.get(row.version);
          refuseUnless(!excluded.has(row.version), "cut-changed");
          if (current) refuseUnless(same(current, row), "cut-changed");
          else {
            refuseUnless(insert.run(...statusValues(row)).changes === 1, "cut-changed");
            expected.set(row.version, row);
          }
        }
      }
      const newShifts = mapping.slice(prior?.length ?? 0);
      if (newShifts.length) {
        if (prior === null) db.exec(statusShiftSchema);
        const save = db.prepare(`INSERT INTO main.${statusShiftTable}
          (binding_digest,from_version,to_version,row_fingerprint) VALUES (?,?,?,?)`);
        for (const { from_version, to_version, row_fingerprint } of newShifts)
          save.run(binding, from_version, to_version, row_fingerprint);
      }
      const after = readStatusRows(db, sessionId), saved = readStatusShifts(db, binding) ?? [];
      refuseUnless(same(after, [...expected.values()].sort((a, b) => a.version - b.version)), "cut-changed");
      refuseUnless(same(saved, mapping.sort((a, b) => a.from_version - b.from_version)), "step-conflict");
      const statusOrderDigest = digest("status-order", after.map(row => [row.version, legacyFingerprint(statusValues(row))]));
      return { status: "checked" as const, statusOrderDigest, readBackDigest: digest("status-read-back", [statusOrderDigest, saved]) };
    });
  } catch (error) { return held(problemCode(error, "coverage-unproved")); }
}

/** One page of already admitted work. No offer reset, parallel cursor, or release receipt. */
export function applyBackfillConversationPage(work: ConversationWork, store: WriteStore<ConversationWork>):
  Held | { status: "received"; position: ConversationFeedPosition } {
  const { target, basis: { scope, sourceCut }, feed, frame } = work;
  const { sessionId, machineId } = scope.home;
  if (target.machineId !== machineId || !target.storeKey.startsWith("repo:") || target.storeKey !== sourceCut.source.storeKey)
    return held("store-changed");
  if (feed.sourceStream !== sourceCut.source.streamId || frame.generation !== feed.generation) return held("cut-changed");
  const before = feedHold(sessionId, feed);
  if (before) return before;
  if (frame.page.after !== feed.cursor || frame.page.through <= feed.cursor) return held("cut-changed");
  const offer = { scope: sessionId, sourceStream: feed.sourceStream, targetStream: target.streamId, generation: feed.generation, head: feed.head };
  let page: ConversationPage;
  try {
    if (Buffer.byteLength(canonical(frame)) > MAX_PAGE_BYTES) return held("limit-exceeded");
    page = decodeConversationPage(Buffer.from(JSON.stringify(frame.page)), offer, feed.cursor);
    if (page.rows.some(row => Buffer.byteLength(JSON.stringify(row)) > MAX_FRAME_ROW_BYTES)) return held("limit-exceeded");
  } catch { return held("nonportable-row"); }

  return withBackfillWrite(work, store, db => {
    const saved = recordedFeed(db, sessionId, offer.sourceStream, offer.targetStream);
    if (!saved) return held("coverage-unproved");
    if ("status" in saved) return saved;
    if (saved.generation !== feed.generation) return held("cut-changed");
    const problem = feedHold(sessionId, saved);
    if (problem) return problem;
    if (!same(saved, feed)) return held("cut-changed");

    const position = applyConversationPage(db, offer, page);
    return feedHold(sessionId, { ...position, sourceStream: offer.sourceStream, generation: offer.generation }) ??
      { status: "received" as const, position };
  });
}

/** Reprove the dry run. Release-level writes and completion stay disabled until admitted backup and receipt work. */
export async function applyContextBackfill(approval: BackfillApproval, ports: BackfillPorts, planDigest: string, pageLimit?: number): Promise<Held> {
  if (!isDigest(planDigest)) return held("coverage-unproved");
  const current = await planContextBackfill(approval, ports, pageLimit);
  return current.status === "held" ? current : held(current.planDigest === planDigest ? "not-prepared" : "cut-changed");
}
