import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { openDbReadOnly, readRoamMachineRole, resolveProjectReadOnlyIn, type ProjectInfo } from "@spider/db-core";
import { ensurePrivateStoreLink } from "@spider/db-core/roam/repo-map";
import { associateFolder, containsPath, openLinkedStore, readFolderAssociation, readStoreLink, verifyAssociatedFolder, verifyStoreLink,
  type StoreLink } from "@spider/db-core/roam/store-links";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { isUnprovedSeed, readRelease, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { assertMoveRowRoot, assertSeeded } from "./ledger-gate";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import { loadHerdrConfig } from "../host-config";
import type { MoveSyncFence } from "../move-store-cuts";
import { claimMoveFolder, verifyNativeReturn, withProvedMoveFolder, type MoveTargetRequest } from "./folder-registry";
import { readManagedHome, sameManagedHome } from "./home";
import { incomingMoveAction, json, parseContextPlan, parseFolderIdentity, parseMoveTarget, parseNativeOrigin, parsePlacementV1, readLocalArrival, object } from "./journal";
import { inspectLiveSession } from "./live-session";
import { MoveRefusal, nativeLogicalPath, type FolderIdentity, type LogicalPath } from "./logical-path";
import { assertMovableToolLimits } from "./launch-environment";
import { assertMoveSpace, readMovePolicy, readMoveSpaceFloor, policyMissing, withPolicyWrite } from "./move-policy";
import { convertedLegacyArrival, isConvertedLegacyPlacement, recoverBoxLegacyLogicalPath } from "./context-cutover";
import { nativeOriginRecord, readManagedPlacementValue, writeLocalRecord } from "./local-records";
import { inspectBoxOrigin, sameBoxPlacement, savedBoxOrigin, saveBoxOrigin } from "./box-origin";
import { assertBoxDepartureSpace } from "./box-departure";
import { oversizedTranscript } from "./ordinary-source";
import { arrivalState } from "./types";
import type { ContextRelocatePlan, MovingHome, PlacementV1, RelocateAdapterOptions, RelocateId, SessionId, SettledHome } from "./types";

const decisions = "relocate-context-decision";
const outgoingAction = "relocate-context-source";
const conflict = (message: string) => new MoveRefusal("home-conflict", message);

type ReadOnlyPlacementOptions = Pick<RelocateAdapterOptions, "root" | "config" | "globalDb">;

export function moveMachineRole(options: ReadOnlyPlacementOptions): ReturnType<typeof readRoamMachineRole> {
  return readRoamMachineRole(options.globalDb, options.root);
}
// The original native return proof stays on the hub.
export function wireContextPlan(plan: ContextRelocatePlan): ContextRelocatePlan {
  return { ...plan, sourcePlacement: { ...plan.sourcePlacement, nativeOrigin: null },
    destinationPlacement: { ...plan.destinationPlacement, nativeOrigin: null } };
}
export function contextMovingHome(plan: ContextRelocatePlan): MovingHome {
  return { ...plan.source, state: "moving", epoch: plan.source.epoch + 1, destination: plan.destinationPlacement.machineId,
    moveId: plan.moveId, updatedAt: plan.startedAt };
}
export function contextArrivalHome(plan: ContextRelocatePlan): SettledHome {
  return { ...plan.source, state: arrivalState(plan), machineId: plan.destinationPlacement.machineId, epoch: plan.source.epoch + 2,
    moveId: plan.moveId, destination: null, updatedAt: plan.startedAt };
}
export function assertContextMoving(plan: ContextRelocatePlan, options: RelocateAdapterOptions): void {
  if (!options.config.enabled || !sameManagedHome(readManagedHome(options.globalDb, plan.source.sessionId), contextMovingHome(plan)))
    throw conflict("The exact moving home does not authorize this step.");
}
export function localContextPlacement(id: SessionId, options: ReadOnlyPlacementOptions): PlacementV1 | undefined {
  const row = readManagedPlacementValue(options.globalDb, id);
  if (row === undefined) return undefined;
  if (object(row).version !== 1) throw new MoveRefusal("legacy-record-unconverted", "The saved placement must be converted before it can move.");
  const placement = parsePlacementV1(row);
  if (placement.sessionId !== id || placement.machineId !== options.config.machineId) throw conflict("The saved placement has a different identity.");
  return placement;
}

/** Resolve with the same catalog and selection as Pi, then prove both actual linked files. */
export function contextStoreLinks(placement: PlacementV1, options: ReadOnlyPlacementOptions, busyTimeoutMs = 1_000): { project: ProjectInfo; links: readonly [StoreLink, StoreLink] } {
  const { globalDb } = options;
  const storage = moveMachineRole(options) === "hub" ? "native" : "private";
  const project = resolveProjectReadOnlyIn(globalDb, placement.cwd, placement.sessionId, { busyTimeoutMs });
  const links = placement.stores.map(key => verifyStoreLink(globalDb, key, { busyTimeoutMs }));
  if (placement.machineId !== options.config.machineId || project.storage !== storage || links.some(link => link.storage !== storage) ||
      project.storeKeys?.worktree !== links[0].key || project.storeKeys.repo !== links[1].key ||
      project.dbPath !== links[0].file || project.repoDbPath !== links[1].file)
    throw new MoveRefusal("store-link-conflict", "Pi would not open the planned project and repo stores.");
  return { project, links: [links[0], links[1]] };
}

export async function inspectContextSource(placement: PlacementV1, home: SettledHome, options: RelocateAdapterOptions): Promise<ProjectInfo> {
  if (!placement.logicalPath) throw new MoveRefusal("legacy-record-unconverted", "This session has no proved native logical path for a move.");
  if (home.sessionId !== placement.sessionId || home.machineId !== placement.machineId) throw conflict("The source placement does not match the home.");
  if (readLocalArrival(options.journal, home, placement, convertedLegacyArrival(options.globalDb, home, placement))?.finalized === false)
    throw new MoveRefusal("start-pending", "Finish the committed arrival on this machine before moving it again.");
  const file = lstatSync(placement.file);
  if (file.isFile() && file.size > options.limits.sessionBytes)
    throw new MoveRefusal("source-binding-unproved", oversizedTranscript(file.size, options.limits.sessionBytes).refusal.message);
  const transcript = inspectLiveSession(placement.file, home.sessionId, options.limits).session;
  if (realpathSync(placement.cwd) !== placement.cwd || realpathSync(placement.file) !== placement.file || transcript.cwd !== placement.cwd)
    throw conflict("The source transcript or working folder changed.");
  const { project, links } = contextStoreLinks(placement, options);
  const db = openLinkedStore(options.globalDb, links[0], openDbReadOnly);
  try {
    const origin = db.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(home.sessionId);
    const member = db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(home.sessionId) as { epoch: number; state: string } | undefined;
    if (origin !== placement.historyMachine || member?.epoch !== home.epoch || member.state !== (home.state === "stopped" ? "frozen" : "active"))
      throw conflict("The source session origin or capture membership does not match its home.");
  } finally { db.close(); }
  return project;
}

/** Recheck the enrollment and every existing directory used by a box transcript. */
export function boxSessionFile(id: SessionId, options: Pick<RelocateAdapterOptions, "root" | "config">): string {
  let current = "";
  try {
    const home = homedir(), agentDir = loadHerdrConfig(options.root).agentDirectory;
    const selected = process.env.PI_CODING_AGENT_DIR;
    if (!isAbsolute(home) || resolve(home) !== home || realpathSync(home) !== home ||
        !isAbsolute(agentDir) || resolve(agentDir) !== agentDir || agentDir === home || agentDir === options.root ||
        !containsPath(home, agentDir) || selected !== undefined && selected !== agentDir || realpathSync(agentDir) !== agentDir)
      throw new Error("Unsafe enrolled agent path");
    // Like enrollment, trust neither symlinks nor writable or foreign-owned parents. The agent folder's
    // own mode keeps the group out of the folders that Pi creates inside it with the user's umask.
    const check = (path: string, place: "parent" | "agent" | "inside" = "parent") => {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || typeof process.getuid === "function" && stat.uid !== process.getuid() ||
          (place === "agent" ? (stat.mode & 0o7777) !== 0o700 : (stat.mode & (place === "inside" ? 0o002 : 0o022)) !== 0))
        throw new Error("Unsafe agent directory chain");
    };
    current = home;
    check(current);
    for (const component of relative(home, agentDir).split(sep)) {
      current = join(current, component);
      check(current, current === agentDir ? "agent" : "parent");
    }
    // Pi may not have made these yet. Check existing suffixes before any move write.
    for (const component of ["sessions", "roaming"]) {
      current = join(current, component);
      if (!lstatSync(current, { throwIfNoEntry: false })) break;
      check(current, "inside");
    }
    return join(agentDir, "sessions", "roaming", `${id}.jsonl`);
  } catch {
    throw new MoveRefusal("destination-not-provisioned", `${current ? `The folder ${current} is not safe to use for a move. ` : ""}` +
      "Use the enrolled Pi agent directory, owned by this account and set to mode 0700. Its parents must be owned by this account " +
      "and not writable by group or others, and its session directories not writable by everyone.");
  }
}

