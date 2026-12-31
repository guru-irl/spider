import { assertLedgerArrival, assertSeeded, LedgerRefusal } from "./ledger-gate";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, relative, isAbsolute, sep } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lstat, realpath, stat } from "node:fs/promises";
import { getBinding, openDbReadOnly, projectRoot, type Db } from "@spider/db-core";
import type { StoreKey } from "@spider/db-core/roam/types";
import { realpathSync, statSync, watch } from "node:fs";
import { openLinkedStore } from "@spider/db-core/roam/store-links";
import { assertPinnedMoveLinks, contextStoreLinks, localContextPlacement } from "./context-placement";
import { discoverOrdinarySource } from "./ordinary-source";
import { parseLocationStores, recordLocation } from "@spider/db-core/roam/catalog";
import { rememberHerdrPlacement, withDurablePlacement } from "./herdr-placement";
import { localShellInspection, removeRestoredShells, shellProgram, type ShellInspection } from "./restored-shell";
import { convertedLegacyArrival } from "./context-cutover";
import { localRecordRows, readManagedPlacementValue, safePid, writeLocalRecord } from "./local-records";
import { openRoamPathReadOnly, openRoamStoreReadOnly } from "@spider/db-core/roam/reads";
import { inspectSession, SessionNoteError } from "../session-file";
import { readPause, readPauseGeneration, withAdmission } from "../maintenance";
import { readAdmission } from "../deploy-admission";
import { seedSession, enableMemoryCapture } from "@spider/db-core/roam/seed";
import { validateRoamLayout } from "@spider/db-core/roam/layout";
import { assertLocalUnprovedRows, isUnprovedSeed, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { createStorePort } from "../stores";
import { parseLegacyPlacement, parsePlacement, readLocalArrival, object, text, readInstalledPlacement, recordStartupSpawn, errorDiagnostic, type Diagnostic } from "./journal";
import { homedir } from "node:os";
import { setImmediate as yieldTurn, setTimeout as delay } from "node:timers/promises";
import { inspectIdLock, removeStaleIdLock, bootIdChanged, localBootId, type IdLockObservation } from "@spider/herdr/sessions/id-lock";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { carryPlacement, safeLaunchEnvironment, type PiSpawnRequest } from "@spider/herdr/sessions/launcher";
import { HERDR_KINDS, type CoreIdentity, type SessionId as HerdrSessionId } from "@spider/herdr/contracts";
import { invokeCli, observeCoreIdentity } from "@spider/herdr/client/hc";
import { hubCoreSelection } from "../launchd";
import { loadHerdrConfig } from "../host-config";
import type { Operation, Clock } from "../contracts";
import { createLocalExactHc, resolveParticipantPi } from "../launcher";
import { decodeManagedHome, readManagedHome, sameManagedHome } from "./home";
import { createLocalStop, isAuxiliaryTerminalKind, queueStopMode, readinessDeadline, terminalMayOwnSession, transcriptWorkMs, type ReadinessDeadline } from "./local-stop";
import { MoveRefusal } from "./logical-path";
import { finalizeContextArrival, isBusyArrivalRead, readArrivalThrough, verifyInstalledArrivalStores } from "./transfer";
import type { StopMode, StopObservation } from "./session-stop-types";
import { relocateStopCheckFailed } from "../journal";
import { requestSessionControl } from "../session-socket";
import { arrivalState, START_REPLY_PENDING } from "./types";
import type { ArrivalFinalizer, MovingHome, RelocateAdapterOptions, RelocateHome, RunningHome, SessionId, SessionOwner, SessionPlacement, SessionMachinePorts, SettledHome, StoppedHome, SupervisorEntry, V0RefusalCode, V0Result, LegacySessionPlacement, PlacementV1 } from "./types";
import { refusal } from "./remote";
import { insideDirectory, isPiTitle, localProcessTree, localGroupBlockers, locklessPiInCheckout, processName, type SessionProcessTree, type StopTreeCheck } from "./local-process";
import { contextWriterBlockers, localWriterBlockers } from "./local-writers";
import { piLaunchArgv, toolPath } from "./launch-environment";

class LaunchNotIssued extends Error {
  constructor(cause: unknown) { super("Native launch was not issued", { cause }); this.name = "LaunchNotIssued"; }
}

type LocalLaunch = { sessionId: string; machineId: string; epoch: number; cwd: string; file: string };
type LocalTerminal = { terminal: string; state: "live" | "finished"; pid: number | null; owned?: true; labelled?: true; plainShell?: true; kind?: string; labels?: unknown; launch?: LocalLaunch };
export type LocalDurableTerminal = { pid: number; core: CoreIdentity; identity: string; createdAt: number };
function finishedTerminal(terminal: string, row: Record<string,unknown>): LocalTerminal {
  const signaled = Number.isSafeInteger(row.signal) && (row.signal as number) > 0;
  if (row.reason === "exited" && !Number.isSafeInteger(row.exit_code) && !signaled) throw new Error("Invalid terminal exit");
  // Restart and other non-exit reasons need not carry exit data. A retained
  // finished row cannot identify a live owner, even if it still has a PID.
  return {terminal,state:"finished",pid:null};
}
type ShutdownResult = { delivered: boolean; code?: number; reason?: string; transport?: Diagnostic };
type StopTrace = { shutdown?: ShutdownResult; fallback?: "delivered" | "ESRCH" | { code: Diagnostic["code"] } };
type StopCheckDiagnostic = Diagnostic & StopTrace & { substep: string; at: number; pid: number | null; startIdentity: string | null };

export interface LocalIO {
  inspect(sessionId: string): Promise<IdLockObservation | null>;
  probe(pid: number, readStartedAt?: boolean): Promise<{kind:"absent"}|{kind:"unknown"}|{kind:"live";startIdentity:string;pi:boolean;startedAt?:number}>;
  removeStaleLock(sessionId: string): Promise<void>;
  cleanup?(sessionId: string, replacement: string, terminalPid: number): Promise<void>;
  tree(pid: number, stop?: StopTreeCheck): Promise<SessionProcessTree>;
  groupBlockers(groups: readonly number[]): Promise<readonly string[]>;
  writerBlockers(sessionId: SessionId, placement?: SessionPlacement, requireCheckout?: boolean, exactSession?: "reserved-id", purpose?: "start"): Promise<readonly string[]>;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void>;
  shutdown(operation: Operation, timeoutMs?: number): Promise<ShutdownResult>;
  bootId?(): Promise<string>;
  fileLease?(file: string): Promise<{ pid: number; startIdentity: string; bootId?: string } | null>;
  pause(ms: number): Promise<void>;
  terminals(sessionId: string, admittedPid?: number, includeLaunch?: boolean, stop?: { timeoutMs: number; signal?: AbortSignal }): Promise<readonly LocalTerminal[]>;
  durableTerminal?(address: string, directory: string, timeoutMs: number): Promise<LocalDurableTerminal | null>;
  launch(request: {home:RunningHome;placement:SessionPlacement}, beforeSpawn?: () => Promise<void>, readinessRemaining?: () => number,
    admitSpawn?: (spawn: () => Promise<{terminal:string}>) => Promise<{terminal:string}>): Promise<{terminal:string}>;
}
export function exactHome(a: RelocateHome | null, b: RelocateHome): boolean {
  return !!a && a.sessionId === b.sessionId && a.machineId === b.machineId && a.epoch === b.epoch && a.state === b.state && a.destination === b.destination && a.moveId === b.moveId;
}
function sameOwner(a: IdLockObservation | null, b: IdLockObservation): boolean {
  return !!a && a.identity.pid === b.identity.pid && a.identity.startIdentity === b.identity.startIdentity && a.bootId === b.bootId && a.pendingOperationId === b.pendingOperationId;
}
export async function terminateLocalPi(pid: number, birth: string, io: Pick<LocalIO, "probe" | "signal">,
  authorized: () => Promise<boolean>, expired: () => boolean): Promise<"delivered" | "ESRCH" | "drift" | "expired"> {
  if (!safePid(pid) || !await authorized()) return "drift";
  const current = await io.probe(pid);
  if (current.kind !== "live" || !current.pi || current.startIdentity !== birth) return "drift";
  if (expired()) return "expired";
  try { await io.signal(pid, "SIGTERM"); return "delivered"; }
  catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ESRCH") return "ESRCH";
    throw error;
  }
}
export async function probeLocalProcess(pid: number, readStartedAt = false): ReturnType<LocalIO["probe"]> {
  let startIdentity: string | null;
  try { startIdentity = processStartIdentity(pid); }
  catch { return {kind:"unknown"}; }
  if (startIdentity === null) return {kind:"absent"};
  try {
    if (!readStartedAt) {
      const comm = execFileSync("ps",["-p",String(pid),"-o","comm="],{encoding:"utf8",timeout:1000}).trim();
      return {kind:"live",startIdentity,pi:isPiTitle(comm)};
    }
    const output = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart=", "-o", "comm="], {
      encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    }).trim();
    const fields = /^(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})[ \t]+(.+)$/.exec(output);
    if (!fields || processStartIdentity(pid) !== startIdentity) return {kind:"unknown"};
    const startedAt = Date.parse(`${fields[1]} UTC`);
    if (!Number.isSafeInteger(startedAt)) return {kind:"unknown"};
    return {kind:"live",startIdentity,pi:isPiTitle(fields[2]),startedAt};
  } catch {
    try { return processStartIdentity(pid) === startIdentity ? {kind:"unknown"} : {kind:"absent"}; }
    catch { return {kind:"unknown"}; }
  }
}
/** HC selection is local. No inherited terminal, remote target, or lease survives. */
export function localLaunchEnvironment(env: Readonly<NodeJS.ProcessEnv> = process.env): NodeJS.ProcessEnv {
  const core = hubCoreSelection(env);
  const clean = safeLaunchEnvironment(env);
  for (const key of Object.keys(clean)) if (/^(HC_|PI_|SPIDER_)/.test(key) || key === "NODE_OPTIONS") delete clean[key];
  clean.PI_SUBAGENT_CHILD = "0";
  clean.HC_SESSION = core.session;
  clean.HC_SOCKET = core.socket;
  clean.PI_CODING_AGENT_DIR = env.PI_CODING_AGENT_DIR ?? join(homedir(),".pi","agent");
  clean.PATH = toolPath(env.PATH,process.execPath);
  return clean;
}
export function localHerdrConnection(root: string, base: Readonly<NodeJS.ProcessEnv> = process.env): {binary:string;env:NodeJS.ProcessEnv} {
  let config;
  try { config = loadHerdrConfig(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const binary = base.SPIDER_ROAM_HC || config?.core.binary || "hc";
  if (base.SPIDER_ROAM_HC && !isAbsolute(binary)) throw new Error("The configured hc executable must have an absolute path");
  const env = {...localLaunchEnvironment({...base,PI_CODING_AGENT_DIR:base.PI_CODING_AGENT_DIR || config?.agentDirectory}),SPIDER_GLOBAL_ROOT:root};
  return {binary,env};
}
export function createLocalIO(options: RelocateAdapterOptions, shellInspection: ShellInspection = localShellInspection): LocalIO {
  const lockRoot = join(options.root,"herdr");
  const {binary,env} = localHerdrConnection(options.root);
  const pi = resolveParticipantPi(process.env);
  const hc = withDurablePlacement(createLocalExactHc({
    coreId: async signal => (await observeCoreIdentity(binary,env,{signal})).coreId,
    invoke:(argv,signal)=>invokeCli(binary,argv,env,options.limits.replyBytes,undefined,{signal}),
    invokeTracked:(argv,launchEnv)=>invokeCli(binary,argv,launchEnv,options.limits.replyBytes,undefined,{timeoutMs:options.limits.launchMs}),
  }), options.globalDb);
  return {
    inspect:id=>inspectIdLock(lockRoot,id),probe:probeLocalProcess,
    tree:localProcessTree,groupBlockers:localGroupBlockers,
    async writerBlockers(id, placement, requireCheckout, exactSession, purpose) {
      const scope = { lockRoot, sessionId: id };
      async function piWriters(checkout: string, file: string | null | undefined): Promise<readonly string[]> {
        if (exactSession !== "reserved-id") return locklessPiInCheckout(checkout, scope);
        // The caller already exclusively owns this session's ID lock. A
        // shared or unreadable cwd does not connect any other Pi to this ID.
        if (!file) return [];
        const lease = await createSessionLeases(lockRoot).get(file);
        if (!lease || lease.bootId && bootIdChanged(lease.bootId, await localBootId())) return [];
        return processStartIdentity(lease.pid) === lease.startIdentity ? [`PID ${lease.pid} (pi)`] : [];
      }
      const saved = placement ? undefined : readManagedPlacementValue(options.globalDb, id);
      const known = placement ?? (saved === undefined ? undefined : parsePlacement(saved));
      if (known?.version === 1) return [...await piWriters(known.cwd, known.file), ...await contextWriterBlockers(known, options, purpose)];
      const row = known ? undefined : options.globalDb.prepare("SELECT file,cwd,stores_json FROM roam_locations WHERE session_id=?").get(id) as {file:string|null;cwd:string|null;stores_json:string} | undefined;
      const cwd = known?.cwd ?? row?.cwd;
      if (!cwd && options.config.role === "hub") {
        const source = await discoverOrdinarySource(id,options);
        if (source.ok) return [...await piWriters(source.value.root, source.value.placement.file), ...await localWriterBlockers(id,source.value.root,source.value.placement.stores,options,purpose)];
        if (requireCheckout) throw new Error("The ordinary checkout could not be verified");
      }
      if (!cwd) {
        if (requireCheckout || known || row && (row.file !== null || row.cwd !== null)) throw new Error("The session has no verifiable checkout");
        // Replication can catalog rows before the first local checkout exists.
        if (row) parseLocationStores(JSON.parse(row.stores_json),{allowEmpty:true});
        return [];
      }
      const root = (await options.git.run(cwd,["git","rev-parse","--show-toplevel"])).toString().trim();
      if (!isAbsolute(root)) throw new Error("The session checkout could not be verified");
      const checkout = await realpath(root);
      if (!insideDirectory(checkout,await realpath(cwd))) throw new Error("The working directory is outside the checkout");
      const stores = known?.stores ?? (row ? parseLocationStores(JSON.parse(row.stores_json)) : []);
      return [...await piWriters(checkout, known?.file ?? row?.file), ...await localWriterBlockers(id,checkout,stores,options,purpose)];
    },
    removeStaleLock: id => removeStaleIdLock(lockRoot, id, probeLocalProcess),
    async signal(pid, signal) { process.kill(pid,signal); },
    async shutdown(operation, timeoutMs = options.limits.controlMs) {
      try {
        const { code, reason } = await requestSessionControl(join(options.root,"roam","s"), operation, { timeoutMs });
        return { delivered: code === 0, code, reason: errorDiagnostic(new Error(reason)).message };
      } catch (error) { return { delivered: false, transport: errorDiagnostic(error) }; }
    },
    pause:ms=>delay(ms),
    async terminals(id,admittedPid,includeLaunch,stop) {
      const timeoutMs = stop?.timeoutMs ?? options.limits.controlMs;
      async function list(args: readonly string[], pidFilter?: number, labelled = false): Promise<LocalTerminal[]> {
        const reply = await invokeCli(binary,args,env,options.limits.replyBytes,undefined,{timeoutMs, signal: stop?.signal});
        if (!reply || typeof reply !== "object" || !("terminals" in reply) || !Array.isArray(reply.terminals)) throw new Error("Terminal list unavailable");
        return (await Promise.all(reply.terminals.map(async (value: unknown) => {
          if (!value || typeof value !== "object") throw new Error("Invalid terminal");
          const row = value as Record<string,unknown>;
          // Native peer addresses are qualified; their processes are not local.
          if (typeof row.address === "string" && row.address.includes("/")) return null;
          if (typeof row.address !== "string" || !row.address) throw new Error("Invalid terminal address");
          if (row.state !== "live" && row.state !== "finished") {
            const session = row.labels && typeof row.labels === "object" ? (row.labels as Record<string,unknown>)["spider.session"] : undefined;
            const pid = row.pid ?? row.process_id;
            // A newer Herdr state is relevant only to this session's label or lock PID.
            if (!(pidFilter !== undefined && pid === pidFilter) && session !== id && (!labelled || typeof session === "string")) return null;
            throw new Error("Unknown terminal state");
          }
          if (row.state === "finished") return pidFilter === undefined ? finishedTerminal(row.address,row) : null;
          let pid: unknown = row.pid ?? row.process_id ?? null;
          if (pidFilter !== undefined && pid !== null && pid !== pidFilter) return null;
          let labels: unknown = row.labels, detail: Record<string,unknown> | undefined;
          if (pid === null || labels == null || includeLaunch) {
            detail = object(await invokeCli(binary,["get",row.address,"--json"],env,options.limits.replyBytes,undefined,{timeoutMs, signal: stop?.signal}));
            if (detail.address !== row.address) throw new Error("Terminal identity changed");
            if (detail.state === "finished" && "reason" in detail) return pidFilter === undefined ? finishedTerminal(row.address,detail) : null;
            if (detail.state !== "live" || !("pid" in detail)) throw new Error("Terminal identity changed");
            if (pid !== null && detail.pid !== pid) throw new Error("Terminal process changed");
            pid = detail.pid;
            if ("labels" in detail || includeLaunch) labels = detail.labels;
          }
          if (pid !== null && (!Number.isSafeInteger(pid) || (pid as number) <= 0)) throw new Error("Unknown terminal process");
          if (pidFilter !== undefined && pid !== pidFilter) return null;
          const terminal: LocalTerminal = {terminal:row.address,state:"live",pid:pid as number|null};
          const program = shellProgram(detail?.argv);
          const foreground = detail?.foreground && typeof detail.foreground === "object" ? detail.foreground as Record<string, unknown> : null;
          if (pid !== null && program && foreground && foreground.pid === pid && typeof foreground.name === "string" &&
              basename(foreground.name).replace(/^-/, "") === program) terminal.plainShell = true;
          if (includeLaunch && labelled) terminal.labelled = true;
          if (labels && typeof labels === "object") {
            const tags = labels as Record<string,unknown>;
            const kind = tags["spider.kind"];
            if (includeLaunch && typeof kind === "string") { terminal.kind = kind; terminal.labels = tags; }
            // Views and job terminals may share the session label. They are
            // never pi authority; a claim on the ID-lock PID is a conflict.
            if (stop && pid !== admittedPid && isAuxiliaryTerminalKind(kind) && !("spider.roam.epoch" in tags)) return null;
            if (includeLaunch && ("spider.session" in tags || "spider.roam.epoch" in tags || kind === "session")) terminal.labelled = true;
            if (tags["spider.kind"] === "session" && tags["spider.session"] === id && tags["spider.machine"] === options.config.machineId &&
                typeof tags["spider.roam.epoch"] === "string" && /^[1-9]\d*$/.test(tags["spider.roam.epoch"]) &&
                !("spider.roam.operation" in tags)) terminal.owned = true;
            if (includeLaunch && detail && tags["spider.kind"] === "session" && typeof tags["spider.session"] === "string" &&
                typeof tags["spider.machine"] === "string" && typeof tags["spider.roam.epoch"] === "string" &&
                /^[1-9]\d*$/.test(tags["spider.roam.epoch"]) && Number.isSafeInteger(Number(tags["spider.roam.epoch"])) &&
                !("spider.roam.operation" in tags) && typeof detail.cwd === "string" && isAbsolute(detail.cwd) &&
                Array.isArray(detail.argv) && detail.argv.at(-2) === "--session" && typeof detail.argv.at(-1) === "string" && isAbsolute(detail.argv.at(-1))) {
              terminal.launch = {sessionId:tags["spider.session"],machineId:tags["spider.machine"],epoch:Number(tags["spider.roam.epoch"]),cwd:detail.cwd,file:detail.argv.at(-1)};
            }
          }
          return terminal;
        }))).filter(terminal => terminal !== null);
      }
      const tagged = await list(["ls","--all","--json","--label",`spider.session=${id}`],undefined,true);
      if (admittedPid === undefined || tagged.some(terminal=>terminal.pid === admittedPid)) return tagged;
      return [...tagged,...await list(["ls","--json"],admittedPid)];
    },
    async durableTerminal(address, directory, timeoutMs) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(address)) return null;
      const core = await observeCoreIdentity(binary, env, { timeoutMs });
      const row = object(await invokeCli(binary, ["get", address, "--json"], env, options.limits.replyBytes, undefined, { timeoutMs }));
      const { pid, identity, created_ms: createdAt, argv } = row;
      if (row.address !== address || row.state !== "live" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 ||
          typeof identity !== "string" || !identity || typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt <= 0 ||
          !Array.isArray(argv) || argv.length !== 7 || argv[1] !== "--input-type=module" || argv[2] !== "-e" ||
          typeof argv[4] !== "string" || !isAbsolute(argv[4]) || basename(argv[4]) !== "subagent-supervisor.mjs" ||
          argv[5] !== join(directory, "request.json") || argv[6] !== join(directory, "supervisor.log")) return null;
      if (!isDeepStrictEqual(core, await observeCoreIdentity(binary, env, { timeoutMs }))) return null;
      return { pid, core, identity, createdAt };
    },
    async launch({home,placement}, beforeSpawn, readinessRemaining, admitSpawn) {
      let spawn: () => Promise<{terminal:string}>;
      try {
        if (!pi) throw new Error("Pi executable unavailable");
        const controlStarted = performance.now();
        const core = await observeCoreIdentity(binary,env,{timeoutMs:options.limits.controlMs});
        const launchEnv: NodeJS.ProcessEnv = {...env,HC_SESSION:core.sessionNamespace,HC_SOCKET:core.socket};
        const launch = { sessionId: home.sessionId, machineId: home.machineId, homeEpoch: home.epoch };
        // Keep time for the lease, transcript and home checks at the spawn boundary.
        const remaining = Math.max(0, Math.floor(Math.min(options.limits.controlMs - (performance.now() - controlStarted),
          readinessRemaining ? readinessRemaining() - 500 : Infinity)));
        const carried = await carryPlacement(hc.placementLabels && ((sessionId, {signal}) => hc.placementLabels!(sessionId,signal)), home.sessionId, remaining, hc.placementFallback?.(home.sessionId));
        if (!Object.keys(carried).length && home.moveId !== null) {
          const id = digestIdentity(home.sessionId).slice(0, 32);
          carried["herdr.space"] = `sp${id}`;
          carried["herdr.tab"] = `tb${id}`;
        }
        const request: PiSpawnRequest = {sessionId:home.sessionId as unknown as HerdrSessionId,sessionFile:placement.file,cwd:placement.cwd,environment:{agentDirectory:launchEnv.PI_CODING_AGENT_DIR!,extensionArguments:[]},argv:piLaunchArgv(pi,placement.file,launchEnv,launch),env:launchEnv,terminal:{background:true,noNotify:true,outliveParent:true,parent:null,labels:{...carried,"spider.kind":"session","spider.session":home.sessionId,"spider.machine":home.machineId,"spider.roam.epoch":String(home.epoch)}}};
        await beforeSpawn?.();
        spawn = () => hc.run(request,{started(){},exited(){}});
      } catch (error) {
        if (error instanceof MoveRefusal || error instanceof LedgerRefusal) throw error;
        throw new LaunchNotIssued(error);
      }
      return admitSpawn ? admitSpawn(spawn) : spawn();
    },
    async cleanup(sessionId, replacement, terminalPid) {
      const coreId = await hc.coreId(new AbortController().signal);
      const row = object(await invokeCli(binary,["get",replacement,"--json"],env,options.limits.replyBytes,undefined,{timeoutMs:options.limits.controlMs}));
      const labels = object(row.labels);
      if (row.address !== replacement || row.state !== "live" || row.pid !== terminalPid ||
          labels["spider.kind"] !== "session" || labels["spider.session"] !== sessionId ||
          await hc.coreId(new AbortController().signal) !== coreId) return;
      await removeRestoredShells({sessionId,replacement,coreId,
        core:()=>hc.coreId(new AbortController().signal),
        invoke:argv=>invokeCli(binary,argv,env,options.limits.replyBytes,undefined,{timeoutMs:options.limits.controlMs}),inspection:shellInspection});
    },
  };
}

