import { assertLedgerArrival } from "./ledger-gate";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { applyScopedExchange } from "@spider/db-core/roam/apply";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { ensureScopedStartupIndex, exportScopedExchange } from "@spider/db-core/roam/export";
import { isMemoryReplay } from "@spider/db-core/roam/memory-replay";
import { SCOPED_PAGE_BYTES, SCOPED_PAGED_MAX_BYTES, ScopedBoundsError, scopedByteLimit, scopedRowLimit, validateScopedFrame } from "@spider/db-core/roam/scoped-codec";
import { canonicalScopedJson, readScopedCursor, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import type { ScopedFrame, ScopedIntent, ScopedPresentReceiver } from "@spider/db-core/roam/scoped-types";
import { openLinkedStore, withStoreLinkFence, type StoreLink } from "@spider/db-core/roam/store-links";
import type { ArtifactManifest } from "../contracts";
import type { StoreCut } from "../move-store-cuts";
import { hash, openStaging, readPrivate, validateManifest } from "../staging";
import { createStorePort, replicationHome } from "../stores";
import { assertContextMoving, assertPinnedMoveLinks, contextMovingHome, contextStoreLinks, wireContextPlan, withLocalMovePlacement } from "./context-placement";
import { readManagedHome, sameManagedHome } from "./home";
import { fields, isStartupDigest, json, parseStoreCuts, startupCaptureDigest, transcriptReadyAction } from "./journal";
import { MoveRefusal } from "./logical-path";
import { verifyScopedStoreReceipt } from "./scoped-transfer";
import type { ContextCapturedSession, ContextRelocatePlan, PlacementV1, RelocateAdapterOptions, SettledHome, StartupRowsProof } from "./types";

const outboundAction = "relocate-startup-outbound";
const inboundAction = "relocate-startup-inbound";
const pageOfferAction = "relocate-startup-page-offer";
const fallbackAction = "relocate-startup-fallback";
const digest = (value: unknown) => createHash("sha256").update(canonicalScopedJson(value)).digest("hex");
type Links = readonly [StoreLink, StoreLink];
type Pin = { receiver: ScopedPresentReceiver; after: number };
type FrameManifest = Pin & Omit<ScopedFrame, "bytes"> & { sourceInstance: string };
type WireFrame = FrameManifest & { bytes: string };
type FramePair<T> = readonly [T, T];
type PageOffer = { frames: FramePair<FrameManifest>; artifact: ArtifactManifest };
const sender = (cut: StoreCut) => ({ storeKey: cut.key, machineId: cut.sender, stream: cut.streamId });

export function prepareStartupIndex(placement: PlacementV1, options: RelocateAdapterOptions): void {
  const { globalDb } = options;
  const { links } = contextStoreLinks(placement, options);
  const db = openLinkedStore(globalDb, links[0], file => openDb(file, { fileMustExist: true, checkpointOnClose: false }));
  try { ensureScopedStartupIndex(db); } finally { db.close(); }
}

function openRead(link: StoreLink, options: RelocateAdapterOptions, busyTimeoutMs = 1_000): Db {
  return openLinkedStore(options.globalDb, link, file => openDbReadOnly(file, { busyTimeoutMs }));
}

/** Return the actual receiving stores and their full-sync prefixes, without claiming the sparse cut. */
export function readStartupPins(plan: ContextRelocatePlan, cuts: readonly StoreCut[], options: RelocateAdapterOptions): readonly Pin[] {
  assertContextMoving(plan, options);
  assertPinnedMoveLinks(plan, "destination", options);
  const { links } = contextStoreLinks(plan.destinationPlacement, options);
  return links.map((link, i) => {
    const db = openRead(link, options);
    try {
      const receiver = readScopedStoreIdentity(db);
      const { after } = readScopedCursor(db, sender(cuts[i]), receiver);
      return { receiver, after: Math.min(after, cuts[i].through) };
    } finally { db.close(); }
  });
}

function parsePin(value: unknown, link: StoreLink, cut: StoreCut): Pin {
  const { receiver, after } = fields(value, "receiver", "after");
  const pin = fields(receiver, "kind", "store", "instance"), store = fields(pin.store, "storeKey", "machineId", "stream");
  if (pin.kind !== "present" || !isStartupDigest(pin.instance) || store.storeKey !== link.key ||
      store.machineId !== link.machineId || store.stream !== link.streamId || typeof after !== "number" ||
      !Number.isSafeInteger(after) || after < 0 || after > cut.through) throw new Error("Startup cursor does not match the receiving store");
  return value as Pin;
}

function intentFor(plan: ContextRelocatePlan, cut: StoreCut, capture: string, pin: Pin, sourceInstance: string): ScopedIntent {
  const version = plan.startupRows;
  if (!version) throw new Error("Startup rows were not negotiated");
  return { phase: "push-destination", role: cut.key.startsWith("worktree:") ? "worktree" : "outward-repo",
    planDigest: digest(wireContextPlan(plan)), operationId: digest([`startup-rows-v${version}`, plan.moveId, cut.key]),
    sessionId: plan.source.sessionId, moveId: plan.moveId, expectedHome: contextMovingHome(plan),
    hubMachine: plan.source.machineId, sourceMachine: plan.source.machineId, destinationMachine: plan.destinationPlacement.machineId,
    cursor: { sender: sender(cut), ...pin }, startup: { version, through: cut.through, sourceInstance, capture } };
}

function parseFrameManifest(value: unknown, link: StoreLink, cut: StoreCut): FrameManifest {
  const { byteLength, sha256, sourceInstance, ...cursor } = fields(value, "byteLength", "sha256", "sourceInstance", "receiver", "after");
  const pin = parsePin(cursor, link, cut);
  if (typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength <= 0 ||
      !isStartupDigest(sha256) || !isStartupDigest(sourceInstance)) throw new Error("Invalid startup frame manifest");
  return { ...pin, byteLength, sha256, sourceInstance };
}

function decodeStartupBytes(value: unknown, byteLength: number): Buffer {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(byteLength / 3)) throw new Error("Invalid startup encoding");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== byteLength || bytes.toString("base64") !== value) throw new Error("Invalid startup encoding");
  return bytes;
}