function approvedPolicy(options: RelocateAdapterOptions, home: string, expected?: string) {
  const loaded = readMovePolicy(options.root, home);
  if (expected !== undefined && loaded.sha256 !== expected) throw policyMissing();
  return loaded;
}

type BoxDecision = { hubMachineId: MachineId; request: MoveTargetRequest; placement: PlacementV1; folder: FolderIdentity;
  policySha256?: string; sourceFile?: FolderIdentity };
function readDecision(moveId: RelocateId, options: RelocateAdapterOptions): BoxDecision {
  const row = object(readLocal(options.globalDb, decisions, moveId));
  const request = parseMoveTarget(row.request), placement = parsePlacementV1(row.placement), folder = parseFolderIdentity(row.folder);
  if (row.hubMachineId !== options.config.hubMachineId || request.moveId !== moveId || request.sessionId !== placement.sessionId ||
      placement.machineId !== options.config.machineId || placement.nativeOrigin !== null || placement.cwd !== folder.path ||
      !isDeepStrictEqual(request.stores, placement.stores) || !isDeepStrictEqual(request.logicalPath, placement.logicalPath) ||
      request.historyMachine !== undefined && request.historyMachine !== placement.historyMachine)
    throw conflict("The saved box decision does not match the move.");
  return { hubMachineId: options.config.hubMachineId, request, placement, folder,
    policySha256: typeof row.policySha256 === "string" ? row.policySha256 : undefined,
    sourceFile: row.sourceFile === undefined ? undefined : parseFolderIdentity(row.sourceFile) };
}
function saveDecision(options: RelocateAdapterOptions, decision: BoxDecision): void {
  const key = decision.request.moveId;
  options.globalDb.raw.transaction(() => {
    const existing = readLocal(options.globalDb, decisions, key);
    if (existing !== undefined && !isDeepStrictEqual(existing, decision)) throw conflict("This move already has a different local folder decision.");
    writeLocal(options.globalDb, decisions, key, decision);
  }).immediate();
}