type StopRetryCommand = "relocate" | "set-home --force";
function busy<T>(blockers: readonly string[], retry: StopRetryCommand = "relocate", scope: "session" | "checkout" = "session"): V0Result<T> {
  const unique = new Set(blockers);
  const list = [...unique].filter(item => !item.endsWith(" (pi)") || !unique.has(`${item.slice(0,-1)}; this session)`));
  const shown = list.slice(0,12);
  const more = list.length > shown.length ? `, and ${list.length-shown.length} more` : "";
  const note = scope === "checkout" ? " Close or /reload each listed pi." : "";
  return refusal("session-busy",`Local processes or jobs are still present: ${shown.join(", ")}${more}.${note}`,`Close these, then rerun ${retry}.`);
}
const onlyOtherPis = (blockers: readonly string[] | undefined): boolean =>
  !!blockers?.length && blockers.every(name => /^PID \d+ \(pi(; working folder unavailable)?\)$/.test(name));
/** Another agent's Pi can be starting or exiting in the same folder. Look again for up to ten seconds before refusing a move. */
async function settled<T>(io: LocalIO, clock: Clock, read: () => Promise<T>, blocked: (value: T) => boolean): Promise<T> {
  const until = clock.now() + 10_000;
  let value = await read();
  for (let left = 20; left && blocked(value) && clock.now() < until; left--) { await io.pause(500); value = await read(); }
  return value;
}
function unverifiedStop(retry: StopRetryCommand = "relocate"): V0Result<void> {
  return refusal("stop-check-failed","The local session or its jobs could not be checked safely.",`Close the local pi session and its jobs, then rerun ${retry}.`);
}

