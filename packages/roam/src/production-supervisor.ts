import { createPendingHandoffControl, pendingHandoffLifecycle } from "./pending-handoff";
import { machineMoveEvidence } from "./machine-move-evidence";
import { openFreezeJournal } from "./journal";
import { watchSupervisorCatalog } from "./supervisor-catalog";
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile, readdir, readlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { assertTestConfigPath, openDbReadOnly } from "@spider/db-core";
import type { HcClient, TerminalAddress } from "@spider/herdr";
import type { HostingObservation } from "./hosting";
import type { HostIntent, Clock, Diagnostic, IntercomLifecycle, Journal } from "./contracts";
import { readLocal } from "@spider/db-core/roam/local-state";
import type { BoxLocalOrigin } from "./session-control";
import type { Probe, Readiness } from "@spider/db-core/roam/types";
import { parseReadiness } from "@spider/db-core/roam/readiness";
import { createHcClient } from "@spider/herdr/client/hc";
import { bootIdChanged, inspectIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { createSessionLeases, type ProcessIdentity, type ProcessInventoryPorts, type ProcessProbe } from "@spider/herdr/sessions/lease";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { createIntentStore } from "./intent";
import { createExactLaunchAdapter, createProductionLocalExactHc, type LocalExactHc } from "./launcher";
import { rememberHerdrPlacement, withDurablePlacement } from "./relocate/herdr-placement";
import { localShellInspection, removeRestoredShells } from "./relocate/restored-shell";
import { safeLaunchExit, type LaunchExit } from "./hosting-warning";
import { safeCauseCode } from "./cause-codes";
import type { LaunchInvocation } from "./supervisor";
import { createLocalDiagnosticPorts } from "./local-diagnostics";
import { loadHerdrConfig } from "./production-hub";
import { createParticipantSupervisor, retireParticipantSessions, supervisorRetirementLifecycle } from "./participant-supervisor";
import { openLocalRuntime, readLocalIdentity } from "./runtime";
import { assertBoxEnrollment, participantCaptureInitialized, createRunningIntentAuthority, readReadiness } from "./session-control";
import { createNativeHostingOutcomeReader, observeHosting } from "./hosting";
import { readPrivateBytes } from "./selected-files";
import { createMachineIntercom } from "./intercom-runtime";
import { createProductionIntercomMaintenance } from "./intercom-production";
import type { LocalPairPorts } from "./intercom-local-ops";
import { createTransport } from "./transport";
import { invokeCli as invokeCoreCli } from "@spider/herdr/client/cli-transport";
import { HerdrError, parseCore } from "@spider/herdr/client/parse";
import { requireCoreAvailable } from "@spider/herdr/client/liveness";

import { readSupervisorCorePin, supervisorCoreEnvironment, type SupervisorCorePin } from "./enrollment";
import { readPause, readPauseGeneration, withAdmission } from "./maintenance";
import { admitDeploy, readAdmission } from "./deploy-admission";
export async function withSupervisorSpawnAdmission<T>(root: string, generation: number, spawn: () => Promise<T>): Promise<T> {
  const admitted = await withAdmission(root, async () => {
    if (readPauseGeneration(root) !== generation) throw new HerdrError("maintenance-paused", "Maintenance generation changed");
    const state = await readAdmission(root);
    if (state.state !== "valid" || state.mode !== "normal") throw new HerdrError("maintenance-paused", "Maintenance admission is restricted");
    return spawn();
  });
  if (!admitted.admitted) throw new HerdrError("maintenance-paused", "Maintenance is paused");
  return admitted.value;
}

export interface SupervisorCore {
  pin: SupervisorCorePin; identity: import("@spider/herdr").CoreIdentity; pid: number; env: Readonly<NodeJS.ProcessEnv>;
}
function coreReply(value: unknown, pin: SupervisorCorePin, env: Readonly<NodeJS.ProcessEnv>) {
  const identity = parseCore(value, env);
  if (identity.coreId !== pin.coreId) throw new HerdrError("core-pin-changed", "The enrolled core identity has changed; stop hosting and run spider roam upgrade <machine> --replace-core-pin on the hub");
  const pid = (value as { pid?: unknown }).pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) throw new HerdrError("core-unavailable", "Core process identity is unavailable");
  return { identity, pid };
}
/** This is the only supervisor call allowed to start a stopped core. */
export async function ensureSupervisorCore(pin: SupervisorCorePin, base: Readonly<NodeJS.ProcessEnv>): Promise<SupervisorCore> {
  for (const file of [pin.socket, pin.stateHome, pin.configHome]) assertTestConfigPath(file);
  const env = supervisorCoreEnvironment(pin, base);
  await invokeCoreCli(pin.binary, ["server", "start", "--json"], env, 64 * 1024);
  const reply = await invokeCoreCli(pin.binary, ["server", "status", "--json"], env, 64 * 1024);
  return { pin, env, ...coreReply(reply, pin, env) };
}
class CoreProcessReplaced extends HerdrError {
  constructor() { super("core-lost", "The hosting core process was replaced"); }
}
/** Do not let a health check auto-start a core after hosting has lost it. */
export async function assertSupervisorCoreCurrent(core: SupervisorCore, signal?: AbortSignal): Promise<void> {
  try {
    await requireCoreAvailable(core.env, signal);
    const reply = await invokeCoreCli(core.pin.binary, ["server", "status", "--json"], core.env, 64 * 1024, undefined, { signal });
    if (coreReply(reply, core.pin, core.env).pid !== core.pid) throw new CoreProcessReplaced();
  } catch (error) {
    if (error instanceof CoreProcessReplaced || error instanceof HerdrError && error.code === "core-pin-changed") throw error;
    throw new HerdrError("core-lost", "The hosting core was lost; the supervisor must restart");
  }
}

