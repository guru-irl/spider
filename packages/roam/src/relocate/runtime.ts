import type { SyncTiming } from "../sync-timing";
import { assertPeerAdmitted } from "../ledger-upgrade-sync";
import { withPeerPolicy } from "../local-identity";
import { readPauseGeneration } from "../maintenance";
import { admitDeploy } from "../deploy-admission";
import { assertDispatch, dispatchPeers } from "../peer-policy";
import { createLinkDispatcher } from "./intercom";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { openRoamPathReadOnly } from "@spider/db-core/roam/reads";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { localMachineLabel } from "../../../herdr/src/machine-label";
import { probeLocal } from "../local-diagnostics";
import { createStorePort } from "../stores";
import { openLocalCore, readLocalIdentity, type LocalCore } from "../runtime";
import { openJournal } from "../journal";
import { forgottenDestinationRefusal, isRevoked } from "../revocation";
import { createTransport } from "../transport";
import { createSync } from "../sync";
import { createConversationSender } from "../conversation-feed-send";
import { createStoppedReturnIndexer } from "../conversation-return";
import type { Clock, GitPorts, Peer, RoamConfig, Transport } from "../contracts";
import { openOutgoingStaging, openStaging } from "../staging";
import { createHomeStore, readManagedHome, sameManagedHome, type HubHomeStore } from "./home";
import { moveMachineLabel } from "./move-progress";
import { readInterruptedMoves } from "./move-progress-recovery";
import { readConfirmedMoveArrivals } from "./move-presentation";
import { withV0HomeLifecycle } from "./home-lifecycle";
import { matchesRestored, relocate, type SettledRelocateOutcome, type StoppedPlacementPorts } from "./relocate";
import { setHome, type ForceHomePorts } from "./set-home";
import { createSessionOperations, type SessionOperations } from "./session-operations";
import { createSessionReconciler, type SessionReconciler } from "./session-reconcile";
import { createStopCommand } from "./session-stop";
import { createStartCommand } from "./session-start";
import { cacheWorkspaceConfigHold, createSessionStopStore, displacedByForce, hasStopProof, projectSessionStatus, readCachedSessionStatus } from "./session-stop-store";
import type { SessionOutcome, SessionStatus, StartRequest, StopRequest } from "./session-stop-types";
import { createRelocateAdapters } from "./adapters";
import { inspectRelocation } from "./check";
import { handleReadOnlyAgent } from "./check-local";
import { initializeBoxOriginHome } from "./box-origin";
import { checkHello, createV0SyncTransport, createV0ArtifactTransport, dispatchRelocateAgent, guardV0PeerTransport, isBoxDeparture, parseAgentRequest,
  refusal, type RelocateAgentRequest } from "./remote";
import { lowerBoxDeparturePriority } from "./box-departure-priority";
import { checkMacSourceWriters, exactHome, localHerdrConnection } from "./local";
import { createRelocateJournal, errorDiagnostic, parseCaptured, parseCheckpoint, parseContextPlan, pendingRelocateCheckpoints, preparedDeltaId } from "./journal";
import { resolveVerifiedArtifact, stagingRoot } from "./transfer";
import { observeLinkManagerStartup, startManagedIntercomLinks, type ManagedIntercomLinks } from "./relay-service";
import { createHomeSupervisor } from "./supervisor";
import { afterRelocateReply, serveV0Control, summarizeSync, type V0HubControlServices, type V0PlacementControlServices, type V0PresentationControl, type V0ProgressControl, type V0SessionControlServices, type V0SyncOutcome } from "./service";
import type { ContextRelocatePlan, RelocateAdapterOptions, HomeStore, RelocateHome, RelocateId, RelocateRequest, RelayPlan, RunningHome, SessionId, SetHomeRequest, V0Result } from "./types";

export interface V0RuntimeOverrides {
  openCore?: (root: string) => LocalCore;
  readConfig?: typeof readLocalIdentity;
  transport?: Transport;
  clock?: Clock;
  gitRun?: GitPorts["run"];
  liveHub?: boolean;
  pullUsage?(config: RoamConfig, transport: Transport, admitted: (peer: Peer) => boolean): Promise<void>;
  startIntercomLinks?: typeof startManagedIntercomLinks;
  localRecovery?: true;
}
export interface V0Runtime {
  options: RelocateAdapterOptions;
  adapters: ReturnType<typeof createRelocateAdapters>;
  homes: HubHomeStore;
  operations: SessionOperations;
  sync: ReturnType<typeof createSync>;
  services: V0HubControlServices & V0SessionControlServices & V0ProgressControl & V0PresentationControl;
  stopSession(request: StopRequest): Promise<SessionOutcome>;
  startSession(request: StartRequest): Promise<SessionOutcome>;
  sessionStatus(id: SessionId): Promise<SessionStatus>;
  resumeSessionStops(): void;
  close(): Promise<void>;
}
function syncRefusal(code: 1 | 2, reason: string): V0SyncOutcome {
  return { code, reason, operationId: "", home: null, epoch: null, repairCommand: null, value: null };
}
const clock: Clock = { now: Date.now, later(ms, fn) { const timer=setTimeout(fn,ms);return ()=>clearTimeout(timer); } };
const runGit: GitPorts["run"] = (cwd, argv, options) => new Promise((done, reject) => {
  execFile(argv[0], [...argv.slice(1)], { cwd, env: { ...process.env, ...options?.env }, encoding: "buffer", maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
    if(error) reject(Object.assign(error, {status:typeof error.code === "number" ? error.code : -1,stdout,stderr}));
    else done(stdout);
  }).stdin?.end(options?.stdin);
});