export async function selectBoxDestination(hubMachineId: MachineId, request: MoveTargetRequest, options: RelocateAdapterOptions): Promise<PlacementV1> {
  assertBoxHub(hubMachineId, options);
  if (request.sourceMachine !== hubMachineId) throw conflict("A native move to this box must begin on the enrolled hub.");
  if (request.requireLinks) {
    for (const key of request.stores) verifyStoreLink(options.globalDb, key);
    const link = verifyStoreLink(options.globalDb, request.stores[0]);
    const db = openLinkedStore(options.globalDb, link, openDbReadOnly);
    try { assertMoveRowRoot(db, link.key, request.sessionId); }
    catch { throw conflict("The receiver cannot prove this session's upgrade root."); }
    finally { db.close(); }
  }
  const observed = await options.homes.read(request.sessionId);
  if (observed && (observed.epoch > request.expectedEpoch || observed.epoch === request.expectedEpoch &&
      (observed.machineId !== request.sourceMachine || observed.state === "moving"))) throw conflict("The box has a newer or different home.");
  const file = boxSessionFile(request.sessionId, options);
  if (readLocal(options.globalDb, decisions, request.moveId) !== undefined) {
    const saved = readDecision(request.moveId, options);
    if (!isDeepStrictEqual(saved.request, request)) throw conflict("This move already has a different local folder decision.");
    await withBoxDecision(saved, options, 0n, async () => {});
    return saved.placement;
  }
  const home = homedir(), { policy, sha256 } = approvedPolicy(options, home);
  const folder = await claimMoveFolder({ root: options.root, box: options.config.machineId, home, request, policy,
    checkApproval() { approvedPolicy(options, home, sha256); },
  });
  const placement: PlacementV1 = { version: 1, sessionId: request.sessionId, machineId: options.config.machineId,
    historyMachine: request.historyMachine ?? request.sourceMachine, logicalPath: request.logicalPath, cwd: folder.path, file, stores: request.stores, nativeOrigin: null };
  saveDecision(options, { hubMachineId, request, placement, folder, policySha256: sha256 });
  return placement;
}