function verifyFrames(plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, value: unknown, links: Links) {
  if (!plan.startupRows || !isStartupDigest(capture) || !Array.isArray(value) || value.length !== links.length)
    throw new Error("Invalid startup frame roster");
  const rowLimit = scopedRowLimit(plan.startupRows);
  let remaining = scopedByteLimit(SCOPED_PAGED_MAX_BYTES, plan.startupRows), rows = 0;
  const exchanges = value.map((raw, i) => {
    const { bytes, ...manifest } = fields(raw, "bytes", "byteLength", "sha256", "sourceInstance", "receiver", "after");
    const { byteLength, sha256, sourceInstance, ...pin } = parseFrameManifest(manifest, links[i], cuts[i]);
    if (byteLength > remaining) throw new ScopedBoundsError("Startup frames exceed byte limit");
    const decoded = decodeStartupBytes(bytes, byteLength);
    const exchange = validateScopedFrame({ bytes: decoded, byteLength, sha256 }, intentFor(plan, cuts[i], capture, pin, sourceInstance), remaining);
    remaining -= byteLength;
    rows += exchange.records.length + exchange.header.prefix.parents.length;
    if (rows > rowLimit) throw new ScopedBoundsError("Startup frames exceed row limit");
    return exchange;
  });
  const proof: StartupRowsProof = { capture, digests: [exchanges[0].sha256, exchanges[1].sha256] };
  return { exchanges, proof, frames: value as unknown as FramePair<WireFrame> };
}

class LocalRunHistoryError extends Error {}

function assertForeignRuns(db: Db, plan: ContextRelocatePlan): void {
  // Completion delivery, usage recovery, and process adoption read event facts
  // only for local runs. Do not reconstruct a receiver-local run without its facts.
  if (db.prepare("SELECT 1 FROM runs WHERE session_id=? AND (origin_machine=? OR origin_machine='' OR origin_machine IS NULL) LIMIT 1")
    .get(plan.source.sessionId, plan.destinationPlacement.machineId)) throw new LocalRunHistoryError("Startup requires local run history");
}

function outgoing(plan: ContextRelocatePlan, options: RelocateAdapterOptions) {
  const journal = options.journal.read(plan.moveId);
  const saved = journal.find(row => row.action === outboundAction)?.result;
  const fallback = journal.some(row => row.action === fallbackAction);
  if (saved && fallback) throw new Error("Conflicting startup row delivery modes");
  return { saved, fallback };
}