/** The home store has already reserved this session's Mac ID. Only observe the checkout, never signal its writers. */
export async function checkMacSourceWriters(id: SessionId, options: RelocateAdapterOptions): Promise<V0Result<void>> {
  try {
    const blockers = await createLocalIO(options).writerBlockers(id, undefined, true, "reserved-id");
    return blockers.length ? busy(blockers, "set-home --force") : {ok:true,value:undefined};
  } catch { return unverifiedStop("set-home --force"); }
}
export function relocationStopTimeout(step: string, pid?: number | null): Extract<V0Result<void>, { ok: false }> {
  return refusal("stop-timeout", `The source did not stop within the readiness deadline. Last step: ${step}${pid ? ` (PID ${pid})` : ""}.`, "Retry Stop to continue from its saved checkpoint.");
}
const terminalName = (t: LocalTerminal): string => t.pid === null ? `terminal ${t.terminal} (PID unavailable)` : `PID ${t.pid} (pi)`;

/** A free lock alone cannot clear an ordinary pi or a detached Spider job. */
export async function stopLocalSession(sessionId: SessionId, moving: MovingHome | null, io: LocalIO, clock: Clock, timeoutMs: number,
  beforeSignal?: () => Promise<V0Result<void> | undefined>, onFailure?: (diagnostic: StopCheckDiagnostic) => void,
  placement?: PlacementV1, time?: ReadinessDeadline): Promise<V0Result<void>> {
  const expired = () => time !== undefined && (time.signal.aborted || !time.remaining());
  let substep = "inspect-lock";
  let target: { pid: number; startIdentity: string | null } | null = null;
  const trace: StopTrace = {};
  function report(error: unknown) {
    try {
      onFailure?.({ substep, at: clock.now(), pid: target?.pid ?? null, startIdentity: target?.startIdentity ?? null,
        ...errorDiagnostic(error), ...trace });
    } catch { /* Diagnostics cannot replace the original refusal. */ }
  }
  function timedOut() {
    const result = relocationStopTimeout(substep, target?.pid);
    report(Object.assign(new Error(result.refusal.message), { code: "ETIMEDOUT" }));
    return result;
  }
  const beforeStep = async () => await beforeSignal?.() ?? (expired() ? timedOut() : undefined);
  try {
    const deadline = clock.now() + timeoutMs;
    if (expired()) return timedOut();
    let observed = await io.inspect(sessionId);
    target = observed?.identity ?? null;
    substep = "probe-owner";
    const holder = observed && await io.probe(observed.identity.pid);
    if (observed && (bootIdChanged(observed.bootId, await (io.bootId ? io.bootId() : localBootId())) ||
        holder?.kind === "absent" || holder?.kind === "live" && holder.startIdentity !== observed.identity.startIdentity)) {
      substep = "claim-stale";
      await io.removeStaleLock(sessionId);
      substep = "inspect-lock";
      observed = await io.inspect(sessionId);
      target = observed?.identity ?? null;
    }
    const lockPid = observed?.identity.pid;
    // Ordinary pi holds the admission lock without managed launch labels.
    // Labels are still required before admission, when a lock cannot prove ownership.
    const admitted = observed?.pendingOperationId === null;
    const admittedOwner = admitted ? observed?.identity : undefined;
    let exiting: LocalTerminal | undefined;
    async function liveTerminals(owner?: typeof admittedOwner) {
      const terminals = await io.terminals(sessionId, admittedOwner?.pid, true, time && { timeoutMs: Math.max(1, time.remaining()), signal: time.signal });
      const live: LocalTerminal[] = [];
      for (const t of terminals) {
        if (t.state !== "live") continue;
        if (exiting && t.terminal === exiting.terminal && t.pid === exiting.pid ||
            await terminalMayOwnSession(sessionId, t, io, owner)) live.push(t);
      }
      return live;
    }
    substep = "list-terminals";
    const live = await liveTerminals(admittedOwner);
    const terminal = lockPid !== undefined
      ? live.find(t=>t.pid === lockPid && (admitted || t.owned))
      : live.length === 1 && live[0].owned ? live[0] : undefined;
    if (observed && !terminal && (!admitted || live.length)) return busy([`PID ${observed.identity.pid} (pi)`]);
    const pid = lockPid ?? terminal?.pid ?? null;
    substep = "probe-owner";
    if (pid !== null && target?.pid !== pid) target = { pid, startIdentity: null };
    const p = pid === null ? null : await io.probe(pid);
    if (pid !== null && p && p.kind !== "absent") {
      const address = terminal?.terminal;
      if (!safePid(pid) || p.kind !== "live" || !p.pi || observed && p.startIdentity !== observed.identity.startIdentity) return busy([`PID ${pid} (pi)`]);
      const root = {pid,startIdentity:p.startIdentity,command:"pi"};
      const expectedLock = (held: IdLockObservation | null): boolean => observed ? sameOwner(held,observed)
        : !held || held.identity.pid === pid && held.identity.startIdentity === root.startIdentity && held.pendingOperationId === null;
      // A blocked v0 admission can release its lock and leave pi in the
      // terminal. In that case both labels and the process must still match.
      async function authorized(): Promise<boolean> {
        if (!observed) {
          const matches = await liveTerminals();
          if (matches.length !== 1 || !matches[0].owned || matches[0].terminal !== address || matches[0].pid !== pid) return false;
        }
        return expectedLock(await io.inspect(sessionId));
      }
      async function stillOwned(): Promise<boolean> {
        if (!await authorized()) return false;
        const state = await io.probe(root.pid);
        return state.kind === "live" && state.pi && state.startIdentity === root.startIdentity;
      }
      target = root;
      substep = "read-tree";
      let {descendants:children,groups} = await io.tree(pid, moving ? { verifyAncestry: true } : undefined);
      if (moving && children.some(child => child.ancestryVerified === false)) {
        const retry = await io.tree(pid, { verifyAncestry: true });
        children = [
          ...children.map(child => child.ancestryVerified === false
            ? retry.descendants.find(next => next.pid === child.pid && next.startIdentity === child.startIdentity && next.ancestryVerified !== false) ?? child
            : child),
          ...retry.descendants.filter(next => !children.some(child => child.pid === next.pid && child.startIdentity === next.startIdentity)),
        ];
        groups = [...new Set([...groups, ...retry.groups])];
      }
      substep = "recheck-owner";
      if (!await stillOwned()) return busy([processName(root)]);
      // Preflight every descendant before signalling any. Recheck each target
      // because an earlier signal can end a relative or its PID can be reused.
      const liveChildren: Array<SessionProcessTree["descendants"][number]> = [];
      substep = "preflight-children";
      for (const child of children) {
        target = child;
        const member = await io.probe(child.pid);
        if (member.kind === "unknown") return busy([processName(child)]);
        if (member.kind === "live" && member.startIdentity === child.startIdentity) {
          if (child.ancestryVerified === false) return busy([processName(child)]);
          liveChildren.push(child);
        }
      }
      const canEscalate: typeof liveChildren = [];
      substep = "signal-children";
      for (const child of liveChildren) {
        target = child;
        const member = await io.probe(child.pid);
        if (member.kind === "unknown") return busy([processName(child)]);
        if (member.kind !== "live" || member.startIdentity !== child.startIdentity) continue;
        if (time && !await stillOwned()) return busy([processName(root)]);
        { const blocked = await beforeStep(); if (blocked) return blocked; }
        try {
          await io.signal(child.pid,"SIGTERM");
          if (moving && safePid(child.pid) && !member.pi && !isPiTitle(child.command)) canEscalate.push(child);
        } catch (error) { if ((error as NodeJS.ErrnoException | null)?.code !== "ESRCH") throw error; }
      }
      target = root;
      if (observed && moving) {
        substep = "shutdown";
        if (time && !await stillOwned()) return busy([processName(root)]);
        { const blocked = await beforeStep(); if (blocked) return blocked; }
        const operation: Operation = {id:`${moving.moveId}-shutdown`,machineId:moving.machineId,expectedEpoch:moving.epoch,kind:"session-shutdown",args:{sessionId,moveId:moving.moveId,v0:true}};
        trace.shutdown = time ? await io.shutdown(operation, time.remaining()) : await io.shutdown(operation);
        if (expired()) return timedOut();
      }
      substep = "fallback-signal";
      if (!trace.shutdown?.delivered && (await io.probe(pid)).kind !== "absent") {
        { const blocked = await beforeStep(); if (blocked) return blocked; }
        try {
          const result = await terminateLocalPi(pid, root.startIdentity, io, authorized, expired);
          if (result === "drift") return busy([processName(root)]);
          if (result === "expired") return timedOut();
          trace.fallback = result;
        } catch (error) {
          trace.fallback = { code: errorDiagnostic(error).code };
          throw error;
        }
      }
      substep = "wait-exit";
      // Leave time to recheck a surviving tool's birth and verify its exit.
      const softDeadline = deadline - Math.min(1_000, Math.floor(timeoutMs / 4));
      for (;;) {
        if (expired()) return timedOut();
        target = root;
        const held = await io.inspect(sessionId);
        if (held && !expectedLock(held)) return busy([`PID ${held.identity.pid} (pi)`]);
        const alive: string[] = [];
        let rootGone = false, survivor: typeof root | null = null;
        for (const member of [root,...children]) {
          target = member;
          const state = await io.probe(member.pid);
          if (state.kind === "unknown" || state.kind === "live" && state.startIdentity === member.startIdentity) { if (!alive.length) survivor = member; alive.push(processName(member)); }
          else if (member === root) rootGone = true;
        }
        target = survivor;
        if (!alive.length || clock.now() >= deadline) alive.push(...await io.groupBlockers(groups));
        // What's left to wait for is Pi's terminal.
        if (!alive.length) { target = root; break; }
        if (clock.now() >= deadline) return busy(alive);
        if (rootGone && canEscalate.length && clock.now() >= softDeadline) {
          for (const child of canEscalate.splice(0)) {
            target = child;
            { const blocked = await beforeStep(); if (blocked) return blocked; }
            const current = await io.inspect(sessionId);
            if (current && !expectedLock(current)) return busy([`PID ${current.identity.pid} (pi)`]);
            const state = await io.probe(child.pid);
            if (state.kind !== "live" || state.pi || state.startIdentity !== child.startIdentity) continue;
            if (expired() || clock.now() >= deadline) return timedOut();
            try { await io.signal(child.pid,"SIGKILL"); }
            catch (error) { if ((error as NodeJS.ErrnoException | null)?.code !== "ESRCH") throw error; }
          }
          continue;
        }
        const next = rootGone && canEscalate.length ? softDeadline : deadline;
        await io.pause(Math.min(100,Math.max(1,next-clock.now())));
      }
      exiting = terminal;
    }
    substep = "inspect-lock";
    const residual = await io.inspect(sessionId);
    if (residual) {
      target = residual.identity;
      substep = "claim-stale";
      await io.removeStaleLock(sessionId);
    }
    substep = "wait-terminal";
    for (;;) {
      if (expired()) return timedOut();
      const remaining = await liveTerminals();
      if (!remaining.length) break;
      // Only the terminal whose process we checked can be waiting for the
      // core's exit observation. A new terminal or owner is not proof of exit.
      if (pid === null || remaining.length !== 1 || remaining[0].terminal !== terminal?.terminal || remaining[0].pid !== pid || clock.now() >= deadline) {
        return busy(remaining.map(terminalName));
      }
      const held = await io.inspect(sessionId);
      if (held) return busy([`PID ${held.identity.pid} (pi)`]);
      await io.pause(Math.min(100,Math.max(1,deadline-clock.now())));
    }
    target = null;
    substep = "writer-blockers";
    const blockers = await settled(io, clock, () => io.writerBlockers(sessionId, placement, moving !== null),
      found => moving !== null && onlyOtherPis(found) && !expired());
    if (blockers.length) return busy(blockers, "relocate", placement ? "session" : "checkout");
    if (expired()) return timedOut();
    substep = "inspect-lock";
    const held = await io.inspect(sessionId);
    if (expired()) return timedOut();
    if (held) return busy([`PID ${held.identity.pid} (pi)`]);
    return {ok:true,value:undefined};
  } catch (error) {
    if (expired()) return timedOut();
    report(error);
    return unverifiedStop();
  }
}
export const digestIdentity = (value: string): string => createHash("sha256").update(value).digest("hex");
function repoMap(options: RelocateAdapterOptions, key: string): {path:string;worktree_command_json:string|null} | undefined {
  return options.globalDb.prepare("SELECT path,worktree_command_json FROM roam_repo_maps WHERE repo_key=?").get(key) as {path:string;worktree_command_json:string|null}|undefined;
}
async function normalRepository(root: string, options: RelocateAdapterOptions): Promise<void> {
  if (options.git.worktreeCommand !== null) throw new Error("Configured worktree command is unsupported");
  let sparse = "";
  try { sparse = (await options.git.run(root,["git","config","--bool","core.sparseCheckout"])).toString().trim(); }
  catch (error) { if ((error as {status?:number}).status !== 1 && (error as {code?:number}).code !== 1) throw error; }
  if (sparse === "true") throw new Error("Sparse checkout is unsupported");
  const files = await options.git.run(root,["git","ls-files","-z"]);
  if (files.length) for (const cached of [false,true]) {
    const attrs = await options.git.run(root,["git","check-attr",...(cached?["--cached"]:[]),"-z","--stdin","filter"],{stdin:files});
    const fields = attrs.toString().split("\0");
    for (let i=2;i<fields.length;i+=3) if (fields[i] === "lfs") throw new Error("LFS is unsupported");
  }
}
export interface LocalSource {placement:LegacySessionPlacement;epoch:number;state:"active"|"frozen";root:string;relativeCwd:string;head:string}
export async function inspectLocalSource(id: SessionId, options: RelocateAdapterOptions, allowStopped = false): Promise<V0Result<LocalSource>> {
  try {
    const row = options.globalDb.prepare("SELECT stores_json,home_json,file,cwd FROM roam_locations WHERE session_id=?").get(id) as {stores_json:string;home_json:string|null;file:string|null;cwd:string|null}|undefined;
    if (!row || row.file === null && row.cwd === null) {
      const ordinary = await discoverOrdinarySource(id, options);
      if (ordinary.ok) await normalRepository(ordinary.value.root, options);
      return ordinary;
    }
    const keys = parseLocationStores(JSON.parse(row.stores_json)), worktrees = keys.filter(key=>key.startsWith("worktree:"));
    if (worktrees.length !== 1) return refusal("ambiguous-session","The session has more than one working checkout.");
    const key = worktrees[0], rest = key.slice(9), at = rest.lastIndexOf(":"), repoKey = rest.slice(0,at), workspaceId = rest.slice(at+1);
    const map = repoMap(options,repoKey);
    if (!map) return refusal("repo-unmapped","The source repository has no local mapping.","Run spider roam repo map for the session repository, then retry.");
    if (map.worktree_command_json !== null) return refusal("unsupported-workspace","Configured worktree commands are not supported by v0.");
    if (!row.file || !row.cwd || !isAbsolute(row.file) || !isAbsolute(row.cwd)) return refusal("session-not-found","The local transcript and working directory are missing.");
    if (row.home_json !== null) { const home = object(JSON.parse(row.home_json)); if (home.machineId !== options.config.machineId) return refusal("home-conflict","This location is not owned by the local source."); }
    const fileStat = await lstat(row.file);
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || await realpath(row.file) !== row.file) return refusal("session-not-found","The local transcript path is not a regular canonical file.");
    const stores = createStorePort(options.config,options.globalDb);
    let epoch: number, state:"active"|"frozen";
    try {
      const db = stores.openStore(key).db;
      const membership = db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id) as {epoch:number;state:string}|undefined;
      const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as {machine_id:string};
      if (!membership || meta.machine_id !== options.config.machineId || !Number.isSafeInteger(membership.epoch) || membership.epoch<1 || membership.state !== "active" && !(allowStopped && membership.state === "frozen")) return refusal("home-conflict","The source is not an ordinary active local member.");
      epoch = membership.epoch; state = membership.state as "active"|"frozen";
    } finally {stores.close();}
    const root = await realpath((await options.git.run(row.cwd,["git","rev-parse","--show-toplevel"])).toString().trim());
    const relativeCwd = relative(root,await realpath(row.cwd));
    if (isAbsolute(relativeCwd) || relativeCwd === ".." || relativeCwd.startsWith(`..${sep}`)) return refusal("unsupported-workspace","The session cwd is outside its working checkout.");
    await normalRepository(root,options);
    const head = (await options.git.run(root,["git","rev-parse","--verify","HEAD^{commit}"])).toString().trim();
    const knownHome = row.home_json ? object(JSON.parse(row.home_json)) : null;
    const knownPlacement = readManagedPlacementValue(options.globalDb, id);
    const historyMachine = knownPlacement ? parsePlacement(knownPlacement).historyMachine : typeof knownHome?.historyMachine === "string" ? knownHome.historyMachine : options.config.machineId;
    const placement = parseLegacyPlacement({sessionId:id,machineId:options.config.machineId,repoKey,workspaceId,repository:map.path,cwd:row.cwd,file:row.file,stores:[...new Set(["global",`repo:${repoKey}`,...keys])],historyMachine});
    return {ok:true,value:{placement,epoch,state,root,relativeCwd,head}};
  } catch { return refusal("unsupported-workspace","The source checkout or membership could not be inspected safely."); }
}
// Bounds a session that writes faster than it is prepared; the largest real history needs about 100.
const MAX_SEED_BATCHES = 1024;
export class SessionSeedBusy extends Error {
  readonly code = "session-busy";
}
export function seedBusyRefusal<T = never>(error: SessionSeedBusy): V0Result<T> {
  return refusal(error.code,error.message,"Close running subagents, then rerun relocate.");
}
export async function seedLocalWorktree(db: Db, key: StoreKey, sessionId: SessionId, epoch: number,
  options: RelocateAdapterOptions, checkHome?: () => Promise<void>, localOnly?: true): Promise<void> {
  const global = readUpgrade(options.globalDb);
  if (epoch > 1 && global.kind !== "fresh" && global.kind !== "noLegacy" && isUnprovedSeed(db, key, sessionId)) {
    assertSeeded(db, sessionId); return;
  }
  let through = -1;
  for (let batch = 1; ; batch++) {
    if (batch > 1 && checkHome) await checkHome();
    const seed = () => seedSession(db, sessionId, epoch, key, options.limits.hardBatchBytes, options.globalDb);
    const seeded = localOnly ? db.raw.transaction(() => {
      if (db.prepare("SELECT 1 FROM roam_seed_progress WHERE session_id=? AND entity='sessions' AND complete=1").get(sessionId) &&
          !db.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key=?").get(sessionId))
        throw new Error("Completed session seed has no root version");
      assertLocalUnprovedRows(db, sessionId, options.config.machineId);
      return seed();
    }).immediate() : seed();
    if (seeded.complete) return;
    if (seeded.retryable || seeded.through <= through) throw new SessionSeedBusy("The session is too busy to prepare its capture rows.");
    if (batch === MAX_SEED_BATCHES) throw new SessionSeedBusy("The session has more capture rows to prepare.");
    through = seeded.through;
    await yieldTurn();
  }
}
export async function seedLocalPlacement(placement: SessionPlacement, epoch: number, options: RelocateAdapterOptions, checkHome?: () => Promise<void>): Promise<void> {
  const stores = createStorePort(options.config,options.globalDb);
  try {
    for (const key of placement.stores) {
      if (checkHome) await checkHome();
      const db=stores.openStore(key).db;
      if (!key.startsWith("worktree:")) { enableMemoryCapture(db,key); continue; }
      await seedLocalWorktree(db, key, placement.sessionId, epoch, options, checkHome);
    }
  } finally {stores.close();}
}
/** Check and queue on the same connection so replication cannot change the row between them. */
export function requestLocalStop(home: StoppedHome, mode: StopMode, options: RelocateAdapterOptions): V0Result<void> {
  const { config, globalDb: db } = options;
  const conflict = () => refusal("home-conflict", "The exact stopped home is not present on its named machine.",
    "Publish the stopped home before requesting Stop again.");
  if (home.machineId !== config.machineId) return conflict();
  try {
    return db.raw.transaction(() => {
      if (!sameManagedHome(readManagedHome(db, home.sessionId), home)) return conflict();
      queueStopMode(db, home, mode);
      return { ok: true, value: undefined } as const;
    }).immediate();
  } catch {
    return refusal("home-unavailable", "The stopped replica or its mode could not be saved locally.", "Check local roaming storage, then retry Stop.");
  }
}

interface ContextStop {
  time: ReadinessDeadline;
  verifySource(): Promise<void>;
  seedStopped?: () => Promise<void>;
}

export interface LocalRuntime extends SessionMachinePorts, ArrivalFinalizer {
  activate(home: RunningHome, placement: SessionPlacement, options?: { afterAuthoritativeSync?: true; liveOwner?: true }): Promise<V0Result<void>>;
  start(home: RunningHome, placement: SessionPlacement, options?: { waitForSessionRow: true }): Promise<V0Result<{terminal:string}>>;
  confirm(home: RunningHome, placement: SessionPlacement, exact?: true, admitted?: true): Promise<V0Result<{terminal:string}>>;
  owner(id: SessionId, placement?: SessionPlacement, purpose?: "start"): Promise<SessionOwner>;
  stop(id: SessionId, moving?: MovingHome | null, beforeOrdinaryCapture?: boolean, placement?: PlacementV1, contextStop?: ContextStop): Promise<V0Result<void>>;
  entries(): Promise<readonly SupervisorEntry[]>;
  enforceStopped(home: StoppedHome): Promise<StopObservation>;
  observeStopped(home: StoppedHome): Promise<StopObservation>;
  freezeStoppedPlacement(home: StoppedHome, placement: SessionPlacement, moving?: MovingHome): Promise<V0Result<void>>;
  checkLaunchReady(home: RunningHome, placement: SessionPlacement, cwd?: string): V0Result<void>;
}
async function verifyLocalTranscript(placement: SessionPlacement, options: RelocateAdapterOptions): Promise<void> {
  if (await realpath(placement.file) !== placement.file || !(await stat(placement.cwd)).isDirectory())
    throw new Error("The local session transcript or checkout is unavailable.");
  const session = await inspectSession(placement.file, placement.sessionId, undefined, options.limits);
  if (session.cwd !== placement.cwd) throw new Error("The transcript does not match the recorded checkout.");
}

class BusyArrivalRead extends Error {}

function arrivalRead<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    if (isBusyArrivalRead(error)) throw new BusyArrivalRead("The linked project or repo is busy.");
    if (error instanceof MoveRefusal) throw error;
    const detail = error instanceof LedgerRefusal ? error.refusal.message : errorDiagnostic(error).message;
    throw new MoveRefusal("destination-copy-missing", `The installed context could not be verified: ${detail}`);
  }
}