function releaseMoveFiles(plan: ContextRelocatePlan, ids: readonly string[], options: RelocateAdapterOptions): void {
  const root = stagingRoot(options);
  if (existsSync(join(root, "outgoing", "quota.db"))) {
    const outgoing = openOutgoingStaging(root, options.limits, false);
    try { for (const id of ids) outgoing.remove(id); } finally { outgoing.close(); }
  }
  for (const peer of new Set([plan.source.machineId, options.config.hubMachineId])) {
    if (!existsSync(join(root, "incoming", peer, "quota.db"))) continue;
    const incoming = openStaging(root, peer, options.limits);
    try { for (const id of ids) incoming.discard(id, () => true); } finally { incoming.close(); }
  }
}

/** Each machine opens only its own stores. No legacy hub or supervisor runs. */
export function createV0Runtime(root: string, overrides: V0RuntimeOverrides = {}): V0Runtime {
  const core=(overrides.openCore ?? openLocalCore)(root);
  let stores: ReturnType<typeof createStorePort> | undefined;
  let revocationDb: Db | undefined;
  function closeStores() {
    try { stores?.close(); }
    finally { try { revocationDb?.close(); } finally { core.close(); } }
  }
  try {
    const journalFile=join(root,"roam","journal.db");
    const journal=openJournal(journalFile);
    if (core.config.role === "hub") {
      revocationDb = openDbReadOnly(journalFile);
      if (!revocationDb) throw new Error("Cannot read peer revocations from the private journal");
    }
    const forgotten = (machine: string) => machine !== core.config.machineId && !!revocationDb && isRevoked(revocationDb, machine);
    const readConfig = overrides.readConfig ?? (overrides.openCore ? () => core.config : readLocalIdentity);
    const currentConfig = () => {
      try {
        const current = readConfig(root);
        if (current.machineId === core.config.machineId && current.hubMachineId === core.config.hubMachineId && current.role === core.config.role) return current;
      } catch { /* An invalid reread cannot authorize work. */ }
      return null;
    };
    const config = withPeerPolicy(core.config, {
      ...core.config,
      get enabled() { return currentConfig()?.enabled === true; },
      get shareRepoConversations() { return currentConfig()?.shareRepoConversations === true; },
      get peers() {
        try { return (currentConfig()?.peers ?? []).filter(peer => !forgotten(peer.machineId)); }
        catch { return []; } // An unavailable revocation check cannot authorize a peer.
      },
    });
    const stagingRoot = join(root, "roam", "staging");
    stores=createStorePort(config,core.db,{stagingRoot, blockedStores: core.cutover?.blockedStores});
    const homeStore=createHomeStore({db:core.db,hubMachineId:config.hubMachineId,localMachineId:config.machineId});
    const homes: HubHomeStore = {
      ...homeStore,
      async initialize(sessionId, source) {
        if (forgotten(source)) throw new Error("Cannot adopt a home on a forgotten peer");
        return homeStore.initialize(sessionId, source);
      },
      async compareAndSwap(expected, next, checkMacSource, onApplied) {
        const swap = () => {
          if (forgotten(next.machineId) || next.destination !== null && forgotten(next.destination))
            throw new Error("Cannot assign a home to a forgotten peer");
          return homeStore.compareAndSwap(expected, next, checkMacSource, onApplied);
        };
        if (next.state !== "moving") return swap();
        return withV0HomeLifecycle(root, config.limits.controlMs, async () => {
          if (!config.enabled) throw new Error("Roaming replication is disabled");
          return swap();
        });
      },
    };
    const raw=guardV0PeerTransport(() => overrides.transport ?? createTransport({
      ...localHerdrConnection(root), policy: config, get enrolled() { return dispatchPeers(config); },
    }), peer => {
      assertDispatch(config, peer);
      if (forgotten(peer.machineId)) throw new Error("V0 peer was forgotten");
      if (config.role === "hub" && !config.enabled) throw new Error("Hub synchronization is disabled");
    });
    const transport=createV0ArtifactTransport(createV0SyncTransport(raw),config.machineId);
    const localClock=overrides.clock ?? clock;
    const isHub = config.role === "hub" && config.machineId === config.hubMachineId;
    const liveHub = overrides.liveHub && isHub;
    let reconciler: SessionReconciler | undefined;
    let syncConversation: ReturnType<typeof createConversationSender> | undefined;
    let catchUpReturns: ReturnType<typeof createStoppedReturnIndexer> | undefined;
    const sync=createSync({config,globalDb:core.db,transport,journal,clock:localClock,stores,stagingRoot,assignLegacyFirstHomes:false,
      ...(liveHub && {
        onPeerSync(peer) { reconciler?.afterPeerSync(peer.machineId); },
        async onHubCycle() { await catchUpReturns?.(); },
        async onHubPull(active) {
          if (!active()) return;
          await overrides.pullUsage?.(config, raw, peer => {
            if (!active() || !config.enabled || !dispatchPeers(config).some(p => isDeepStrictEqual(p, peer))) return false;
            try { assertPeerAdmitted(core.db, peer.machineId); return true; }
            catch { return false; }
          });
        },
        async onBackgroundFeed(peer) { return await syncConversation?.(peer) ?? false; },
      }),
    });
    const git:GitPorts={run:overrides.gitRun ?? runGit,journal,limits:core.config.limits,scratch:join(root,"roam","staging"),worktreeCommand:null};
    const localStores = stores;
    const options:RelocateAdapterOptions={root,config,ledger:{
      journal, syncGlobal: peer => sync.syncGlobal(peer),
      movement(id) {
        const saved = journal.read(id).findLast(row => row.action === "relocate-checkpoint");
        const checkpoint = parseCheckpoint(saved?.result.checkpoint);
        const { plan, captured, installed, destinationCuts } = checkpoint;
        if (plan.moveId !== id || plan.version !== 1 || checkpoint.result !== null)
          throw new Error("Ledger move does not match the journal");
        const capture = captured && "sourceCuts" in captured ? captured.sourceCuts : undefined;
        if (destinationCuts?.length && !isDeepStrictEqual(destinationCuts, capture))
          throw new Error("Destination cuts differ from the frozen source");
        return { source: plan.source, destination: plan.destinationPlacement.machineId,
          startedAt: plan.startedAt, installed: installed !== null, capture, compareRows: plan.compareRows };
      },
      open: key => localStores.openStore(key).db,
      peer(machine) {
        const peers = dispatchPeers(config).filter(peer => peer.machineId === machine);
        if (!config.enabled || peers.length !== 1) throw new Error("Ledger peer unavailable");
        return peers[0];
      },
      exchange: (peer, key, step) => sync.exchangeSeed(peer, key, step),
    },cutover:core.cutover,globalDb:core.db,homes,journal,sync,transport:raw,clock:localClock,git,limits:core.config.limits,workspaceImport:{...git,
      async resolveCommonRepository({repoKey}) {
        const row=core.db.prepare("SELECT path,worktree_command_json FROM roam_repo_maps WHERE repo_key=?").get(repoKey) as {path:string;worktree_command_json:string|null}|undefined;
        return row?.worktree_command_json === null ? row.path : null;
      },
      async lastExportedSnapshot({repoKey,workspaceId,root:checkout}) {
        const db=openDb(join(root,"roam","journal.db"),{fileMustExist:true,checkpointOnClose:false});
        try {
          const rows=db.prepare("SELECT result_json FROM roam_operation_actions WHERE action='relocate-capture' AND json_extract(result_json,'$.captured.workspace.repoKey')=? AND json_extract(result_json,'$.captured.workspace.workspaceId')=? AND json_extract(result_json,'$.captured.workspace.root')=? ORDER BY seq DESC LIMIT 1").all(repoKey,workspaceId,checkout) as {result_json:string}[];
          return rows.length ? parseCaptured(JSON.parse(rows[0].result_json).captured).workspace : null;
        } finally {db.close();}
      },
      async verifiedArtifactPath(artifactId) {
        const outgoing=openOutgoingStaging(join(root,"roam","staging"),core.config.limits);
        try {const manifest=outgoing.inspect(artifactId).current;return manifest ? resolveVerifiedArtifact(manifest,core.config.machineId,options) : null;}
        finally {outgoing.close();}
      },
    }};
    const adapters=createRelocateAdapters(options);
    homes.verifyLedger = adapters.ports.verifyLedger;
    const relocatePorts = {
      ...adapters.ports,
      queueSourceSync: sync.requestPeerSync,
      async unlabelledLocalRunner(home: RunningHome) {
        if (home.machineId !== config.machineId) return null;
        const owner = await adapters.supervisor.owner(home.sessionId);
        return owner.kind === "live" && owner.terminal === null && exactHome(await homes.read(home.sessionId), home) ? owner.pid : null;
      },
      initialEpoch(sessionId: string) {
        const legacy = core.db.prepare("SELECT epoch FROM session_homes WHERE session_id=? AND state IS NULL").get(sessionId) as { epoch: number } | undefined;
        return legacy?.epoch ?? 1;
      },
    };
    const machineLabels = () => new Map([[config.machineId, localMachineLabel()], ...config.peers.map(peer => [peer.machineId, peer.alias] as const)]);
    const interrupted = () => {
      if (!liveHub || !revocationDb) return [];
      try {
        const labels = machineLabels();
        return readInterruptedMoves(revocationDb, config.machineId, localClock.now(), id => moveMachineLabel(labels.get(id)),
          id => readManagedHome(core.db, id));
      } catch { return []; } // Progress recovery is not a prerequisite for hub admission.
    };
    const operations = createSessionOperations({ clock: localClock, machineLabels, interrupted: interrupted() });
    if (liveHub) {
      catchUpReturns = createStoppedReturnIndexer(options);
      syncConversation = createConversationSender(options, createRelocateJournal(journal, config.machineId), transport, stagingRoot,
        machineId => operations.hasMoveForPeer(machineId, sessionId => readManagedHome(core.db, sessionId)));
    }
    // The operation binding and transition must be on the home CAS connection.
    const stopStore = createSessionStopStore(core.db);
    const checkMacSource = (id: SessionId) => checkMacSourceWriters(id, options);
    const setHomePorts: ForceHomePorts = {
      ...adapters.setHome,
      homes: { ...homes, compareAndSwap: (expected, next) => homes.compareAndSwap(expected, next, checkMacSource) },
      closeMoves(sessionId) {
        if (!isHub || !revocationDb) return;
        const superseded = [];
        for (const { plan } of pendingRelocateCheckpoints(revocationDb, config.machineId)) {
          if (plan.source.sessionId === sessionId) superseded.push(plan.moveId);
        }
        for (const moveId of superseded) journal.cancel(moveId);
      },
      commitStopped(expected, home) {
        const operationId = home.moveId;
        if (!operationId) throw new Error("A stopped force requires a move ID");
        return homes.compareAndSwap(expected, home, checkMacSource, () => stopStore.write({
          action: "force", operationId, expected, committed: home, mode: "graceful",
          displaced: displacedByForce(expected, home, stopStore.current(home.sessionId)), observations: [], contactReason: null,
        }));
      },
    };
    const stopPorts = { operations, store: stopStore, homes, withSession: adapters.ports.withSession,
      clock: localClock, readyMs: config.limits.readyMs };
    const start = liveHub ? createStartCommand({ ...stopPorts, ...adapters.start, localMachineId: config.machineId, enabled: () => config.enabled }) : undefined;
    function cachedStatus(home: RelocateHome | null, id: SessionId): SessionStatus {
      return projectSessionStatus(home, home ? stopStore.current(id) : null, id, localClock.now(),
        home?.state === "stopped" ? stopStore.configReview?.(home)?.hold : undefined);
    }
    const stoppedPlacements: StoppedPlacementPorts | undefined = liveHub ? {
      async verifyStoppedSource(home) {
        const cached = cachedStatus(home, home.sessionId);
        const nextStep = "Confirm Stop on the source and any displaced machines, then retry relocate.";
        if (cached.status !== "stopped" || cached.observedAt === null)
          return refusal("stop-pending", "The source and any displaced machines have not all confirmed Stop.", nextStep);
        const observed = await adapters.stop.observe(home.machineId, home);
        if (!observed.ok || observed.value.observedAt === null || observed.value.observedAt < cached.observedAt ||
            !hasStopProof(home, home.machineId, { observations: [observed.value] }))
          return refusal("stop-pending", "The source could not verify absence for the exact stopped home.", nextStep);
        return { ok: true, value: undefined };
      },
      installDestination: adapters.ports.installDestination,
      commitStopped(expected, home, review) {
        const operationId = home.moveId;
        if (!operationId) throw new Error("A stopped relocation requires a move ID");
        return homes.compareAndSwap(expected, home, undefined, () => {
          if (review) cacheWorkspaceConfigHold(core.db, review.placement, operationId, review.hold);
          stopStore.write({ action: "relocate", operationId, expected, committed: home, mode: "graceful", displaced: [], observations: [], contactReason: null });
        });
      },
    } : undefined;
    reconciler = isHub ? createSessionReconciler({ ...stopPorts, machines: adapters.stop, localMachineId: config.machineId,
      mayContact: machine => config.enabled && (machine === config.machineId || dispatchPeers(config).some(peer => peer.machineId === machine)),
      reconcileStart: start?.reconcile,
    }) : undefined;
    const stop = liveHub && reconciler ? createStopCommand({ ...stopPorts, enabled: () => config.enabled,
      reconcile: reconciler.reconcile, subscribe: stopStore.subscribe }) : undefined;
    const sessionBlocked = (id: SessionId) => core.cutover?.sessionBlockers[id] === "legacy-record-unconverted";
    const cutoverRefusal = refusal("legacy-record-unconverted", "The saved roaming records must be settled or converted first.",
      "Finish or undo unfinished moves with the previous release, then check spider roam doctor.");
    let closing:Promise<void>|undefined;
    const revokedDestination = { ok: false, refusal: forgottenDestinationRefusal } as const;
    function actionRefusal(request: StartRequest, reason: string): SessionOutcome {
      return { sessionId: request.sessionId, operationId: request.operationId, outcome: "refused", reason,
        machineId: null, homeEpoch: null, homeState: null, status: null, observedAt: null };
    }
    return {options,adapters,homes,operations,sync,services:{
      moveProgress() {
        return operations.moveProgress().filter(row => {
          if (!row.relayTarget) return true;
          const home = readManagedHome(core.db, row.sessionId as SessionId);
          return home?.state === "stopped" && home.machineId === config.hubMachineId && home.moveId === row.moveId &&
            row.availability.state === "stopped" && home.epoch === row.availability.homeEpoch;
        });
      },
      movePresentation(request) {
        if (!liveHub || !revocationDb || !config.enabled) return [];
        const peers = config.peers;
        return readConfirmedMoveArrivals(revocationDb, config.machineId, localClock.now(), request,
          id => operations.activeMove(id) ? null : readManagedHome(core.db, id),
          machineId => machineId === config.machineId ? null : peers.find(peer => peer.machineId === machineId)?.alias);
      },
      async stop(request) {
        if (!liveHub || !stop) return actionRefusal(request, "mac-hub-required");
        if (!config.enabled) return actionRefusal(request, "roaming-disabled");
        if (sessionBlocked(request.sessionId)) return actionRefusal(request, "legacy-record-unconverted");
        return stop(request);
      },
      async start(request) {
        if (!liveHub || !start) return actionRefusal(request, "mac-hub-required");
        if (!config.enabled) return actionRefusal(request, "roaming-disabled");
        if (sessionBlocked(request.sessionId)) return actionRefusal(request, "legacy-record-unconverted");
        return start(request);
      },
      async sessionStatus({ sessionId }) {
        const status = readCachedSessionStatus(core.db, sessionId, localClock.now());
        return sessionBlocked(sessionId) ? { ...status, reason: "legacy-record-unconverted" } : status;
      },
      async sync({ machineId }) {
        if (config.role !== "hub" || config.machineId !== config.hubMachineId) return syncRefusal(1, "mac-hub-required");
        if (!config.enabled) return syncRefusal(1, "roaming-disabled");
        if (machineId !== undefined) {
          if (forgotten(machineId)) return syncRefusal(1, "machine-revoked");
          if (dispatchPeers(config).filter(peer => peer.machineId === machineId).length !== 1) return syncRefusal(2, "machine-not-enrolled");
        }
        let timing: SyncTiming | undefined;
        const result = summarizeSync(await sync.syncBackground(machineId, report => { timing = report; }));
        // Sibling of value: older clients validate the existing outcomes body.
        return { ...result, ...(timing && { timing }) };
      },
      async relocateCheck(request) {
        if (!isHub) return refusal("mac-required", "Relocation checks must run on the Mac hub.", "Run this command on the Mac.");
        if (!config.enabled) return refusal("replication-disabled", "Relocation needs replication enabled.", "Run spider roam enable on the Mac, then retry.");
        if (sessionBlocked(request.sessionId) || core.cutover?.globalBlockers.length) return cutoverRefusal;
        if (forgotten(request.destinationMachine)) return revokedDestination;
        try {
          const home = await homes.read(request.sessionId);
          if (home?.state === "moving") return refusal("move-in-progress", "The session is already moving.",
            `Finish or undo the current move before checking another: spider roam status ${request.sessionId}.`);
          const result = await inspectRelocation(options, request.sessionId, home, request.destinationMachine);
          if (!result.ok) return result;
          const after = await homes.read(request.sessionId);
          if (home ? !sameManagedHome(after, home) : after !== null)
            return refusal("home-conflict", "The session home changed during the check.", "Retry the check.");
          return result;
        } catch { return refusal("home-unavailable", "The home or machine capabilities could not be checked safely.", "Run spider roam doctor, then retry the check."); }
      },
      async relocate(request) {
        type Leg = { kind: "first"; expected: RelocateHome | null } | { kind: "second"; expected: RelocateHome; relay: RelayPlan };
        const runLeg = async (legRequest: RelocateRequest, leg?: Leg) => {
          // A resumed move keeps its files; no prior journal state grants deletion.
          let allocated: RelocateId | undefined;
          const used: { plan: ContextRelocatePlan; ids: string[] }[] = [];
          const outcome = await operations.relocate(legRequest, async (mark, progress) => {
            if (sessionBlocked(request.sessionId) || core.cutover?.globalBlockers.length)
              return { ...cutoverRefusal, step: "check", home: null, moveId: null };
            if (forgotten(request.destinationMachine) || forgotten(legRequest.destinationMachine))
              return { ...revokedDestination, step: "check", home: null, moveId: null };
            if (!config.enabled) return { ok: false, step: "check", home: null, moveId: null, refusal: {
              code: "replication-disabled", message: "Relocation needs replication enabled.", nextStep: "Run spider roam enable on the Mac, then retry relocation.",
            } };
            let readSource = false;
            const moveHomes: HomeStore = {
              ...homes,
              async read(id) {
                const home = await homes.read(id);
                if (!readSource) {
                  readSource = true;
                  if (leg && (leg.expected ? !sameManagedHome(home, leg.expected) : home !== null)) throw new Error("The relay home changed before the leg began");
                  if (home) mark(home);
                }
                return home;
              },
              async initialize(id, source) {
                const home = await initializeBoxOriginHome(options, id, source, () => homes.initialize(id, source));
                mark(home);
                return home;
              },
              async compareAndSwap(expected, next) {
                const result = await homes.compareAndSwap(expected, next);
                if (result.kind === "applied" && result.home.state === "moving") mark(result.home);
                return result;
              },
            };
            const check: typeof relocatePorts.check = async (input, source, id, verifyStopped) => {
              if (leg?.expected && !sameManagedHome(source, leg.expected)) return refusal("home-conflict", "The relay source changed before its next leg.");
              if (leg?.kind === "second") {
                const supported = await adapters.relayDestination(request.destinationMachine);
                if (!supported.ok) return supported;
              }
              const firstDiscovery = leg?.kind === "first" && !leg.expected;
              const boxRelay = firstDiscovery && source.machineId !== config.hubMachineId;
              const checked = await relocatePorts.check(boxRelay ? { ...input, destinationMachine: config.hubMachineId } : input, source, id, verifyStopped);
              if (!checked.ok || !leg || firstDiscovery && !boxRelay) return checked;
              if (checked.value.version !== 1) return refusal("legacy-record-unconverted", "This relay needs a context-only move.");
              const relay: RelayPlan = leg.kind === "first"
                ? { via: config.hubMachineId, target: request.destinationMachine, first: id, leg: 1, resume: source.state === "running" }
                : { ...leg.relay, leg: 2 };
              const plan = parseContextPlan({ ...checked.value, relay });
              if (leg.kind === "first") {
                const ready = await adapters.preflightRelay(plan, request.destinationMachine);
                if (!ready.ok) return ready;
              }
              return { ok: true, value: plan };
            };
            return relocate(legRequest, { ...relocatePorts, check, homes: moveHomes, initializeMoveHome: moveHomes.initialize,
              newMoveId() { return allocated = relocatePorts.newMoveId(); },
              async pullSource(plan) {
                const result = await relocatePorts.pullSource(plan);
                if (result.ok && plan.version === 1 && plan.moveId === allocated && "sourceCuts" in result.value) used.push({ plan,
                  ids: [result.value.transcriptArtifact.id, ...(plan.preparedBase ? [preparedDeltaId(plan.moveId)] : []),
                    ...(plan.destinationPlacement.machineId === config.hubMachineId ? [plan.moveId] : [])] });
                return result;
              },
              stoppedPlacements, stoppedStatus: home => cachedStatus(home, home.sessionId) },
              { clock: localClock, timeoutMs: config.limits.readyMs }, progress);
          }, () => homes.read(request.sessionId));
          const artifacts = used.filter(item => outcome.ok && item.plan.moveId === outcome.value.moveId);
          if (artifacts.length && outcome.ok && outcome.value.disposition === "relocated" && outcome.value.home.state === "running") {
            const report = (error: unknown) => { try { console.error("Roaming move artifact cleanup failed", errorDiagnostic(error)); } catch { /* Preserve success. */ } };
            try {
              Object.defineProperty(outcome, afterRelocateReply, { value: () => {
                try { releaseMoveFiles(artifacts[0].plan, [...new Set(artifacts.flatMap(item => item.ids))], options); }
                catch (error) { report(error); }
              } });
            } catch (error) { report(error); }
          }
          // Reconciliation can take both locks, so it runs after the leg releases them.
          const home = outcome.ok ? outcome.value.home : outcome.home;
          if (liveHub && reconciler && home?.state === "stopped" &&
              (outcome.ok || outcome.step !== "check" && outcome.moveId !== null && outcome.moveId === home.moveId)) {
            await reconciler.reconcile(home);
            if (outcome.ok && "stop" in outcome.value) {
              const status = cachedStatus(home, home.sessionId);
              operations.observeStopped(home, status);
              return { ok: true as const, value: { ...outcome.value, stop: status } };
            }
          }
          return outcome;
        };
        const withRecovery = async (result: Extract<SettledRelocateOutcome, { ok: false }>) => {
          const home = result.home;
          const retry = `spider roam relocate ${request.sessionId} ${request.destinationMachine}`;
          if (home?.state === "stopped") return { ...result, refusal: { ...result.refusal,
            nextStep: `Retry ${retry}; or, after Stop is confirmed, run spider roam start ${request.sessionId}.` } };
          if (home?.state === "running" && result.moveId) {
            const machine = relocatePorts.relocateMachineTarget?.(home.machineId) ?? home.machineId;
            return { ...result, refusal: { ...result.refusal,
              nextStep: `Retry ${retry}; or run spider roam relocate ${request.sessionId} ${machine} to start or resume at the current home.` } };
          }
          if (home?.state !== "moving") return result;
          const saved = await adapters.ports.journal.load(home.moveId).catch(() => null);
          if (!saved || saved.plan.source.sessionId !== request.sessionId || saved.plan.source.machineId !== home.machineId)
            return { ...result, refusal: { ...result.refusal, nextStep: "The source could not be verified. Run spider roam doctor before starting it." } };
          const source = relocatePorts.relocateMachineTarget?.(home.machineId) ?? home.machineId;
          const undo = `spider roam relocate ${request.sessionId} ${source}`;
          const recovery = saved.plan.source.state === "running" ? `run ${undo} to undo and start on the source`
            : `run ${undo} to undo, then after Stop is confirmed run spider roam start ${request.sessionId}`;
          return { ...result, refusal: { ...result.refusal, nextStep: `Retry ${retry}; or ${recovery}.` } };
        };
        let initial = await homes.read(request.sessionId);
        let saved = initial?.moveId ? await adapters.ports.journal.load(initial.moveId).catch(() => null) : null;
        let relay = saved?.plan.version === 1 ? saved.plan.relay : undefined;
        if (initial && initial.state !== "moving" && relay?.target === request.destinationMachine && matchesRestored(saved, initial)) {
          const restored = await runLeg({ ...request, destinationMachine: initial.machineId });
          if (!restored.ok) return withRecovery(restored);
          if (!sameManagedHome(restored.value.home, initial)) return { ...refusal("home-conflict", "The relay source changed while finishing its undo."),
            step: "check" as const, home: restored.value.home, moveId: restored.value.home.moveId };
          initial = restored.value.home;
          saved = initial.moveId ? await adapters.ports.journal.load(initial.moveId).catch(() => null) : null;
          relay = saved?.plan.version === 1 ? saved.plan.relay : undefined;
        }
        if (!initial && request.destinationMachine === config.hubMachineId) return runLeg(request);
        if (initial?.state === "stopped" && initial.machineId === config.hubMachineId && saved?.plan.version === 1 &&
            saved.result === null && relay?.leg === 1 && relay.resume && relay.target !== request.destinationMachine &&
            saved.plan.destinationPlacement.machineId === config.hubMachineId && initial.epoch === saved.plan.source.epoch + 2) {
          const completed = await runLeg({ ...request, destinationMachine: config.hubMachineId });
          if (!completed.ok) return withRecovery(completed);
          if (!sameManagedHome(completed.value.home, initial)) return { ...refusal("home-conflict", "The landed relay changed while it was being recovered."),
            step: "check" as const, home: completed.value.home, moveId: completed.value.home.moveId };
          saved = initial.moveId ? await adapters.ports.journal.load(initial.moveId).catch(() => null) : null;
          relay = saved?.plan.version === 1 ? saved.plan.relay : undefined;
        }
        if (initial?.state === "running" && initial.machineId === config.hubMachineId && request.destinationMachine === config.hubMachineId &&
            saved?.result?.home.state === "stopped" && saved.result.home.machineId === initial.machineId &&
            saved.result.home.moveId === initial.moveId && saved.result.home.epoch + 1 === initial.epoch &&
            relay?.resume && cachedStatus(initial, request.sessionId).status !== "running")
          return { ...refusal("start-pending", "The hub has not confirmed the restarted agent.",
            `Check spider roam status ${request.sessionId} before retrying Start.`), step: "check" as const, home: initial, moveId: initial.moveId };
        const landedRunningRelay = !!initial && !!relay?.resume && (initial.state === "moving" ||
          initial.state === "stopped" && !!saved?.result && sameManagedHome(saved.result.home, initial));
        if (initial?.state === "stopped" && initial.machineId === config.hubMachineId && landedRunningRelay && request.destinationMachine === config.hubMachineId) {
          if (!start) return { ...refusal("start-pending", "Start is unavailable on the hub.",
            `Confirm Stop, then run spider roam start ${request.sessionId}.`), step: "check" as const, home: initial, moveId: initial.moveId };
          const started = await start({ operationId: randomUUID(), sessionId: request.sessionId,
            machineId: initial.machineId, homeEpoch: initial.epoch });
          if (started.outcome !== "complete") return { ...refusal("start-pending", started.reason ?? "Start has not been confirmed.",
            `Check spider roam status ${request.sessionId} before retrying Start.`), step: "check" as const,
            home: await homes.read(request.sessionId), moveId: initial.moveId };
          return runLeg(request);
        }
        const returning = !!initial && relay?.target === request.destinationMachine &&
          (relay.leg === 1 && (initial.state === "moving" && initial.destination === config.hubMachineId ||
            initial.state === "stopped" && initial.machineId === config.hubMachineId) ||
           relay.leg === 2 && initial.state === "stopped" && initial.machineId === config.hubMachineId && saved?.result?.disposition === "undone");
        const newRelay = !initial || initial.state !== "moving" && initial.machineId !== config.hubMachineId &&
          request.destinationMachine !== config.hubMachineId && request.destinationMachine !== initial.machineId;
        if (!returning && !newRelay) {
          const result = await runLeg(request);
          if (landedRunningRelay && result.ok && "stop" in result.value) return { ...result, value: { ...result.value,
            resumeNotice: `This agent was running before the relay. After Stop is confirmed, run spider roam start ${request.sessionId}.` } };
          return !result.ok && relay?.target === request.destinationMachine ? withRecovery(result) : result;
        }
        const firstRequest = { ...request, destinationMachine: config.hubMachineId };
        let first = relay;
        let landing = initial;
        if (newRelay || returning && relay?.leg === 1) {
          const result = await runLeg(initial ? firstRequest : request, newRelay ? { kind: "first", expected: initial } : undefined);
          if (!result.ok) {
            // A first move from the hub is not a relay; its own advice is more specific.
            const failed = initial || !result.moveId ? null : await adapters.ports.journal.load(result.moveId).catch(() => null);
            return initial || failed?.plan.version === 1 && failed.plan.relay ? withRecovery(result) : result;
          }
          if (!initial && result.value.home.machineId === request.destinationMachine) return result;
          landing = result.value.home;
          if (landing.state !== "stopped" || landing.machineId !== config.hubMachineId || !landing.moveId)
            return { ...refusal("home-conflict", "The relay did not land as a stopped hub home."), step: "check" as const, home: landing, moveId: landing.moveId };
          const checkpoint = await adapters.ports.journal.load(landing.moveId).catch(() => null);
          first = checkpoint?.plan.version === 1 ? checkpoint.plan.relay : undefined;
        }
        if (!landing || landing.state !== "stopped" || !first || first.target !== request.destinationMachine)
          return { ...refusal("home-conflict", "The saved relay could not be verified.", `Check spider roam status ${request.sessionId} before retrying.`), step: "check" as const, home: landing ?? null, moveId: landing?.moveId ?? null };
        const origin = await adapters.ports.journal.load(first.first).catch(() => null);
        if (!origin || origin.plan.version !== 1 || origin.plan.relay?.leg !== 1 || origin.plan.relay.target !== first.target ||
            origin.plan.source.sessionId !== request.sessionId || origin.plan.relay.resume !== first.resume)
          return { ...refusal("journal-unavailable", "The original relay checkpoint could not be verified."), step: "check" as const, home: landing, moveId: landing.moveId };
        const result = await runLeg(request, { kind: "second", expected: landing, relay: first });
        return result.ok ? result : withRecovery(result);
      },
      async setHome(request) {
        const result = await operations.enqueue(request.sessionId, async () => {
          if (sessionBlocked(request.sessionId) || core.cutover?.globalBlockers.length) return cutoverRefusal;
          if (forgotten(request.destinationMachine)) return revokedDestination;
          return setHome(request,setHomePorts,config);
        });
        if (result.ok && result.value.state === "stopped") {
          // Reconciliation can take both locks to save evidence. The assignment is already durable.
          if (overrides.localRecovery || !config.enabled) await reconciler?.reconcileLocalOnce(result.value);
          else await reconciler?.reconcile(result.value);
        }
        return result;
      },
    },
      async stopSession(request) {
      if (!stop) throw new Error("Stop requires the live v0 hub");
      return sessionBlocked(request.sessionId) ? actionRefusal(request, "legacy-record-unconverted") : stop(request);
    },
    async startSession(request) {
      if (!start) throw new Error("Start requires the live v0 hub");
      return sessionBlocked(request.sessionId) ? actionRefusal(request, "legacy-record-unconverted") : start(request);
    },
    async sessionStatus(id) { return readCachedSessionStatus(core.db, id, localClock.now()); },
    resumeSessionStops() { if (liveHub) reconciler?.resume(); },
    close() {return closing ??= (async()=>{
      sync.stop();
      try {
        await Promise.all([stop?.close(), start?.close(), reconciler?.close()]);
        await sync.drain();
        await adapters.dispose();
      } finally { closeStores(); }
    })();},
    };
  } catch(error) {closeStores();throw error;}
}
export async function runV0Agent(input: unknown, root: string): Promise<V0Result<unknown>> {
  let request: RelocateAgentRequest;
  try { request = parseAgentRequest(input); }
  catch { return refusal("invalid-arguments", "The private v0 request is invalid."); }
  if (request.kind === "check-hello") {
    try { return checkHello(readLocalIdentity(root)); }
    catch { return refusal("home-unavailable", "The local roaming identity could not be read safely."); }
  }
  if (request.kind === "check-source" || request.kind === "check-origin" || request.kind === "check-policy" || request.kind === "check-destination") {
    try {
      const config = readLocalIdentity(root), globalDb = openRoamPathReadOnly(join(root, "spider.db"));
      if (!globalDb) return refusal("home-unavailable", "The local roaming database is missing.");
      try { return await handleReadOnlyAgent(request, { root, config, globalDb, limits: config.limits }); }
      finally { globalDb.close(); }
    } catch { return refusal("home-unavailable", "The local read-only check could not be completed safely."); }
  }
  const priorityIssue = isBoxDeparture(request) ? lowerBoxDeparturePriority() : undefined;
  const runtime = createV0Runtime(root);
  try { return await dispatchRelocateAgent(request, runtime.options, priorityIssue); }
  finally { await runtime.close(); }
}
export class V0HubLockRefusal extends Error {
  constructor(cause: unknown) {
    super("Stop the existing roaming hub before starting the v0 hub. If none is running, run spider roam doctor.", { cause });
  }
}