export function prepareStartupRows(plan: ContextRelocatePlan, captured: ContextCapturedSession, cuts: readonly StoreCut[],
  links: Links, observedPins: unknown, options: RelocateAdapterOptions,
  memoryReplay: boolean): { frames: FramePair<WireFrame>; proof: StartupRowsProof } | null {
  if (!plan.startupRows || plan.source.machineId !== options.config.hubMachineId || !isDeepStrictEqual(cuts, captured.sourceCuts))
    throw new Error("Startup rows do not match the frozen source cuts");
  assertContextMoving(plan, options);
  assertPinnedMoveLinks(plan, "source", options);
  const capture = startupCaptureDigest(captured);
  const { saved, fallback } = outgoing(plan, options);
  if (fallback) return null;
  if (!Array.isArray(observedPins) || observedPins.length !== links.length) throw new Error("Missing receiving startup cursors");
  const pins = links.map((link, i) => parsePin(observedPins[i], link, cuts[i]));
  const { links: source } = contextStoreLinks(plan.sourcePlacement, options);
  const stores = createStorePort(options.config, options.globalDb);
  try {
    let remaining = scopedByteLimit(SCOPED_PAGED_MAX_BYTES, plan.startupRows);
    const offered = saved?.frames ?? source.map((link, i): WireFrame => {
      const { db, policy } = stores.openStore(link.key);
      if (i === 0) {
        if (!db.prepare("SELECT 1 FROM roam_sessions WHERE session_id=? AND epoch=? AND state='frozen'").get(plan.source.sessionId, plan.source.epoch))
          throw new Error("Startup source membership is not frozen");
        assertForeignRuns(db, plan);
      }
      const sourceInstance = readScopedStoreIdentity(db).instance;
      const frame = exportScopedExchange(db, intentFor(plan, cuts[i], capture, pins[i], sourceInstance), policy, remaining);
      remaining -= frame.byteLength;
      return { ...frame, bytes: frame.bytes.toString("base64"), ...pins[i], sourceInstance };
    });
    if (saved && saved.capture !== capture) throw new Error("Saved startup capture changed");
    const { exchanges, proof, frames } = verifyFrames(plan, cuts, capture, offered, links);
    if (!memoryReplay && exchanges.some(exchange => exchange.records.some(row => isMemoryReplay(row.entity, row.changeId))))
      throw new MoveRefusal("destination-upgrade-required", "Update the destination box to receive memory repairs.");
    for (const [i, exchange] of exchanges.entries()) {
      const { cursor, startup } = exchange.header.intent;
      const { instance } = readScopedStoreIdentity(stores.openStore(source[i].key).db);
      if (instance !== startup?.sourceInstance || !isDeepStrictEqual(cursor.receiver, pins[i].receiver) || cursor.after > pins[i].after)
        throw new Error("The startup store pins changed");
    }
    assertContextMoving(plan, options);
    assertPinnedMoveLinks(plan, "source", options);
    if (!saved) options.journal.record(plan.moveId, outboundAction, json({ capture, frames }));
    return { frames, proof };
  } catch (error) {
    if (saved || !(error instanceof ScopedBoundsError || error instanceof LocalRunHistoryError)) throw error;
    options.journal.record(plan.moveId, fallbackAction, { reason: error instanceof ScopedBoundsError ? "bounds" : "local-run-history" });
    return null;
  } finally { stores.close(); }
}

export function expectedStartupProof(plan: ContextRelocatePlan, cuts: readonly StoreCut[], captured: ContextCapturedSession,
  links: Links, options: RelocateAdapterOptions): StartupRowsProof | undefined {
  if (!plan.startupRows) return undefined;
  const { saved, fallback } = outgoing(plan, options);
  if (fallback) return undefined;
  const capture = startupCaptureDigest(captured);
  if (saved?.capture !== capture) throw new Error("The offered startup frames are missing");
  return verifyFrames(plan, cuts, capture, saved.frames, links).proof;
}

function assertStagedCapture(plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, options: RelocateAdapterOptions): void {
  const staged = options.journal.read(plan.moveId).find(row => row.action === transcriptReadyAction)?.result;
  if (staged?.capture !== capture || !isDeepStrictEqual(staged.cuts, cuts))
    throw new Error("Startup rows do not match the staged capture");
}
function incoming(plan: ContextRelocatePlan, options: RelocateAdapterOptions) {
  return options.journal.read(plan.moveId).find(row => row.action === inboundAction)?.result;
}

