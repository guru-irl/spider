import { join, dirname, relative, isAbsolute } from "node:path";
import { existsSync, realpathSync } from "node:fs";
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
import { mapWorkspace } from "@spider/db-core/roam/repo-map";
import { writeLocal } from "@spider/db-core/roam/local-state";
import type { ArtifactManifest, WorkspaceSnapshot } from "../contracts";
import { stageArtifact } from "../artifacts";
import { storedManifestLimits } from "../artifact-layout";
import { snapshotWorkspace } from "../workspace";
import { bundleWorkspace } from "../git-bundle";
import { prepareWorkspace, verifyWorkspace } from "../workspace-import";
import { createStorePort } from "../stores";
import { arrivalNoteBytes, checkArrivalNote, finalizeArrivalNote, inspectSession, stageSession, installSession, SessionNoteError } from "../session-file";
import { openOutgoingStaging, openStaging, privateDirectory, readPrivate, sourceChunk, validateManifest, writeImmutable, verifyStagedFile } from "../staging";
import { sameManagedHome } from "./home";
import { createLocalRuntime, digestIdentity, exactHome, probeLocalProcess, relocationStopTimeout, seedLocalPlacement, type LocalRuntime } from "./local";
import { arrivalNoteTarget, errorDiagnostic, json, parseCaptured, parseContextCapture, parseLegacyPlan, parseLegacyPlacement, parsePreparedCapture, parseStoreCuts,
  readArrivalInstall, readLocalArrival, recordFinalizedArrival, recordInstalledSession, sessionArtifactForMove, startupCaptureDigest, transcriptReadyAction } from "./journal";
import { writeLocalRecord } from "./local-records";
import { changedSnapshotProjectConfig, inspectProjectConfigBase, rememberCheckoutConfigChanges, type ConfigCheckedInstall } from "./project-config";
import { refusal } from "./remote";
import { assertContextMoving, assertPinnedMoveLinks, authorizeContextSource, boxSessionFile, checkMoveSpace, contextArrivalHome, contextMovingHome, contextStoreLinks,
  moveMachineRole, withCommittedArrivalWrite, withLocalMovePlacement } from "./context-placement";