async function recordedLaunchExit(journal: Journal, hc: LocalExactHc, client: Pick<HcClient, "get">,
  intent: HostIntent, operationId: string, machineId: string): Promise<LaunchExit | undefined> {
  try {
    const actions = journal.read(operationId);
    let index = -1;
    for (let i = 0; i < actions.length; i++) if (actions[i].action === "exact-attempt") index = i;
    if (index < 0) return undefined;
    const attempt = actions[index].result.attemptId, current = actions.slice(index + 1);
    const one = (action: string) => { const matches = current.filter(row => row.action === action); return matches.length === 1 ? matches[0].result : undefined; };
    const core = one("exact-core")?.coreId, terminalId = one("exact-terminal")?.terminalId;
    const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f/]/.test(value);
    if (!text(attempt) || !text(core) || !text(terminalId)) return undefined;
    const signal = AbortSignal.timeout(5_000);
    if (await hc.coreId(signal) !== core) return undefined;
    const terminal = await client.get(terminalId as TerminalAddress, { signal });
    if (await hc.coreId(signal) !== core || terminal.address !== terminalId || terminal.state !== "finished" ||
        terminal.labels["spider.kind"] !== "session" || terminal.labels["spider.session"] !== intent.sessionId || terminal.labels["spider.machine"] !== machineId ||
        terminal.labels["spider.roam.epoch"] !== String(intent.epoch) || terminal.labels["spider.roam.operation"] !== operationId ||
        terminal.labels["spider.roam.attempt"] !== attempt || JSON.stringify(journal.read(operationId)) !== JSON.stringify(actions)) return undefined;
    return safeLaunchExit(terminal);
  } catch { return undefined; }
}

const supervisorClock: Clock = { now: () => Date.now(), later(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } };
type CoreLoss = "core-lost" | "core-pin-changed";
export interface CoreBoundSupervisor { stop(): Promise<void>; failed: Promise<CoreLoss> }
/** Startup may ensure the core; monitoring may only observe it and retire hosting. */
export async function startCoreBoundSupervisor(pin: SupervisorCorePin, env: Readonly<NodeJS.ProcessEnv>,
  startHosting: (core: SupervisorCore) => Promise<{ stop(): Promise<void> }>, clock: Clock = supervisorClock): Promise<CoreBoundSupervisor> {
  const core = await ensureSupervisorCore(pin, env), hosting = await startHosting(core);
  let closed = false, failures = 0, cancel: (() => void) | undefined, checking: Promise<void> | undefined, stopping: Promise<void> | undefined;
  const controller = new AbortController();
  let failed!: (reason: CoreLoss) => void;
  const failure = new Promise<CoreLoss>(done => { failed = done; });
  const stop = (): Promise<void> => stopping ??= (async () => {
    closed = true; cancel?.(); controller.abort();
    try { await checking; } finally { await hosting.stop(); }
  })();
  function schedule(): void {
    cancel = clock.later(10_000, () => {
      checking = (async () => {
        try { await assertSupervisorCoreCurrent(core, controller.signal); failures = 0; }
        catch (error) {
          const changed = error instanceof HerdrError && error.code === "core-pin-changed";
          if (!closed && (changed || error instanceof CoreProcessReplaced || ++failures >= 3)) {
            const reason: CoreLoss = changed ? "core-pin-changed" : "core-lost";
            void stop().then(() => failed(reason), () => failed(reason));
          }
        } finally { if (!closed) schedule(); }
      })();
    });
  }
  schedule();
  return { stop, failed: failure };
}