function withStartupDestination<T>(plan: ContextRelocatePlan, options: RelocateAdapterOptions, bytes: bigint,
  work: () => T): Promise<T> {
  if (plan.source.machineId !== options.config.hubMachineId || options.config.role !== "box") throw new Error("Invalid startup sender");
  return withLocalMovePlacement(plan, "destination", options, bytes, async () => {
    assertPinnedMoveLinks(plan, "destination", options);
    return work();
  });
}

export function receiveStartupRows(plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, frames: unknown,
  options: RelocateAdapterOptions): Promise<StartupRowsProof> {
  if (plan.startupRows !== 1) throw new Error("The move did not negotiate a single startup request");
  return withStartupDestination(plan, options, 3n * BigInt(SCOPED_PAGE_BYTES), () => applyStartupRows(plan, cuts, capture, frames, options));
}

function applyStartupRows(plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, frames: unknown,
  options: RelocateAdapterOptions): StartupRowsProof {
  const { globalDb } = options;
  return withStoreLinkFence(globalDb, () => {
    const assertCurrent = () => { assertContextMoving(plan, options); assertPinnedMoveLinks(plan, "destination", options); };
    assertCurrent();
    assertStagedCapture(plan, cuts, capture, options);
    const { links } = contextStoreLinks(plan.destinationPlacement, options);
    const { exchanges, proof } = verifyFrames(plan, cuts, capture, frames, links);
    const saved = incoming(plan, options), offer = json({ capture, cuts, frames });
    if (saved && !isDeepStrictEqual(saved, offer)) throw new Error("The offered startup frames changed");
    // Do the row and FTS work, without rebuilding the catalog by scanning
    // every session and event. Install records the moving session's location.
    const effects = createReplicaEffects(() => {});
    const stores = createStorePort(options.config, globalDb);
    try {
      const entries = exchanges.map((exchange, i) => {
        const { db } = stores.openStore(links[i].key);
        const receiver = readScopedStoreIdentity(db), cursor = exchange.header.intent.cursor;
        if (!isDeepStrictEqual(receiver, cursor.receiver) || readScopedCursor(db, cursor.sender, receiver).after < cursor.after)
          throw new Error("Startup receiver or its prefix changed");
        if (i === 0) assertForeignRuns(db, plan);
        return { db, exchange, receiver };
      });
      if (!saved) options.journal.record(plan.moveId, inboundAction, offer);
      for (const { db, exchange, receiver } of entries) {
        const admission = { receiver, hubMachine: options.config.hubMachineId, assertCurrent() {
          assertCurrent();
          if (exchange.header.intent.role === "worktree") assertForeignRuns(db, plan);
        } };
        applyScopedExchange(db, exchange, { ...admission, effects, now: options.clock.now(), sessionHome: id => replicationHome(() => globalDb, id) });
        verifyScopedStoreReceipt(db, exchange, { ...admission, sessionHome: id => replicationHome(() => globalDb, id) });
      }
    } finally { stores.close(); }
    return proof;
  });
}

const pageArtifactId = (plan: ContextRelocatePlan) => `startup-rows-${digest(plan.moveId)}`;
const pageOfferId = (plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, manifest: PageOffer) =>
  digest({ plan: wireContextPlan(plan), cuts, capture, manifest });

// Page bytes are transport slices, not new scoped exchanges. Every logical
// record and its parent closure are still verified against the complete cut.
export function packStartupPages(plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, [project, repo]: FramePair<WireFrame>):
  { manifest: PageOffer; offer: string; pages: readonly Buffer[] } {
  const { bytes: projectBytes, ...worktree } = project, { bytes: repoBytes, ...memory } = repo;
  const payload = Buffer.concat([Buffer.from(projectBytes, "base64"), Buffer.from(repoBytes, "base64")]);
  const pages: Buffer[] = [];
  for (let offset = 0; offset < payload.length; offset += SCOPED_PAGE_BYTES) {
    pages.push(payload.subarray(offset, offset + SCOPED_PAGE_BYTES));
  }
  const artifact: ArtifactManifest = { id: pageArtifactId(plan), kind: "batch", byteLength: payload.length, sha256: hash(payload),
    chunks: pages.map((bytes, index) => ({ index, rawLength: bytes.length, sha256: hash(bytes) })) };
  const manifest: PageOffer = { frames: [worktree, memory], artifact };
  return { manifest, offer: pageOfferId(plan, cuts, capture, manifest), pages };
}