import { MoveRefusal } from "./logical-path";
import { readinessDeadline, type ReadinessDeadline } from "./local-stop";
import { assertParkedGeneration, assertParkedRoute, capturePreparedDelta, parkedGeneration, rebuildPreparedArtifact, recordParkedDeparture } from "./prepared-transcript";
import type { PreparedCaptureV1 } from "./types";
import { verifyStartupArrival } from "./startup-rows";
import type { ArrivalNote, ArrivalStoreProof, CapturedSession, ContextCapturedSession, ContextInstalledSession, ContextRelocatePlan, LegacyRelocatePlan,
  MovingHome, RelocateAdapterOptions, SettledHome, SessionOwner, StartupRowsProof, V0RefusalCode, V0Result } from "./types";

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
    try {const file=store.assemble(manifest);verifyStagedFile(file,manifest);return file;}
    catch {
      // A local capture has immutable outgoing chunks but no incoming assembly.
      const outgoing=openOutgoingStaging(root,limits);
      try {
        const current=outgoing.inspect(manifest.id).current;
        if (!current || current.sha256!==manifest.sha256 || current.byteLength!==manifest.byteLength || JSON.stringify(current.chunks)!==JSON.stringify(manifest.chunks)) throw new Error("Verified artifact is unavailable");
        store.declare(manifest,`v0-local-${manifest.id}`);
        for(const chunk of manifest.chunks)store.receive(manifest,chunk.index,readPrivate(sourceChunk(root,manifest.id,chunk.index,chunk.sha256),chunk.rawLength));
        const file=store.assemble(manifest);verifyStagedFile(file,manifest);return file;
      } finally {outgoing.close();}
    }
  } finally {store.close();}
}
export async function captureLocalSession(plan: LegacyRelocatePlan, options: RelocateAdapterOptions, owner: ()=>Promise<SessionOwner> = ()=>createLocalRuntime(options).owner(plan.source.sessionId)): Promise<V0Result<CapturedSession>> {
  try {
    beginLocalMove(plan,options);
    const home=await options.homes.read(plan.source.sessionId);
    if (!home || home.state!=="moving" || home.moveId!==plan.moveId || home.epoch!==plan.source.epoch+1 || home.machineId!==options.config.machineId || home.destination!==plan.destinationPlacement.machineId) return refusal("home-conflict","The source is not in this move's moving home.");
    if ((await owner()).kind!=="free") return refusal("session-busy","The source ID lock must be free before final capture.");
    const prior=options.journal.read(plan.moveId).filter(row=>row.action==="relocate-capture").at(-1);
    if(prior)return {ok:true,value:parseCaptured(prior.result.captured)};
    const root=(await options.git.run(plan.sourcePlacement.cwd,["git","rev-parse","--show-toplevel"])).toString().trim();
    const git={...options.git,journal:options.journal,scratch:stagingRoot(options),worktreeCommand:null};
    const snapshot=await snapshotWorkspace({root,cwd:plan.sourcePlacement.cwd,repoKey:plan.sourcePlacement.repoKey,workspaceId:plan.sourcePlacement.workspaceId,moveId:plan.moveId,stage:"final",writers:[]},{...git,run:(cwd,argv,call)=>git.run(cwd,["git",...argv],call)});
    let workspace: CapturedSession["workspace"];
    if(plan.destinationPrerequisites.length) {
      workspace=await bundleWorkspace({...snapshot,prerequisites:plan.destinationPrerequisites},plan.destinationPrerequisites,git) as CapturedSession["workspace"];
    } else {
      const artifactId=`workspace-${digestIdentity(JSON.stringify([plan.moveId,snapshot.repoKey,snapshot.workspaceId,snapshot.stage]))}`;
      const directory=join(stagingRoot(options),"v0-bundles",digestIdentity(plan.moveId));privateDirectory(directory);
      const file=join(directory,"workspace.bundle");
      // Full history is required when the machines share no verified base.
      await git.run(root,["git","bundle","create",file,...snapshot.refs]);
      await git.run(root,["git","bundle","verify",file]);
      const manifest=await stageArtifact(file,"workspace",options.limits,{root:stagingRoot(options),artifactId});
      workspace={...snapshot,prerequisites:[],bundle:{kind:"ready",artifactId,byteLength:manifest.byteLength}};
      options.journal.record(plan.moveId,"workspace-bundle",{artifactId,byteLength:manifest.byteLength,stage:"final"});
    }
    const session=await inspectSession(plan.sourcePlacement.file,plan.source.sessionId,undefined,options.limits);
    const transcriptArtifact=await stageArtifact(session.file,"session",options.limits,{root:stagingRoot(options),artifactId:`session-${digestIdentity(plan.moveId)}`});
    const outgoing=openOutgoingStaging(stagingRoot(options),options.limits);
    let bundleArtifact:ArtifactManifest;
    try {const found=outgoing.inspect(workspace.bundle.artifactId).current;if(!found)throw new Error("Bundle staging missing");bundleArtifact=found;}finally{outgoing.close();}
    const captured:CapturedSession={session:{...session,artifactId:transcriptArtifact.id},workspace,transcriptArtifact,bundleArtifact};
    parseCaptured(captured);options.journal.record(plan.moveId,"relocate-capture",json({captured}));
    return {ok:true,value:captured};
  } catch {return refusal("transfer-failed","The stopped source could not be captured into verified artifacts.");}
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
/** The old importer needs a first local preparation; no source pre-stage occurs. */
async function initialImportSnapshot(snapshot:CapturedSession["workspace"],bundleFile:string,options:RelocateAdapterOptions):Promise<{snapshot:WorkspaceSnapshot;file:string}> {
  const bytes=readPrivate(bundleFile,options.limits.workspaceBytes),boundary=bytes.indexOf("\n\n");
  if(boundary<0)throw new Error("Invalid bundle header");
  const oldRefs=snapshot.refs,newRefs=oldRefs.map(ref=>ref.replace(`/${snapshot.moveId}/final/`,`/${snapshot.moveId}/pre/`));
  let header=bytes.subarray(0,boundary).toString("utf8");
  for(let i=0;i<oldRefs.length;i++) {
    if(!header.includes(` ${oldRefs[i]}\n`) && !header.endsWith(` ${oldRefs[i]}`))throw new Error("Bundle ref missing");
    header=header.replace(` ${oldRefs[i]}`,` ${newRefs[i]}`);
  }
  const directory=join(stagingRoot(options),"v0-install",digestIdentity(snapshot.moveId));privateDirectory(directory);
  const file=join(directory,"initial.bundle");writeImmutable(file,Buffer.concat([Buffer.from(header),bytes.subarray(boundary)]));
  const manifest=await stageArtifact(file,"workspace",options.limits,{root:stagingRoot(options),artifactId:`${snapshot.bundle.artifactId}-initial`});
  return {snapshot:{...snapshot,stage:"pre",refs:newRefs,bundle:{kind:"ready",artifactId:manifest.id,byteLength:manifest.byteLength}},file};
}
export async function installLocalSession(plan:LegacyRelocatePlan,captured:CapturedSession,home:SettledHome,options:RelocateAdapterOptions,withBothLocks?:<T>(id:string,run:()=>Promise<T>)=>Promise<T>,owner?:()=>Promise<SessionOwner>,hubCanHold=true):Promise<V0Result<ConfigCheckedInstall>> {
  let lastCompleted = "none";
  try {
    beginLocalMove(plan,options);
    lastCompleted = "journal-begun";
    parseCaptured(captured);
    const placement=parseLegacyPlacement(plan.destinationPlacement),current=await options.homes.read(home.sessionId);
    const moving: MovingHome = { ...plan.source, state: "moving", epoch: plan.source.epoch + 1,
      destination: placement.machineId, moveId: plan.moveId, updatedAt: plan.startedAt };
    const authorized = home.state === "stopped"
      ? home.updatedAt === plan.startedAt && (sameManagedHome(current, home) || sameManagedHome(current, moving))
      : exactHome(current,home) || current?.state==="moving" && current.moveId===plan.moveId && current.machineId===plan.source.machineId && current.destination===home.machineId && current.epoch===plan.source.epoch+1;
    if(home.state!==plan.source.state || home.sessionId!==plan.source.sessionId || home.machineId!==options.config.machineId || home.machineId!==placement.machineId || home.epoch!==plan.source.epoch+2 || home.moveId!==plan.moveId || !authorized)return refusal("home-conflict","The home does not authorize this destination install.");
    lastCompleted = "home-verified";
    const cwdParts=captured.workspace.relativeCwd.split(/[\\/]/).filter(Boolean);
    let checkout=placement.cwd;for(const _part of cwdParts)checkout=dirname(checkout);
    if(join(checkout,captured.workspace.relativeCwd)!==placement.cwd)return refusal("install-failed","The destination cwd does not match the mapped checkout.");
    lastCompleted = "checkout-located";
    const observed=await (owner ? owner() : createLocalRuntime(options).owner(home.sessionId,existsSync(checkout) ? plan.destinationPlacement : undefined));
    if(observed.kind!=="free")return refusal("install-failed","The destination ID lock is occupied or uncertain.");
    lastCompleted = "owner-verified";
    const transcript=await resolveVerifiedArtifact(captured.transcriptArtifact,options.config.hubMachineId,options);
    lastCompleted = "transcript-verified";
    const bundle=await resolveVerifiedArtifact(captured.bundleArtifact,options.config.hubMachineId,options);
    lastCompleted = "bundle-verified";
    const repo=options.globalDb.prepare("SELECT path,worktree_command_json FROM roam_repo_maps WHERE repo_key=?").get(placement.repoKey) as {path:string;worktree_command_json:string|null}|undefined;
    if(!repo || repo.path!==placement.repository)return refusal("repo-unmapped","The destination repository mapping changed.","Run spider roam repo map on the destination, then retry.");
    if(repo.worktree_command_json!==null)return refusal("unsupported-workspace","Configured worktree commands are not supported by v0.");
    lastCompleted = "repository-verified";
    privateDirectory(dirname(checkout));
    const initial=await initialImportSnapshot(captured.workspace,bundle,options);
    lastCompleted = "initial-bundle-staged";
    const imports={...options.workspaceImport,journal:options.journal,worktreeCommand:null,
      run:async(cwd:string,argv:readonly string[],call?:{env?:Readonly<NodeJS.ProcessEnv>;stdin?:Buffer})=>argv.length===4 && argv[0]==="git" && argv[1]==="fetch" && argv[2]==="--quiet" && argv[3]==="origin" ? Buffer.alloc(0) : options.workspaceImport.run(cwd,argv,call),
      resolveCommonRepository:async()=>repo.path,
      verifiedArtifactPath:async(id:string)=>id===captured.workspace.bundle.artifactId?bundle:initial.snapshot.bundle.kind==="ready" && id===initial.snapshot.bundle.artifactId?initial.file:options.workspaceImport.verifiedArtifactPath(id),
    };
    const actions = options.journal.read(plan.moveId).filter(row => row.result.root === checkout);
    const recordedBase = actions.find(row => row.action === "relocate-project-config-base-commit");
    let baseCommit = recordedBase?.result.commit;
    if (!recordedBase) {
      // A retry must not treat a commit brought in by this move as already trusted.
      const begun = actions.some(row => row.action === "workspace-prepare-start" || row.action === "workspace-prepared");
      const candidate = captured.workspace.prerequisites[0] ?? (begun ? null : captured.workspace.head);
      baseCommit = candidate === null ? null : await inspectProjectConfigBase(repo.path, candidate, imports.run);
      options.journal.record(plan.moveId, "relocate-project-config-base-commit", { root: checkout, commit: baseCommit });
    }
    if (baseCommit !== null && typeof baseCommit !== "string") throw new Error("Invalid journaled project config base");
    const prior=actions.some(row=>row.action==="workspace-prepared" && row.result.stage==="final");
    if(!prior){
      const prepared=await prepareWorkspace(initial.snapshot,checkout,imports);
      lastCompleted = "initial-workspace-prepared";
      await verifyWorkspace(prepared,imports);
      lastCompleted = "initial-workspace-verified";
    }
    const prepared=await prepareWorkspace(captured.workspace,checkout,imports);
    lastCompleted = "workspace-prepared";
    await verifyWorkspace(prepared,imports);
    lastCompleted = "workspace-verified";
    const before = prepared.previous ?? (baseCommit === null ? null : { head: baseCommit, indexTree: baseCommit, workingTree: baseCommit });
    const changes = await changedSnapshotProjectConfig(repo.path, before, captured.workspace, imports.run);
    const workspaceConfigChanges = rememberCheckoutConfigChanges(options.globalDb, placement, plan.moveId, changes);
    if (workspaceConfigChanges.length && !hubCanHold) {
      return refusal("destination-not-provisioned", "The hub cannot hold a move for project config changes.", "Update roaming on the hub, then retry relocation.");
    }
    const installedHome = workspaceConfigChanges.length ? { ...home, state: "stopped" as const } : home;
    const branchDetached = captured.workspace.branch !== null &&
      (await options.workspaceImport.run(checkout, ["git", "rev-parse", "--abbrev-ref", "HEAD"])).toString().trim() === "HEAD";
    lastCompleted = "branch-checked";
    const incoming=createStorePort(options.config,options.globalDb,{unmappedWorktree:`worktree:${placement.repoKey}:${placement.workspaceId}`});
    try {incoming.openStore(`worktree:${placement.repoKey}:${placement.workspaceId}`);}finally{incoming.close();}
    lastCompleted = "incoming-store-opened";
    await mapWorkspace(options.globalDb,{repoKey:placement.repoKey,workspaceId:placement.workspaceId,path:checkout});
    lastCompleted = "workspace-mapped";
    const staged=await stageSession({source:{...captured.session,file:transcript},destinationCwd:placement.cwd,destinationParent:null,preserveBody:true,segment:{version:1,moveId:plan.moveId,epoch:home.epoch,previousMachine:plan.source.machineId,nextMachine:home.machineId,historyMachine:placement.historyMachine,parentRef:null},limits:options.limits},stagingRoot(options));
    lastCompleted = "session-staged";
    await installSession(staged,placement.file,{preserveBody:true,journal:options.journal,limits:options.limits,
      withBothLocks:withBothLocks??((id,run)=>withPhysicalLocks(options,placement.file,id,run)),
      ownership:async()=>({kind:"absent"}),
    });
    lastCompleted = "session-installed";
    const local=createLocalRuntime(options);
    // The retired installer may keep a stopped receipt, but a moving home
    // must not grant an active destination writer even on this legacy path.
    if (installedHome.state === "stopped" || sameManagedHome(current, installedHome)) {
      const membership = installedHome.state === "stopped" ? await local.freezeStoppedPlacement(installedHome,placement,moving) : await local.activate(installedHome,placement);
      if(!membership.ok)return membership;
      lastCompleted = installedHome.state === "stopped" ? "membership-frozen" : "membership-activated";
    }
    writeLocal(options.globalDb,"relocate-incoming",`worktree:${placement.repoKey}:${placement.workspaceId}`,undefined);
    lastCompleted = "incoming-cleared";
    const installed: ConfigCheckedInstall={placement,session:{...staged,file:placement.file},workspaceConfigChanges, ...(branchDetached ? { branchDetached: true } : {})};
    recordInstalledSession(options.journal,plan.moveId,installed);
    return {ok:true,value:installed};
  } catch(error) {
    const message=error instanceof Error?error.message:"";
    if (/workspace-(?:baseline|diverged|preparation-diverged|busy)/.test(message)) {
      return refusal("destination-dirty","The destination checkout is not an unchanged exported backup.");
    }
    try { options.journal.record(plan.moveId,"relocate-install-error",{ ...errorDiagnostic(error), lastCompleted }); }
    catch { /* An unavailable or closed journal must not replace the install refusal. */ }
    return refusal("install-failed","The verified destination files could not be installed.");
  }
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
  try {
    if (expired()) return relocationStopTimeout();
    return await withLocalMovePlacement(plan, "source", options, 0n, async () => {
      authorizeContextSource(plan, options);
      assertPinnedMoveLinks(plan, "source", options);
      const placement = plan.sourcePlacement;
      if ((await inspectSession(placement.file, placement.sessionId, undefined, options.limits)).cwd !== placement.cwd || realpathSync(placement.file) !== placement.file)
        return refusal("stop-check-failed", "The source transcript no longer matches the planned folder.");
      const stopped = await local.stop(plan.source.sessionId, contextMovingHome(plan), false, placement, {
        time,
        async verifySource() {
          await checkMoveSpace(plan, options, 0n);
          assertPinnedMoveLinks(plan, "source", options);
        },
        seedStopped: plan.source.state === "running" ? async () => {
          const check = async () => {
            await checkMoveSpace(plan, options, BigInt(options.limits.hardBatchBytes));
            if (expired()) throw new MoveRefusal("stop-timeout", "The source ran out of readiness time before freezing.");
          };
          await seedLocalPlacement(placement, plan.source.epoch, options, check);
        } : undefined,
      });
      if (!stopped.ok) return stopped;
      if (expired()) return relocationStopTimeout();
      assertContextMoving(plan, options);
      writeLocalRecord(options.globalDb, "relocate-managed", placement.sessionId, placement);
      recordLocation(options.globalDb, { sessionId: placement.sessionId, stores: placement.stores, file: placement.file,
        cwd: placement.cwd, home: plan.source });
      return stopped;
    });
  } catch (error) {
    if (expired()) return relocationStopTimeout();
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
      if ((await local.owner(placement.sessionId, placement)).kind !== "free")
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
        const prior = options.journal.read(plan.moveId).find(row => row.action === "relocate-capture");
        if (prior) return { ok: true, value: parseContextCapture(prior.result.captured, plan) };
        // Old departures need no new record. New native departures save only a proof, never a copy.
        const native = placement.nativeOrigin !== null;
        let observed: string | undefined;
        if (native) try { observed = parkedGeneration(placement.file); } catch { /* not a reusable generation */ }
        const session = await inspectSession(placement.file, placement.sessionId, undefined, options.limits);
        await checkMoveSpace(plan, options, BigInt(session.size));
        const transcriptArtifact = await stageArtifact(session.file, "session", options.limits,
          { root: stagingRoot(options), artifactId: sessionArtifactForMove(plan.moveId) });
        const captured = parseContextCapture({ session: { ...session, artifactId: transcriptArtifact.id }, transcriptArtifact, sourceCuts }, plan);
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
      const transcript = await resolveVerifiedArtifact(captured.transcriptArtifact, options.config.hubMachineId, options);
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
  const session = { sessionId: placement.sessionId, originMachine: placement.historyMachine };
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

export function verifyInstalledArrivalStores(plan: ContextRelocatePlan, installed: ContextInstalledSession, home: SettledHome, options: RelocateAdapterOptions): void {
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
    if (!isDeepStrictEqual(locators(proof), locators(observed))) throw new Error("Receiving locators changed");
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
  await withCommittedArrivalWrite(plan, home, options, bytes, async recheck => {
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
            if (time.signal.aborted || !time.remaining()) throw new MoveRefusal("start-pending", "The arrival note ran out of readiness time.");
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
  });
}

function createArrivalNote(plan: ContextRelocatePlan, home: SettledHome, leaf: string, options: RelocateAdapterOptions): ArrivalNote {
  const { cwd, sessionId } = plan.destinationPlacement;
  const alias = options.config.intercom.machineAlias ?? localMachineLabel();
  const text = `Moved to ${alias} in ${cwd}. Only the session and Spider context moved. Workspace files stayed on the previous machine.` +
    (moveMachineRole(options) === "hub" ? "" : " See the box agent instructions before setting up the workspace.");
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