export function createSupervisorEvents(databaseFile: string, core: Pick<HcClient, "events">): { subscribe(listener: () => void): () => void } {
  return { subscribe(listener) {
    const stream = core.events();
    let unsubscribe: () => void;
    try { unsubscribe = stream.subscribe(event => { if (event.type !== "heartbeat") listener(); }); }
    catch (error) { stream.dispose(); throw error; }
    const unwatch = watchSupervisorCatalog(databaseFile, listener);
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      try { unwatch(); }
      finally { try { unsubscribe(); } finally { stream.dispose(); } }
    };
  } };
}

export interface SupervisorSystemPorts {
  shell?: string;
  bootId(): Promise<string>;
  limits(): Promise<{ soft: number; hard: number }>;
  inventory: ProcessInventoryPorts;
}
export function productionSupervisorSystem(root: string, machineId: string): SupervisorSystemPorts {
  const local = { machineId, label: "local machine", peer: null }, diagnostic = createLocalDiagnosticPorts(root, []);
  const probe = (pid: number) => diagnostic.probeProcess(local, pid);
  const inventory: ProcessInventoryPorts = { presence: createProcessPresence(join(root, "herdr")), leases: createSessionLeases(join(root, "herdr")), probe,
    async processes() {
      if (process.platform !== "linux") throw new Error("Linux hosting inventory required");
      const rows = [];
      for (const entry of await readdir("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const exe = await readlink(`/proc/${entry}/exe`), title = (await readFile(`/proc/${entry}/comm`, "utf8")).trim();
          if (!/(?:^|\/)pi$/.test(exe) && title !== "pi") continue;
          const observed = await probe(Number(entry));
          rows.push({ pid: Number(entry), startIdentity: observed.kind === "live" ? observed.startIdentity : null, classification: "pi" as const });
        } catch { /* A process may exit during enumeration. Presence and locks are checked separately. */ }
      }
      return rows;
    } };
  return { inventory,
    async bootId() {
      if (process.env.SPIDER_TEST_FIXTURE_CHECKOUT) {
        const file = process.env.SPIDER_TEST_ROAM_BOOT_ID ?? join(root, "roam", "fixture-boot-id");
        assertTestConfigPath(file); return (await readFile(file, "utf8")).trim();
      }
      return localBootId();
    },
    async limits() {
      if (process.env.SPIDER_TEST_FIXTURE_CHECKOUT) throw new Error("Fixture limit port required");
      const contents = await readFile("/proc/self/limits", "utf8"), match = /^Max open files\s+(\S+)\s+(\S+)/m.exec(contents);
      if (!match) throw new Error("Open-file limits unavailable");
      const number = (value: string) => value === "unlimited" ? Infinity : Number(value);
      return { soft: number(match[1]), hard: number(match[2]) };
    } };
}
async function owner(root: string, intent: HostIntent, system: SupervisorSystemPorts): Promise<Probe> {
  const lock = await inspectIdLock(join(root, "herdr"), intent.sessionId);
  if (!lock) return { kind: "absent" };
  if (lock.pendingOperationId) return { kind: "absent" };
  const bootId = await system.bootId(); if (!bootId || !lock.bootId) return { kind: "uncertain" };
  if (bootIdChanged(lock.bootId, bootId)) return { kind: "absent" };
  const probe = await system.inventory.probe(lock.identity.pid);
  if (probe.kind === "absent") return { kind: "absent" };
  if (probe.kind !== "live" || probe.startIdentity !== lock.identity.startIdentity) return { kind: "uncertain" };
  return { kind: "live", identity: { bootId, pid: lock.identity.pid, startTime: probe.startIdentity } };
}