async function withV0HubLock<T>(root: string, run: () => Promise<T>): Promise<T> {
  // Use the same process-start identity as the legacy production hub.
  const self = await probeLocal(process.pid, false);
  if (self.kind !== "live") throw new Error("Cannot verify the hub process identity");
  let entered = false;
  try {
    return await withProcessLock(join(root,"roam"), "roam-hub", () => {
      entered = true;
      return run();
    }, { identity: { pid:process.pid,startIdentity:self.startIdentity }, timeoutMs:100,
      async probe(pid, owner) {
        const observed = await probeLocal(pid, false);
        if (owner && observed.kind === "live" && observed.startIdentity !== owner.startIdentity) {
          const format = /^(posix|linux):/.exec(owner.startIdentity)?.[0];
          if (format && observed.startIdentity.startsWith(format)) return {kind:"absent"};
        }
        return observed;
      },
    });
  } catch (error) {
    if (!entered && /^lock-/.test((error as { code?: string } | null)?.code ?? "")) throw new V0HubLockRefusal(error);
    throw error;
  }
}

export async function recoverMacHomeWithoutHub(root: string, request: SetHomeRequest): ReturnType<V0PlacementControlServices["setHome"]> {
  return withV0HubLock(root, async () => {
    const config = readLocalIdentity(root);
    if (config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId || request.destinationMachine !== config.machineId) {
      return {ok:false,refusal:{code:"home-unavailable",message:"Local reassignment requires disabled roaming on the Mac.",
        nextStep:"If roaming is enabled, start the v0 hub on the Mac and retry set-home --force."}};
    }
    const runtime = createV0Runtime(root, { localRecovery: true });
    try { return await runtime.services.setHome(request); }
    finally { await runtime.close(); }
  });
}