const pageLimits = (options: RelocateAdapterOptions) => ({ ...options.limits, chunkBytes: SCOPED_PAGE_BYTES, hardBatchBytes: SCOPED_PAGED_MAX_BYTES });

function parsePageArtifact(plan: ContextRelocatePlan, value: unknown, options: RelocateAdapterOptions): ArtifactManifest {
  const raw = fields(value, "id", "kind", "byteLength", "sha256", "chunks");
  if (plan.startupRows !== 2 || raw.id !== pageArtifactId(plan) || raw.kind !== "batch" || !Array.isArray(raw.chunks) ||
      !raw.chunks.length || raw.chunks.length > SCOPED_PAGED_MAX_BYTES / SCOPED_PAGE_BYTES) throw new Error("Invalid startup page roster");
  for (const chunk of raw.chunks) fields(chunk, "index", "rawLength", "sha256");
  const artifact = value as ArtifactManifest;
  validateManifest(artifact, pageLimits(options));
  if (artifact.chunks.slice(0, -1).some(chunk => chunk.rawLength !== SCOPED_PAGE_BYTES))
    throw new Error("Invalid startup page boundaries");
  return artifact;
}

function parsePageOffer(plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, value: unknown, options: RelocateAdapterOptions): PageOffer {
  const raw = fields(value, "frames", "artifact");
  const artifact = parsePageArtifact(plan, raw.artifact, options);
  if (!Array.isArray(raw.frames) || raw.frames.length !== 2) throw new Error("Invalid startup frame roster");
  assertStagedCapture(plan, cuts, capture, options);
  const { links } = contextStoreLinks(plan.destinationPlacement, options);
  const frames: FramePair<FrameManifest> = [parseFrameManifest(raw.frames[0], links[0], cuts[0]), parseFrameManifest(raw.frames[1], links[1], cuts[1])];
  if (frames[0].byteLength + frames[1].byteLength !== artifact.byteLength) throw new Error("Invalid startup manifest length");
  return { frames, artifact };
}

function openPageStaging(plan: ContextRelocatePlan, options: RelocateAdapterOptions) {
  return openStaging(join(options.root, "roam", "staging"), plan.source.machineId, pageLimits(options));
}

const admittedPageOffer = (plan: ContextRelocatePlan, options: RelocateAdapterOptions) =>
  options.journal.read(plan.moveId).find(row => row.action === pageOfferAction)?.result;

export function receiveStartupOffer(plan: ContextRelocatePlan, cuts: readonly StoreCut[], capture: string, raw: unknown,
  options: RelocateAdapterOptions): Promise<{ offer: string }> {
  const artifact = parsePageArtifact(plan, fields(raw, "artifact", "frames").artifact, options);
  return withStartupDestination(plan, options, 4n * BigInt(artifact.byteLength), () => {
    const manifest = parsePageOffer(plan, cuts, capture, raw, options);
    const offer = pageOfferId(plan, cuts, capture, manifest);
    const saved = admittedPageOffer(plan, options), admission = json({ capture, cuts, manifest, offer });
    if (saved && !isDeepStrictEqual(saved, admission)) throw new Error("The offered startup pages changed");
    if (!saved) options.journal.record(plan.moveId, pageOfferAction, admission);
    const store = openPageStaging(plan, options);
    try { store.declare(artifact, artifact.id); } finally { store.close(); }
    return { offer };
  });
}