/** Stop only the same proved owner; a replacement receives its own grace period. */
export function createBoundedStop(input: {
  now(): number; stopToken(id: string): Promise<string | null>; observe(id: string): Promise<Probe>;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}): { stop(id: string): Promise<Probe>; cancel(id: string): void } {
  const pending = new Map<string, { identity: Extract<Probe, { kind: "live" }>["identity"]; at: number; stopToken: string }>();
  const same = (left: Extract<Probe, { kind: "live" }>["identity"], right: Extract<Probe, { kind: "live" }>["identity"]) =>
    left.bootId === right.bootId && left.pid === right.pid && left.startTime === right.startTime;
  return {
    cancel(id) { pending.delete(id); },
    async stop(id) {
      const stopToken = await input.stopToken(id);
      if (!stopToken) { pending.delete(id); return { kind: "uncertain" }; }
      const observed = await input.observe(id);
      if (observed.kind !== "live") { if (observed.kind === "absent") pending.delete(id); return observed; }
      const now = input.now(), prior = pending.get(id);
      const fresh = !prior || prior.stopToken !== stopToken || !same(prior.identity, observed.identity) || now < prior.at;
      if (fresh || now - prior.at >= 30_000) {
        if (await input.stopToken(id) !== stopToken) { pending.delete(id); return { kind: "uncertain" }; }
        const confirmed = await input.observe(id);
        if (confirmed.kind !== "live" || !same(confirmed.identity, observed.identity)) { pending.delete(id); return confirmed; }
        if (await input.stopToken(id) !== stopToken) { pending.delete(id); return { kind: "uncertain" }; }
        try { input.signal(confirmed.identity.pid, fresh ? "SIGTERM" : "SIGKILL"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          pending.delete(id); return input.observe(id);
        }
        if (fresh) pending.set(id, { identity: confirmed.identity, at: now, stopToken });
      }
      return input.observe(id);
    },
  };
}

export async function observeLocalHosting(root: string, options: { system?: SupervisorSystemPorts } = {}): Promise<HostingObservation> {
  const runtime = openLocalRuntime(root);
  let hc: ReturnType<typeof createHcClient> | undefined;
  try {
    assertBoxEnrollment(runtime.config);
    if (!participantCaptureInitialized(runtime.db, runtime.config.machineId, "global")) return { readiness: [], suspensions: [] };
    const herdr = loadHerdrConfig(root), system = options.system ?? productionSupervisorSystem(root, runtime.config.machineId);
    const client = createHcClient({ binary: herdr.core.binary, env: process.env }); hc = client;
    return await observeHosting({ db: runtime.db, journal: runtime.journal, authority: createRunningIntentAuthority(runtime.db), intents: createIntentStore(root),
    machineId: runtime.config.machineId, hubMachineId: runtime.config.hubMachineId,
    terminalOutcome: createNativeHostingOutcomeReader(client),
    async live(ready) {
      const authoritative = await createRunningIntentAuthority(runtime.db).get(ready.sessionId);
      const intent: HostIntent = authoritative ?? { sessionId: ready.sessionId, epoch: ready.epoch, file: ready.file, cwd: ready.cwd, desired: "running", suspended: null, moveId: null };
      if ((await owner(root, intent, system)).kind !== "live") return false;
      const lock = await inspectIdLock(join(root, "herdr"), ready.sessionId);
      if (ready.origin === "hub-operation" && lock?.operationId !== ready.opId) return false;
      if (ready.origin === "box-local") {
        const origin = readLocal<BoxLocalOrigin>(runtime.db, "participant-origin", ready.sessionId);
        if (!origin || origin.pid !== lock?.identity.pid || origin.startIdentity !== lock.identity.startIdentity) return false;
      }
      const before = await client.identity(), terminal = await client.get(ready.terminal as TerminalAddress), after = await client.identity();
      return before.coreId === ready.core && after.coreId === ready.core && terminal.state === "live";
    } });
  } finally { await hc?.dispose(); runtime.close(); }
}

export function participantCaptureReady(root: string, machineId?: string): boolean {
  const file = join(root, "spider.db"); assertTestConfigPath(file);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
    const db = openDbReadOnly(file); if (!db) return false;
    try {
      const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: unknown } | undefined;
      return typeof meta?.machine_id === "string" && Boolean(meta.machine_id) && participantCaptureInitialized(db, machineId ?? meta.machine_id, "global");
    } finally { db.close(); }
  } catch { return false; }
}
export async function runLockedSupervisor(input: {
  root: string; identity: ProcessIdentity; probe(pid: number): Promise<ProcessProbe>;
  supervisor: { start(): void; stop(): Promise<void> }; intercom?: IntercomLifecycle;
}): Promise<{ stop(): Promise<void> }> {
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  let ready!: () => void, fail!: (error: unknown) => void;
  const started = new Promise<void>((done, reject) => { ready = done; fail = reject; });
  const lock = withProcessLock(join(input.root, "roam"), "roam-supervisor", async () => {
    let supervisorStarted = false;
    try {
      await input.intercom?.start();
      supervisorStarted = true; input.supervisor.start();
      ready(); await held;
    } finally {
      try { if (supervisorStarted) await input.supervisor.stop(); } finally { await input.intercom?.stop(); }
    }
  }, { identity: input.identity, probe: input.probe, timeoutMs: 100 });
  void lock.catch(fail);
  await started;
  let stopping: Promise<void> | undefined;
  return { stop() { return stopping ??= (async () => { release(); await lock; })(); } };
}

