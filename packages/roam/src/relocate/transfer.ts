import { join, dirname } from "node:path";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { openDbReadOnly, type Db } from "@spider/db-core";
import { localMachineLabel } from "../../../herdr/src/machine-label";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { openLinkedStore, withStoreLinkFence } from "@spider/db-core/roam/store-links";
import type { StoreCut } from "../move-store-cuts";
import { claimIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { HerdrError } from "@spider/herdr/client/parse";
import { canonicalSessionFile, withProcessLock } from "@spider/herdr/sessions/registry";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import type { ArtifactManifest } from "../contracts";
import { stageArtifact } from "../artifacts";
import { storedManifestLimits } from "../artifact-layout";
import { createStorePort } from "../stores";
import { arrivalNoteBytes, checkArrivalNote, finalizeArrivalNote, inspectSession, stageSession, installSession, SessionNoteError } from "../session-file";
import { MissingStagedArtifactError, openOutgoingStaging, openStaging, readPrivate, sourceChunk, validateManifest } from "../staging";
import { sameManagedHome } from "./home";
import { createLocalRuntime, probeLocalProcess, relocationStopTimeout, seedLocalPlacement, type LocalRuntime } from "./local";
import { arrivalNoteTarget, errorDiagnostic, json, parseContextCapture, parseLegacyPlan, parsePreparedCapture, parseStoreCuts,
  readArrivalInstall, readLocalArrival, recordFinalizedArrival, recordInstalledSession, sessionArtifactForMove, startupCaptureDigest, transcriptReadyAction } from "./journal";
import { writeLocalRecord } from "./local-records";
import { refusal } from "./remote";
import { assertContextMoving, assertPinnedMoveLinks, authorizeContextSource, boxSessionFile, checkMoveSpace, contextArrivalHome, contextMovingHome, contextStoreLinks,
  moveMachineRole, withCommittedArrivalWrite, withLocalMovePlacement } from "./context-placement";
import { MoveRefusal } from "./logical-path";
import { assertMovableToolLimits } from "./launch-environment";
import { readinessDeadline, transcriptWorkMs, type ReadinessDeadline } from "./local-stop";
import { assertParkedGeneration, assertParkedRoute, capturePreparedDelta, parkedGeneration, rebuildPreparedArtifact, recordParkedDeparture } from "./prepared-transcript";
import type { PreparedCaptureV1 } from "./types";
import { verifyStartupArrival } from "./startup-rows";
import { moveRows } from "./ledger-gate";
import type { ArrivalNote, ArrivalStoreProof, ContextCapturedSession, ContextInstalledSession, ContextRelocatePlan, LegacyRelocatePlan,
  RelocateAdapterOptions, SettledHome, StartupRowsProof, V0RefusalCode, V0Result } from "./types";

export const stagingRoot = (options: RelocateAdapterOptions): string => join(options.root,"roam","staging");
export function beginLocalMove(plan: LegacyRelocatePlan, options: RelocateAdapterOptions): void {
  parseLegacyPlan(plan);
  options.journal.begin({id:plan.moveId,machineId:options.config.hubMachineId,expectedEpoch:plan.source.epoch,kind:"relocate-v0",args:json({plan})});
}
/** Resolve only verified bytes in this machine's private transfer stores. */
export async function resolveVerifiedArtifact(manifest: ArtifactManifest, sourceMachine: string, options: RelocateAdapterOptions): Promise<string> {
  const limits=storedManifestLimits(manifest,options.limits);validateManifest(manifest,limits);
  const root=stagingRoot(options),store=openStaging(root,sourceMachine,limits);
  try {
    try {return store.assemble(manifest);}
    catch (incomingError) {
      // A local capture has immutable outgoing chunks but no incoming assembly.
      const outgoing=openOutgoingStaging(root,limits);
      try {
        const current=outgoing.inspect(manifest.id).current;
        if (!current) {
          if (incomingError instanceof Error && ["Artifact manifest has not been declared", "Missing artifact chunks"].includes(incomingError.message))
            throw new MissingStagedArtifactError("Staged artifact is missing");
          throw incomingError;
        }
        if (current.sha256!==manifest.sha256 || current.byteLength!==manifest.byteLength || JSON.stringify(current.chunks)!==JSON.stringify(manifest.chunks)) throw new Error("Verified artifact is unavailable");
        store.declare(manifest,`v0-local-${manifest.id}`);
        for(const chunk of manifest.chunks) {
          const file = sourceChunk(root,manifest.id,chunk.index,chunk.sha256);
          let bytes: Buffer;
          try { bytes = readPrivate(file,chunk.rawLength); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT" && (error as NodeJS.ErrnoException).path === file)
              throw new MissingStagedArtifactError("Staged artifact chunk is missing");
            throw error;
          }
          store.receive(manifest,chunk.index,bytes);
        }
        return store.assemble(manifest);
      } finally {outgoing.close();}
    }
  } finally {store.close();}
}
async function withPhysicalLocks<T>(options:RelocateAdapterOptions,file:string,id:string,run:()=>Promise<T>,exclusive=false,
  time?: ReadinessDeadline):Promise<T> {
  const root=join(options.root,"herdr"),startIdentity=processStartIdentity(process.pid);
  if(!startIdentity)throw new Error("Local identity unavailable");
  const held=await claimIdLock(root,id,{pid:process.pid,startIdentity},probeLocalProcess,{bootId:localBootId,exclusive});
  try {
    const canonical=await canonicalSessionFile(file);
    return await withProcessLock(root,`lease:${canonical}`,async()=>{
      const lease=await createSessionLeases(root).get(canonical);
      if(lease && (await probeLocalProcess(lease.pid)).kind!=="absent")throw new Error("Exact-file lease is occupied");
      return run();
    }, time && { signal: time.signal, timeoutMs: time.remaining() });
  } finally {await held.release();}
}
const readOnlyStore = (file: string) => openDbReadOnly(file, { busyTimeoutMs: 1_000 });
const contextWillRetry = "Retry spider roam relocate with the same session and target.";
function contextFailure<T>(error: unknown, fallback: "transfer-failed" | "install-failed", message: string): V0Result<T> {
  if (error instanceof MoveRefusal) return refusal(error.code as V0RefusalCode, error.message, contextWillRetry);
  if (fallback === "install-failed" && error instanceof HerdrError && error.code === "session-id-owner")
    return refusal(fallback, "The destination ID lock is occupied or uncertain.");
  return refusal(fallback, message);
}

/** Stop still uses the shared ID and native-owner checks. No checkout snapshot follows it. */
export async function stopContextSource(plan: ContextRelocatePlan, options: RelocateAdapterOptions,
  local: LocalRuntime = createLocalRuntime(options), deadline?: ReadinessDeadline): Promise<V0Result<void>> {
  const time = deadline ?? readinessDeadline(options.clock, options.limits.readyMs);
  const expired = () => time.signal.aborted || !time.remaining();
  let step = "check-placement";
  try {
    if (expired()) return relocationStopTimeout(step);
    return await withLocalMovePlacement(plan, "source", options, 0n, async () => {
      authorizeContextSource(plan, options);
      assertPinnedMoveLinks(plan, "source", options);
      const placement = plan.sourcePlacement;
      if ((await inspectSession(placement.file, placement.sessionId, undefined, options.limits)).cwd !== placement.cwd || realpathSync(placement.file) !== placement.file)
        return refusal("stop-check-failed", "The source transcript no longer matches the planned folder.");
      if (expired()) return relocationStopTimeout(step);
      await assertMovableToolLimits(options.root, plan.source.sessionId, placement.file);
      const stopped = await local.stop(plan.source.sessionId, contextMovingHome(plan), false, placement, {
        time,
        async verifySource() {
          await checkMoveSpace(plan, options, 0n);
          assertPinnedMoveLinks(plan, "source", options);
        },
        seedStopped: plan.source.state === "running" && !plan.compareRows ? async () => {
          const check = async () => {
            await checkMoveSpace(plan, options, BigInt(options.limits.hardBatchBytes));
            if (expired()) throw new MoveRefusal("stop-timeout", "The source ran out of readiness time before freezing.");
          };
          await seedLocalPlacement(placement, plan.source.epoch, options, check);
        } : undefined,
      });
      if (!stopped.ok) return stopped;
      step = "save-placement";
      if (expired()) return relocationStopTimeout(step);
      assertContextMoving(plan, options);
      writeLocalRecord(options.globalDb, "relocate-managed", placement.sessionId, placement);
      recordLocation(options.globalDb, { sessionId: placement.sessionId, stores: placement.stores, file: placement.file,
        cwd: placement.cwd, home: plan.source });
      return stopped;
    });
  } catch (error) {
    if (expired()) return relocationStopTimeout(step);
    return error instanceof MoveRefusal ? refusal(error.code as V0RefusalCode, error.message)
      : refusal("stop-check-failed", "The source placement could not be verified and stopped.");
  } finally { if (!deadline) time.close(); }
}

export async function captureContextSession(plan: ContextRelocatePlan, options: RelocateAdapterOptions,
  local: LocalRuntime = createLocalRuntime(options)): Promise<V0Result<ContextCapturedSession>> {
  const placement = plan.sourcePlacement;
  try {
    return await withLocalMovePlacement(plan, "source", options, 0n, async () => {
      assertPinnedMoveLinks(plan, "source", options);
      const owner = await local.owner(placement.sessionId, placement);
      if (owner.kind === "unknown" && owner.blockers) return refusal("session-busy",
        `The stopped session is not confirmed free: ${owner.blockers.slice(0, 12).join("; ")}.`,
        "Close any process or job named here, then rerun relocate.");
      if (owner.kind !== "free")
        return refusal("session-busy", "The source ID lock and its session writers must be clear before capture.");
      return withPhysicalLocks(options, placement.file, placement.sessionId, async () => {
        assertContextMoving(plan, options);
        const { links } = contextStoreLinks(placement, options);
        await checkMoveSpace(plan, options, BigInt(options.limits.hardBatchBytes));
        const stores = createStorePort(options.config, options.globalDb);
        try {
          const repo = stores.openStore(links[1].key).db;
          if (repo.prepare("SELECT capture_enabled FROM roam_meta").pluck().get() === 0) enableMemoryCapture(repo, links[1].key);
        } finally { stores.close(); }
        const sourceCuts = links.map(link => {
          const db = openLinkedStore(options.globalDb, link, readOnlyStore);
          try {
            if (link.key === placement.stores[0] && (!db.prepare("SELECT 1 FROM roam_sessions WHERE session_id=? AND epoch=? AND state='frozen'")
              .get(placement.sessionId, plan.source.epoch) ||
              db.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(placement.sessionId) !== placement.historyMachine))
              throw new Error("The source's exact capture membership is not frozen");
            const through = db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
            return { key: link.key, sender: link.machineId, streamId: link.streamId, through };
          } finally { db.close(); }
        });
        const rows = plan.compareRows ? (() => {
          const db = openLinkedStore(options.globalDb, links[0], readOnlyStore);
          try { return moveRows(db, links[0].key, placement.sessionId); } finally { db.close(); }
        })() : undefined;
        const prior = options.journal.read(plan.moveId).find(row => row.action === "relocate-capture");
        if (prior) {
          const saved = parseContextCapture(prior.result.captured, plan);
          if (!isDeepStrictEqual(saved.rows, rows)) throw new Error("The frozen source rows changed");
          return { ok: true, value: saved };
        }
        // Old departures need no new record. New native departures save only a proof, never a copy.
        const native = placement.nativeOrigin !== null;
        let observed: string | undefined;
        if (native) try { observed = parkedGeneration(placement.file); } catch { /* not a reusable generation */ }
        const session = await inspectSession(placement.file, placement.sessionId, undefined, options.limits);
        await checkMoveSpace(plan, options, BigInt(session.size));
        const transcriptArtifact = await stageArtifact(session.file, "session", options.limits,
          { root: stagingRoot(options), artifactId: sessionArtifactForMove(plan.moveId) });
        const captured = parseContextCapture({ session: { ...session, artifactId: transcriptArtifact.id }, transcriptArtifact, sourceCuts,
          ...(rows && { rows }) }, plan);
        let prepared: PreparedCaptureV1 | undefined;
        if (plan.preparedBase) {
          await checkMoveSpace(plan, options, BigInt(session.size - Math.min(session.size, plan.preparedBase.bodyBytes)));
          prepared = await capturePreparedDelta(plan, captured, stagingRoot(options), options.limits);
        } else if (observed) {
          // Failure to qualify the parked copy does not invalidate this full departure.
          try { recordParkedDeparture(plan, captured, observed, options.journal); } catch { /* no eligible receipt */ }
        }
        options.journal.record(plan.moveId, "relocate-capture", json({ captured, ...(prepared && { prepared }) }));
        return { ok: true, value: captured };
      }, true);
    });
  } catch (error) { return contextFailure(error, "transfer-failed", "The frozen source transcript and store cuts could not be captured."); }
}

export function readPreparedCapture(plan: ContextRelocatePlan, captured: ContextCapturedSession, options: RelocateAdapterOptions): PreparedCaptureV1 {
  const saved = options.journal.read(plan.moveId).find(row => row.action === "relocate-capture");
  return parsePreparedCapture(saved?.result.prepared, plan, captured);
}

export async function rebuildContextReturn(plan: ContextRelocatePlan, captured: ContextCapturedSession, prepared: PreparedCaptureV1,
  deltaFile: string, options: RelocateAdapterOptions): Promise<void> {
  const placement = plan.destinationPlacement;
  await withLocalMovePlacement(plan, "destination", options, 0n,
    () => withPhysicalLocks(options, placement.file, placement.sessionId, async () => {
      assertContextMoving(plan, options);
      assertPinnedMoveLinks(plan, "destination", options);
      await checkMoveSpace(plan, options, 2n * BigInt(captured.session.size));
      await rebuildPreparedArtifact(plan, captured, prepared, deltaFile, stagingRoot(options), options.limits);
      assertContextMoving(plan, options);
      assertPinnedMoveLinks(plan, "destination", options);
    }, true));
}

export async function stageContextArrival(plan: ContextRelocatePlan, captured: ContextCapturedSession, options: RelocateAdapterOptions): Promise<V0Result<void>> {
  const placement = plan.destinationPlacement, preparedBase = plan.preparedBase;
  const bytes = BigInt(captured.session.size);
  try {
    return await withLocalMovePlacement(plan, "destination", options, 4n * bytes, async () => {
      assertParkedRoute(plan, options.config.peers);
      assertPinnedMoveLinks(plan, "destination", options);
      const previous = options.journal.read(plan.moveId).find(row => row.action === transcriptReadyAction);
      if (previous) { await checkInstalledTranscript(plan, captured, options); return { ok: true, value: undefined }; }
      if (placement.nativeOrigin) {
        // Unlike a new box profile, the original hub transcript directory must already exist.
        if (realpathSync(dirname(placement.file)) !== dirname(placement.file)) throw new Error("The original Pi directory is unavailable");
      } else if (boxSessionFile(placement.sessionId, options) !== placement.file) {
        throw new MoveRefusal("destination-not-provisioned", "The destination Pi agent directory changed.");
      }
      let transcript: string;
      try { transcript = await resolveVerifiedArtifact(captured.transcriptArtifact, options.config.hubMachineId, options); }
      catch (error) {
        if (error instanceof MissingStagedArtifactError) return refusal("install-failed", "The staged artifact is unavailable.",
          "Undo this move by relocating back to the source machine; retrying cannot restore the missing copy.");
        throw error;
      }
      const staged = await stageSession({ source: { ...captured.session, file: transcript }, destinationCwd: placement.cwd,
        destinationParent: null, preserveBody: true, limits: options.limits,
        segment: { version: 1, moveId: plan.moveId, epoch: plan.source.epoch + 2, previousMachine: plan.source.machineId,
          nextMachine: placement.machineId, historyMachine: placement.historyMachine, parentRef: null } }, stagingRoot(options));
      await installSession(staged, placement.file, { preserveBody: true, journal: options.journal, limits: options.limits,
        withBothLocks: (id, run) => withPhysicalLocks(options, placement.file, id, run, true),
        ...(preparedBase && { verifyPrior: (file: string) => assertParkedGeneration(file, preparedBase) }),
        async ownership() {
          assertContextMoving(plan, options);
          assertParkedRoute(plan, options.config.peers);
          assertPinnedMoveLinks(plan, "destination", options);
          await checkMoveSpace(plan, options, 2n * bytes);
          return { kind: "absent" };
        },
      });
      options.journal.record(plan.moveId, transcriptReadyAction, json({ session: { ...staged, file: placement.file },
        ...(plan.startupRows && { capture: startupCaptureDigest(captured), cuts: captured.sourceCuts }) }));
      return { ok: true, value: undefined };
    });
  } catch (error) { return contextFailure(error, "install-failed", "The exact destination transcript could not be installed."); }
}

async function checkInstalledTranscript(plan: ContextRelocatePlan, captured: ContextCapturedSession, options: RelocateAdapterOptions) {
  const placement = plan.destinationPlacement;
  const ready = options.journal.read(plan.moveId).find(row => row.action === transcriptReadyAction)?.result;
  if (plan.startupRows && ready?.capture !== startupCaptureDigest(captured)) throw new Error("The staged startup capture changed");
  const saved = ready?.session;
  const observed = await inspectSession(placement.file, placement.sessionId, captured.session.leaf, options.limits);
  if (!saved || typeof saved !== "object" || Array.isArray(saved) || saved.sha256 !== observed.sha256 || saved.size !== observed.size ||
      observed.cwd !== placement.cwd || observed.historySha256 !== captured.session.historySha256 || realpathSync(placement.file) !== placement.file)
    throw new Error("The receiving transcript no longer matches the installed bytes");
  return { ...observed, artifactId: plan.moveId };
}

export function readArrivalThrough(db: Db, cut: StoreCut): number | undefined {
  const through = (db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?")
    .pluck().get(cut.sender, cut.streamId) ?? 0) as number;
  return Number.isSafeInteger(through) && through >= cut.through ? through : undefined;
}

/** Prove the exact admitted startup rows or the two real contiguous cursors. */
export function verifyArrivalStores(plan: ContextRelocatePlan, cuts: readonly StoreCut[], options: RelocateAdapterOptions,
  busyTimeoutMs = 1_000, startupRows?: StartupRowsProof, committedHome?: SettledHome): ArrivalStoreProof {
  const placement = plan.destinationPlacement;
  parseStoreCuts(cuts, placement, plan.source.machineId);
  assertPinnedMoveLinks(plan, "destination", options);
  const { links } = contextStoreLinks(placement, options, busyTimeoutMs);
  const rows = plan.compareRows ? (() => {
    const db = openLinkedStore(options.globalDb, links[0], file => openDbReadOnly(file, { busyTimeoutMs }));
    try { return moveRows(db, links[0].key, placement.sessionId); } finally { db.close(); }
  })() : undefined;
  const session = { sessionId: placement.sessionId, originMachine: placement.historyMachine, ...(rows && { rows }) };
  if (plan.startupRows || startupRows) verifyStartupArrival(plan, cuts, startupRows, links, options, busyTimeoutMs, committedHome);
  if (startupRows) return { ...session, stores: links, startupRows: { ...startupRows, cuts } };
  const stores = links.map((link, i) => {
    const db = openLinkedStore(options.globalDb, link, file => openDbReadOnly(file, { busyTimeoutMs }));
    try {
      return db.raw.transaction(() => {
        const cut = cuts[i];
        const through = readArrivalThrough(db, cut);
        if (through === undefined) throw new Error("The receiving cursor does not cover the frozen cut");
        if (i === 0) {
          const row = db.prepare("SELECT id,origin_machine FROM sessions WHERE id=?").get(placement.sessionId) as { id: string; origin_machine: string } | undefined;
          if (row?.id !== placement.sessionId || row.origin_machine !== placement.historyMachine)
            throw new Error("The receiving project does not have the session row with its planned history origin");
        }
        return { ...link, cursor: { ...cut, through } };
      }).deferred();
    } finally { db.close(); }
  });
  return { ...session, stores: [stores[0], stores[1]] };
}

export function isBusyArrivalRead(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"));
}

export function verifyInstalledArrivalStores(plan: ContextRelocatePlan, installed: ContextInstalledSession, home: SettledHome, options: RelocateAdapterOptions, compareOwnerRows = true): void {
  try {
    const { proof } = installed;
    const locators = (value: ArrivalStoreProof) => value.startupRows ? value.stores : value.stores.map(({ cursor: _cursor, ...link }) => link);
    let observed: ArrivalStoreProof;
    if (proof.startupRows) {
      const { cuts, ...startupRows } = proof.startupRows;
      observed = verifyArrivalStores(plan, cuts, options, 0, startupRows, home);
    } else {
      observed = verifyArrivalStores(plan, proof.stores.map(store => store.cursor), options, 0);
    }
    // Cursor progress can advance. The files, streams, and origins cannot change.
    if (!isDeepStrictEqual(locators(proof), locators(observed)) || compareOwnerRows && !isDeepStrictEqual(proof.rows, observed.rows))
      throw new Error("Receiving locators or owner rows changed");
  } catch (error) {
    if (isBusyArrivalRead(error)) throw error;
    throw new MoveRefusal("home-conflict", "The installed stores, row proof, or session origin no longer match the arrival.");
  }
}

export async function finalizeContextArrival(plan: ContextRelocatePlan, installed: ContextInstalledSession, home: SettledHome,
  options: RelocateAdapterOptions, time: ReadinessDeadline): Promise<void> {
  const { placement, session, arrival } = installed;
  const input = arrivalNoteTarget(plan.moveId, installed);
  const bytes = BigInt(session.size + arrival.bytes);
  const workTime = readinessDeadline(options.clock, transcriptWorkMs(options.limits));
  try { await withCommittedArrivalWrite(plan, home, options, bytes, async recheck => {
    let entered = false;
    try {
      await withPhysicalLocks(options, input.file, input.sessionId, async () => {
        entered = true;
        const saved = readLocalArrival(options.journal, home, placement);
        if (!saved || !isDeepStrictEqual(saved.installed, installed)) throw new MoveRefusal("install-failed", "The saved arrival changed.");
        if (saved.finalized) return;
        verifyInstalledArrivalStores(plan, installed, home, options);
        await finalizeArrivalNote(input, {
          preserveBody: true, journal: options.journal, limits: options.limits,
          withBothLocks: (_id, run) => run(), // Both physical locks are already held here.
          async ownership() {
            await recheck();
            if (workTime.signal.aborted || !workTime.remaining()) throw new MoveRefusal("start-pending", "The arrival note ran out of transcript time.");
            return { kind: "absent" };
          },
        });
        // A lost reply before this record is safe: the finalizer recognizes
        // the exact serialized note that is already on disk.
        await recheck();
        recordFinalizedArrival(options.journal, plan, installed);
      }, true, time);
    } catch (error) {
      // Do not turn a home or policy refusal into retryable note I/O.
      if (error instanceof SessionNoteError && (error.cause instanceof MoveRefusal || isBusyArrivalRead(error.cause))) throw error.cause;
      if (!entered && !(error instanceof MoveRefusal))
        throw new SessionNoteError("lock-unavailable", "Arrival locks are unavailable", { cause: error });
      throw error;
    }
  }); } finally { workTime.close(); }
}

export function formatMoveArrivalText(sourceCwd: string, cwd: string, alias: string, isHub: boolean): string {
  return `Moved to ${alias} in ${cwd}. Only the session and Spider context moved. Workspace files stayed on the previous machine.` +
    (sourceCwd === cwd ? "" : " The destination folder may be empty or contain different files.") +
    (isHub ? "" : " See the box agent instructions before setting up the workspace.") +
    " Open questions do not move with you. Run ask list and post again any question you still need answered.";
}

function createArrivalNote(plan: ContextRelocatePlan, home: SettledHome, leaf: string, options: RelocateAdapterOptions): ArrivalNote {
  const { cwd, sessionId } = plan.destinationPlacement;
  const alias = options.config.intercom.machineAlias ?? localMachineLabel();
  const text = formatMoveArrivalText(plan.sourcePlacement.cwd, cwd, alias, moveMachineRole(options) === "hub");
  const timestamp = new Date(plan.startedAt).toISOString(), epoch = home.epoch;
  return { epoch, timestamp, text, bytes: arrivalNoteBytes({ moveId: plan.moveId, sessionId, epoch, timestamp, text, leaf }) };
}

export async function installContextArrival(plan: ContextRelocatePlan, captured: ContextCapturedSession, cuts: readonly StoreCut[],
  home: SettledHome, options: RelocateAdapterOptions, startupRows?: StartupRowsProof): Promise<V0Result<ContextInstalledSession>> {
  if (!sameManagedHome(home, contextArrivalHome(plan))) return refusal("home-conflict", "The arrival home differs from the authorized plan.");
  if (startupRows && (startupRows.capture !== startupCaptureDigest(captured) || !isDeepStrictEqual(cuts, captured.sourceCuts)))
    return refusal("install-failed", "The startup proof differs from the frozen transcript and cuts.");
  const placement = plan.destinationPlacement;
  try {
    return await withLocalMovePlacement(plan, "destination", options, 64n * 1024n,
      () => withPhysicalLocks(options, placement.file, placement.sessionId, async () => {
      assertParkedRoute(plan, options.config.peers);
      const session = await checkInstalledTranscript(plan, captured, options);
      const prior = readArrivalInstall(options.journal, plan);
      if (prior && !isDeepStrictEqual(prior.session, session)) throw new Error("The preflight transcript changed on install retry");
      const arrival = prior?.arrival ?? createArrivalNote(plan, home, session.leaf, options);
      const bytes = 64n * 1024n + BigInt(session.size + arrival.bytes);
      await checkArrivalNote({ manifest: session, moveId: plan.moveId, sessionId: home.sessionId,
        cwd: placement.cwd, file: placement.file, ...arrival }, {
        preserveBody: true, journal: options.journal, limits: options.limits,
        withBothLocks: (_id, run) => run(), // Both physical locks are already held here.
        async ownership() { await checkMoveSpace(plan, options, bytes); return { kind: "absent" }; },
      });
      const installed = withStoreLinkFence(options.globalDb, () => {
        assertContextMoving(plan, options);
        assertParkedRoute(plan, options.config.peers);
        // This is the placement Pi will consume. Roll its publication back if either store cannot be proved.
        writeLocalRecord(options.globalDb, "relocate-managed", placement.sessionId, placement);
        const proof = verifyArrivalStores(plan, cuts, options, 1_000, startupRows);
        recordLocation(options.globalDb, { sessionId: placement.sessionId, stores: placement.stores, file: placement.file, cwd: placement.cwd, home });
        if (home.state === "stopped") {
          const stores = createStorePort(options.config, options.globalDb);
          try {
            const db = stores.openStore(placement.stores[0]).db;
            if (db.prepare(`INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,?,'frozen')
              ON CONFLICT(session_id) DO UPDATE SET epoch=excluded.epoch,state='frozen' WHERE roam_sessions.epoch<=excluded.epoch`)
              .run(home.sessionId, home.epoch).changes !== 1) throw new Error("Receiving membership has a newer epoch");
          } finally { stores.close(); }
        }
        return { placement, session, proof, arrival };
      });
      recordInstalledSession(options.journal, plan.moveId, installed);
      return { ok: true, value: installed };
    }, true));
  } catch (error) {
    try { options.journal.record(plan.moveId, "relocate-install-error", errorDiagnostic(error)); }
    catch { /* An unavailable journal cannot change the refusal. */ }
    return contextFailure(error, "install-failed", "The receiving stores or exact transcript could not be proved before home commit.");
  }
}