function withStartupOffer<T>(plan: ContextRelocatePlan, offer: string, options: RelocateAdapterOptions, finish: boolean,
  work: (manifest: PageOffer, cuts: readonly StoreCut[], capture: string, store: ReturnType<typeof openPageStaging>) => T): Promise<T> {
  const saved = admittedPageOffer(plan, options);
  if (!saved || saved.offer !== offer || !isStartupDigest(saved.capture)) throw new Error("No matching startup offer");
  const capture = saved.capture;
  const artifact = parsePageArtifact(plan, fields(saved.manifest, "artifact", "frames").artifact, options);
  return withStartupDestination(plan, options, finish ? 3n * BigInt(artifact.byteLength) : BigInt(SCOPED_PAGE_BYTES), () => {
    const cuts = parseStoreCuts(saved.cuts, plan.destinationPlacement, plan.source.machineId);
    const manifest = parsePageOffer(plan, cuts, capture, saved.manifest, options);
    if (pageOfferId(plan, cuts, capture, manifest) !== offer) throw new Error("Saved startup offer changed");
    const store = openPageStaging(plan, options);
    try { return work(manifest, cuts, capture, store); } finally { store.close(); }
  });
}

export function receiveStartupPage(plan: ContextRelocatePlan, offer: string, index: number, bytes: string,
  options: RelocateAdapterOptions): Promise<{ offer: string; index: number }> {
  return withStartupOffer(plan, offer, options, false, ({ artifact }, _cuts, _capture, store) => {
    const page = artifact.chunks[index];
    if (!page || (index > 0 && store.missing(artifact, index - 1, 1).length)) throw new Error("Unexpected startup page index");
    store.receive(artifact, index, decodeStartupBytes(bytes, page.rawLength));
    return { offer, index };
  });
}

export function finishStartupPages(plan: ContextRelocatePlan, offer: string, options: RelocateAdapterOptions): Promise<StartupRowsProof> {
  return withStartupOffer(plan, offer, options, true, ({ artifact, frames }, cuts, capture, store) => {
    const payload = readPrivate(store.assemble(artifact), artifact.byteLength);
    if (payload.length !== artifact.byteLength || hash(payload) !== artifact.sha256) throw new Error("Startup payload does not match the manifest");
    const split = frames[0].byteLength;
    const proof = applyStartupRows(plan, cuts, capture, [
      { ...frames[0], bytes: payload.subarray(0, split).toString("base64") },
      { ...frames[1], bytes: payload.subarray(split).toString("base64") },
    ], options);
    store.release(artifact.id, artifact.id);
    return proof;
  });
}

export function verifyStartupArrival(plan: ContextRelocatePlan, cuts: readonly StoreCut[], expected: StartupRowsProof | undefined,
  links: Links, options: RelocateAdapterOptions, busyTimeoutMs: number, committedHome?: SettledHome): void {
  const saved = plan.startupRows && incoming(plan, options);
  if (!expected) {
    if (saved || (plan.startupRows === 2 && admittedPageOffer(plan, options)))
      throw new Error("The arrival must use its admitted startup frames");
    return;
  }
  assertStagedCapture(plan, cuts, expected.capture, options);
  if (!saved || saved.capture !== expected.capture ||
      !isDeepStrictEqual(parseStoreCuts(saved.cuts, plan.destinationPlacement, plan.source.machineId), cuts))
    throw new Error("The startup proof does not match the admitted capture or cuts");
  const { exchanges, proof } = verifyFrames(plan, cuts, expected.capture, saved.frames, links);
  if (!isDeepStrictEqual(proof, expected)) throw new Error("The startup proof names different frames");
  // After commit, readLocalArrival has tied this home to the installed plan. The receipt
  // proves writes made under the move fence, not writes by the new owner.
  const sessionHome = (id: string) => {
    if (!committedHome) return replicationHome(() => options.globalDb, id);
    if (id !== plan.source.sessionId || !sameManagedHome(readManagedHome(options.globalDb, plan.source.sessionId), committedHome))
      throw new Error("The committed startup home changed");
    return contextMovingHome(plan);
  };
  for (const [i, exchange] of exchanges.entries()) {
    const db = openRead(links[i], options, busyTimeoutMs);
    try {
      db.raw.transaction(() => {
        const receiver = readScopedStoreIdentity(db);
        verifyScopedStoreReceipt(db, exchange, { receiver, sessionHome, hubMachine: options.config.hubMachineId,
          assertCurrent: () => assertPinnedMoveLinks(plan, "destination", options) });
        if (i === 0) {
          if (committedHome) assertLedgerArrival(options.globalDb, db, options.config.hubMachineId, committedHome);
          assertForeignRuns(db, plan);
          if (db.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(plan.source.sessionId) !== plan.destinationPlacement.historyMachine)
            throw new Error("Startup project has a different session origin");
        }
      }).deferred();
    } finally { db.close(); }
  }
}