export function createProductionSupervisorConnection(input: { root: string; config: import("./contracts").RoamConfig; globalDb: import("@spider/db-core").Db;
  transport: import("./contracts").Transport; stopSessions(): Promise<void> }): NonNullable<import("./supervisor").SupervisorPorts["connection"]> {
  const { config, globalDb } = input;
  return { machineId: config.machineId, stopSessions: input.stopSessions, async sync() { /* Boxes never initiate metadata replication. */ }, async handshake() {
    if (readLocal(globalDb, "supervisor-revoked", config.machineId)) return { kind: "retire-only", reason: "machine-revoked", machineId: config.machineId };
    // The hub pushes revocation durably. An offline hub never stops an active home.
    return { kind: "accepted", reason: "ok", machineId: config.machineId };
  } };
}

export async function startProductionSupervisor(root: string, options: { system?: SupervisorSystemPorts; clock?: Clock;
  intercomLocalPorts?: Omit<LocalPairPorts, "enrollBridge" | "inspectBridge" | "inspectFence"> } = {}): Promise<CoreBoundSupervisor> {
  assertBoxEnrollment(readLocalIdentity(root));
  return startCoreBoundSupervisor(readSupervisorCorePin(root), process.env, coreState => startEnrolledSupervisor(root, { ...options, coreState }), options.clock);
}