function boxSourceFolder(placement: PlacementV1, options: RelocateAdapterOptions): FolderIdentity {
  const association = readFolderAssociation(options.globalDb, placement.cwd);
  if (!association || association.worktreeKey !== placement.stores[0] || association.repoKey !== placement.stores[1])
    throw conflict("The box's source folder association changed.");
  try {
    verifyAssociatedFolder(association);
    if (association.path !== placement.cwd) {
      const born = savedBoxOrigin(options, placement.sessionId), stat = lstatSync(placement.cwd, { bigint: true });
      if (!born || !sameBoxPlacement(born.placement, placement) || !containsPath(association.path, placement.cwd) ||
          !stat.isDirectory() || stat.uid !== BigInt(process.getuid!()) || realpathSync(placement.cwd) !== placement.cwd ||
          born.folder.dev !== String(stat.dev) || born.folder.ino !== String(stat.ino)) throw new Error("Different working folder");
      return born.folder;
    }
  } catch { throw conflict("The box's source folder no longer matches its saved identity."); }
  const { path, dev, ino } = association;
  return { path, dev, ino };
}
function boxSourceFile(placement: PlacementV1, options: RelocateAdapterOptions): FolderIdentity {
  try {
    const expected = boxSessionFile(placement.sessionId, options), path = placement.file;
    // The old release used a different leaf name. Preserve the exact converted
    // file within the enrolled agent's sessions directory.
    const born = savedBoxOrigin(options, placement.sessionId);
    if (expected !== path && (!(isConvertedLegacyPlacement(options.globalDb, placement) ||
        born && sameBoxPlacement(born.placement, placement)) ||
        !containsPath(dirname(dirname(expected)), path) || realpathSync(path) !== path)) throw new Error("Different agent directory");
    const st = lstatSync(path, { bigint: true });
    if (!st.isFile() || st.uid !== BigInt(process.getuid!()) || st.ino === 0n ||
        born && sameBoxPlacement(born.placement, placement) &&
          (born.file.dev !== String(st.dev) || born.file.ino !== String(st.ino))) throw new Error("Different transcript");
    return { path, dev: String(st.dev), ino: String(st.ino) };
  } catch (error) {
    if (error instanceof MoveRefusal && error.code === "destination-not-provisioned") throw error;
    throw conflict("The box's Pi agent directory or exact source transcript changed.");
  }
}
function proveBoxDeparture(decision: BoxDecision, options: RelocateAdapterOptions, bytes = 0n): void {
  assertBoxDepartureSpace(options.root, bytes);
  const folder = boxSourceFolder(decision.placement, options), file = boxSourceFile(decision.placement, options);
  // Older in-flight returns saved the exact path but did not pin the inode.
  if (!isDeepStrictEqual(decision.folder, folder) || decision.sourceFile && !isDeepStrictEqual(decision.sourceFile, file))
    throw conflict("The box's source folder or transcript no longer matches the move decision.");
}