type RunningV0Hub = { stop(): Promise<void>; intercomLinks: ManagedIntercomLinks | null };
export async function startV0Hub(root: string, overrides: V0RuntimeOverrides = {}): Promise<RunningV0Hub> {
  let ready!: (service: RunningV0Hub) => void, rejectReady!: (error: unknown) => void;
  const started = new Promise<RunningV0Hub>((resolve, reject) => { ready = resolve; rejectReady = reject; });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const lifetime = withV0HubLock(root, async () => {
    const service = await startLockedV0Hub(root, overrides);
    ready({ intercomLinks: service.intercomLinks, stop() { release(); return lifetime; } });
    try { await hold; } finally { await service.stop(); }
  });
  void lifetime.catch(rejectReady);
  return started;
}

async function startLockedV0Hub(root: string, overrides: V0RuntimeOverrides): Promise<RunningV0Hub> {
  const runtime=createV0Runtime(root,{...overrides,liveHub:true});
  let intercomLinks: ManagedIntercomLinks | null = null;
  let dispatcher: ReturnType<typeof createLinkDispatcher> | undefined;
  try {
    if(runtime.options.config.role!=="hub" || runtime.options.config.machineId!==runtime.options.config.hubMachineId)throw new Error("mac-required");
    // Intercom is optional. A bad core selection cannot stop local roaming control.
    const startLinks = overrides.startIntercomLinks ?? (overrides.openCore ? undefined : startManagedIntercomLinks);
    if (startLinks) {
      const hubId = runtime.options.config.machineId;
      try {
        intercomLinks = startLinks(root, hubId, runtime.options.clock, (origin, operation, signal) => dispatcher?.forward(origin, operation, signal) ?? Promise.reject(new Error("Intercom dispatcher is unavailable")));
        if (intercomLinks.exec && intercomLinks.retireLink) dispatcher = createLinkDispatcher(root, {
          currentLink: intercomLinks.currentLink, checkCurrent: intercomLinks.checkCurrent,
          retireLink: intercomLinks.retireLink, exec: intercomLinks.exec,
        });
      }
      catch { /* Local roaming control remains available. */ }
      observeLinkManagerStartup(root, hubId, intercomLinks !== null);
    }
    const services = { ...runtime.services, intercomLinks, intercomDispatch: dispatcher?.local,
      intercomGeneration: (machineId: string) => intercomLinks?.currentLink(machineId)?.generation ?? null };
    const socket=await serveV0Control(root,services);
    let cancelConfigCheck: (() => void) | undefined;
    let enabled: boolean | undefined;
    const checkConfig = () => {
      const next = runtime.options.config.enabled;
      if (next) {
        runtime.sync.start();
        if (!enabled) runtime.resumeSessionStops();
      } else if (enabled !== false) runtime.sync.stop();
      enabled = next;
      cancelConfigCheck = runtime.options.clock.later(1_000, checkConfig);
    };
    checkConfig();
    let stopping:Promise<void>|undefined;
    return { intercomLinks, stop(){return stopping ??= (async()=>{
      cancelConfigCheck?.(); runtime.sync.stop();
      try { await Promise.all([intercomLinks?.stop(), socket.close()]); } finally { await runtime.close(); }
    })();}};
  } catch(error) { await intercomLinks?.stop(); await runtime.close(); throw error; }
}
export async function startV0Supervisor(root: string, overrides: V0RuntimeOverrides = {}): Promise<{stop():Promise<void>}> {
  const runtime=createV0Runtime(root,overrides);
  try {
    const ports = { ...runtime.adapters.supervisor, catalog: runtime.options.globalDb, paused: () => !admitDeploy(root, "work"),
      pauseGeneration: () => readPauseGeneration(root) };
    const supervisor = createHomeSupervisor(ports);
    supervisor.start();
    let stopping:Promise<void>|undefined;
    return {stop(){return stopping ??= (async()=>{try{await supervisor.stop();}finally{await runtime.close();}})();}};
  } catch(error) {await runtime.close();throw error;}
}