async function startEnrolledSupervisor(root: string, options: { coreState: SupervisorCore; system?: SupervisorSystemPorts; clock?: Clock;
  intercomLocalPorts?: Omit<LocalPairPorts, "enrollBridge" | "inspectBridge" | "inspectFence"> }): Promise<{ stop(): Promise<void> }> {
  const enrolled = readLocalIdentity(root);
  assertBoxEnrollment(enrolled);
  const platform = options.intercomLocalPorts;
  if (platform && (platform.root !== root || platform.machineId !== enrolled.machineId)) throw new Error("machine-mismatch");
  if (!participantCaptureReady(root, enrolled.machineId)) {
    let active: { stop(): Promise<void> } | undefined, closed = false, checking: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (closed || checking || active) return;
      checking = (async () => { const current = readLocalIdentity(root); assertBoxEnrollment(current); if (participantCaptureReady(root, current.machineId)) active = await startEnrolledSupervisor(root, options); })()
        .catch(() => undefined).finally(() => { checking = undefined; });
    }, 1000);
    return { async stop() { closed = true; clearInterval(timer); await checking; await active?.stop(); } };
  }
  const runtime = openLocalRuntime(root);
  let dispose: (() => Promise<void>) | undefined;
  try {
    assertBoxEnrollment(runtime.config);
    if (!options.system && process.platform !== "linux") throw new Error("hosting-platform-unsupported");
    const herdr = loadHerdrConfig(root), system = options.system ?? productionSupervisorSystem(root, runtime.config.machineId);
    const identity = await system.inventory.probe(process.pid);
    if (identity.kind !== "live") throw new Error("process-identity-unavailable");
    const core = options.coreState.identity;
    const env: Readonly<NodeJS.ProcessEnv> = Object.freeze({ ...options.coreState.env, HC_SESSION: core.sessionNamespace, HC_SOCKET: core.socket,
      SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: herdr.agentDirectory });
    const hc = createProductionLocalExactHc({ binary: options.coreState.pin.binary, env, probe: pid => system.inventory.probe(pid) }); dispose = () => hc.dispose();
    const eventClient = createHcClient({ binary: options.coreState.pin.binary, env });
    dispose = async () => { await Promise.all([hc.dispose(), eventClient.dispose()]); };
    const clock = options.clock ?? { now: () => Date.now(), later(ms: number, fn: () => void) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } };
    const diagnostics = async (intent: HostIntent): Promise<readonly Diagnostic[]> => {
      try {
        const auth = readPrivateBytes(herdr.agentDirectory, "auth.json", runtime.config.limits.agentBytes);
        if (!auth) throw new Error("missing-auth");
        try { const parsed = JSON.parse(auth.toString("utf8")); if (!parsed || typeof parsed !== "object" || !Object.keys(parsed).length) throw new Error("missing-auth"); }
        finally { auth.fill(0); }
        const file = await readFile(intent.file); if (!file.length) throw new Error("session-file-invalid");
        return [];
      } catch { return [{ severity: "block", reason: "Hosting prerequisites need review", repairCommand: null }]; }
    };
    const authority = createRunningIntentAuthority(runtime.db);
    const stop = createBoundedStop({ now: clock.now, async stopToken(id) { return authority.stopToken(id); },
      async observe(id) {
        const intent = await authority.get(id);
        return intent?.desired === "stopped" ? owner(root, intent, system) : { kind: "uncertain" };
      },
      signal(pid, signal) { process.kill(pid, signal); },
    });
    const hosting = { db: runtime.db, journal: runtime.journal, authority, intents: createIntentStore(root),
      machineId: runtime.config.machineId, hubMachineId: runtime.config.hubMachineId,
      // Owner liveness is probed separately; every inspection must classify the execution terminal.
      live: async () => false, terminalOutcome: createNativeHostingOutcomeReader(eventClient) };
    const stopSessions = () => retireParticipantSessions(runtime.agent, stop.stop);
    const recoveryTransport = createTransport({ binary: options.coreState.pin.binary, env, enrolled: runtime.config.peers });
    const connection = createProductionSupervisorConnection({ root, config: runtime.config, globalDb: runtime.db, transport: recoveryTransport, stopSessions });
    async function observeOwner(intent: HostIntent): Promise<Probe> {
      const observed = await owner(root, intent, system);
      if (observed.kind !== "live") return observed;
      try {
        const stored = readLocal<unknown>(runtime.db, "participant-ready", intent.sessionId);
        if (!stored) return observed;
        const ready = parseReadiness(stored), lock = await inspectIdLock(join(root, "herdr"), intent.sessionId);
        if (ready.sessionId !== intent.sessionId || ready.epoch !== intent.epoch || ready.file !== intent.file || ready.cwd !== intent.cwd ||
            ready.core !== core.coreId || !lock || lock.pendingOperationId !== null || lock.identity.pid !== observed.identity.pid ||
            lock.identity.startIdentity !== observed.identity.startTime) return observed;
        if (ready.origin === "hub-operation") {
          if (lock.operationId !== ready.opId || JSON.stringify(readReadiness(runtime.journal, ready.opId)) !== JSON.stringify(ready)) return observed;
        } else {
          const origin = readLocal<BoxLocalOrigin>(runtime.db, "participant-origin", intent.sessionId);
          if (ready.machineId !== runtime.config.machineId || !origin || origin.stopped || origin.pid !== lock.identity.pid ||
              origin.startIdentity !== lock.identity.startIdentity) return observed;
        }
        const before = await eventClient.identity();
        const terminal = await eventClient.get(ready.terminal as TerminalAddress, { timeoutMs: runtime.config.limits.controlMs });
        const after = await eventClient.identity();
        if (before.coreId !== ready.core || after.coreId !== ready.core || terminal.address !== ready.terminal || terminal.state !== "live" ||
            terminal.labels["spider.kind"] !== "session" || terminal.labels["spider.session"] !== intent.sessionId ||
            terminal.labels["spider.machine"] !== runtime.config.machineId || terminal.labels["spider.roam.epoch"] !== String(intent.epoch) ||
            ready.origin === "hub-operation" && terminal.labels["spider.roam.operation"] !== ready.opId) return observed;
        const confirmed = await owner(root, intent, system);
        if (confirmed.kind === "live" && confirmed.identity.bootId === observed.identity.bootId && confirmed.identity.pid === observed.identity.pid &&
            confirmed.identity.startTime === observed.identity.startTime && JSON.stringify(readLocal(runtime.db, "participant-ready", intent.sessionId)) === JSON.stringify(stored))
          rememberHerdrPlacement(runtime.db, intent.sessionId, terminal.labels, true);
      } catch { /* Placement is best effort; a failed lookup must not change owner liveness. */ }
      return observed;
    }
    const supervisor = createParticipantSupervisor({ root, agent: runtime.agent, clock, diagnostics, connection, paused: () => !admitDeploy(root, "work"),
      pauseGeneration: () => readPauseGeneration(root),
      async identityCurrent() { const current = readLocalIdentity(root); return current.role === "box" && current.machineId === runtime.config.machineId && current.hubMachineId === runtime.config.hubMachineId && participantCaptureReady(root, current.machineId); },
      events: createSupervisorEvents(runtime.db.raw.name, eventClient),
      async beforeInspect(sessionId) { await observeHosting({ ...hosting, sessionId }); },
      owner: observeOwner,
      async launch(intent, operationId, mode, beforeSpawn: LaunchInvocation["beforeSpawn"] = async () => "pending", pauseGeneration?: number) {
        const generation = pauseGeneration ?? readPauseGeneration(root);
        if (generation === null || readPause(root) !== null) return { code: 3, reason: "maintenance-paused", operationId, home: null, epoch: intent.epoch, repairCommand: null, value: null };
        const currentCore = await hc.coreId(new AbortController().signal);
        const bytes = await readFile(intent.file), absolutePi = env.SPIDER_ROAM_PI;
        if (!absolutePi || !isAbsolute(absolutePi)) throw new HerdrError("provisioned-pi-unavailable", "The provisioned pi is unavailable");
        const durableHc = withDurablePlacement(hc, runtime.db);
        const launchHc: LocalExactHc = { ...durableHc, run: (request, observer) =>
          withSupervisorSpawnAdmission(root, generation, () => durableHc.run(request, observer)) };
        const adapter = createExactLaunchAdapter({ journal: runtime.journal, hc: launchHc,
          clock: { now: clock.now, async wait(ms, signal) { await new Promise<void>((done, reject) => { const timer = setTimeout(done, ms); signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true }); }); } },
          base: { leases: system.inventory.leases, processInventory: system.inventory, processIdentity: { pid: process.pid, startIdentity: identity.startIdentity },
            env, machineId: runtime.config.machineId, core: { coreId: currentCore, session: env.HC_SESSION ?? "", socket: env.HC_SOCKET ?? "" },
            bootId: system.bootId, limits: system.limits, shell: system.shell ?? "/bin/sh", sessionBytes: runtime.config.limits.sessionBytes } });
        let launched: Awaited<ReturnType<typeof adapter.launch>>;
        try {
          if (readPause(root) !== null) return { code: 3, reason: "maintenance-paused", operationId, home: null, epoch: intent.epoch, repairCommand: null, value: null };
          launched = await adapter.launch({ sessionId: intent.sessionId, file: intent.file, cwd: intent.cwd, epoch: intent.epoch, moveId: intent.moveId,
            pi: absolutePi, sha256: createHash("sha256").update(bytes).digest("hex"), operationId }, { mode: mode === "initial" ? "fresh" : "reconcile", beforeSpawn });
        } catch (error) {
          let beforeReadiness = false;
          try { beforeReadiness = !readReadiness(runtime.journal, operationId); } catch { /* Missing diagnostic evidence does not alter the launch error. */ }
          if (beforeReadiness) {
            const launchExit = await recordedLaunchExit(runtime.journal, hc, eventClient, intent, operationId, runtime.config.machineId);
            const cause = error && typeof error === "object" && "code" in error ? safeCauseCode(error.code) : undefined;
            throw Object.assign(new Error("Participant launch failed"), { code: cause ?? "launch-unavailable",
              launchExit: launchExit ?? { exitStatus: "exit-status-unavailable" } });
          }
          throw error;
        }
        if ("kind" in launched && launched.kind === "adopted-exited") {
          const beforeReadiness = !readReadiness(runtime.journal, operationId);
          const launchExit = beforeReadiness ? await recordedLaunchExit(runtime.journal, hc, eventClient, intent, operationId, runtime.config.machineId) : undefined;
          return { code: 1, reason: "adopted-exited", operationId, home: null, epoch: intent.epoch, repairCommand: null, value: null,
            ...(beforeReadiness ? { launchExit: launchExit ?? { exitStatus: "exit-status-unavailable" } } : {}) };
        }
        try {
          const reply = runtime.journal.read(operationId).filter(row => row.action === "exact-terminal").at(-1);
          const terminal = reply?.result.terminalId;
          if (typeof terminal === "string" && "pid" in launched) {
            const row = await invokeCoreCli(options.coreState.pin.binary,["get",terminal,"--json"],env,runtime.config.limits.replyBytes,undefined,{timeoutMs:runtime.config.limits.controlMs}) as {address?:unknown;state?:unknown;pid?:unknown};
            const lock = await inspectIdLock(join(root,"herdr"),intent.sessionId), process = await system.inventory.probe(launched.pid);
            if (row.address === terminal && row.state === "live" && row.pid === launched.pid &&
                lock && lock.identity.pid === launched.pid && lock.identity.startIdentity === launched.startIdentity && lock.pendingOperationId === null &&
                process.kind === "live" && process.startIdentity === launched.startIdentity && await hc.coreId(new AbortController().signal) === currentCore)
              await removeRestoredShells({sessionId:intent.sessionId,replacement:terminal,coreId:currentCore,
                core:()=>hc.coreId(new AbortController().signal),
                invoke:argv=>invokeCoreCli(options.coreState.pin.binary,argv,env,runtime.config.limits.replyBytes,undefined,{timeoutMs:runtime.config.limits.controlMs}),
                inspection:localShellInspection});
          }
        } catch { process.stderr.write("Roaming could not inspect restored terminals for cleanup.\n"); }
        const ready = readReadiness(runtime.journal, operationId);
        return { code: ready ? 0 : 3, reason: ready ? "ready" : "readiness-pending", operationId, home: null, epoch: intent.epoch, repairCommand: null, value: ready };
      },
      stop: stop.stop, cancelStop: stop.cancel,
      async confirmExit(previous) {
        const current = await system.inventory.probe(previous.pid);
        return current.kind === "absent" || current.kind === "live" && current.startIdentity !== previous.startTime;
      },
      async notify() { /* Suspension is persisted by the supervisor and collected by the hub observer. */ },
    });
    if (platform && platform.machineId !== runtime.config.machineId) throw new Error("machine-mismatch");
    const localPorts = platform && { machineId: platform.machineId, root: platform.root, home: platform.home, node: platform.node,
      ssh: platform.ssh, keygen: platform.keygen, keyscan: platform.keyscan, sshUser: platform.sshUser, recipe: platform.recipe,
      systemctl: platform.systemctl, run: platform.run, process: platform.process, cgroup: platform.cgroup };
    const direct = runtime.config.intercom.routes.filter(route => route.kind === "direct").map(route => route.peer);
    const machineIntercom = runtime.config.intercom.enabled ? createMachineIntercom({ root, globalDb: runtime.db, config: runtime.config, roamingEnabled: () => readLocalIdentity(root).enabled,
      ...machineMoveEvidence({ db: runtime.db, config: runtime.config, journal: openFreezeJournal(join(root, "roam", "journal.db")), transport: createTransport({ binary: options.coreState.pin.binary, env, enrolled: runtime.config.peers }) }),
      agentDir: herdr.agentDirectory, clock, env, directPeers: direct, transport: createTransport({ binary: options.coreState.pin.binary, env, enrolled: direct }),
      ...createProductionIntercomMaintenance({ root, config: runtime.config, binary: options.coreState.pin.binary, env, localPorts }) }) : undefined;
    const intercom = supervisorRetirementLifecycle(root, runtime.config, stopSessions, pendingHandoffLifecycle(root, createPendingHandoffControl({ root: join(root, "herdr"), journal: runtime.journal,
      authority, inventory: system.inventory, identity: { pid: process.pid, startIdentity: identity.startIdentity }, bootId: system.bootId }), machineIntercom));
    const running = await runLockedSupervisor({ root, supervisor, intercom,
      identity: { pid: process.pid, startIdentity: identity.startIdentity }, probe: pid => system.inventory.probe(pid) });
    let stopping: Promise<void> | undefined;
    return { stop() { return stopping ??= (async () => { try { await running.stop(); } finally { await dispose?.(); runtime.close(); } })(); } };
  } catch (error) { await dispose?.(); runtime.close(); throw error; }
}