export async function selectBoxSource(hubMachineId: MachineId, moveId: RelocateId, source: SettledHome, options: RelocateAdapterOptions,
  logicalPath?: LogicalPath): Promise<PlacementV1> {
  assertBoxHub(hubMachineId, options);
  assertBoxDepartureSpace(options.root);
  const observed = await options.homes.read(source.sessionId);
  if (!sameManagedHome(observed, source)) {
    if (observed || source.machineId !== options.config.machineId || source.state !== "running" ||
        source.epoch !== 1 || source.moveId !== null || source.updatedAt !== 0)
      throw conflict("The box has not observed the exact source home.");
    const candidate = await inspectBoxOrigin(source.sessionId, options);
    if (!candidate || candidate.stopped) throw conflict("The box cannot prove the initial running session.");
    // Refuse before the placement is saved: it marks the session as managed.
    await assertMovableToolLimits(options.root, source.sessionId, candidate.placement.file);
    const selected = { ...candidate.placement, logicalPath: logicalPath ?? candidate.placement.logicalPath };
    options.globalDb.raw.transaction(() => {
      const current = localContextPlacement(source.sessionId, options);
      if (current && !isDeepStrictEqual(current, selected)) throw conflict("The box already has a different placement.");
      saveBoxOrigin(options, candidate);
      writeLocalRecord(options.globalDb, "relocate-managed", source.sessionId, selected);
    }).immediate();
  }
  let placement = localContextPlacement(source.sessionId, options);
  if (placement?.logicalPath === null && logicalPath && convertedLegacyArrival(options.globalDb, source, placement))
    placement = recoverBoxLegacyLogicalPath(options.globalDb, source, placement, logicalPath);
  if (!placement?.logicalPath)
    throw new MoveRefusal("legacy-record-unconverted", "The box needs a proved native logical path before returning this session.");
  if (logicalPath && !isDeepStrictEqual(placement.logicalPath, logicalPath)) throw conflict("The return path differs from the saved source placement.");
  const folder = boxSourceFolder(placement, options), sourceFile = boxSourceFile(placement, options);
  const request: MoveTargetRequest = { moveId, sessionId: source.sessionId, sourceMachine: source.machineId, expectedEpoch: source.epoch,
    logicalPath: placement.logicalPath, stores: placement.stores,
    ...(placement.historyMachine !== source.machineId && { historyMachine: placement.historyMachine }) };
  const decision = { hubMachineId, request, placement, folder, sourceFile };
  await inspectContextSource(placement, source, options);
  await assertMovableToolLimits(options.root, source.sessionId, placement.file);
  const link = verifyStoreLink(options.globalDb, placement.stores[0]);
  const db = openLinkedStore(options.globalDb, link, openDbReadOnly);
  try { const proof = readUpgrade(db); if (proof.kind !== "fresh" && proof.kind !== "noLegacy" && !readRelease(db, link.key, source.sessionId)) {
    const unproved = isUnprovedSeed(db, link.key, source.sessionId);
    try { assertMoveRowRoot(db, link.key, source.sessionId); }
    catch { throw conflict("The source cannot prove this session's upgrade root."); }
    assertSeeded(db, source.sessionId, !unproved);
  } }
  finally { db.close(); }
  proveBoxDeparture(decision, options);
  saveDecision(options, decision);
  return placement;
}

export function nativeReturnPlacement(source: PlacementV1, options: RelocateAdapterOptions): PlacementV1 {
  const saved = readLocal<unknown>(options.globalDb, nativeOriginRecord, source.sessionId);
  if (!saved) throw new MoveRefusal("return-folder-missing", "The hub has no verified original folder for this session. No workspace files were changed.");
  const nativeOrigin = parseNativeOrigin(saved);
  const { path } = verifyNativeReturn(nativeOrigin);
  if (nativeOrigin.machineId !== options.config.machineId || moveMachineRole(options) !== "hub" ||
      !isDeepStrictEqual(nativeLogicalPath(path, homedir()), source.logicalPath)) throw conflict("The native return proof does not match the source plan.");
  const placement = { ...source, machineId: nativeOrigin.machineId, cwd: path, file: nativeOrigin.file, nativeOrigin };
  const parked = localContextPlacement(source.sessionId, options);
  if (!isDeepStrictEqual(parked, placement)) throw conflict("The returning source differs from the native session's saved context.");
  contextStoreLinks(placement, options);
  return placement;
}

export function assertBoxHub(machine: MachineId, options: RelocateAdapterOptions): void {
  if (moveMachineRole(options) !== "box" || options.config.role !== "box" || machine !== options.config.hubMachineId ||
      machine === options.config.machineId || !options.config.enabled) throw conflict("Only the enrolled hub may authorize this box move.");
}
async function withBoxDecision<T>(decision: BoxDecision, options: RelocateAdapterOptions, bytes: bigint, run: () => Promise<T>, timeoutMs?: number): Promise<T> {
  const { request, folder, policySha256 } = decision, home = homedir();
  if (!policySha256) throw policyMissing();
  const { policy } = approvedPolicy(options, home, policySha256);
  const checkApproval = () => {
    approvedPolicy(options, home, policySha256);
    if (boxSessionFile(request.sessionId, options) !== decision.placement.file) throw conflict("The destination Pi agent directory changed.");
  };
  return withProvedMoveFolder({ root: options.root, box: options.config.machineId, home, request, policy }, folder, bytes, checkApproval, run, timeoutMs);
}

export function withLocalMovePlacement<T>(plan: ContextRelocatePlan, side: "source" | "destination", options: RelocateAdapterOptions,
  bytes: bigint, run: () => Promise<T>, timeoutMs?: number): Promise<T> {
  return withAuthorizedMovePlacement(plan, side, options, bytes, () => assertContextMoving(plan, options), run, timeoutMs);
}