function waitForReadyRetry(clock: Clock, time: ReadinessDeadline): Promise<void> {
  if (time.signal.aborted || !time.remaining()) return Promise.resolve();
  return new Promise(resolve => {
    const resume = () => { cancel(); time.signal.removeEventListener("abort", resume); resolve(); };
    const cancel = clock.later(Math.min(100, time.remaining()), resume);
    time.signal.addEventListener("abort", resume, { once: true });
  });
}

// The importer can run in another process. File notifications prompt a fresh
// SQLite read; they are not themselves proof that an import committed.
// Notices can also be lost: macOS registers a watch only when the event loop
// next polls and re-arms it after each event, so a commit in either gap sends
// nothing. A slow timer re-reads the row as well.
const CHECKOUT_ROW_RECHECK_MS = 250;
function waitForCheckoutRow(file: string, signal: AbortSignal, read: () => V0Result<void> | undefined): Promise<V0Result<void> | undefined> {
  const directory = dirname(file);
  try { if (realpathSync(directory) !== directory) return Promise.resolve(undefined); }
  catch { return Promise.resolve(undefined); }
  return new Promise((resolve, reject) => {
    const name = basename(file), names = [name, `${name}-wal`, `${name}-journal`];
    // Watch only the directory: closing a file watch can drop this process's SQLite locks.
    let folder: ReturnType<typeof watch> | undefined, closed = false;
    let recheck: ReturnType<typeof setInterval> | undefined;
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(recheck);
      signal.removeEventListener("abort", abort);
      folder?.close();
    }
    function abort() { close(); resolve(undefined); }
    function check() {
      if (closed) return;
      try {
        const result = read();
        if (result !== undefined) { close(); resolve(result); }
      } catch (error) { close(); reject(error); }
    }
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    try {
      const watcher = watch(directory, { persistent: false }, (_event, file) => {
        if (!file || names.includes(file.toString())) check();
      });
      folder = watcher;
      watcher.on("error", () => {
        if (folder === watcher) { folder = undefined; watcher.close(); }
      });
    } catch { /* The periodic read and start deadline still apply. */ }
    check(); // Cover a commit between the first read and watch registration.
    if (!closed) { recheck = setInterval(check, CHECKOUT_ROW_RECHECK_MS); recheck.unref(); }
  });
}

