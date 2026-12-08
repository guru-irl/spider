import { createHash } from "node:crypto";
import type { Db } from "@spider/db-core";
import { isRoamUuid } from "@spider/db-core/roam/codec";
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
type Family = "conversation" | "content" | "decisions" | "status_reports" | "status_pull_requests";
type Position = number | string | null;
type Page = { family: Family; after: Position; limit: number };
type Undo = { entryId: string; format: 1 | 2; sha256: BackfillDigest };
type Inspect = { action: "inspect-backfill"; basis: BackfillBasis; page: Page; undo: Undo | null };
export type BackfillInspectionArgs = { version: 1; hubMachineId: MachineId; manifestDigest: BackfillDigest;
  releaseId: string; target: Target; request: Inspect; requestDigest: BackfillDigest };
type Feed = ConversationFeedPosition & { sourceStream: string; generation: string };
type Item = { keyDigest: BackfillDigest; ordinal: number; rowFingerprint: BackfillDigest | null;
  state: "present" | "deleted" | "absent"; evidence: "sql" | "undo-1" | "undo-2" | "feed" };
export type BackfillInspection = { departureProofDigest: BackfillDigest; schemaDigest: BackfillDigest;
  projectionDigest: BackfillDigest; feed: Feed | null; items: readonly Item[]; nextAfter: Position;
  undo: (Undo & { through: number; tail: "complete" | "sql-proved" }) | null };
type HoldCode = "unsupported-consumer" | "authority-stale" | "store-changed" | "home-changed" | "cut-changed"
  | "step-conflict" | "layout-drift" | "not-prepared" | "nonportable-row" | "limit-exceeded" | "busy"
  | "resource-hold" | "backup-unverified" | "undo-unverified" | "archive-mismatch" | "feed-collision" | "coverage-unproved";
type FeedHold = { sessionId: SessionId; cursor: number; collisionSeq: number };
type InspectionBase = { version: 1; action: "inspect-backfill"; releaseId: string; requestDigest: BackfillDigest };
export type BackfillInspectionResult = InspectionBase & (
  | { status: "observed"; target: BackfillPin; proof: BackfillInspection }
  | { status: "held"; target: Store; code: HoldCode; lastReceiptDigest: BackfillDigest | null; feed: FeedHold | null });

type Pair = { target: BackfillPin; sourceCut: Cut; undo: Undo | null };
/** Hub projection of a finalized departure and its proved store pair, not CLI input. */
export type BackfillDeparture = { scope: BackfillSessionScope; repo: Pair; worktree: Pair;
  content: { sourceCut: Cut; recipientsDigest: BackfillDigest } | null };
export type BackfillApproval = { hubMachineId: MachineId; releaseId: string; manifestDigest: BackfillDigest;
  historicalCandidates?: readonly SessionId[] };
type Held = { status: "held"; code: HoldCode; feed?: FeedHold };
export interface BackfillPorts {
  /** The hub's complete managed home view, not the responding peers' view. */
  homes: Pick<HomeStore, "list">;
  /** Validate the finalized checkpoint, installed links and cut before projecting them. */
  readDeparture(moveId: RelocateId): Promise<BackfillDeparture | null>;
  /** Recompute history and check trigger absence in the pinned hub read snapshot.
   * For a conversation scope, the projection binds its generation and offered head. */
  readSourceCut(basis: BackfillBasis): Promise<{ status: "observed"; cut: Cut; conversation: ConversationFeedHead | null } | Held>;
  /** B2's checked inspect-only caller on the existing enrolled hub route. */
  inspect(args: BackfillInspectionArgs): Promise<BackfillInspectionResult>;
}
type ReadSqlite = { prepare(sql: string): { get(...params: string[]): unknown } };
type InspectionStore = { pin: BackfillPin; db: ReadSqlite; readProof(request: Inspect): Omit<BackfillInspection, "feed"> };
type ConversationPage = ReturnType<typeof decodeConversationPage>;
type ConversationWork = { target: BackfillPin; basis: BackfillBasis & { scope: BackfillSessionScope }; feed: Feed;
  frame: { family: "conversation"; generation: string; page: ConversationPage } };
type ConversationStore = { catalog: Db;
  /** Under the catalog fence, verify the plan, backup receipt, authority, and inactive linked store before a writable open. */
  withVerifiedWrite<T>(work: ConversationWork, run: (db: Db) => T): T | Held };
type PlannedScope = { target: BackfillPin; basis: BackfillBasis; destinationProjectionDigest: BackfillDigest; workDigest: BackfillDigest };
type WorkGroup = { target: BackfillPin; sourceCut: Cut; scopes: readonly PlannedScope[] };
export type ContextBackfillPlan = Held | { status: "planned"; planDigest: BackfillDigest;
  scopes: readonly PlannedScope[]; groups: readonly WorkGroup[]; unprovedCandidates: readonly SessionId[] };