export async function withCommittedArrivalWrite<T>(plan: ContextRelocatePlan, home: SettledHome, options: RelocateAdapterOptions,
  bytes: bigint, run: (recheck: () => Promise<void>) => Promise<T>): Promise<T> {
  const placement = plan.destinationPlacement;
  const recheck = async () => {
    if (!options.config.enabled || placement.machineId !== options.config.machineId ||
        !sameManagedHome(readManagedHome(options.globalDb, home.sessionId), home))
      throw conflict("The committed arrival home changed before publishing its note.");
    if (moveMachineRole(options) === "hub") {
      proveNativePlacement(placement, options);
      return;
    }
    const { folder } = boxPlanDecision(plan, placement, options);
    if (boxSessionFile(placement.sessionId, options) !== placement.file) throw conflict("The destination Pi agent directory changed.");
    try { verifyAssociatedFolder({ ...folder, worktreeKey: placement.stores[0], repoKey: placement.stores[1] }); }
    catch { throw new MoveRefusal("destination-folder-exists", "The approved move folder no longer matches its saved identity."); }
    // The box already accepted this move. The current policy supplies only the space floor.
    const floor = readMoveSpaceFloor(options.root);
    assertMoveSpace(floor, bytes, options.root);
    assertMoveSpace(floor, bytes, dirname(placement.file));
  };
  await recheck();
  return run(recheck);
}

function proveNativePlacement(placement: PlacementV1, options: RelocateAdapterOptions): void {
  const saved = parseNativeOrigin(readLocal(options.globalDb, nativeOriginRecord, placement.sessionId));
  if (!isDeepStrictEqual(saved, placement.nativeOrigin)) throw conflict("The move does not match the original native proof.");
  verifyNativeReturn(saved);
}

function boxPlanDecision(plan: ContextRelocatePlan, placement: PlacementV1, options: RelocateAdapterOptions): BoxDecision {
  const decision = readDecision(plan.moveId, options);
  if (!isDeepStrictEqual(decision.placement, placement) || decision.request.sourceMachine !== plan.source.machineId ||
      decision.request.expectedEpoch !== plan.source.epoch) throw conflict("The move does not match the box's original decision.");
  return decision;
}

async function withAuthorizedMovePlacement<T>(plan: ContextRelocatePlan, side: "source" | "destination", options: RelocateAdapterOptions,
  bytes: bigint, assertHome: () => void, run: () => Promise<T>, timeoutMs?: number): Promise<T> {
  const placement = side === "source" ? plan.sourcePlacement : plan.destinationPlacement;
  if (placement.machineId !== options.config.machineId) throw conflict("This move does not name this machine for the requested step.");
  assertHome();
  if (moveMachineRole(options) === "hub") {
    proveNativePlacement(placement, options);
    return run();
  }
  const decision = boxPlanDecision(plan, placement, options);
  if (side === "source") {
    proveBoxDeparture(decision, options, bytes);
    return run();
  }
  return withBoxDecision(decision, options, bytes, () => {
    assertHome();
    return run();
  }, timeoutMs);
}

function recordPlan(plan: ContextRelocatePlan, options: RelocateAdapterOptions): void {
  options.journal.begin({ id: plan.moveId, machineId: options.config.hubMachineId, kind: "relocate-v0", expectedEpoch: plan.source.epoch, args: json({ plan }) });
}
export async function authorizeContextDestination(plan: ContextRelocatePlan, options: RelocateAdapterOptions): Promise<readonly StoreLink[]> {
  // Reserve for both SQLite stores and their journals before creating either.
  const bytes = 2n * BigInt(options.limits.hardBatchBytes);
  return withLocalMovePlacement(plan, "destination", options, bytes, async () => {
    const { globalDb, config } = options, placement = plan.destinationPlacement;
    recordPlan(plan, options);
    const prior = options.journal.read(plan.moveId).find(row => row.action === incomingMoveAction);
    const links = placement.stores.map(key => !prior && moveMachineRole(options) === "box"
      ? ensurePrivateStoreLink(globalDb, key, config.machineId) : verifyStoreLink(globalDb, key));
    if (prior) {
      if (!isDeepStrictEqual(prior.result.plan, plan) || !isDeepStrictEqual(prior.result.links, links))
        throw new MoveRefusal("store-link-conflict", "The receiving store links changed since authorization.");
    }
    if (moveMachineRole(options) === "box") {
      const { folder } = readDecision(plan.moveId, options);
      associateFolder(globalDb, { ...folder, worktreeKey: placement.stores[0], repoKey: placement.stores[1] });
    }
    if (!prior) options.journal.record(plan.moveId, incomingMoveAction, json({ plan, links }));
    return links;
  });
}
export function authorizeContextSource(plan: ContextRelocatePlan, options: RelocateAdapterOptions): void {
  recordPlan(plan, options);
  const prior = options.journal.read(plan.moveId).find(row => row.action === outgoingAction);
  if (prior) {
    if (!isDeepStrictEqual(prior.result.plan, plan)) throw conflict("The saved source plan changed.");
  } else {
    const { links } = contextStoreLinks(plan.sourcePlacement, options);
    options.journal.record(plan.moveId, outgoingAction, json({ plan, links }));
  }
}