type CaptureStoreIdentity = readonly [key: StoreKey, file: string, device: string, inode: string, schemaVersion: unknown];

export function createLocalRuntime(options: RelocateAdapterOptions, io: LocalIO = createLocalIO(options)): LocalRuntime {
  const lockRoot = join(options.root, "herdr");
  const leases = createSessionLeases(lockRoot);
  const seeded = new Map<SessionId, { home: RunningHome; placement: SessionPlacement; stores: CaptureStoreIdentity[]; at: number }>();
  function withSessionState<T>(id: SessionId, run: () => Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    return withProcessLock(lockRoot, `v0-state:${id}`, run, { signal, timeoutMs });
  }
  const ready = { ok: true, value: undefined } as const;
  const timeExpired = (time?: ReadinessDeadline) => time !== undefined && (time.signal.aborted || !time.remaining());
  const launchTimedOut = () => refusal("start-pending", "The exact session launch ran out of readiness time.");
  const changedLaunchHome = () => refusal("home-conflict", "The local home changed before the session could be started.");

  // Retry only before an effect can have been issued. A missing row or a
  // different home is a refusal, not a reason to wait for periodic sync.
  async function withContextReadiness<T>(home: SettledHome, attempt: (time: ReadinessDeadline, resume: (left: number) => ReadinessDeadline) => Promise<V0Result<T>>,
    retry?: false | { unexpected(error: unknown): boolean; timeout(): V0Result<never> }): Promise<V0Result<T>> {
    let time = readinessDeadline(options.clock, options.limits.readyMs);
    const resume = (left: number) => { time.close(); return time = readinessDeadline(options.clock, left); };
    try {
      while (!timeExpired(time)) {
        try {
          const observed = await options.homes.read(home.sessionId).catch(error => arrivalRead(() => { throw error; }));
          if (home.machineId !== options.config.machineId || !sameManagedHome(observed, home)) return changedLaunchHome();
          if (timeExpired(time)) break;
          return await attempt(time, resume);
        } catch (error) {
          if (error instanceof LedgerRefusal) return { ok: false, refusal: error.refusal };
          if (error instanceof MoveRefusal) return refusal(error.code as V0RefusalCode, error.message);
          if (error instanceof SessionNoteError && !error.retryable)
            return refusal("install-failed", `The committed arrival note could not be verified (${error.code}).`,
              "Restore the exact destination transcript before retrying Start or relocation.");
          if (retry === false || (retry ? !retry.unexpected(error) : !(error instanceof BusyArrivalRead) && !(error instanceof SessionNoteError))) throw error;
        }
        await waitForReadyRetry(options.clock, time);
      }
      return retry ? retry.timeout() : launchTimedOut();
    } finally { time.close(); }
  }
  const stopped = createLocalStop(options, io, withSessionState);
  async function inspectOwner(id: SessionId, placement?: SessionPlacement, purpose?: "start"): Promise<{owner:SessionOwner;blockers?:readonly string[]}> {
    try {
      const lock = await io.inspect(id), terminals = await io.terminals(id,undefined,true), live = terminals.filter(t=>t.state === "live");
      if (lock) {
        const p = await io.probe(lock.identity.pid);
        const rebooted = bootIdChanged(lock.bootId, await (io.bootId ? io.bootId() : localBootId()));
        if (!rebooted && p.kind !== "absent" && !(p.kind === "live" && p.startIdentity !== lock.identity.startIdentity)) {
          if (p.kind !== "live" || !p.pi || !sameOwner(await io.inspect(id),lock)) return {owner:{kind:"unknown", blockers:[`PID ${lock.identity.pid} (session ID lock could not be verified)`]}};
          let terminal = live.find(t=>t.pid === lock.identity.pid);
          if (!terminal) for (const candidate of live) {
            if (candidate.pid === null || candidate.kind && candidate.kind !== HERDR_KINDS.session) continue;
            const tree = await io.tree(candidate.pid,{verifyAncestry:true,targetPid:lock.identity.pid});
            if (tree.descendants.some(child => child.pid === lock.identity.pid && child.startIdentity === lock.identity.startIdentity && child.ancestryVerified !== false)) {
              terminal = candidate; break;
            }
          }
          if (terminal?.labels) rememberHerdrPlacement(options.globalDb, id, terminal.labels, true);
          if (terminal?.pid && io.cleanup) {
            try { await io.cleanup(id, terminal.terminal, terminal.pid); }
            catch { process.stderr.write("Roaming could not inspect restored terminals for cleanup.\n"); }
          }
          return {owner:{kind:"live",pid:lock.identity.pid,terminal:terminal?.terminal ?? null}};
        }
        await io.removeStaleLock(id);
      }
      for (const terminal of live) {
        if (await terminalMayOwnSession(id, terminal, io)) return {owner:{kind:"unknown",blockers:[terminalName(terminal)]}};
      }
      const blockers = await io.writerBlockers(id,placement,undefined,undefined,purpose);
      if (blockers.length) return {owner:{kind:"unknown",blockers},blockers};
      return {owner:await io.inspect(id) ? {kind:"unknown",blockers:["The session ID lock changed during inspection"]} : {kind:"free"}};
    } catch (error) {
      const reason = String((error as Error)?.message ?? error).replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
      return {owner:{kind:"unknown",blockers:[`The local lock, terminal or session writers could not be checked (${reason})`]}};
    }
  }
  async function owner(id: SessionId, placement?: SessionPlacement, purpose?: "start"): Promise<SessionOwner> {
    if (placement && purpose !== "start") {
      // Stop has already seen this session exit. Only its own remaining work is an
      // answer; anything else can be a state in passing, so record it and look again.
      let noted = "";
      return (await settled(io, options.clock, () => inspectOwner(id,placement), ({owner: seen, blockers}) => {
        if (seen.kind !== "unknown" || blockers && !onlyOtherPis(blockers)) return false;
        const reason = (seen.blockers ?? []).join("; ");
        if (reason !== noted) process.stderr.write(`Roaming looks again at stopped session ${id}: ${noted = reason}\n`);
        return true;
      })).owner;
    }
    const result = (await inspectOwner(id,placement,purpose)).owner;
    return purpose !== "start" && result.kind === "unknown" ? {kind:"unknown"} : result;
  }
  async function runnable(home: RunningHome, placement: SessionPlacement): Promise<boolean> {
    if (home.machineId !== options.config.machineId || home.sessionId !== placement.sessionId || placement.machineId !== home.machineId) return false;
    const observed = await options.homes.read(home.sessionId);
    return placement.version === 1 ? sameManagedHome(observed, home) : exactHome(observed, home);
  }
  async function inspectAdmission(home: RunningHome, lock: IdLockObservation): Promise<boolean> {
    if (lock.pendingOperationId !== null) return false;
    // The pi socket checks its live admission gate and file lease, not merely
    // whether it has acquired an ID lock and appeared in the terminal list.
    const owner = { ...lock.identity, bootId: lock.bootId };
    const reply = await requestSessionControl(join(options.root, "roam", "s"), {
      id: `start-inspect-${home.epoch}`, kind: "session-inspect", machineId: home.machineId, expectedEpoch: home.epoch,
      args: { v0: true, sessionId: home.sessionId, homeMachineId: home.machineId, homeState: "running", owner },
    }, { timeoutMs: Math.min(options.limits.controlMs, options.limits.readyMs) });
    if (reply.code !== 0 || reply.reason !== "session-inspect" || reply.value?.version !== 1 || reply.value.sessionId !== home.sessionId ||
        !sameManagedHome(decodeManagedHome(object(reply.home)), home)) return false;
    const verified = object(reply.value.owner);
    return verified.pid === owner.pid && verified.startIdentity === owner.startIdentity && verified.bootId === owner.bootId;
  }
  async function confirm(home: RunningHome,placement: SessionPlacement,exact?: true, admitted?: true): Promise<V0Result<{terminal:string}>> {
    try {
      if (!await runnable(home,placement)) return refusal("start-pending","The local running home changed.");
      if (placement.version === 1) {
        const checked = checkLaunchReady(home, placement);
        if (!checked.ok) return checked;
      }
      if (admitted && !exact) return refusal("start-pending", "Admission confirmation requires the exact launch.");
      if (!exact) {
        const current = await owner(home.sessionId);
        return current.kind === "live" && current.terminal ? {ok:true,value:{terminal:current.terminal}} : refusal("start-pending","Pi has not claimed this session's ID lock.");
      }
      const lock = await io.inspect(home.sessionId), current = await owner(home.sessionId);
      if (!lock || current.kind !== "live" || !current.terminal || current.pid !== lock.identity.pid) return refusal("start-pending","Pi has not claimed this session's ID lock.");
      const terminal = (await io.terminals(home.sessionId,undefined,true)).find(t=>t.state === "live" && t.pid === current.pid && t.terminal === current.terminal);
      const launch = terminal?.launch;
      if (!launch || launch.sessionId !== home.sessionId || launch.machineId !== home.machineId || launch.epoch !== home.epoch ||
          launch.cwd !== placement.cwd || launch.file !== placement.file) return refusal("start-pending","The session owner's launch does not match the running home.");
      if (admitted && !await inspectAdmission(home, lock)) return refusal("start-pending", "Pi has not admitted the exact running home.");
      const probe = await io.probe(lock.identity.pid);
      if (probe.kind !== "live" || !probe.pi || probe.startIdentity !== lock.identity.startIdentity ||
          !sameOwner(await io.inspect(home.sessionId),lock) || !(admitted
            ? sameManagedHome(await options.homes.read(home.sessionId), home)
            : await runnable(home,placement))) return refusal("start-pending","The session owner changed before confirmation.");
      return {ok:true,value:{terminal:current.terminal}};
    } catch { return refusal("start-pending","The session owner cannot be confirmed."); }
  }
  function contextArrival(home: SettledHome, placement: PlacementV1) {
    if (home.sessionId !== placement.sessionId || home.machineId !== placement.machineId)
      throw new MoveRefusal("home-conflict", "The session placement does not match the local home.");
    const known = localContextPlacement(home.sessionId, options);
    if (known && !isDeepStrictEqual(known, placement)) throw new MoveRefusal("home-conflict", "The local launch differs from the saved context placement.");
    return readLocalArrival(options.journal, home, placement, convertedLegacyArrival(options.globalDb, home, placement));
  }
  function proveContextStoreOrigin(placement: PlacementV1, home: SettledHome, pendingRow?: (file: string) => void, activeEpoch?: number): boolean {
    const { sessionId, historyMachine } = placement;
    const { links } = contextStoreLinks(placement, options, 0);
    const db = openLinkedStore(options.globalDb, links[0], file => openDbReadOnly(file, { busyTimeoutMs: 0 }));
    try {
      const origin = db.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(sessionId);
      if (origin === undefined) {
        pendingRow?.(links[0].file);
        throw new MoveRefusal("start-pending", "The session data has not arrived in the linked project yet. Try again shortly.");
      }
      if (origin !== historyMachine) throw new MoveRefusal("home-conflict",
        `Session ${sessionId} has a different origin in the linked project: expected ${historyMachine}, found ${origin}.`);
      assertLedgerArrival(options.globalDb, db, options.config.hubMachineId, home);
      return activeEpoch !== undefined && Boolean(db.prepare("SELECT 1 FROM roam_sessions WHERE session_id=? AND epoch=? AND state='active'")
        .get(sessionId, activeEpoch));
    } finally { db.close(); }
  }
  function proveContextLaunch(home: RunningHome, placement: PlacementV1, cwd = placement.cwd, pendingRow?: (file: string) => void,
    stage?: "activate" | "spawn") {
    return arrivalRead(() => {
      if (realpathSync(cwd) !== placement.cwd) throw new MoveRefusal("home-conflict", `Pi must open the installed working folder. Open it from ${placement.cwd} and try again.`);
      const arrival = contextArrival(home, placement);
      if (arrival?.finalized === false)
        throw new MoveRefusal("start-pending", "The committed arrival note is pending. Finish it with spider roam start or relocate.");
      const firstRunningEpoch = arrival && arrival.installed.arrival.epoch + (arrivalState(arrival.plan) === "stopped" ? 1 : 0);
      if (stage && arrival && !arrival.installed.proof.startupRows && home.epoch === firstRunningEpoch) {
        // Once this epoch is active, Pi can reopen through a remapped repo.
        // Keep the project pinned and check its current origin and Ledger proof.
        if (stage === "activate" && proveContextStoreOrigin(placement, home, pendingRow, home.epoch)) {
          const { cursor: _cursor, ...project } = arrival.installed.proof.stores[0];
          const { links } = contextStoreLinks(placement, options, 0);
          if (!isDeepStrictEqual(links[0], project))
            throw new MoveRefusal("home-conflict", "The installed project changed after activation.");
          for (const [i, { cursor }] of arrival.installed.proof.stores.entries()) {
            const db = openLinkedStore(options.globalDb, links[i], file => openDbReadOnly(file, { busyTimeoutMs: 0 }));
            try {
              if (readArrivalThrough(db, cursor) === undefined)
                throw new MoveRefusal("home-conflict", "The installed cursor no longer covers the arrival.");
            } finally { db.close(); }
          }
          return;
        }
        verifyInstalledArrivalStores(arrival.plan, arrival.installed, home, options, stage !== "spawn");
      }
      if (!stage || !arrival?.installed.proof.startupRows || home.epoch !== firstRunningEpoch) {
        proveContextStoreOrigin(placement, home, pendingRow);
        return;
      }
      assertPinnedMoveLinks(arrival.plan, "destination", options);
      const active = proveContextStoreOrigin(placement, home, pendingRow, stage === "activate" ? home.epoch : undefined);
      // Pi can repeat activation after the active epoch was granted. A later
      // spawn can also follow legitimate edits once the first guard ran.
      if (active || arrival.startupSpawnProved) return;
      verifyInstalledArrivalStores(arrival.plan, arrival.installed, home, options);
      return stage === "spawn" ? arrival : undefined;
    });
  }
  async function finalizeArrival(home: SettledHome, placement: SessionPlacement): Promise<V0Result<void>> {
    if (placement.version !== 1) return ready;
    try {
      return await withContextReadiness(home, async time => {
        const arrival = arrivalRead(() => contextArrival(home, placement));
        if (arrival) {
          if (arrival.finalized) arrivalRead(() => proveContextStoreOrigin(placement, home));
          else {
            try { await finalizeContextArrival(arrival.plan, arrival.installed, home, options, time); }
            catch (error) {
              if (isBusyArrivalRead(error)) throw new BusyArrivalRead("The linked project or repo is busy.");
              throw error;
            }
          }
        }
        return ready;
      });
    } catch { return refusal("install-failed", "The committed arrival could not be finalized."); }
  }
  function checkLaunchReady(home: RunningHome, placement: SessionPlacement, cwd = placement.cwd, pendingCheckout?: (file: string) => void): V0Result<void> {
    if (placement.version === 1) {
      try { proveContextLaunch(home, placement, cwd); return ready; }
      catch (error) {
        return error instanceof BusyArrivalRead ? refusal("start-pending", error.message, "Try again shortly.")
          : error instanceof MoveRefusal ? refusal(error.code as V0RefusalCode, error.message)
          : refusal("destination-copy-missing", "The installed context could not be verified.");
      }
    }
    if (!home.moveId) return ready;
    const doctor = "Run spider roam doctor on the destination before retrying.";
    const restore = "Restore the installed checkout before trying again.";
    const retry = "Wait for sync to finish, then try again shortly.";
    let installed: SessionPlacement | undefined;
    try { installed = readInstalledPlacement(options.journal,home.moveId); }
    catch { return refusal("journal-unavailable","The relocation installation journal could not be read.",doctor); }
    // Reassignment changes the move ID without installing another copy. The
    // existing placement still names the origin on a previously used box.
    if (!installed && placement.historyMachine === home.machineId) return ready;
    if (installed && (installed.version === 1 || installed.sessionId !== home.sessionId || installed.machineId !== home.machineId ||
        installed.repoKey !== placement.repoKey || installed.workspaceId !== placement.workspaceId || installed.cwd !== placement.cwd)) {
      return refusal("home-conflict","The launch does not match the installed session checkout.",restore);
    }
    const expected = installed?.version === undefined ? installed ?? placement : placement;
    let file: string;
    try {
      const mapped = options.globalDb.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?")
        .get(expected.repoKey,expected.workspaceId) as {path:string}|undefined;
      if (!mapped) return refusal("repo-unmapped","The installed session has no local workspace mapping.",doctor);
      if (!insideDirectory(mapped.path,expected.cwd)) return refusal("home-conflict","The installed session checkout mapping has changed.",restore);
      file = join(mapped.path,".spider","project.db");
      // Startup records the session in the bound project, or in the caller's
      // worktree. Prove that this is the same database we are about to check.
      const openFrom = `Open it from ${mapped.path} and try again.`;
      if (join(projectRoot(cwd),"project.db") !== file) return refusal("home-conflict",
        "This is not the installed checkout for the session.",openFrom);
      const bound = getBinding(options.globalDb,home.sessionId);
      if (bound && join(projectRoot(bound),"project.db") !== file) return refusal("home-conflict",
        "Pi would record this session outside the installed checkout.",
        `Restore the session's project binding first. ${openFrom}`);
    } catch { return refusal("repo-unmapped","The destination workspace mapping could not be checked.",doctor); }

    // Replication can commit the running home before the checkout's worktree row.
    // Never use a pending batch or an unmapped replica as startup evidence.
    let row: {origin_machine:string;parent_session_id:string|null}|undefined;
    try {
      const db = openRoamPathReadOnly(file,path => openDbReadOnly(path,{busyTimeoutMs:pendingCheckout ? 0 : 1_000}));
      try { row = db?.prepare("SELECT origin_machine, parent_session_id FROM sessions WHERE id=?").get(home.sessionId) as typeof row; }
      finally { db?.close(); }
    } catch (error) {
      const code = (error as {code?:unknown}|null)?.code;
      if (typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"))) {
        pendingCheckout?.(file);
        return refusal("start-pending","The destination checkout database is busy.","Try again shortly.");
      }
      return refusal("destination-copy-missing","The destination checkout database could not be checked.",doctor);
    }
    if (!row) {
      pendingCheckout?.(file);
      return refusal("start-pending","The session data has not arrived in the destination checkout yet.",retry);
    }
    if (row.parent_session_id !== null) return refusal("home-conflict",
      `Session ${home.sessionId} is not a root session in this checkout.`,doctor);
    if (row.origin_machine !== expected.historyMachine) return refusal("home-conflict",
      `Session ${home.sessionId} has a different origin in this checkout: expected ${expected.historyMachine}, found ${row.origin_machine}.`,
      "This checkout needs manual repair. Run spider roam doctor on the destination for diagnostics before retrying.");
    return ready;
  }
  async function start(home: RunningHome, placement: SessionPlacement, mode?: { waitForSessionRow: true }): Promise<V0Result<{terminal:string}>> {
    let admissionRefused = false, mayBeIssued = false, transcriptFailed = false, readMs = 0, lastReadMs = 0;
    let diagnostic: Diagnostic | undefined;
    const timeout = () => diagnostic ? refusal("start-pending", `${launchTimedOut().refusal.message} ${diagnostic.message}${diagnostic.code === null ? "" : ` (${diagnostic.code})`}`) : launchTimedOut();
    const generation = readPauseGeneration(options.root);
    if (generation === null || readPause(options.root) !== null) return refusal("start-pending", "Maintenance prevents a new session start.");
    async function launch(time?: ReadinessDeadline, resume?: (left: number) => ReadinessDeadline): Promise<V0Result<{ terminal: string }>> {
      // Retry the read without a state lock. The spawn guard checks it again.
      if (placement.version === 1) proveContextLaunch(home, placement);
      let resumedTime: ReadinessDeadline | undefined;
      try { return await withSessionState(home.sessionId,async()=>{
        if (!await runnable(home,placement)) return placement.version === 1 ? changedLaunchHome()
          : refusal("start-pending","The local running home does not authorize launch.");
        if (timeExpired(time)) return timeout();
        const {owner:current,blockers} = await inspectOwner(home.sessionId,placement,"start");
        if (blockers) return busy(blockers, "relocate", placement.version === 1 ? "session" : "checkout");
        if (current.kind === "live") return current.terminal ? {ok:true,value:{terminal:current.terminal}} : refusal("start-pending","The running pi terminal cannot be located.");
        if (current.kind !== "free") return refusal("start-pending","A session owner or pending terminal is still present.");
        // Reread before checking readiness and starting the only spawn path.
        if (!await runnable(home,placement)) return placement.version === 1 ? changedLaunchHome()
          : refusal("start-pending","The home changed before launch.");
        if (placement.version !== 1) {
          const checked = checkLaunchReady(home,placement);
          if (!checked.ok) return checked;
        }
        if (timeExpired(time)) return timeout();
        mayBeIssued = true;
        const launched = await io.launch({home,placement}, async () => {
          // Core identity resolution can yield. Recheck under the state lock at
          // the native spawn boundary, without claiming pi's leases for it.
          const lease = await (io.fileLease ? io.fileLease(placement.file) : leases.get(placement.file));
          if (lease && !(lease.bootId && bootIdChanged(lease.bootId, await (io.bootId ? io.bootId() : localBootId())))) {
            const holder = await io.probe(lease.pid);
            if (holder.kind === "unknown" || holder.kind === "live" && holder.startIdentity === lease.startIdentity)
              throw new Error("The exact session file is still leased.");
          }
          if (timeExpired(time)) throw new MoveRefusal("start-pending", timeout().refusal.message);
          // All attempts share one reading budget, and another read takes about as long as the last one.
          const assertReadTime = (next = 0) => {
            if (readMs + next >= transcriptWorkMs(options.limits)) throw new MoveRefusal("start-pending", "The transcript check ran out of time.");
          };
          assertReadTime(lastReadMs);
          const left = time?.remaining();
          time?.close();
          const scanStarted = options.clock.now();
          try {
            try { await verifyLocalTranscript(placement, options); }
            catch (error) {
              if (transcriptFailed) { diagnostic = errorDiagnostic(error); throw new MoveRefusal("start-pending", diagnostic.message); }
              transcriptFailed = true;
              throw error;
            } finally { readMs += lastReadMs = options.clock.now() - scanStarted; }
            assertReadTime();
          } finally { if (left !== undefined) resumedTime = resume ? resume(left) : readinessDeadline(options.clock, left); }
          if ((await inspectOwner(home.sessionId,placement,"start")).owner.kind !== "free")
            throw new Error("The session owner changed before the native spawn.");
          if (!sameManagedHome(await options.homes.read(home.sessionId), home))
            throw new MoveRefusal("home-conflict", "The local home changed before the native spawn.");
          const startup = placement.version === 1 ? proveContextLaunch(home, placement, placement.cwd, undefined, "spawn") : undefined;
          if (timeExpired(resumedTime ?? time)) throw new MoveRefusal("start-pending", timeout().refusal.message);
          if (startup) recordStartupSpawn(options.journal, startup.plan, startup.installed);
        }, time && (() => (resumedTime ?? time).remaining()), async spawn => {
          const admitted = await withAdmission(options.root, async () => {
            if (readPauseGeneration(options.root) !== generation) throw new Error("Maintenance generation changed");
            const admission = await readAdmission(options.root);
            if (admission.state !== "valid" || admission.mode !== "normal") {
              admissionRefused = true;
              throw new Error("Maintenance prevents a new session start");
            }
            return spawn();
          });
          if (!admitted.admitted) throw new Error("Maintenance is paused");
          return admitted.value;
        }).catch(error => {
          if (error instanceof LaunchNotIssued) { mayBeIssued = false; throw error.cause; }
          throw error;
        });
        return {ok:true,value:launched};
      }, time?.signal, time?.remaining());
      } catch (error) {
        if (error instanceof MoveRefusal || error instanceof LedgerRefusal) throw error;
        if (!mayBeIssued) throw error;
        diagnostic = errorDiagnostic(error);
        return admissionRefused ? refusal("start-pending", "Maintenance prevents a new session start.")
          : refusal("start-pending", START_REPLY_PENDING);
      } finally { if (!resume) resumedTime?.close(); }
    }
    const retry = {
      unexpected(error: unknown) {
        if (mayBeIssued) return false;
        diagnostic = errorDiagnostic(error);
        return true;
      },
      timeout,
    };
    try {
      if (placement.version === 1) return await withContextReadiness(home, async (time, resume) => {
        if (mode) {
          let file: string | undefined;
          try { proveContextLaunch(home, placement, placement.cwd, path => { file = path; }); }
          catch (error) {
            if (!file || !(error instanceof MoveRefusal) || error.code !== "start-pending") throw error;
            const pending = refusal("start-pending", error.message);
            const watched = file;
            const checked = await waitForCheckoutRow(watched, time.signal, () => {
              let current: string | undefined;
              try { proveContextLaunch(home, placement, placement.cwd, path => { current = path; }); return ready; }
              catch (error) {
                if (current === watched && error instanceof MoveRefusal && error.code === "start-pending") return undefined;
                if (error instanceof MoveRefusal) return refusal(error.code as V0RefusalCode, error.message);
                throw error;
              }
            });
            if (!checked?.ok) return checked ?? pending;
          }
        }
        return launch(time, resume);
      }, mode ? retry : false);
      if (!mode) return await launch();
      const startedAt = options.clock.now();
      if (!await runnable(home, placement)) return refusal("start-pending", "The local running home does not authorize launch.");
      const read = () => {
        let checkout: string | undefined;
        const result = checkLaunchReady(home, placement, placement.cwd, file => { checkout = file; });
        return { result, checkout };
      };
      const { result: first, checkout: file } = read();
      if (first.ok) return await launch();
      if (!file) return first;
      const remaining = options.limits.readyMs - (options.clock.now() - startedAt);
      if (remaining <= 0) return first;
      const time = readinessDeadline(options.clock, remaining);
      try {
        const checked = await waitForCheckoutRow(file, time.signal, () => {
          const { result, checkout } = read();
          // If the mapping changes, do not keep waiting on the old database.
          return checkout === file ? undefined : result;
        });
        if (!checked?.ok) return checked ?? first;
        return await launch(time);
      } finally { time.close(); }
    } catch (error) {
      diagnostic = errorDiagnostic(error);
      return admissionRefused ? refusal("start-pending", "Maintenance prevents a new session start.")
        : !mode && placement.version === 1 && !mayBeIssued ? refusal("start-pending", `The session could not be started: ${diagnostic.message}`)
        : refusal("start-pending",START_REPLY_PENDING);
    } finally {
      if (diagnostic) try { process.stderr.write(`Roaming start ${JSON.stringify(home.sessionId)}: ${JSON.stringify(diagnostic)}\n`); } catch { /* Diagnostics do not change launch outcomes. */ }
    }
  }
  async function locate(machineId: string,id: SessionId): Promise<V0Result<SessionPlacement>> {
    if (options.cutover?.sessionBlockers[id]) return refusal("legacy-record-unconverted", "The saved local session records must be settled or converted first.");
    if (machineId !== options.config.machineId) return refusal("machine-not-found","The requested placement is not local.");
    try {
      const known = readManagedPlacementValue(options.globalDb, id);
      let placement: SessionPlacement;
      if (known) placement=parsePlacement(known);
      else { const source=await inspectLocalSource(id,options,true);if(!source.ok)return source;placement=source.value.placement; }
      if (placement.machineId !== machineId || placement.sessionId !== id) return refusal("destination-copy-missing","The local copy has a different identity.");
      await verifyLocalTranscript(placement, options);
      return {ok:true,value:placement};
    } catch {return refusal("destination-copy-missing","The destination has no verified local session copy.");}
  }
  async function publishHome(home: RelocateHome,machineId: string): Promise<V0Result<void>> {
    try { return machineId === options.config.machineId && exactHome(await options.homes.read(home.sessionId),home) ? {ok:true,value:undefined} : refusal("sync-failed","The exact home is not present on the local machine."); }
    catch {return refusal("sync-failed","The local home cannot be read back.");}
  }
  async function activate(home: RunningHome, placement: SessionPlacement, activation?: { afterAuthoritativeSync?: true; liveOwner?: true }): Promise<V0Result<void>> {
    async function apply(time?: ReadinessDeadline): Promise<V0Result<void>> {
      let entered = false;
      try { return await withSessionState(home.sessionId,async()=>{
        entered = true;
        parsePlacement(placement);
        const authorized = async () => sameManagedHome(await options.homes.read(home.sessionId), home);
        const checkHome = async () => {
          if (!await authorized()) throw new MoveRefusal("home-conflict", "The home changed during local activation.");
          if (timeExpired(time)) throw new MoveRefusal("start-pending", "The exact session launch ran out of readiness time.");
        };
        if (!await authorized() || home.state !== "running" || home.destination !== null || home.machineId !== options.config.machineId || placement.machineId !== home.machineId || home.sessionId !== placement.sessionId) return refusal("home-conflict","The home does not authorize this local activation.");
        if (timeExpired(time)) return launchTimedOut();
        if (placement.version === 1) proveContextLaunch(home, placement, placement.cwd, undefined, "activate");
        const stores=createStorePort(options.config,options.globalDb), identities: CaptureStoreIdentity[] = [];
        let intact = true;
        try { for(const key of placement.stores) if(key.startsWith("worktree:")) {
          await checkHome();
          const db=stores.openStore(key).db;
          assertLedgerArrival(options.globalDb, db, options.config.hubMachineId, home,
            placement.version === 1 || activation?.afterAuthoritativeSync ? "arrival" : "legacy-activation");
          const old=db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(home.sessionId) as {epoch:number;state:string}|undefined;
          if(old && old.epoch>home.epoch) return refusal("home-conflict","The local membership has a newer epoch.");
          const meta = db.prepare("SELECT store_key,capture_enabled,importing FROM roam_meta WHERE id=1").get() as {store_key:string|null;capture_enabled:number;importing:number};
          const layout = validateRoamLayout(db, "worktree");
          const file = statSync(db.raw.name, { bigint: true });
          // The schema cookie also changes if triggers are dropped and restored between sweeps.
          identities.push([key, db.raw.name, String(file.dev), String(file.ino), db.pragma("schema_version")]);
          if (!old || old.epoch !== home.epoch || old.state !== "active" || !layout.captureSafe ||
              meta.store_key !== key || meta.capture_enabled !== 1 || meta.importing !== 0) intact = false;
          db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,?,'active') ON CONFLICT(session_id) DO UPDATE SET epoch=excluded.epoch,state='active'").run(home.sessionId,home.epoch);
        }} finally {stores.close();}
        const previous = seeded.get(home.sessionId), age = previous && options.clock.now() - previous.at;
        const skip = activation?.liveOwner && intact && previous && age !== undefined && age >= 0 && age < 600_000 &&
          sameManagedHome(previous.home, home) && isDeepStrictEqual(previous.placement, placement) && isDeepStrictEqual(previous.stores, identities);
        if (skip) {
          const memory = createStorePort(options.config, options.globalDb);
          try { for (const key of placement.stores) if (!key.startsWith("worktree:")) {
            await checkHome(); enableMemoryCapture(memory.openStore(key).db, key);
          }} finally { memory.close(); }
        } else await seedLocalPlacement(placement,home.epoch,options,checkHome);
        await checkHome();
        writeLocalRecord(options.globalDb,"relocate-managed",home.sessionId,placement);
        recordLocation(options.globalDb,{sessionId:home.sessionId,stores:placement.stores,home,file:placement.file,cwd:placement.cwd});
        // Keep the pre-seed identities: changes during seeding force another scan next sweep.
        if (!skip) seeded.set(home.sessionId, { home: structuredClone(home), placement: structuredClone(placement), stores: identities, at: options.clock.now() });
        return {ok:true,value:undefined};
      }, time?.signal, time && Math.min(1_000, time.remaining())); }
      catch (error) {
        // Recheck the home only for this lock's timeout, not an error from its work.
        if (time && !entered && (error as {code?: unknown} | null)?.code === "lock-occupied") throw new BusyArrivalRead("The session state is busy.");
        throw error;
      }
    }
    try {
      const result = await (placement.version === 1 ? withContextReadiness(home, apply) : apply());
      if (!result.ok) seeded.delete(home.sessionId);
      return result;
    } catch (error) {
      seeded.delete(home.sessionId);
      if (error instanceof LedgerRefusal) return { ok: false, refusal: error.refusal };
      return error instanceof SessionSeedBusy ? seedBusyRefusal(error) : refusal("install-failed","Local capture membership could not be activated.");
    }
  }
  async function freezeStoppedPlacement(home: StoppedHome, placement: SessionPlacement, moving?: MovingHome): Promise<V0Result<void>> {
    const conflict = () => refusal("home-conflict", "The local home does not authorize this stopped placement.");
    try { return await withSessionState(home.sessionId, async () => {
      parsePlacement(placement);
      if (home.state !== "stopped" || home.machineId !== options.config.machineId ||
          placement.machineId !== home.machineId || placement.sessionId !== home.sessionId) return conflict();
      const predecessor = moving && moving.sessionId === home.sessionId && moving.destination === home.machineId &&
        moving.moveId === home.moveId && moving.epoch + 1 === home.epoch && moving.updatedAt === home.updatedAt ? moving : undefined;
      const authorized = async () => {
        const current = await options.homes.read(home.sessionId);
        return sameManagedHome(current, home) || predecessor !== undefined && sameManagedHome(current, predecessor);
      };
      if (!await authorized()) return conflict();
      await verifyLocalTranscript(placement, options);
      const stores = createStorePort(options.config, options.globalDb);
      try {
        for (const key of placement.stores) {
          if (!key.startsWith("worktree:")) continue;
          if (!await authorized()) return conflict();
          const db = stores.openStore(key).db;
          if (db.prepare(`INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,?,'frozen')
            ON CONFLICT(session_id) DO UPDATE SET epoch=excluded.epoch,state='frozen' WHERE roam_sessions.epoch<=excluded.epoch`)
            .run(home.sessionId, home.epoch).changes !== 1)
            return refusal("home-conflict", "The local membership has a newer epoch.");
        }
      } finally { stores.close(); }
      if (!await authorized()) return conflict();
      writeLocalRecord(options.globalDb, "relocate-managed", home.sessionId, placement);
      recordLocation(options.globalDb, { sessionId: home.sessionId, stores: placement.stores, home, file: placement.file, cwd: placement.cwd });
      return { ok: true, value: undefined };
    }); } catch { return refusal("install-failed", "Local stopped membership could not be frozen."); }
  }
  async function stop(id: SessionId,moving: MovingHome|null=null,beforeOrdinaryCapture=false,placement?: PlacementV1,contextStop?: ContextStop): Promise<V0Result<void>> {
    // Share the readiness budget between waiting for an in-flight launch
    // and stopping the source. Context Stop may already have started it.
    const time = contextStop?.time ?? readinessDeadline(options.clock, options.limits.readyMs);
    let step = "session-lock";
    async function checkGenericStop(): Promise<V0Result<void> | undefined> {
      const current = await options.homes.read(id).catch(() => null);
      if (!current) return refusal("home-unavailable", "There is no verified away home; the supervisor did not stop Pi.");
      if (current.state === "stopped") {
        return refusal("home-conflict", "This session now has a stopped home; generic shutdown did not signal pi.",
          "Wait for the local stopped-home check, or retry Stop on the Mac.");
      }
      if (current.machineId === options.config.machineId) {
        return refusal("home-conflict","This is still the session's home; the supervisor did not stop Pi.","Leave the session open. To move it, run spider roam relocate.");
      }
    }
    const currentMoving = async (expected: MovingHome) => {
      const observed = await options.homes.read(id);
      return contextStop ? sameManagedHome(observed, expected) : exactHome(observed, expected);
    };
    const onFailure = moving ? (diagnostic: StopCheckDiagnostic) => {
      try { options.journal.record(moving.moveId, relocateStopCheckFailed, { step: "stop-source", ...diagnostic }); }
      catch { /* Diagnostics cannot replace the original refusal. */ }
    } : undefined;
    try {
      if (timeExpired(time)) return relocationStopTimeout(step);
      return await withSessionState(id,async()=>{
      if (timeExpired(time)) return relocationStopTimeout(step);
      step = "verify-home";
      if (moving) {
        if (!await currentMoving(moving))
          return refusal("home-conflict","The source moving home changed before shutdown.");
      } else {
        const blocked = await checkGenericStop(); if (blocked) return blocked;
      }
      const homeMoved = async () => moving && !await currentMoving(moving)
        ? refusal("home-conflict", "The source moving home changed during Stop.") : undefined;
      const checkMoving = async () => await homeMoved() ?? (timeExpired(time) ? relocationStopTimeout(step) : undefined);
      if (timeExpired(time)) return relocationStopTimeout(step);
      step = "verify-source";
      await contextStop?.verifySource();
      if (timeExpired(time)) return relocationStopTimeout(step);
      const stopped=await stopLocalSession(id,moving,io,options.clock,time.remaining(),
        moving ? homeMoved : checkGenericStop,onFailure,placement,time);if(!stopped.ok)return stopped;
      step = "freeze-membership";
      if (placement) {
        const changed = await checkMoving(); if (changed) return changed;
        const { links } = contextStoreLinks(placement, options);
        const stores = createStorePort(options.config, options.globalDb);
        try {
          const db = stores.openStore(links[0].key).db;
          if (contextStop?.seedStopped && moving && !db.prepare("SELECT 1 FROM roam_sessions WHERE session_id=? AND epoch=? AND state='frozen'").get(id, moving.epoch - 1))
            await contextStop.seedStopped();
          const changedBeforeFreeze = await checkMoving(); if (changedBeforeFreeze) return changedBeforeFreeze;
          if (!moving || db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=? AND epoch=? AND state IN ('active','frozen')")
              .run(id, moving.epoch - 1).changes !== 1) return unverifiedStop();
        } finally { stores.close(); }
        return stopped;
      }
      const known=readManagedPlacementValue(options.globalDb, id);
      const row=options.globalDb.prepare("SELECT stores_json,file,cwd FROM roam_locations WHERE session_id=?").get(id) as {stores_json:string;file:string|null;cwd:string|null}|undefined;
      // A first-time ordinary source may be cataloged by mapWorkspace before
      // it finishes seeding. Keep its membership seedable until capture
      // records the verified transcript and cwd. The moving home bars pi.
      if (beforeOrdinaryCapture && moving && !known && row?.file === null && row.cwd === null) return stopped;
      const keys=known?parsePlacement(known).stores:row?parseLocationStores(JSON.parse(row.stores_json)):[];
      const stores=createStorePort(options.config,options.globalDb);
      try {for(const key of keys)if(key.startsWith("worktree:"))stores.openStore(key).db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=? AND state='active'").run(id);}
      finally {stores.close();}
      return stopped;
    }, time.signal, time.remaining()); } catch (error) {
      if (timeExpired(time)) return relocationStopTimeout(step);
      if (error instanceof MoveRefusal) return refusal(error.code as V0RefusalCode, error.message);
      if (error instanceof SessionSeedBusy) return seedBusyRefusal(error);
      if ((error as {code?:string}|null)?.code === "lock-occupied") return relocationStopTimeout(step);
      try {
        onFailure?.({ substep: "freeze-membership", at: options.clock.now(), pid: null, startIdentity: null, ...errorDiagnostic(error) });
      } catch { /* Diagnostics cannot replace the original refusal. */ }
      return refusal("stop-check-failed","The stopped source membership could not be frozen.");
    } finally { if (!contextStop) time.close(); }
  }
  function retainedLocalCopy(id: SessionId): boolean {
    const db = options.globalDb;
    try {
      const row = db.prepare("SELECT file,cwd,stores_json FROM roam_locations WHERE session_id=?").get(id) as
        {file: string | null; cwd: string | null; stores_json: string} | undefined;
      if (!row) return false;
      if (row.file !== null && row.cwd !== null) return true;
      for (const key of parseLocationStores(JSON.parse(row.stores_json), { allowEmpty: true })) {
        if (!key.startsWith("worktree:")) continue;
        try {
          const store = openRoamStoreReadOnly(db, key);
          if (!store) continue;
          try {
            const meta = store.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as
              {machine_id: string; store_key: string | null} | undefined;
            if (meta?.machine_id === options.config.machineId && (meta.store_key === null || meta.store_key === key) &&
                store.prepare("SELECT 1 FROM roam_sessions WHERE session_id=? AND state IN ('active','frozen')").get(id)) return true;
          } finally { store.close(); }
        } catch { /* An unreadable store does not establish local provenance. */ }
      }
    } catch { /* Leave an unknown foreign copy unconfirmed. */ }
    return false;
  }
  async function entries(): Promise<readonly SupervisorEntry[]> {
    const homes=await options.homes.list(), byId=new Map(homes.map(home=>[home.sessionId,home]));
    const placements = new Map<SessionId, SessionPlacement | null>();
    const rows = localRecordRows(options.globalDb, "relocate-managed");
    for (const {key,value,valid} of rows) {
      if (key === null) continue;
      const id = key as SessionId;
      let placement: SessionPlacement | null = null;
      if (valid && !placements.has(id)) {
        try {
          const parsed = parsePlacement(value);
          if (parsed.sessionId === id && parsed.machineId === options.config.machineId) placement = parsed;
        } catch { /* An invalid placement does not make the home list unavailable. */ }
      }
      placements.set(id,placement);
    }
    const machine = options.config.machineId;
    const ids = new Set(placements.keys());
    for (const home of homes) {
      if (home.machineId === machine || home.state === "moving" && home.destination === machine ||
          home.state === "stopped" && !ids.has(home.sessionId) && retainedLocalCopy(home.sessionId)) ids.add(home.sessionId);
    }
    const result: SupervisorEntry[]=[];
    for(const sessionId of ids) {
      const home = byId.get(sessionId) ?? null;
      if (options.cutover?.sessionBlockers[sessionId]) {
        result.push({ sessionId, home, placement: null, placementRefusal: { code: "legacy-record-unconverted",
          message: "The saved local session records must be settled or converted first.", nextStep: "Run spider roam doctor." } });
        continue;
      }
      if (home?.state === "stopped") {
        const placement = home.machineId === machine ? placements.get(sessionId) : null;
        result.push({sessionId,home,placement:placement ?? null});
        continue;
      }
      const saved = placements.get(sessionId);
      if (saved === null) {
        result.push({sessionId,home,placement:null,placementRefusal:{code:"destination-copy-missing",
          message:"The saved placement for this session is invalid.",nextStep:"Restore this session's local placement before trying again."}});
        continue;
      }
      const found = saved ? null : await locate(options.config.machineId,sessionId);
      result.push({sessionId,home,placement:saved ?? (found?.ok ? found.value : null)});
    }
    return result;
  }
  return {owner,start,confirm,stop,locate,publishHome,activate,finalizeArrival,entries,checkLaunchReady,freezeStoppedPlacement,...stopped};
}
export function createLocalSessionMachinePorts(options: RelocateAdapterOptions): SessionMachinePorts & Pick<LocalRuntime, "checkLaunchReady"> {
  const local=createLocalRuntime(options);
  return {locate:local.locate,publishHome:local.publishHome,activate:local.activate,start:local.start,confirm:local.confirm,checkLaunchReady:local.checkLaunchReady};
}