const MAX_SCOPES = 4096, MAX_PAGES = 16_384, MAX_PAGE_ITEMS = 256, MAX_PAGE_BYTES = 256 * 1024;
const MAX_FRAME_ROW_BYTES = 128 * 1024;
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
function validUndo(undo: Undo | null): boolean {
  return undo === null || Object.keys(undo).length === 3 && isRoamUuid(undo.entryId) &&
    (undo.format === 1 || undo.format === 2) && isDigest(undo.sha256);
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

type InspectionWork = { target: BackfillPin; basis: BackfillBasis; families: readonly Family[]; undo: Undo | null };
function groupKey(target: BackfillPin, sourceCut: Cut): string { return canonical([target, sourceCut]); }

async function enumerateWork(hub: MachineId, roster: readonly AwayHome[], ports: BackfillPorts): Promise<InspectionWork[] | Held> {
  const work: InspectionWork[] = [], pins = new Map<string, BackfillPin>();
  const content = new Map<string, { target: BackfillPin; sourceCut: Cut; recipientsDigest: BackfillDigest;
    homes: Array<readonly [Home, BackfillDigest]> }>();
  for (const home of roster) {
    const departure = await ports.readDeparture(home.moveId);
    if (!departure) return held("coverage-unproved");
    const { scope, repo, worktree } = departure;
    if (scope.kind !== "session" || !same(scope.home, home) || !isDigest(scope.departureDigest)) return held("home-changed");
    for (const { target, sourceCut, undo } of [repo, worktree]) {
      if (!validPin(target, home.machineId) || !validCut(sourceCut, hub) || target.storeKey !== sourceCut.source.storeKey)
        return held("store-changed");
      if (!validUndo(undo)) return held("undo-unverified");
      for (const pin of [target, sourceCut.source]) {
        const key = canonical([pin.machineId, pin.storeKey]);
        const prior = pins.get(key);
        if (prior && !same(prior, pin)) return held("store-changed");
        pins.set(key, pin);
      }
    }
    try { parseMoveStores([worktree.target.storeKey, repo.target.storeKey]); }
    catch { return held("store-changed"); }
    // Construct the wire scope from the current home and proved departure, not a caller object.
    const session: BackfillSessionScope = { kind: "session", home, departureDigest: scope.departureDigest };
    work.push({ target: repo.target, basis: { scope: session, sourceCut: repo.sourceCut }, families: ["conversation"], undo: repo.undo },
      { target: worktree.target, basis: { scope: session, sourceCut: worktree.sourceCut }, families: worktreeFamilies, undo: worktree.undo });

    if (departure.content !== null) {
      const { sourceCut, recipientsDigest } = departure.content;
      if (!validCut(sourceCut, hub) || !same(sourceCut.source, repo.sourceCut.source)) return held("store-changed");
      if (!isDigest(recipientsDigest)) return held("coverage-unproved");
      const key = groupKey(repo.target, sourceCut);
      const group = content.get(key) ?? { target: repo.target, sourceCut, recipientsDigest, homes: [] };
      if (group.recipientsDigest !== recipientsDigest) return held("coverage-unproved");
      group.homes.push([home, scope.departureDigest]);
      content.set(key, group);
    }
    if (work.length + content.size > MAX_SCOPES) return held("limit-exceeded");
  }
  for (const { target, sourceCut, recipientsDigest, homes } of content.values()) {
    const scope: ContentScope = { kind: "repo-content", recipientsDigest, homesDigest: digest("homes", sortedSet(homes)) };
    work.push({ target, basis: { scope, sourceCut }, families: ["content"], undo: null });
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
  if (!isDigest(proof.departureProofDigest) || scope.kind === "session" && proof.departureProofDigest !== scope.departureDigest)
    return held("home-changed");
  if (!isDigest(proof.schemaDigest) || !isDigest(proof.projectionDigest)) return held("coverage-unproved");
  const undo = proof.undo;
  if (request.undo === null ? undo !== null : undo === null || undo.entryId !== request.undo.entryId ||
      undo.format !== request.undo.format || undo.sha256 !== request.undo.sha256) return held("undo-unverified");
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
  return !db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND
    (tbl_name COLLATE NOCASE IN (?,?,?) OR name COLLATE NOCASE IN (${parameters})) LIMIT 1`).get(...worktreeFamilies, ...triggerNames);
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
    if (!backfillLayoutInactive(store.db)) return refuse("layout-drift");
    const { basis: { scope, sourceCut }, page } = args.request;
    const feed = scope.kind === "session" && page.family === "conversation"
      ? recordedFeed(store.db, scope.home.sessionId, sourceCut.source.streamId, target.streamId) : null;
    if (feed && "status" in feed) return refuse(feed.code);
    const proof = { ...store.readProof(args.request), feed };
    const problem = inspectionHold(args.request, proof);
    if (problem) return refuse(problem.code, problem.feed);
    return { ...base, status: "observed", target: store.pin, proof };
  } catch { return refuse("coverage-unproved"); }
}

function inspectArgs(approval: BackfillApproval, work: InspectionWork, page: Page, pinned: boolean): BackfillInspectionArgs {
  const { hubMachineId, releaseId, manifestDigest } = approval;
  const { basis, target, undo } = work;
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
  if (reply.code !== "feed-collision") return held(reply.code);
  const { scope } = args.request.basis;
  if (scope.kind !== "session" || args.request.page.family !== "conversation" || !reply.feed ||
      reply.feed.sessionId !== scope.home.sessionId || !isSeq(reply.feed.cursor) || !isSeq(reply.feed.collisionSeq) ||
      reply.feed.collisionSeq <= reply.feed.cursor) return held("coverage-unproved");
  const { sessionId, cursor, collisionSeq } = reply.feed;
  return { ...held("feed-collision"), feed: { sessionId, cursor, collisionSeq } };
}

/** Read the hub's roster and inspect only its proved store and scope pairs. */
export async function planContextBackfill(approval: BackfillApproval, ports: BackfillPorts, pageLimit: number = MAX_PAGE_ITEMS): Promise<ContextBackfillPlan> {
  try {
    if (!isRoamUuid(approval.hubMachineId) || !isRoamUuid(approval.releaseId) || !isDigest(approval.manifestDigest)) return held("authority-stale");
    if (!isSeq(pageLimit) || pageLimit === 0 || pageLimit > MAX_PAGE_ITEMS) return held("limit-exceeded");
    const roster = await awayHomes(approval.hubMachineId, ports.homes);
    if (!Array.isArray(roster)) return roster;
    const work = await enumerateWork(approval.hubMachineId, roster, ports);
    if (!Array.isArray(work)) return work;
    const scopes: PlannedScope[] = [], pinned = new Set<string>();
    let remaining = MAX_PAGES;
    for (const item of work) {
      const { target, basis, families } = item;
      const source = await ports.readSourceCut(basis);
      if (source.status === "held") return held(source.code);
      if (!same(source.cut, basis.sourceCut)) return held("cut-changed");
      const projections: BackfillDigest[] = [], facts: BackfillDigest[] = [];
      const pin = canonical(target);
      let schema: BackfillDigest | undefined;
      for (const family of families) {
        let after: Position = null;
        let feed: Feed | null | undefined;
        do {
          if (remaining-- === 0) return held("limit-exceeded");
          const page: Page = { family, after, limit: pageLimit };
          const args = inspectArgs(approval, item, page, pinned.has(pin));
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
          if (schema !== undefined && schema !== proof.schemaDigest) return held("layout-drift");
          if (feed !== undefined && !same(feed, proof.feed)) return held("cut-changed");
          schema = proof.schemaDigest;
          feed = proof.feed;
          pinned.add(pin);
          projections.push(proof.projectionDigest);
          facts.push(digest("inspection", { family, after, proof }));
          after = proof.nextAfter;
        } while (after !== null);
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
    const unprovedCandidates = [...new Set(approval.historicalCandidates?.filter(id => isSession(id) && !proved.has(id)))].sort();
    return { status: "planned", planDigest: digest("plan", { manifestDigest: approval.manifestDigest, scopes: ordered }),
      scopes: ordered, groups: [...groups.values()], unprovedCandidates };
  } catch { return held("coverage-unproved"); }
}

/** One page of already admitted work. No offer reset, parallel cursor, or release receipt. */
export function applyBackfillConversationPage(work: ConversationWork, store: ConversationStore):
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

  try {
    // Share the ordinary receiver's catalog fence and take its store writer lock
    // before comparing the receipt. The feed can advance while E is planning.
    return withStoreLinkFence(store.catalog, () => store.withVerifiedWrite(work, db => db.raw.transaction(() => {
      if (!db.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND machine_id=? AND store_key=? AND stream_id=?")
        .get(target.machineId, target.storeKey, target.streamId)) return held("store-changed");
      if (!backfillLayoutInactive(db)) return held("layout-drift");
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
    }).immediate()));
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return held(typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code) ? "busy" : "coverage-unproved");
  }
}

/** Reprove the dry run. Release-level writes and completion stay disabled until admitted backup and receipt work. */
export async function applyContextBackfill(approval: BackfillApproval, ports: BackfillPorts, planDigest: string, pageLimit?: number): Promise<Held> {
  if (!isDigest(planDigest)) return held("coverage-unproved");
  const current = await planContextBackfill(approval, ports, pageLimit);
  return current.status === "held" ? current : held(current.planDigest === planDigest ? "not-prepared" : "cut-changed");
}