export function assertPinnedMoveLinks(plan: ContextRelocatePlan, side: "source" | "destination", options: RelocateAdapterOptions): void {
  const saved = options.journal.read(plan.moveId).find(row => row.action === (side === "source" ? outgoingAction : incomingMoveAction));
  const placement = side === "source" ? plan.sourcePlacement : plan.destinationPlacement;
  if (!saved || !isDeepStrictEqual(saved.result.plan, plan) ||
      !isDeepStrictEqual(saved.result.links, placement.stores.map(key => readStoreLink(options.globalDb, key))))
    throw new MoveRefusal("store-link-conflict", "The move's saved store locators no longer match the local links.");
}

export function admittedBoxPlan(fence: MoveSyncFence, side: "source" | "destination", key: StoreKey | undefined,
  options: RelocateAdapterOptions): ContextRelocatePlan {
  assertBoxHub(fence.hubMachineId, options);
  const saved = options.journal.read(fence.moveId).find(row => row.action === (side === "source" ? outgoingAction : incomingMoveAction));
  if (!saved) throw conflict("The box has no authorized plan for this transfer.");
  const plan = parseContextPlan(saved.result.plan), placement = side === "source" ? plan.sourcePlacement : plan.destinationPlacement;
  if (plan.moveId !== fence.moveId || plan.source.epoch + 1 !== fence.movingEpoch || placement.machineId !== options.config.machineId ||
      (key !== undefined && !placement.stores.includes(key as PlacementV1["stores"][number])))
    throw conflict("The transfer does not match the authorized move epoch and keys.");
  assertContextMoving(plan, options);
  assertPinnedMoveLinks(plan, side, options);
  return plan;
}

/** Recheck space at the effect. Only an arrival holds folder and install locks. */
export function checkMoveSpace(plan: ContextRelocatePlan, options: RelocateAdapterOptions, bytes: bigint): Promise<void> {
  return checkPlacementSpace(plan, options, bytes, () => assertContextMoving(plan, options));
}
function checkPlacementSpace(plan: ContextRelocatePlan, options: RelocateAdapterOptions, bytes: bigint, assertHome: () => void): Promise<void> {
  assertHome();
  const leaving = options.config.machineId === plan.source.machineId;
  const placement = leaving ? plan.sourcePlacement : plan.destinationPlacement;
  if (moveMachineRole(options) === "hub") {
    if (!placement.nativeOrigin) throw conflict("The move has no native origin on the hub.");
    verifyNativeReturn(placement.nativeOrigin);
    return Promise.resolve();
  }
  const decision = readDecision(plan.moveId, options);
  if (leaving) {
    proveBoxDeparture(decision, options);
    return Promise.resolve();
  }
  if (!decision.policySha256) throw policyMissing();
  const { policy } = approvedPolicy(options, homedir(), decision.policySha256);
  // The enclosing arrival still holds the folder and install locks.
  return withPolicyWrite({ ...policy, installLock: undefined }, bytes, options.root, async () => {
    if (boxSessionFile(placement.sessionId, options) !== placement.file) throw conflict("The local Pi agent directory changed.");
    try { verifyAssociatedFolder({ ...decision.folder, worktreeKey: placement.stores[0], repoKey: placement.stores[1] }); }
    catch { throw new MoveRefusal("destination-folder-exists", "The approved move folder no longer matches its saved identity."); }
    assertHome();
  });
}
