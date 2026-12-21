import { execFile } from 'node:child_process';
import { constants, lstatSync, openSync, fstatSync, closeSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { posix } from 'node:path';
import { createArgvClient } from '@spider/herdr/client/argv-client';
import { invokeCli, machineAliases } from '@spider/herdr/client/hc';
import type { CliRequestOptions } from '@spider/herdr/client/cli-transport';
import { invokeExecResult, type ExecResult } from '@spider/herdr/client/bytes';
import { HerdrError, object, parseCore, selectedSocket, text } from '@spider/herdr/client/parse';
import { identifier } from "@spider/intercom/roam-link";
import { DEFAULT_LIMITS } from './contracts';
import { BOOTSTRAP_HOME_SCRIPT, BOOTSTRAP_AGENT_DIRECTORY_SCRIPT, BOOTSTRAP_IDENTITY_SCRIPT, BOOTSTRAP_LEGACY_PAIR_SCRIPT, BOOTSTRAP_SCRIPT, BOOTSTRAP_SETTINGS_SCRIPT } from './bootstrap-script';
import { getProvisionRemoteScript, isProvisionAction, isProvisionCause, isProvisionReplyCode, UnsupportedProvisioningNodeError } from './provision-remote-script';
import { validIntercomReadiness } from './intercom-readiness';
import { isCorePinStatus } from './enrollment';
import { isPiUsage, releaseReason, releaseValue } from './release-receipt';
import { isMachineId } from './machine-id';
import { normalizeConfiguredClis, normalizeCoreUnit, parseBootstrapInventory, sanitizeBootstrapError } from './bootstrap-reply';
import { assertDispatch, dispatchPeers, matchesDispatchCore } from './peer-policy';
import { readLocalRoamIdentity } from './local-identity';
import { readRoute } from './deploy-owner';
import { strictFleetJson } from './deploy-wire';
import type { BootstrapPeer, CallOptions, Journal, Peer, RoamConfig, Transport } from './contracts';
import type { AgentDirectoryProbe, CoreFence, LegacyPairStatus } from './provision-contracts';
import type { EnrollmentReservation } from "./peer-reservations";
import { LEGACY_PAIR_INVENTORY_FAILURES, TARGET_SETUP_LOAD_FAILED } from './provision-contracts';
import { validSettingsDigests, validSelectedPaths } from './selected-files';
import { destinationPermissionPath, isPermissionTighteningCount, permissionTreeRoot, isAgentModeFailure, isInstallModeFailure, isAgentModeRepairs, isAgentModePreview, agentModeRefusal } from './provision-permissions';
import type { SettingsDestinationPreview, SettingsKeyDigest } from './selected-files';

type CoreObservation = CoreFence;
interface Resolved { peer: Peer; core: CoreObservation; invalidated?: 'core-changed' | 'peer-invalidated' }
type Route = { kind: 'enrolled'; peer: Peer } | { kind: 'bootstrap'; peer: BootstrapPeer };

function coreChanged(): HerdrError & { retryable: true } {
  return Object.assign(new HerdrError('core-changed', 'Herdr core identity changed; resolve the peer again'), { retryable: true as const });
}
function invalidHandle(state: Resolved): HerdrError & { retryable: true } {
  return state.invalidated === 'core-changed' ? coreChanged()
    : Object.assign(new HerdrError('peer-invalidated', 'The peer handle is no longer valid; resolve it again'), { retryable: true as const });
}
function observationFailure(error: unknown): unknown {
  return error instanceof HerdrError && (error.code === 'core-unavailable' || error.code === 'machine-not-found')
    ? Object.assign(error, { retryable: true as const }) : error;
}
function sameCore(a: CoreObservation, b: CoreObservation): boolean {
  return a.local === b.local && a.remote === b.remote;
}
function validCore(value: unknown): value is CoreObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const core = value as Record<string, unknown>;
  return Object.keys(core).length === 2 && ['local', 'remote'].every(key => typeof core[key] === 'string' &&
    (core[key] as string).length > 0 && (core[key] as string).length <= 4096 && !/[\u0000-\u001f\u007f]/.test(core[key] as string));
}
function samePeer(a: Peer, b: Peer): boolean {
  return a.machineId === b.machineId && a.alias === b.alias && a.node === b.node && a.pi === b.pi &&
    a.cli === b.cli && a.core === b.core && a.globalRoot === b.globalRoot && a.agentDir === b.agentDir && a.coreUnit === b.coreUnit;
}
function snapshotCall(options: CallOptions): CallOptions {
  return { timeoutMs: options.timeoutMs, maxBytes: options.maxBytes,
    ...(options.stdin === undefined ? {} : { stdin: Buffer.from(options.stdin) }),
    ...(options.remoteTimeoutMs === undefined ? {} : { remoteTimeoutMs: options.remoteTimeoutMs }),
    ...(options.postReserveMs === undefined ? {} : { postReserveMs: options.postReserveMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.stdinForTimeout === undefined ? {} : { stdinForTimeout: options.stdinForTimeout }),
    ...(options.onStdinHandoff === undefined ? {} : { onStdinHandoff: options.onStdinHandoff }),
    ...(options.onConnected === undefined ? {} : { onConnected: options.onConnected }) };
}
function privateProtocol(argv: readonly string[]): boolean {
  return argv[0] === 'roam' && (argv[1] === 'agent' || argv[1] === 'observe' || argv[1] === 'artifact' && argv[2] === 'receive' ||
    argv[1] === 'intercom' && (argv[2] === 'exchange' || argv[2] === 'revoke-local' || argv[2] === 'setup-local' || argv[2] === 'observe-fence' || argv[2] === 'cleanup-local' || argv[2] === 'start-broker'));
}
function remoteArgs(peer: Peer, argv: readonly string[]): string[] {
  return ['/usr/bin/env', `SPIDER_ROAM_PI=${peer.pi}`, ...(peer.agentDir ? [`PI_CODING_AGENT_DIR=${peer.agentDir}`] : []),
    peer.node, peer.cli, ...(privateProtocol(argv) ? ['--global-root', peer.globalRoot] : []), ...argv];
}
function bootstrapTarget(value: BootstrapPeer): BootstrapPeer {
  const invalid = () => { throw new HerdrError('invalid-bootstrap-request', 'Invalid bootstrap probe request'); };
  if (!value || typeof value !== 'object') return invalid();
  const { alias, node, pi, cli, core, globalRoot, agentDir } = value;
  if (typeof alias !== 'string' || !alias || alias.length > 255 || alias.trim() !== alias || /[\u0000-\u001f\u007f]/.test(alias) ||
      [node, pi, cli, core, globalRoot, ...(agentDir === undefined ? [] : [agentDir])].some(file => typeof file !== 'string' || file.length > 4096 || !posix.isAbsolute(file) || /[\u0000-\u001f\u007f]/.test(file))) return invalid();
  return Object.freeze({ alias, node, pi, cli, core, globalRoot, ...(agentDir === undefined ? {} : { agentDir }) });
}
function parseLegacyPairReply(bytes: Buffer): LegacyPairStatus {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new HerdrError('invalid-bootstrap-reply', 'Invalid pair inventory reply'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'kind,value,version')
    throw new HerdrError('invalid-bootstrap-reply', 'Invalid pair inventory reply');
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || row.kind !== 'legacy-pair' || typeof row.value !== 'string' ||
      !['legacy-upgrade-ready', 'legacy-upgrade-blocked', 'legacy-upgrade-unverified'].includes(row.value) && !Object.hasOwn(LEGACY_PAIR_INVENTORY_FAILURES, row.value))
    throw new HerdrError('invalid-bootstrap-reply', 'Invalid pair inventory reply');
  return row.value as LegacyPairStatus;
}
function deadline(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new HerdrError('invalid-cli-deadline', 'A finite positive deadline is required');
  }
}

export interface TransportOptions { binary: string; env: Readonly<NodeJS.ProcessEnv>; readonly enrolled: readonly Peer[]; policy?: RoamConfig }
export const syncVersion = ["/bin/sync","--version"] as const;
export const ddHelp = ["/bin/dd","--help"] as const;
export const ddFlags = ["/bin/dd","if=/dev/null","of=/dev/null","count=0","iflag=skip_bytes,count_bytes","oflag=append","conv=notrunc"] as const;
export function toolCheck(args:readonly string[]):boolean {
  return [syncVersion,ddFlags,ddHelp].some(expected=>expected.length === args.length && expected.every((arg,i)=>arg === args[i]));
}
export interface DeployChannel {
  runShort(argv:readonly string[],stdin?:Buffer):Promise<ExecResult>;
  write(path:string,bytes:Buffer):Promise<void>;
  read(path:string,maxBytes:number):Promise<Buffer|null>;
  run(argv:readonly string[],action:string):Promise<{terminal:string}>;
  boot():string;
  identity():Promise<string>;
  statAbsent(path:string):Promise<boolean>;
  terminal(action:string,slot:string):Promise<{exit:number;signal:null}|null>;
  running(pid:number,birth:string):Promise<boolean>;
}
export async function openDeployChannel(options:TransportOptions,peer:Peer,pin:{local:string;remote:string},
  owner:{root:string;run:string;probeRun?:string}):Promise<DeployChannel> {
  if (owner.probeRun !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(owner.probeRun)) throw coreChanged();
  const route = await readRoute(owner.root,owner.run);
  if (route.coreId !== pin.local) throw coreChanged();
  const env = {...options.env,HC_SOCKET:route.socket};
  return transportPorts({...options,env},undefined,{alias:peer.alias,core:pin}).openDeploy(peer,pin,owner,route.socket);
}
const INTERCOM_ROUTE_CHECK_MS = 10_000;
export interface IntercomRoutePin { handle: Peer; coreId: string }
export type IntercomPinStatus = 'same' | 'changed' | 'unknown';
interface IntercomRouteTransport {
  transport: Transport;
  pin(peer: Peer, signal: AbortSignal): Promise<IntercomRoutePin>;
  checkPin(pin: IntercomRoutePin, signal: AbortSignal): Promise<IntercomPinStatus>;
  readBoxMachines(pin: IntercomRoutePin, signal: AbortSignal): Promise<Buffer>;
}
export interface ProvisionTransport {
  transport: Transport;
  pinIntercomPeer(peer: Peer): Promise<{ handle: Peer; machineId: string; coreId: string }>;
  probeHome(peer: Peer): Promise<string>;
  probeAgentDirectory(peer: Peer, home: string): Promise<AgentDirectoryProbe>;
  previewSettings(peer: Peer, home: string, entries: readonly SettingsKeyDigest[], maximum: number, core: CoreFence, selectedPaths?: readonly string[]): Promise<SettingsDestinationPreview>;
  claimIdentity(peer: Peer, operationId: string, core: CoreFence): Promise<{ machineId: string; coreId: string }>;
  executeProvision(peer: Peer, request: Record<string, unknown>): Promise<unknown>;
  launchRelease(peer: Peer, operationId: string, requestFile: string): Promise<{ terminal: string }>;
}

type EnrollmentRoute = Pick<EnrollmentReservation, "alias" | "core">;

async function observeRoute(binary: string, env: Readonly<NodeJS.ProcessEnv>, alias: string, signal: AbortSignal, exactOnly: boolean): Promise<{ core: CoreObservation; connected: boolean; remoteSession: unknown }> {
  const call = { timeoutMs: DEFAULT_LIMITS.controlMs, signal };
  const local = parseCore(await invokeCli(binary, ['server', 'status', '--json'], env, DEFAULT_LIMITS.replyBytes, undefined, call), env).coreId;
  const reply = object(await invokeCli(binary, ['machine', 'ls', '--json'], env, DEFAULT_LIMITS.replyBytes, undefined, call));
  if (!Array.isArray(reply.machines)) throw new HerdrError('invalid-reply', 'Expected a machine list');
  const rows = reply.machines.map(object);
  const exact = rows.filter(machine => machine.name === alias);
  const matches = exactOnly || exact.length ? exact : rows.filter(machine => machineAliases(machine).includes(alias.toLowerCase().replace(/\.$/, '')));
  if (!matches.length) throw new HerdrError('machine-not-found', 'The requested machine is unavailable');
  if (matches.length !== 1) throw new HerdrError('machine-ambiguous', 'The requested machine name is ambiguous');
  const core = { local, remote: text(matches[0].id) };
  const connected = matches[0].state === 'connected';
  if (exactOnly) {
    if (!validCore(core)) throw new HerdrError('invalid-reply', 'Invalid core identity');
    if (core.local === core.remote) throw new HerdrError('machine-is-local', 'The requested machine is the local core');
    if (!connected) throw new HerdrError('machine-disconnected', 'The requested machine is not connected');
  }
  return { core, connected, remoteSession: matches[0].session };
}

/** Select an exact connected name without probing or trusting the box's Spider identity. */
export async function observeProvisionRoute(options: Pick<TransportOptions, 'binary' | 'env'>, alias: string, configured = false): Promise<CoreFence> {
  createArgvClient(options); // Apply the same socket/isolation guard as provision transport.
  const env = Object.freeze({ ...options.env, HC_SOCKET: selectedSocket(options.env) });
  try {
    const { core } = await observeRoute(options.binary, env, alias, AbortSignal.timeout(DEFAULT_LIMITS.controlMs), !configured);
    if (!validCore(core) || core.local === core.remote) throw new HerdrError("invalid-reply", "Cannot verify the configured core");
    return core;
  }
  catch (error) { throw sanitizeBootstrapError(error); }
}

interface DeployRouteTransport {
  openDeploy(peer:Peer,pin:{local:string;remote:string},owner:{root:string;run:string;probeRun?:string},socket:string,stage?:(channel:StagingChannel)=>void):Promise<DeployChannel>;
}
function transportPorts(options: TransportOptions, journal?: Journal, reservation?: EnrollmentRoute): ProvisionTransport & IntercomRouteTransport & DeployRouteTransport {
  const pinnedEnrollment = reservation && { alias: reservation.alias, core: { ...reservation.core } };
  const binary = options.binary;
  const client = createArgvClient({ binary, env: options.env });
  const env = Object.freeze({ ...options.env, HC_SOCKET: selectedSocket(options.env) });
  const current = new Map<string, Resolved>();
  const handles = new WeakMap<Peer, Resolved>();
  const provisionCores = new Map<string, CoreObservation>();

  async function observe(alias: string, signal: AbortSignal) {
    if (options.policy?.peerPolicySha256 !== undefined) {
      const observation = await observeRoute(binary, env, alias, signal, true);
      if (!matchesDispatchCore(options.policy, alias, observation.core.remote)) throw coreChanged();
      return observation;
    }
    if (!pinnedEnrollment) return observeRoute(binary, env, alias, signal, false);
    if (alias !== pinnedEnrollment.alias) throw new HerdrError('machine-not-enrolled', 'The requested machine is not reserved');
    // Any missing or ambiguous observation after reservation is uncertainty, not
    // permission to direct work to a replacement or to reserve a different UUID.
    let observation;
    try { observation = await observeRoute(binary, env, alias, signal, true); }
    catch { throw new HerdrError('core-unavailable', 'Cannot verify the reserved Herdr route'); }
    if (!sameCore(observation.core, pinnedEnrollment.core)) throw coreChanged();
    return observation;
  }

  function invalidate(alias: string, expected: Resolved | undefined, reason: Resolved['invalidated'] = 'peer-invalidated'): void {
    if (current.get(alias) === expected) {
      current.delete(alias);
      if (expected) expected.invalidated = reason;
    }
  }
  function enrollment(peer: Peer): Peer {
    const matches = options.enrolled.filter(candidate => candidate.alias === peer.alias);
    if (matches.length !== 1 || !samePeer(matches[0], peer) ||
        options.policy && !dispatchPeers(options.policy, [peer]).length) {
      throw new HerdrError('machine-not-enrolled', 'The requested machine is not enrolled');
    }
    return matches[0];
  }
  function resolved(peer: Peer): Resolved {
    const state = handles.get(peer);
    if (!state) throw new HerdrError('unresolved-peer', 'Resolve the enrolled machine before using it');
    if (current.get(state.peer.alias) !== state) throw invalidHandle(state);
    try { enrollment(state.peer); }
    catch (error) { invalidate(state.peer.alias, state); throw error; }
    return state;
  }

  async function bracket<T>(route: Route, expected: Resolved | undefined, timeoutMs: number,
    call: (signal: AbortSignal, remainingMs: number, core: CoreObservation, remoteSession: unknown) => Promise<T>,
    callOptions?: { signal?: AbortSignal; onConnected?: (connected: boolean) => void }): Promise<{ value: T; core: CoreObservation }> {
    const alias = route.peer.alias;
    const observed = expected ?? current.get(alias);
    const requireEnrollment = () => {
      if (route.kind === 'bootstrap') {
        if (options.policy?.peerPolicySha256 !== undefined) throw new HerdrError('machine-not-enrolled', 'Bootstrap is disabled by peer policy');
        return;
      }
      try { enrollment(route.peer); }
      catch (error) { invalidate(alias, observed); throw error; }
    };
    deadline(timeoutMs);
    const aborter = new AbortController();
    const aborted = () => aborter.abort();
    if (callOptions?.signal?.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted');
    callOptions?.signal?.addEventListener('abort', aborted, { once: true });
    const expiresAt = performance.now() + timeoutMs;
    let timedOut = false;
    const timeout = () => Object.assign(new HerdrError('cli-timeout', `Herdr request exceeded ${timeoutMs} ms`, { timeoutMs }), { retryable: true as const });
    const remaining = () => {
      const ms = Math.floor(expiresAt - performance.now());
      if (ms <= 0) { timedOut = true; aborter.abort(); throw timeout(); }
      return ms;
    };
    const timer = setTimeout(() => { timedOut = true; aborter.abort(); }, timeoutMs);
    try {
      requireEnrollment();
      let before: Awaited<ReturnType<typeof observe>>;
      try { before = await observe(alias, aborter.signal); }
      catch (error) { invalidate(alias, observed); throw observationFailure(error); }
      if (expected && current.get(alias) !== expected) throw invalidHandle(expected);
      if (expected && !sameCore(before.core, expected.core)) {
        invalidate(alias, expected, 'core-changed'); throw coreChanged();
      }
      requireEnrollment();
      callOptions?.onConnected?.(before.connected);
      let value: T | undefined;
      let failure: unknown;
      let failed = false;
      try { value = await call(aborter.signal, remaining(), before.core, before.remoteSession); }
      catch (error) { failed = true; failure = error; }
      if (aborter.signal.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted');
      let after: Awaited<ReturnType<typeof observe>>;
      try { after = await observe(alias, aborter.signal); }
      catch (error) { invalidate(alias, observed); throw observationFailure(error); }
      if (!sameCore(before.core, after.core)) {
        invalidate(alias, observed, 'core-changed'); throw coreChanged();
      }
      if (expected && current.get(alias) !== expected) throw invalidHandle(expected);
      requireEnrollment();
      remaining();
      if (failed) throw failure;
      return { value: value as T, core: before.core };
    } catch (error) {
      if (timedOut || performance.now() >= expiresAt) { invalidate(alias, observed); throw timeout(); }
      if (callOptions?.signal?.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted');
      throw error;
    } finally { clearTimeout(timer); callOptions?.signal?.removeEventListener('abort', aborted); }
  }

  const transport: Transport = {
    async resolve(peer, options) {
      const configured = Object.freeze({ ...enrollment(peer) });
      const previous = current.get(configured.alias);
      const file = posix.join(configured.globalRoot, 'roam', 'machine.json');
      const pinned = provisionCores.get(configured.alias);
      const observation = await bracket({ kind: 'enrolled', peer: configured }, undefined, options?.timeoutMs ?? DEFAULT_LIMITS.fileMs, (signal, remainingMs, core) => {
        if (pinned && !sameCore(core, pinned)) throw coreChanged();
        return client.exec(configured.alias, ['cat', '--', file], { timeoutMs: remainingMs, maxBytes: DEFAULT_LIMITS.replyBytes, signal });
      }, { signal: options?.signal })
        .catch(error => { invalidate(configured.alias, previous); throw error; });
      let machineId: unknown;
      try { machineId = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(observation.value))).machineId; }
      catch { invalidate(configured.alias, previous); throw new HerdrError('machine-mismatch', 'Cannot verify the enrolled machine identity'); }
      if (machineId !== configured.machineId) {
        invalidate(configured.alias, previous); throw new HerdrError('machine-mismatch', 'The remote machine identity does not match enrollment');
      }
      const existing = current.get(configured.alias);
      const handle = Object.freeze({ ...configured });
      const state = existing && sameCore(existing.core, observation.core) && samePeer(existing.peer, configured)
        ? existing : { peer: handle, core: observation.core };
      if (existing && state !== existing) existing.invalidated = sameCore(existing.core, observation.core) ? 'peer-invalidated' : 'core-changed';
      current.set(configured.alias, state);
      handles.set(handle, state);
      return handle;
    },
    async bootstrapProbe(peer, kind, options) {
      if (kind !== 'inventory') throw new HerdrError('invalid-bootstrap-kind', 'Unsupported bootstrap probe');
      const target = bootstrapTarget(peer);
      const timeoutMs = options?.timeoutMs ?? DEFAULT_LIMITS.controlMs;
      const maxBytes = options?.maxBytes ?? 64 * 1024;
      deadline(timeoutMs);
      if (timeoutMs > DEFAULT_LIMITS.directMs) throw new HerdrError('invalid-cli-deadline', 'Direct execution requires a deadline of at most 600 seconds');
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new HerdrError('invalid-byte-limit', 'A positive bootstrap reply limit is required');
      const checks = normalizeConfiguredClis(options?.configuredClis);
      const coreUnit = normalizeCoreUnit(options?.coreUnit);
      const legacyHome = options?.legacyHome;
      if (legacyHome !== undefined && (typeof legacyHome !== 'string' || legacyHome === '/' || legacyHome.length > 4096 ||
          !posix.isAbsolute(legacyHome) || posix.normalize(legacyHome) !== legacyHome || /[\u0000-\u001f\u007f]/.test(legacyHome) ||
          !(target.globalRoot === legacyHome || target.globalRoot.startsWith(`${legacyHome}/`))))
        throw new HerdrError('invalid-bootstrap-request', 'Invalid pair inventory home');
      if (options?.expectedCore !== undefined && !validCore(options.expectedCore)) throw new HerdrError('invalid-bootstrap-request', 'Invalid bootstrap probe request');
      const pinned = provisionCores.get(target.alias);
      if (pinned && options?.expectedCore && !sameCore(pinned, options.expectedCore)) throw coreChanged();
      const expectedCore = options?.expectedCore ? { ...options.expectedCore } : pinned;
      const request = { pi: target.pi, cli: target.cli, core: target.core,
        globalRoot: target.globalRoot, ...(target.agentDir ? { agentDir: target.agentDir } : {}), coreUnit,
        checks: checks.map(({ executable, authFile }) => ({ executable, authFile })) };
      if (Buffer.byteLength(JSON.stringify({ ...request, coreId: '' })) > 300_000) throw new HerdrError('invalid-bootstrap-request', 'Invalid bootstrap probe request');
      const result = await bracket({ kind: 'bootstrap', peer: target }, undefined, timeoutMs, async (signal, remainingMs, core) => {
        if (expectedCore && !sameCore(core, expectedCore)) throw coreChanged();
        const expiresAt = performance.now() + remainingMs;
        const stdin = Buffer.from(JSON.stringify({ ...request, coreId: core.remote }));
        if (stdin.length > 300_000) throw new HerdrError('invalid-bootstrap-request', 'Invalid bootstrap probe request');
        const bytes = await client.exec(target.alias, [target.node, '-e', BOOTSTRAP_SCRIPT],
          { timeoutMs: remainingMs, maxBytes: Math.min(maxBytes, 64 * 1024), stdin, signal });
        const inventory = parseBootstrapInventory(bytes, target, checks.length, coreUnit);
        if (legacyHome === undefined) return inventory;
        const pairInput = Buffer.from(JSON.stringify({ home: legacyHome, globalRoot: target.globalRoot }));
        const probePairs = async (timeoutMs: number): Promise<LegacyPairStatus> => {
          try {
            const pairBytes = await client.exec(target.alias, [target.node, '--input-type=module-typescript', '-e', BOOTSTRAP_LEGACY_PAIR_SCRIPT],
              { timeoutMs, maxBytes: Math.min(maxBytes, 8192), stdin: pairInput, signal });
            return parseLegacyPairReply(pairBytes);
          } catch (error) {
            if (signal.aborted || error instanceof HerdrError && ['cli-aborted', 'cli-timeout', 'core-changed', 'core-unavailable',
              'machine-not-found', 'machine-ambiguous', 'peer-invalidated'].includes(error.code)) throw error;
            return 'legacy-upgrade-unverified';
          }
        };
        let legacyPairs = await probePairs(remainingMs);
        if (legacyPairs === 'legacy-upgrade-unverified-journal-changed-during-probe' && !signal.aborted && performance.now() < expiresAt) {
          const beforeRetry = await observe(target.alias, signal);
          if (!sameCore(core, beforeRetry.core)) throw coreChanged();
          const retryMs = Math.floor(expiresAt - performance.now());
          // Discard the stale proof. Only the fresh probe can clear the refusal.
          if (retryMs > 0 && !signal.aborted) legacyPairs = await probePairs(retryMs);
        }
        return { ...inventory, legacyPairs };
      })
        .catch(error => { throw sanitizeBootstrapError(error); });
      return result.value;
    },
    async exec(peer, argv, options: CallOptions) {
      const state = resolved(peer);
      const args = remoteArgs(state.peer, argv);
      const call = snapshotCall(options);
      return (await bracket({ kind: 'enrolled', peer: state.peer }, state, call.timeoutMs, (signal, remainingMs) =>
        client.exec(state.peer.alias, args, { ...call, timeoutMs: remainingMs, signal }),
      { signal: call.signal, onConnected: call.onConnected })).value;
    },
    async run(peer, argv, operationId) {
      if (!operationId || /[\u0000-\u001f\u007f]/.test(operationId)) {
        throw new HerdrError('invalid-operation', 'A valid operation ID is required for a background launch');
      }
      const state = resolved(peer);
      const args = remoteArgs(state.peer, argv);
      return (await bracket({ kind: 'enrolled', peer: state.peer }, state, DEFAULT_LIMITS.launchMs, signal =>
        client.run(state.peer.alias, args, { 'spider.operation': operationId, 'spider.machine': state.peer.machineId }, { signal }))).value;
    },
    async read(peer, path, options: CallOptions) {
      const state = resolved(peer);
      const call = snapshotCall(options);
      return (await bracket({ kind: 'enrolled', peer: state.peer }, state, call.timeoutMs, (signal, remainingMs) =>
        client.exec(state.peer.alias, ['cat', '--', path], { ...call, timeoutMs: remainingMs, signal }))).value;
    },
    async write(peer, path, bytes, timeoutMs) {
      const state = resolved(peer);
      const target = state.peer.alias.startsWith('-') ? [`--on=${state.peer.alias}`] : ['--on', state.peer.alias];
      const input = Buffer.from(bytes);
      await bracket({ kind: 'enrolled', peer: state.peer }, state, timeoutMs, async (signal, remainingMs) => {
        const call = { timeoutMs: remainingMs, signal, strictInput: true } satisfies CliRequestOptions;
        try { return await invokeCli(binary, ['file', 'write', '--json', ...target, '--', path], env, DEFAULT_LIMITS.replyBytes, input, call); }
        catch (error) {
          throw new HerdrError(error instanceof HerdrError ? error.code : 'cli-error', 'Remote file write failed');
        }
      });
    },
  };

  return {
    transport,
    async openDeploy(peer,pin,owner,socket,stage) {
      if (!options.policy || options.policy.role !== 'hub' || !validCore(pin)) throw coreChanged();
      const configured = {...enrollment(peer)}, state:Resolved = {peer:configured,core:{...pin}};
      current.set(configured.alias,state);
      async function local():Promise<void> {
        const route = await readRoute(owner.root,owner.run);
        if (route.socket !== socket || route.coreId !== pin.local || env.HC_SOCKET !== socket) throw coreChanged();
        const stat = lstatSync(socket);
        if (!stat.isSocket() || stat.isSymbolicLink() || realpathSync(socket) !== socket ||
            typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw coreChanged();
        const config = readLocalRoamIdentity(owner.root);
        if (config.role !== 'hub' || !config.enabled || config.machineId !== options.policy!.machineId ||
            !config.peers.some(row => samePeer(row,configured))) throw new HerdrError('machine-not-enrolled','The requested machine is not enrolled');
        assertDispatch(config,configured);
        if (config.peerPolicySha256 !== undefined && !matchesDispatchCore(config,configured.alias,pin.remote)) throw coreChanged();
      }
      async function readText(path:string,signal:AbortSignal,timeoutMs:number):Promise<string> {
        const target = configured.alias.startsWith('-') ? [`--on=${configured.alias}`] : ['--on',configured.alias];
        const value = object(await invokeCli(binary,['file','read','--json',...target,'--',path],env,524_288,undefined,{signal,timeoutMs}));
        if (typeof value.text !== 'string' || Buffer.byteLength(value.text) > 65_536 || value.first !== 1 ||
            !Number.isSafeInteger(value.lines) || (value.lines as number) < 0 || value.last !== value.lines) throw coreChanged();
        const lines = value.text === '' ? 0 : value.text.split('\n').length - (value.text.endsWith('\n') ? 1 : 0);
        if (lines !== value.lines) throw coreChanged();
        return value.text;
      }
      async function identity(signal:AbortSignal,timeoutMs:number):Promise<string> {
        let machine:Record<string,unknown>;
        try {
          const bytes = Buffer.from(await readText(posix.join(configured.globalRoot,'roam','machine.json'),signal,timeoutMs));
          if (bytes.length > 4096) throw coreChanged();
          machine = object(strictFleetJson(bytes));
        }
        catch { throw coreChanged(); }
        if (machine.machineId !== configured.machineId) throw coreChanged();
        const boot = (await readText('/proc/sys/kernel/random/boot_id',signal,timeoutMs)).trim();
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(boot)) throw coreChanged();
        return boot;
      }
      let boot:string|undefined;
      async function fenced<T>(call:(signal:AbortSignal,timeoutMs:number)=>Promise<T>):Promise<T> {
        await local();
        const outcome = await bracket({kind:'enrolled',peer:configured},state,60_000,async (signal,timeoutMs,core) => {
          if (!sameCore(core,pin)) throw coreChanged();
          await local();
          const before = await identity(signal,timeoutMs);
          if (boot !== undefined && before !== boot) throw coreChanged();
          await local();
          const result = await call(signal,timeoutMs);
          if (await identity(signal,timeoutMs) !== before) throw coreChanged();
          await local();
          boot ??= before;
          return result;
        });
        await local();
        return outcome.value;
      }
      await fenced(async () => undefined);
      const base = posix.join(configured.globalRoot,'roam');
      const confined = (path:string) => typeof path === 'string' && posix.isAbsolute(path) && posix.normalize(path) === path &&
        !/[\u0000-\u001f\u007f]/.test(path) && (path === base || path.startsWith(`${base}/`));
      const literal = (value:string) => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
      const runBase = posix.join(base,'deploy','runs',owner.run), probeSlot = posix.join(base,'preflight',owner.probeRun ?? owner.run,configured.machineId),
        probeNonce = posix.join(probeSlot,'nonce'), reserved = new Set<string>(), written = new Set<string>(), launched = new Set<string>();
      const slotPath = (path:string) => {
        if (path === probeSlot) return true;
        if (!path.startsWith(`${runBase}/`)) return false;
        const parts = path.slice(runBase.length+1).split('/');
        return parts.length === 2 && /^[a-f0-9]{64}$/.test(parts[0]) &&
          (parts[1] === 'in' || parts[1] === 'inputs' || parts[1] === 'act' || /^observe-[a-f0-9]{32}$/.test(parts[1]));
      };
      const file = (path:string) => confined(path) && (path === probeNonce ||
        slotPath(posix.dirname(path)) && (posix.basename(posix.dirname(path)) !== 'inputs' || posix.basename(path) === 'inputs.json') && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(posix.basename(path)));
      function allowed(argv:readonly string[],stdin?:Buffer):boolean {
        if (!argv.length || argv.length > 16 || !argv.every(literal)) return false;
        if (stdin === undefined && toolCheck(argv)) return true;
        if (argv[0] === '/bin/dd') {
          if (argv.length === 5 && argv[4] === 'bs=1M' && argv[1].startsWith('of=') && argv[2] === 'oflag=append' && argv[3] === 'conv=notrunc') {
            const path = argv[1].slice(3);
            return !!stdin && stdin.length > 0 && stdin.length <= 4*1024*1024 && file(path) &&
              reserved.has(posix.dirname(path)) && written.has(path) && !['request.json','started.json','receipt.json'].includes(posix.basename(path));
          }
          if (argv.length === 6 && argv[1].startsWith('if=') && argv[2] === 'iflag=skip_bytes,count_bytes' &&
              /^skip=(0|[1-9][0-9]*)$/.test(argv[3]) && /^count=[1-9][0-9]*$/.test(argv[4]) && argv[5] === 'bs=1M') {
            const skip = Number(argv[3].slice(5)), count = Number(argv[4].slice(6));
            return stdin === undefined && file(argv[1].slice(3)) && Number.isSafeInteger(skip) && Number.isSafeInteger(count) &&
              Number.isSafeInteger(skip+count) && count <= 4*1024*1024;
          }
          return false;
        }
        if (stdin !== undefined) return false;
        if (argv[0] === '/bin/mkdir') return argv.length === 4 && argv[1] === '-m' && argv[2] === '700' && confined(argv[3]);
        if (argv[0] === '/bin/chmod') return argv.length === 3 && argv[1] === '600' && file(argv[2]) &&
          reserved.has(posix.dirname(argv[2])) && written.has(argv[2]);
        if (argv[0] === '/bin/sync') return argv.length >= 2 && argv.slice(1).every(path => path === configured.globalRoot || confined(path));
        if (argv[0] === '/bin/rm') return argv.length === 3 && argv[1] === '--' && argv[2] === probeNonce && reserved.has(probeSlot) && written.has(probeNonce);
        if (argv[0] === '/usr/bin/sha256sum') return argv.length === 4 && argv[1] === '-z' && argv[2] === '--' && posix.isAbsolute(argv[3]) && posix.normalize(argv[3]) === argv[3];
        if (argv[0] === '/usr/bin/stat' && argv[1] === '-f') return argv.length === 6 && argv[2] === '-c' && argv[3] === '%i:%a:%S' &&
          argv[4] === '--' && (argv[5] === configured.globalRoot || argv[5] === configured.cli);
        if (argv[0] === '/usr/bin/stat') return argv.length === 6 && argv[1] === '-c' && argv[2] === '%u:%f:%h:%s:%d:%i' && argv[3] === '--' && argv[4] === '/proc/self/.' && posix.isAbsolute(argv[5]);
        return false;
      }
      const absent = async (path:string) => {
          return fenced(async (signal,timeoutMs) => {
            const target = configured.alias.startsWith('-') ? [`--on=${configured.alias}`] : ['--on',configured.alias];
            const value = object(await invokeCli(binary,['exec','--json',...target,'--timeout',String(Math.max(1,Math.floor(timeoutMs/1000))),
              '--','/usr/bin/env','-i','/usr/bin/stat','--',path],env,65_536,undefined,{signal,timeoutMs}));
            if (value.code !== 1 || value.signal !== null || value.timed_out !== false || value.truncated !== false ||
                value.stdout !== '' || typeof value.stderr !== 'string' || value.stderr.length > 8192 ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.stderr)) return false;
            const bytes = Buffer.from(value.stderr,'base64');
            if (bytes.length > 4096 || bytes.toString('base64') !== value.stderr) return false;
            let message:string;
            try { message = new TextDecoder('utf-8',{fatal:true}).decode(bytes); } catch { return false; }
            return /^(?:\/usr\/bin\/)?stat: cannot stat(?:x)? [^\r\n]+: No such file or directory\n$/.test(message);
          });
      };
      const execute = (args:readonly string[],input:Buffer|undefined,maxStdout:number) =>
          fenced(async (signal,timeoutMs) => {
            const target = configured.alias.startsWith('-') ? [`--on=${configured.alias}`] : ['--on',configured.alias];
            return invokeExecResult(binary,['exec',...target,'--timeout',String(Math.max(1,Math.floor(timeoutMs/1000))),
              ...(input === undefined ? [] : ['--stdin']),'--','/usr/bin/env','-i',...args],env,{signal,timeoutMs,maxStdout,...(input === undefined ? {} : {stdin:input})});
          });
      stage?.(stagingChannel(configured.globalRoot,execute,absent));
      return {
        boot() { if (!boot) throw coreChanged(); return boot; },
        async identity() { return fenced(async () => configured.machineId); },
        async statAbsent(path) {
          if (path !== probeNonce) throw new HerdrError('invalid-path','Invalid probe file');
          return absent(path);
        },
        async terminal(action,slot) {
          if (!/^[a-f0-9]{64}$/.test(action) || !(slot === 'act' || /^observe-[a-f0-9]{32}$/.test(slot))) throw new HerdrError('invalid-argv','Invalid deploy terminal');
          return fenced(async (signal,timeoutMs) => {
            const labels = {'spider.operation':action,'spider.machine':configured.machineId,'spider.run':owner.run,'spider.slot':slot};
            const args = ['ls','--json','--all',...Object.entries(labels).flatMap(([key,value]) => ['--label',`${key}=${value}`])];
            const list = object(await invokeCli(binary,args,env,1_048_576,undefined,{signal,timeoutMs}));
            if (!Array.isArray(list.terminals) || list.terminals.length > 1024) return null;
            const rows = list.terminals.map(object).filter(row => {
              if (typeof row.address !== 'string') return false;
              const parts = row.address.split('/');
              return parts.length === 2 && (parts[0] === configured.alias || parts[0] === pin.remote) && /^[A-Za-z0-9_-]{1,64}$/.test(parts[1]);
            });
            if (rows.length !== 1 || typeof rows[0].address !== 'string') return null;
            const address = rows[0].address;
            const terminal = object(await invokeCli(binary,['get',address,'--json'],env,65_536,undefined,{signal,timeoutMs}));
            const saved = object(terminal.labels);
            if (terminal.address !== address || Object.entries(labels).some(([key,value]) => saved[key] !== value) ||
                terminal.state !== 'finished' || terminal.reason !== 'exited' || terminal.signal !== null || !Number.isSafeInteger(terminal.exit_code) ||
                (terminal.exit_code as number) < 0 || (terminal.exit_code as number) > 255) return null;
            return {exit:terminal.exit_code as number,signal:null};
          });
        },
        async running(pid,birth) {
          if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 4_194_304 || !/^linux:[0-9]+$/.test(birth)) return false;
          return fenced(async (signal,timeoutMs) => {
            const target = configured.alias.startsWith('-') ? [`--on=${configured.alias}`] : ['--on',configured.alias];
            const path = `/proc/${pid}`;
            const result = await invokeExecResult(binary,['exec',...target,'--timeout',String(Math.max(1,Math.floor(timeoutMs/1000))),
              '--','/usr/bin/env','-i','/usr/bin/stat','-c','%u:%f:%h:%s:%d:%i','--','/proc/self/.',path],env,
              {signal,timeoutMs,maxStdout:4096});
            if (result.exit !== 0 || result.signal !== null || result.hcError) return false;
            const rows = result.stdout.toString('utf8').trimEnd().split('\n');
            const parse = (row:string) => /^(\d+):([a-f0-9]+):(\d+):(\d+):(\d+):(\d+)$/.exec(row);
            const self = rows.length === 2 ? parse(rows[0]) : null, proc = rows.length === 2 ? parse(rows[1]) : null;
            if (!self || !proc || self[1] !== proc[1] || (Number.parseInt(proc[2],16) & 0o170000) !== 0o040000) return false;
            const value = await readText(`${path}/stat`,signal,timeoutMs), end = value.lastIndexOf(') ');
            if (end < 0 || !value.startsWith(`${pid} (`)) return false;
            const fields = value.slice(end+2).trim().split(/\s+/);
            return !['Z','X','x'].includes(fields[0]) && /^[0-9]+$/.test(fields[19] ?? '') && `linux:${fields[19]}` === birth;
          });
        },
        async runShort(argv,stdin) {
          const args = [...argv], input = stdin === undefined ? undefined : Buffer.from(stdin);
          if (!allowed(args,input)) throw new HerdrError('invalid-argv','Invalid deploy command');
          const ddRead = args[0] === '/bin/dd' && !toolCheck(args) && args[1].startsWith('if=');
          const maxStdout = ddRead ? Number(args[4].slice(6))+1 : args[0] === '/bin/dd' && args[1] !== '--help' ? 4096 : 65_536;
          const result = await execute(args,input,maxStdout);
          if (args[0] === '/bin/mkdir' && result.exit === 0 && result.signal === null && !result.hcError && slotPath(args[3])) reserved.add(args[3]);
          return result;
        },
        async write(path,bytes) {
          if (!file(path) || !reserved.has(posix.dirname(path)) || written.has(path) || bytes.length > 65_536 ||
              !/^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(posix.basename(path))) throw new HerdrError('invalid-path','Invalid deploy file');
          const input = Buffer.from(bytes);
          written.add(path);
          await fenced(async (signal,timeoutMs) => {
            const target = configured.alias.startsWith('-') ? [`--on=${configured.alias}`] : ['--on',configured.alias];
            const call:CliRequestOptions = {signal,timeoutMs,strictInput:true};
            const value = object(await invokeCli(binary,['file','write','--json',...target,'--',path],env,65_536,input,call));
            if (value.path !== path || value.bytes !== input.length) throw coreChanged();
          });
        },
        async read(path,maxBytes) {
          if (!file(path) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65_536) throw new HerdrError('invalid-path','Invalid deploy file');
          return fenced(async (signal,timeoutMs) => {
            try {
              const content = Buffer.from(await readText(path,signal,timeoutMs));
              if (content.length > maxBytes) throw new HerdrError('output-limit','Deploy file too large');
              return content;
            } catch (error) {
              if (error instanceof HerdrError && error.code === 'not_found') return null;
              throw error;
            }
          });
        },
        async run(argv,action) {
          const entryPrefix = `${posix.join(base,'deploy','staged')}/`;
          if (argv.length !== 18 || argv[0] !== '/usr/bin/env' || argv[1] !== '-i' || !posix.isAbsolute(argv[2]) ||
              argv[2].includes('=') || argv[3].includes('=') ||
              !argv[3].startsWith(entryPrefix) || !/^[a-f0-9]{64}\/package\/dist\/roam\/cli\.mjs$/.test(argv[3].slice(entryPrefix.length)) ||
              argv[4] !== 'roam' || argv[5] !== 'deploy-job' || argv[6] !== '--role' || !['act','observe'].includes(argv[7]) ||
              argv[8] !== '--run' || argv[9] !== owner.run || argv[10] !== '--action' || argv[11] !== action || !/^[a-f0-9]{64}$/.test(action) ||
              argv[12] !== '--root' || argv[13] !== configured.globalRoot || argv[14] !== '--request' || !/^[a-f0-9]{64}$/.test(argv[15]) ||
              argv[16] !== '--slot' || !(argv[17] === 'act' || /^observe-[a-f0-9]{32}$/.test(argv[17])) ||
              (argv[7] === 'act') !== (argv[17] === 'act') || !argv.every(literal))
            throw new HerdrError('invalid-argv','Invalid deploy launch');
          const slot = posix.join(runBase,action,argv[17]);
          if (!reserved.has(slot) || !written.has(posix.join(slot,'request.json')) || launched.has(slot)) throw new HerdrError('invalid-argv','Invalid deploy launch');
          launched.add(slot);
          return fenced((signal) => client.run(configured.alias,argv,{'spider.operation':action,'spider.machine':configured.machineId,
            'spider.run':owner.run,'spider.slot':argv[17]},{signal}));
        },
      };
    },
    async pin(peer, signal) {
      const handle = await transport.resolve(peer, { signal, timeoutMs: INTERCOM_ROUTE_CHECK_MS });
      const state = resolved(handle);
      if (!validCore(state.core)) throw new HerdrError('core-unavailable', 'Cannot verify the intercom route identity');
      return { handle, coreId: state.core.remote };
    },
    async checkPin(pin, signal) {
      let state: Resolved;
      try { state = resolved(pin.handle); }
      catch (error) {
        return error instanceof HerdrError && ['core-changed', 'machine-not-enrolled'].includes(error.code) ? 'changed' : 'unknown';
      }
      if (state.core.remote !== pin.coreId) return 'changed';
      let now: Awaited<ReturnType<typeof observe>>;
      try { now = await observe(state.peer.alias, AbortSignal.any([signal, AbortSignal.timeout(INTERCOM_ROUTE_CHECK_MS)])); }
      catch (error) { return error instanceof HerdrError && error.code === 'core-changed' ? 'changed' : 'unknown'; }
      if (!sameCore(now.core, state.core)) return 'changed';
      if (signal.aborted || !now.connected) return 'unknown';
      if (current.get(state.peer.alias) === state) return 'same';
      return state.invalidated === 'core-changed' ? 'changed' : 'unknown';
    },
    async readBoxMachines(pin, signal) {
      const state = resolved(pin.handle);
      if (state.core.remote !== pin.coreId) throw coreChanged();
      return (await bracket({ kind: 'enrolled', peer: state.peer }, state, INTERCOM_ROUTE_CHECK_MS,
        async (active, remaining, core, remoteSession) => {
          if (remoteSession !== null && (typeof remoteSession !== 'string' || !namespace(remoteSession)))
            throw new HerdrError('invalid-reply', 'The pinned route has no usable core namespace');
          const until = performance.now() + remaining;
          const call = (argv: readonly string[]) => client.exec(state.peer.alias,
            ['/usr/bin/env', `HC_SESSION=${remoteSession ?? 'default'}`, state.peer.core, ...argv],
            { timeoutMs: Math.max(1, Math.floor(until - performance.now())), signal: active, maxBytes: DEFAULT_LIMITS.replyBytes });
          const requireCore = async () => {
            const status = await call(['server', 'status', '--json']);
            if (parseCore(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(status)), env).coreId !== core.remote) throw coreChanged();
          };
          await requireCore();
          const inventory = await call(['machine', 'ls', '--json']);
          await requireCore();
          return inventory;
        }, { signal })).value;
    },
    async pinIntercomPeer(peer) {
      const handle = await transport.resolve(peer), state = resolved(handle);
      return { handle, machineId: state.peer.machineId, coreId: state.core.remote };
    },
    async launchRelease(peer, operationId, requestFile) {
      const state = resolved(peer);
      if (typeof operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operationId) ||
          requestFile !== posix.join(state.peer.globalRoot, 'roam', 'provision', operationId, 'release-request')) {
        throw new HerdrError('invalid-provision-request', 'Invalid provisioning request');
      }
      const approved = journal?.read(operationId).some(({ action, result }) => action === 'provision-consent' && result.approved === true &&
        result.target === state.peer.alias && result.machineId === state.peer.machineId);
      if (!approved) throw new HerdrError('consent-required', 'Provisioning consent must be recorded before installation');
      try {
        return (await bracket({ kind: 'enrolled', peer: state.peer }, state, DEFAULT_LIMITS.launchMs, signal =>
          client.run(state.peer.alias, [state.peer.node, '--input-type=module', '-e', getProvisionRemoteScript(), requestFile],
            { 'spider.operation': operationId, 'spider.machine': state.peer.machineId }, { signal }))).value;
      } catch (error) {
        if (error instanceof UnsupportedProvisioningNodeError) throw error;
        const allowed = new Set(['core-changed', 'core-unavailable', 'machine-not-found', 'machine-ambiguous', 'machine-not-enrolled',
          'peer-invalidated', 'cli-timeout', 'cli-aborted', 'cli-exit', 'missing-hc', 'spawn-error', 'reply-too-large']);
        const candidate = error instanceof HerdrError ? error.code : '';
        const safe = new HerdrError(allowed.has(candidate) ? candidate : 'release-launch-uncertain', 'Release launch needs reconciliation');
        if (error && typeof error === 'object' && 'retryable' in error && error.retryable === true) Object.assign(safe, { retryable: true });
        throw safe;
      }
    },
    async executeProvision(peer, request) {
      const state = resolved(peer);
      if (!request || typeof request !== 'object' || typeof request.action !== 'string' || !isProvisionAction(request.action) ||
          request.action === 'roaming-enabled' && (pinnedEnrollment || Object.hasOwn(request, 'restoreAutostart')) ||
          typeof request.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(request.operationId) ||
          request.machineId !== state.peer.machineId || request.globalRoot !== state.peer.globalRoot || request.node !== state.peer.node ||
          request.pi !== state.peer.pi || request.cli !== state.peer.cli) throw new HerdrError('invalid-provision-request', 'Invalid provisioning request');
      const consent = journal?.read(request.operationId).find(({ action, result }) => action === 'provision-consent' &&
        result.approved === true && result.target === state.peer.alias && result.machineId === state.peer.machineId);
      if (!consent) throw new HerdrError('consent-required', 'Provisioning consent must be recorded before installation');
      if (request.action === 'roaming-enabled' && !(typeof request.enabled === 'boolean' &&
          (consent.result.scope === 'roaming-enabled' && consent.result.enabled === request.enabled || request.enabled === true && consent.result.enablesRoaming === true)))
        throw new HerdrError('consent-required', 'Explicit roaming control consent is required');
      const file = request.file && typeof request.file === 'object' && !Array.isArray(request.file) ? request.file as Record<string, unknown> : null;
      const secretFile = request.action === 'install-files' && Array.isArray(file?.chunks) && file.chunks.some(chunk =>
        chunk && typeof chunk === 'object' && typeof chunk.name === 'string' && chunk.name.startsWith('secret-'));
      if ((request.action === 'auth-install' || request.action === 'secret-chunk' || secretFile) &&
          (!Array.isArray(request.providers) || !request.providers.length || request.providers.length > 64 ||
            new Set(request.providers).size !== request.providers.length || !Array.isArray(consent.result.providers) ||
            request.providers.some(provider => typeof provider !== 'string' || !(consent.result.providers as unknown[]).includes(provider)))) {
        throw new HerdrError('consent-required', 'Authentication providers must be confirmed before installation');
      }
      const timeout = DEFAULT_LIMITS.controlMs;
      let result: { value: Buffer; core: CoreObservation };
      try {
        result = await bracket({ kind: 'enrolled', peer: state.peer }, state, timeout, async (signal, remainingMs, core) => {
          let stdin: Buffer;
          try { stdin = Buffer.from(JSON.stringify({ ...request, core: state.peer.core, coreId: core.remote })); }
          catch { throw new HerdrError('invalid-provision-request', 'Invalid provisioning request'); }
          try {
            if (stdin.length > 2 * 1024 * 1024) throw new HerdrError('invalid-provision-request', 'Provisioning request is too large');
            return await client.exec(state.peer.alias, [state.peer.node, '--input-type=module', '-e', getProvisionRemoteScript()],
              { timeoutMs: remainingMs, maxBytes: request.action === 'agent-private-modes' ? 2 * 1024 * 1024 : 64 * 1024, stdin, signal });
          } finally { stdin.fill(0); }
        });
      } catch (error) {
        if (error instanceof UnsupportedProvisioningNodeError) throw error;
        const allowed = new Set(['core-changed', 'core-unavailable', 'machine-not-found', 'machine-ambiguous', 'machine-not-enrolled',
          'peer-invalidated', 'cli-timeout', 'cli-aborted', 'cli-exit', 'stdin-error', 'missing-hc', 'spawn-error', 'reply-too-large', 'invalid-provision-request']);
        const candidate = error instanceof HerdrError ? error.code : '';
        const safe = new HerdrError(allowed.has(candidate) ? candidate : 'provision-transport-failed', 'Provisioning transport failed');
        if (error && typeof error === 'object' && 'retryable' in error && error.retryable === true) Object.assign(safe, { retryable: true });
        throw safe;
      }
      let reply: Record<string, unknown>;
      try { reply = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.value))); }
      catch { throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply'); }
      const blocked = reply.error === 'release-in-progress' && Object.keys(reply).length === 4 &&
        typeof reply.operationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(reply.operationId);
      const permissionRoots = ['release-observe', 'release-prepare'].includes(request.action) ? [request.npmPrefix]
        : ['install-files', 'auth-install', 'switchover'].includes(request.action) ? [request.agentDir] : [];
      const recursive = reply.recursive === true && ['release-observe', 'release-prepare'].includes(request.action) &&
        typeof request.npmPrefix === 'string' && permissionTreeRoot(reply.path, request.npmPrefix);
      const permission = reply.error === 'destination-permissions-unsafe' &&
        (Object.keys(reply).length === 4 && !Object.hasOwn(reply, 'recursive') || Object.keys(reply).length === 5 && recursive) &&
        destinationPermissionPath(reply.path, request.home, permissionRoots);
      const agentFailure = reply.error === 'unsafe-destination' && Object.keys(reply).length === 4 && typeof request.home === 'string' &&
        (request.action === 'agent-private-modes' && typeof request.agentDir === 'string' && isAgentModeFailure(reply.details, request.home, request.agentDir) ||
          ['release-observe', 'release-prepare'].includes(request.action) && typeof request.npmPrefix === 'string' && isInstallModeFailure(reply.details, request.home, request.npmPrefix)) ? reply.details : undefined;
      const lookFailure = reply.error === 'unsafe-look-target' && Object.keys(reply).length === 4 &&
        request.action === 'install-look' && reply.details && typeof reply.details === 'object' && !Array.isArray(reply.details) &&
        Object.keys(reply.details).length === 1 && 'path' in reply.details &&
        destinationPermissionPath((reply.details as { path: unknown }).path, request.home, [request.agentDir])
        ? { path: (reply.details as { path: string }).path } : undefined;
      const hasCause = Object.hasOwn(reply, 'cause');
      const setupFailed = reply.error === TARGET_SETUP_LOAD_FAILED;
      const cause = hasCause && (reply.error === 'provision-failed' || setupFailed && request.action === 'switchover') &&
        Object.keys(reply).length === 4 && isProvisionCause(reply.cause) ? { cause: reply.cause } : undefined;
      if (reply.kind !== 'provision' || reply.version !== 1 || setupFailed && !cause ||
          (hasCause ? !cause : !(Object.keys(reply).length === 3 && reply.error !== 'release-in-progress' &&
            reply.error !== 'destination-permissions-unsafe' || blocked || permission || agentFailure || lookFailure))) {
        throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
      }
      if (Object.hasOwn(reply, 'error')) {
        if (typeof reply.error !== 'string' || !isProvisionReplyCode(reply.error)) throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
        if (reply.error === 'core-changed') { invalidate(state.peer.alias, state, 'core-changed'); throw coreChanged(); }
        throw new HerdrError(reply.error, agentFailure ? agentModeRefusal(agentFailure) : blocked ? `Provisioning is blocked by operation ${reply.operationId}` : 'Provisioning operation failed',
          blocked ? { blockingOperationId: reply.operationId } : permission ? { path: reply.path, ...(recursive ? { recursive: true } : {}) } : agentFailure ?? lookFailure ?? cause);
      }
      if (!Object.hasOwn(reply, 'value')) throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
      if (request.action === 'enrollment') {
        if (request.replaceCorePin === true) {
          const value = object(reply.value), replacement = object(value.replacement);
          if (Object.keys(value).sort().join() !== 'enrollment,replacement' || !['enrolled', 'already-enrolled'].includes(String(value.enrollment)) ||
              Object.keys(replacement).sort().join() !== 'newCoreId,newPinSha256,oldCoreId,oldPinSha256' ||
              ![replacement.oldCoreId, replacement.newCoreId].every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(id)) ||
              ![replacement.oldPinSha256, replacement.newPinSha256].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
            throw new HerdrError('invalid-provision-reply', 'Invalid core pin replacement reply');
          }
        } else if (reply.value !== 'enrolled' && reply.value !== 'already-enrolled') throw new HerdrError('invalid-provision-reply', 'Invalid enrollment reply');
      } else if (request.action === 'roaming-enabled') {
        const value = object(reply.value);
        if (Object.keys(value).length !== 1 || typeof value.enabled !== 'boolean' || value.enabled !== request.enabled)
          throw new HerdrError('invalid-provision-reply', 'Invalid participant flag reply');
      } else if (request.action === 'release-observe') {
        const value = object(reply.value);
        if (value.state === 'absent') {
          if (Object.keys(value).length !== 2 || typeof value.prepared !== 'boolean') throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
        } else if (value.state === 'started') {
          if (Object.keys(value).length !== 1) throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
        } else if (value.state === 'failed' || value.state === 'finished') {
          const hasUsage = Object.hasOwn(value, 'piUsage');
          const invalid = () => new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
          if (Object.keys(value).length !== (hasUsage ? 3 : 2) || hasUsage && !isPiUsage(value.piUsage)) throw invalid();
          if (value.state === 'failed') {
            if (!releaseReason(value.reason)) throw invalid();
          } else {
            const installed = value.value;
            if (!releaseValue(installed) || installed.pi !== state.peer.pi || installed.cli !== state.peer.cli ||
                installed.supervisor !== request.supervisor) throw invalid();
          }
        } else throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
      } else if (request.action === 'agent-private-modes') {
        if (typeof request.home !== 'string' || typeof request.agentDir !== 'string' || !isAgentModeRepairs(reply.value, request.home, request.agentDir))
          throw new HerdrError('invalid-provision-reply', 'Invalid private-mode repair summary');
      } else if (request.action === 'permission-summary') {
        const value = reply.value;
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
            !('changed' in value) || !isPermissionTighteningCount(value.changed)) throw new HerdrError('invalid-provision-reply', 'Invalid permission summary');
      } else if (request.action === 'switchover') {
        const value = object(reply.value);
        const hasLauncherWarning = Object.hasOwn(value, 'launcherWarning');
        if (Object.keys(value).length !== (hasLauncherWarning ? 2 : 1) || hasLauncherWarning && value.launcherWarning !== true ||
            !['applied', 'already', 'migration-pending'].includes(String(value.status))) {
          throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
        }
      } else if (request.action === 'verify') {
        const value = object(reply.value), keys = ['piSignedIn', 'nativeSqlite', 'extensionLoaded', 'exactSession', 'privateModes',
          'bundledIntercom', 'intercomUnique', 'legacyDrained', 'federation'];
        const inspectPairUnits = request.inspectPairUnits === true;
        if (Object.keys(value).length !== keys.length + 2 + (inspectPairUnits ? 1 : 0) ||
            inspectPairUnits && !(typeof value.pairUnitRepair === 'boolean' || value.pairUnitRepair === null) ||
            !isCorePinStatus(value.corePin) || keys.some(key => typeof value[key] !== 'boolean') || !validIntercomReadiness(value)) {
          throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
        }
      } else if (reply.value !== true) throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
      return reply.value;
    },
    async probeHome(peer) {
      const target = bootstrapTarget(peer);
      const result = await bracket({ kind: 'bootstrap', peer: target }, undefined, DEFAULT_LIMITS.controlMs, async (signal, remainingMs) => {
        const bytes = await client.exec(target.alias, [target.node, '-e', BOOTSTRAP_HOME_SCRIPT],
          { timeoutMs: remainingMs, maxBytes: 8192, signal });
        let home: unknown;
        try { home = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { /* Invalid metadata refuses below. */ }
        if (typeof home !== 'string' || home === '/' || home.length > 4096 || !posix.isAbsolute(home) ||
            posix.normalize(home) !== home || /[\u0000-\u001f\u007f]/.test(home)) throw new HerdrError('invalid-bootstrap-reply', 'Invalid destination home');
        return home;
      });
      return result.value;
    },
    async probeAgentDirectory(peer, home) {
      const target = bootstrapTarget(peer);
      if (typeof home !== 'string' || home.length > 4096 || home === '/' || !posix.isAbsolute(home) ||
          posix.normalize(home) !== home || /[\u0000-\u001f\u007f]/.test(home)) {
        throw new HerdrError('invalid-bootstrap-request', 'Invalid agent directory probe request');
      }
      try {
        const result = await bracket({ kind: 'bootstrap', peer: target }, undefined, DEFAULT_LIMITS.controlMs, async (signal, remainingMs) => {
          const stdin = Buffer.from(JSON.stringify({ home, ...(target.agentDir ? { agentDir: target.agentDir } : {}) }));
          let bytes: Buffer;
          try { bytes = await client.exec(target.alias, [target.node, '-e', BOOTSTRAP_AGENT_DIRECTORY_SCRIPT],
            { timeoutMs: remainingMs, maxBytes: 16 * 1024, stdin, signal }); }
          finally { stdin.fill(0); }
          let reply: Record<string, unknown>;
          try { reply = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
          catch { throw new HerdrError('invalid-bootstrap-reply', 'Invalid agent directory reply'); }
          const permission = reply.error === 'destination-permissions-unsafe' && Object.keys(reply).length === 4 &&
            target.agentDir !== undefined && destinationPermissionPath(reply.path, home, [target.agentDir]);
          const agentFailure = reply.error === 'unsafe-destination' && Object.keys(reply).length === 4 && target.agentDir !== undefined &&
            isAgentModeFailure(reply.details, home, target.agentDir) ? reply.details : undefined;
          if (reply.version !== 1 || reply.kind !== 'agent-directory' ||
              !(Object.keys(reply).length === 3 && reply.error !== 'destination-permissions-unsafe' || permission || agentFailure)) {
            throw new HerdrError('invalid-bootstrap-reply', 'Invalid agent directory reply');
          }
          if (agentFailure) throw new HerdrError('unsafe-destination', agentModeRefusal(agentFailure), agentFailure);
          if (permission) throw new HerdrError('destination-permissions-unsafe', 'Agent directory permissions are unsafe', { path: reply.path });
          if (reply.error === 'agent-directory-probe-failed') throw new HerdrError('agent-directory-probe-failed', 'Agent directory probe failed');
          if (reply.value !== 'default' && reply.value !== 'custom' && reply.value !== 'unknown') {
            throw new HerdrError('invalid-bootstrap-reply', 'Invalid agent directory reply');
          }
          return reply.value;
        });
        if (!validCore(result.core)) throw new HerdrError('invalid-bootstrap-reply', 'Invalid core identity');
        return { status: result.value, core: { ...result.core } };
      } catch (error) {
        const allowed = new Set(['core-changed', 'core-unavailable', 'machine-not-found', 'machine-ambiguous', 'cli-timeout',
          'cli-aborted', 'cli-exit', 'spawn-error', 'missing-hc', 'reply-too-large', 'invalid-bootstrap-reply', 'agent-directory-probe-failed', 'destination-permissions-unsafe', 'unsafe-destination']);
        const code = error instanceof HerdrError && allowed.has(error.code) ? error.code : 'agent-directory-probe-failed';
        const details = error instanceof HerdrError && error.details && typeof error.details === 'object' && 'path' in error.details &&
          code === 'destination-permissions-unsafe' && target.agentDir !== undefined && destinationPermissionPath(error.details.path, home, [target.agentDir])
          ? { path: error.details.path } : code === 'unsafe-destination' && target.agentDir !== undefined && error instanceof HerdrError &&
            isAgentModeFailure(error.details, home, target.agentDir) ? error.details : undefined;
        const safe = new HerdrError(code, isAgentModeFailure(details, home, target.agentDir) ? agentModeRefusal(details) : 'Agent directory probe failed', details);
        if (error && typeof error === 'object' && 'retryable' in error && error.retryable === true) Object.assign(safe, { retryable: true });
        throw safe;
      }
    },
    async previewSettings(peer, home, entries, maximum, requestedCore, selectedPaths = []) {
      const target = bootstrapTarget(peer);
      if (typeof home !== 'string' || home === '/' || home.length > 4096 || !posix.isAbsolute(home) || posix.normalize(home) !== home ||
          /[\u0000-\u001f\u007f]/.test(home) || !validCore(requestedCore) || !validSettingsDigests(entries) || !validSelectedPaths(selectedPaths) ||
          !Number.isSafeInteger(maximum) || maximum <= 0 || maximum > 256 * 1024 * 1024) {
        throw new HerdrError('invalid-bootstrap-request', 'Invalid settings preview request');
      }
      const expectedCore = { ...requestedCore }, prior = provisionCores.get(target.alias);
      if (prior && !sameCore(prior, expectedCore)) throw coreChanged();
      const snapshot = entries.map(entry => ({ path: [...entry.path], sha256: entry.sha256 }));
      const stdin = Buffer.from(JSON.stringify({ home, agentDir: target.agentDir ?? posix.join(home, '.pi', 'agent'), paths: snapshot.map(entry => entry.path), maximum, ...(selectedPaths.length ? { selectedPaths } : {}) }));
      if (stdin.length > 2 * 1024 * 1024) { stdin.fill(0); throw new HerdrError('invalid-bootstrap-request', 'Invalid settings preview request'); }
      try {
        const result = await bracket({ kind: 'bootstrap', peer: target }, undefined, DEFAULT_LIMITS.controlMs, async (signal, remainingMs, core) => {
          if (!sameCore(core, expectedCore)) throw coreChanged();
          const bytes = await client.exec(target.alias, [target.node, '--input-type=module-typescript', '-e', BOOTSTRAP_SETTINGS_SCRIPT],
            { timeoutMs: remainingMs, maxBytes: 2 * 1024 * 1024, stdin, signal });
          let reply: Record<string, unknown>;
          try { reply = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
          catch { throw new HerdrError('invalid-bootstrap-reply', 'Invalid settings preview reply'); }
          const permission = reply.error === 'destination-permissions-unsafe' && Object.keys(reply).length === 4 &&
            destinationPermissionPath(reply.path, home, [target.agentDir ?? posix.join(home, '.pi', 'agent')]);
          const agentFailure = reply.error === 'unsafe-destination' && Object.keys(reply).length === 4 &&
            isAgentModeFailure(reply.details, home, target.agentDir ?? posix.join(home, '.pi', 'agent')) ? reply.details : undefined;
          if (reply.version !== 1 || reply.kind !== 'settings-preview' ||
              !(Object.keys(reply).length === 3 && reply.error !== 'destination-permissions-unsafe' || permission || agentFailure)) {
            throw new HerdrError('invalid-bootstrap-reply', 'Invalid settings preview reply');
          }
          if (Object.hasOwn(reply, 'error')) {
            if (typeof reply.error !== 'string' || !['invalid-destination-settings', 'unsafe-destination', 'invalid-settings-preview', 'settings-preview-failed', 'destination-permissions-unsafe'].includes(reply.error)) {
              throw new HerdrError('invalid-bootstrap-reply', 'Invalid settings preview reply');
            }
            throw new HerdrError(reply.error, agentFailure ? agentModeRefusal(agentFailure) : 'Settings preview failed', permission ? { path: reply.path } : agentFailure);
          }
          const value = object(reply.value);
          if (!['digests,fingerprint', 'agentModes,digests,fingerprint'].includes(Object.keys(value).sort().join(',')) ||
              Object.hasOwn(value, 'agentModes') && !isAgentModePreview(value.agentModes, home, target.agentDir ?? posix.join(home, '.pi', 'agent')) || typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
              !Array.isArray(value.digests) || value.digests.length !== snapshot.length ||
              value.digests.some(digest => digest !== null && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)))) {
            throw new HerdrError('invalid-bootstrap-reply', 'Invalid settings preview reply');
          }
          const changedKeys = snapshot.filter((entry, index) => entry.sha256 !== (value.digests as (string | null)[])[index])
            .map(entry => entry.path.join('.')).sort();
          return { fingerprint: value.fingerprint, changedKeys,
            ...(isAgentModePreview(value.agentModes, home, target.agentDir ?? posix.join(home, '.pi', 'agent')) ? { agentModes: value.agentModes } : {}) };
        });
        return result.value;
      } catch (error) {
        const allowed = new Set(['core-changed', 'core-unavailable', 'machine-not-found', 'machine-ambiguous', 'cli-timeout', 'cli-aborted',
          'cli-exit', 'spawn-error', 'missing-hc', 'reply-too-large', 'invalid-bootstrap-reply', 'invalid-destination-settings', 'unsafe-destination',
          'invalid-settings-preview', 'settings-preview-failed', 'destination-permissions-unsafe']);
        const code = error instanceof HerdrError && allowed.has(error.code) ? error.code : 'settings-preview-failed';
        const details = error instanceof HerdrError && error.details && typeof error.details === 'object' && 'path' in error.details &&
          code === 'destination-permissions-unsafe' && destinationPermissionPath(error.details.path, home, [target.agentDir ?? posix.join(home, '.pi', 'agent')])
          ? { path: error.details.path } : code === 'unsafe-destination' && error instanceof HerdrError &&
            isAgentModeFailure(error.details, home, target.agentDir ?? posix.join(home, '.pi', 'agent')) ? error.details : undefined;
        const safe = new HerdrError(code, isAgentModeFailure(details, home, target.agentDir ?? posix.join(home, '.pi', 'agent')) ? agentModeRefusal(details) : 'Settings preview failed', details);
        if (error && typeof error === 'object' && 'retryable' in error && error.retryable === true) Object.assign(safe, { retryable: true });
        throw safe;
      } finally { stdin.fill(0); }
    },
    async claimIdentity(peer, operationId, requestedCore) {
      const target = bootstrapTarget(peer);
      if (!validCore(requestedCore)) throw new HerdrError('invalid-bootstrap-request', 'Invalid identity bootstrap request');
      const expectedCore = { ...requestedCore }, prior = provisionCores.get(target.alias);
      if (prior && !sameCore(prior, expectedCore)) throw coreChanged();
      if (!isMachineId(peer.machineId) || typeof peer.core !== 'string' || !posix.isAbsolute(peer.core) ||
          peer.core.length > 4096 || /[\u0000-\u001f\u007f]/.test(peer.core) ||
          typeof operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operationId)) {
        throw new HerdrError('invalid-bootstrap-request', 'Invalid identity bootstrap request');
      }
      const approved = journal?.read(operationId).some(({ action, result }) => action === 'provision-consent' &&
        result.approved === true && result.target === target.alias && result.machineId === peer.machineId);
      if (!approved) throw new HerdrError('consent-required', 'Provisioning consent must be recorded before identity creation');
      try {
        const result = await bracket({ kind: 'bootstrap', peer: target }, undefined, DEFAULT_LIMITS.controlMs, async (signal, remainingMs, core) => {
          if (!sameCore(core, expectedCore)) throw coreChanged();
          const stdin = Buffer.from(JSON.stringify({ globalRoot: target.globalRoot, machineId: peer.machineId, core: peer.core, coreId: core.remote, operationId, ...(pinnedEnrollment ? { fresh: true } : {}) }));
          const bytes = await client.exec(target.alias, [target.node, '--input-type=module-typescript', '-e', BOOTSTRAP_IDENTITY_SCRIPT],
            { timeoutMs: remainingMs, maxBytes: 16 * 1024, stdin, signal });
          let reply: Record<string, unknown>;
          try { reply = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
          catch { throw new HerdrError('invalid-bootstrap-reply', 'Invalid identity bootstrap reply'); }
          if (reply.version !== 1 || reply.kind !== 'identity') throw new HerdrError('invalid-bootstrap-reply', 'Invalid identity bootstrap reply');
          if (Object.hasOwn(reply, 'error')) {
            if (Object.keys(reply).length !== 3 || typeof reply.error !== 'string' ||
                !['invalid-request', 'core-unavailable', 'core-changed', 'unsafe-identity', 'machine-mismatch', 'identity-bootstrap-failed'].includes(reply.error)) {
              throw new HerdrError('invalid-bootstrap-reply', 'Invalid identity bootstrap reply');
            }
            if (reply.error === 'core-changed') throw coreChanged();
            throw new HerdrError(reply.error, 'Identity bootstrap failed');
          }
          if (Object.keys(reply).length !== 4 || !Object.hasOwn(reply, 'coreId') || !Object.hasOwn(reply, 'machineId')) {
            throw new HerdrError('invalid-bootstrap-reply', 'Invalid identity bootstrap reply');
          }
          if (reply.coreId !== core.remote) throw coreChanged();
          if (reply.machineId !== peer.machineId) throw new HerdrError('machine-mismatch', 'The remote machine identity does not match enrollment');
          return { machineId: peer.machineId, coreId: core.remote };
        });
        provisionCores.set(target.alias, expectedCore);
        return result.value;
      } catch (error) {
        const safe = sanitizeBootstrapError(error);
        safe.message = 'Identity bootstrap failed';
        throw safe;
      }
    },
  };
}

export function createTransport(options: TransportOptions): Transport {
  return transportPorts(options).transport;
}

/** Read-only identity and inventory checks use the same enrolled handles as intercom polls. */
export function createIntercomLinkTransport(options: TransportOptions): IntercomRouteTransport {
  return transportPorts(options);
}

/** A narrow pre-enrollment identity operation, separate from ordinary transport. */
export function createProvisionTransport(options: TransportOptions, journal: Journal, enrollment?: EnrollmentReservation): ProvisionTransport {
  return transportPorts(options, journal, enrollment);
}


function namespace(name: string): boolean {
  return identifier(name) && name.trim() === name && name !== '.' && name !== '..' && !/[\\/:*?"<>|]/.test(name);
}
function readOwnedCoreState(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o022) !== 0 || st.size > 4096)
      throw new Error('Unsafe core state');
    const bytes = Buffer.alloc(st.size + 1);
    let offset = 0;
    for (let count = 0; offset < bytes.length && (count = readSync(fd, bytes, offset, bytes.length - offset, offset));) offset += count;
    if (offset !== st.size) throw new Error('Core state changed');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
  } finally { closeSync(fd); }
}
function accountCoreSockets(binary: string, signal: AbortSignal): Promise<readonly string[]> {
  if (process.platform !== 'darwin') return Promise.resolve([]);
  const uid = process.getuid?.();
  if (uid === undefined) return Promise.reject(new Error("Cannot verify the account's core sockets"));
  // Standard core binaries can use an explicit socket and a state root unlike the hub's.
  // Find their owned Unix sockets without reading process environments.
  const names = new Set(['herdr-core', 'hc', basename(binary)].filter(name => /^[a-zA-Z0-9._-]+$/.test(name)));
  // Pass one command search item: lsof exits 1 when any search item lists no
  // file, even with other output, and an idle hc client has no Unix socket.
  const command = `/^(${[...names].map(name => name.replaceAll('.', '\\.')).join('|')})$/`;
  return new Promise((resolve, reject) => {
    execFile('/usr/sbin/lsof', ['-nP', '-a', '-u', String(uid), '-c', command, '-U', '-F0n'],
      { timeout: DEFAULT_LIMITS.controlMs, maxBuffer: DEFAULT_LIMITS.replyBytes, signal }, (error, stdout, stderr) => {
        if (error) {
          if (error.code === 1 && stdout === '' && stderr === '') resolve([]);
          else reject(error);
          return;
        }
        const sockets = new Set<string>();
        for (const field of stdout.split('\0')) {
          const value = field.replace(/^\n/, '');
          if (!value.startsWith('n/')) continue;
          const path = value.slice(1);
          if (/\.holder(?:\.[a-f0-9]{8})?\.sock$/.test(path)) continue;
          try { const stat = lstatSync(path); if (stat.isSocket() && stat.uid === uid) sockets.add(path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { reject(error); return; } }
        }
        resolve([...sockets]);
      });
  });
}

/** Collect every account core identity, including separate and stopped namespaces. */
export async function readIntercomHubCoreIds(connection: Pick<TransportOptions, 'binary' | 'env'>, signal: AbortSignal,
  sockets: typeof accountCoreSockets = accountCoreSockets): Promise<ReadonlySet<string>> {
  const { binary, env } = connection;
  const selected = selectedSocket(env), home = env.HOME;
  if (!home || !isAbsolute(home)) throw new Error('Cannot locate core state');
  const stateRoots = new Set([join(home, '.local', 'state'), ...(env.XDG_STATE_HOME ? [env.XDG_STATE_HOME] : [])]);
  const ids = new Set<string>(), paths = new Set([selected, ...await sockets(binary, signal)]);
  for (const state of stateRoots) {
    if (!isAbsolute(state)) throw new Error('Cannot locate core state');
    const root = join(state, 'herdr-core');
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (entries.length > 512 || lstatSync(root).uid !== process.getuid?.() || !lstatSync(root).isDirectory()) throw new Error('Unsafe core state directory');
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // Runtime and config files are not namespaces.
      if (!namespace(entry.name)) throw new Error('Invalid core namespace');
      const dir = join(root, entry.name);
      if (lstatSync(dir).uid !== process.getuid?.()) throw new Error('Unsafe core namespace');
      const id: unknown = object(JSON.parse(readOwnedCoreState(join(dir, 'core.json')))).id;
      if (!identifier(id, 4096) || id.trim() !== id) throw new Error('Invalid core identity');
      ids.add(id);
    }
  }
  // Never start a core: server status in the supported versions requires an existing daemon.
  if (paths.size > 128) throw new Error('Core socket inventory is too large');
  const observations = await Promise.all([...paths].map(async path => {
    const scoped = { ...env, HC_SOCKET: path };
    return parseCore(await invokeCli(binary, ['server', 'status', '--json'], scoped, DEFAULT_LIMITS.replyBytes, undefined,
      { signal, timeoutMs: DEFAULT_LIMITS.controlMs }), scoped).coreId;
  }));
  for (const id of observations) {
    if (!identifier(id, 4096) || id.trim() !== id) throw new Error('Invalid running core identity');
    ids.add(id);
  }
  if (signal.aborted) throw new Error('Core inventory cancelled');
  return ids;
}
type StageFiles = readonly { path: string; size: number; sha256: string }[];
type StageArchive = 'package.tgz' | 'locked.deps';
export interface StagingChannel {
  readonly base: string;
  reserve(dir: string): Promise<void>;
  put(dir: string, name: StageArchive, data: Buffer, sha: string): Promise<void>;
  unpack(dir: string, name: StageArchive, sha: string, expected: readonly string[]): Promise<void>;
  verify(dir: string, tree: StageFiles, packSha256: string, seal?: boolean): Promise<void>;
  publish(tmp: string): Promise<string>;
}
type StageExec = (argv: readonly string[], input: Buffer | undefined, maxStdout: number) => Promise<ExecResult>;
export async function openStagingChannel(options: TransportOptions, peer: Peer, pin: { local: string; remote: string },
  owner: { root: string; run: string }): Promise<StagingChannel> {
  if (!posix.isAbsolute(peer.node) || peer.node.includes('=')) throw Error('unsafe-node');
  const route = await readRoute(owner.root, owner.run);
  if (route.coreId !== pin.local) throw coreChanged();
  let result: StagingChannel | undefined;
  await transportPorts({ ...options, env: { ...options.env, HC_SOCKET: route.socket } }, undefined, { alias: peer.alias, core: pin })
    .openDeploy(peer, pin, owner, route.socket, channel => { result = channel; });
  if (!result) throw coreChanged();
  return result;
}

// Only fixed operations are exposed. No caller-supplied argv reaches the transport.
export function stagingChannel(root: string, exec: StageExec, absent: (path: string) => Promise<boolean>): StagingChannel {
  function check(value: unknown): asserts value { if (!value) throw Error('stage-unverified'); }
  check(posix.isAbsolute(root) && root !== '/' && posix.resolve(root) === root && !/[\x00-\x1f\x7f]/.test(root));
  const base = `${root}/roam/deploy/staged`, reserved = new Set<string>(), written = new Set<string>();
  const sealed = new Map<string, { id: string; tree: StageFiles; pack: string }>();
  const uploaded = new Map<string, string>(), extracted = new Set<string>();
  const ok = (r: ExecResult) => r.exit === 0 && r.signal === null && !r.hcError;
  async function run(args: string[], input?: Buffer) {
    check(args.every(x => x.length > 0 && x.length <= 4096 && !/[\x00-\x1f\x7f]/.test(x)));
    const result = await exec(args, input, 4 * 1024 * 1024);
    check(ok(result)); return result.stdout;
  }
  function scope(dir: string, writing = false) {
    check(posix.dirname(dir) === base && posix.resolve(dir) === dir &&
      /^(?:[a-f0-9]{64}|\.tmp-[a-f0-9]{64}-[a-f0-9]{32})$/.test(posix.basename(dir)) && (!writing || reserved.has(dir) && !sealed.has(dir)));
  }
  function relative(path: string) {
    check(path.length <= 2048 && /^[\x20-\x7e]+$/.test(path) && !path.includes('\\') && path.split('/').every(x => x && x !== '.' && x !== '..'));
  }
  async function stats(paths: string[], kind: 'parent' | 'dir' | 'file', privateMode = true) {
    const rows = (await run(['/usr/bin/stat', '-c', '%u:%f:%h:%s:%d:%i', '--', '/proc/self/.', ...paths])).toString().split('\n');
    check(rows.pop() === '' && rows.length === paths.length + 1);
    const uid = rows.shift()!.split(':')[0];
    return rows.map(row => {
      check(/^\d+:[a-f0-9]+:\d+:\d+:\d+:\d+$/.test(row));
      const [owner, bits, n, size, dev, ino] = row.split(':'), mode = parseInt(bits, 16);
      check(owner === uid || kind === 'parent' && owner === '0');
      check(kind === 'file' ? (mode & 0o170000) === 0o100000 && n === '1' : (mode & 0o170000) === 0o040000);
      if (kind === 'parent') check(!(mode & 0o022));
      else if (privateMode) check((mode & 0o7777) === (kind === 'file' ? 0o600 : 0o700));
      return { id: `${dev}:${ino}`, size: Number(size) };
    });
  }
  async function parents() {
    const paths = []; for (let p = posix.dirname(root); p !== '/'; p = posix.dirname(p)) paths.unshift(p);
    if (paths.length) await stats(paths, 'parent');
    await stats([root, `${root}/roam`, `${root}/roam/deploy`], 'dir');
  }
  async function identity(dir: string) {
    scope(dir); await parents(); return (await stats([base, dir], 'dir'))[1].id;
  }
  async function hashes(paths: string[]) {
    const lines = (await run(['/usr/bin/sha256sum', '-z', '--', ...paths])).toString().split('\0');
    check(lines.pop() === '' && lines.length === paths.length);
    return lines.map((line, i) => { check(/^[a-f0-9]{64}  /.test(line) && line.slice(66) === paths[i]); return line.slice(0, 64); });
  }
  async function batches<T>(items: string[], fn: (paths: string[]) => Promise<T[]>) {
    const result: T[] = [];
    // Bound the literal argv, rather than paying a round trip per file.
    for (let i = 0; i < items.length;) {
      let end = i, bytes = 0;
      while (end < items.length && end - i < 1024 && (bytes += Buffer.byteLength(items[end]) + 1) <= 96 * 1024) end++;
      check(end > i); result.push(...await fn(items.slice(i, end))); i = end;
    }
    return result;
  }
  const channel: StagingChannel = {
    base,
    async reserve(dir: string) {
      scope(dir); check(posix.basename(dir).startsWith('.tmp-')); await parents();
      await exec(['/bin/mkdir', '-m', '700', base], undefined, 4096);
      await stats([base], 'dir');
      await run(['/bin/mkdir', '-m', '700', dir]); await identity(dir); reserved.add(dir);
    },
    async put(dir: string, name: 'package.tgz' | 'locked.deps', data: Buffer, sha: string) {
      scope(dir, true); check(name === 'package.tgz' || name === 'locked.deps');
      const path = `${dir}/${name}`, bytes = Buffer.from(data);
      check(bytes.length > 0 && bytes.length <= 256 * 1024 * 1024 && !written.has(path));
      written.add(path); const before = await identity(dir);
      await run(['/bin/dd', `of=${path}`, 'conv=excl'], Buffer.alloc(0));
      await stats([path], 'file', false); await run(['/bin/chmod', '600', path]);
      const [start] = await stats([path], 'file');
      async function size(expected: number) {
        const [item] = await stats([path], 'file'); check(item.size === expected && item.id === start.id);
      }
      for (let offset = 0; offset < bytes.length;) {
        const chunk = bytes.subarray(offset, offset + 4 * 1024 * 1024); await size(offset);
        await run(['/bin/dd', `of=${path}`, 'oflag=append', 'conv=notrunc', 'bs=1M'], chunk);
        offset += chunk.length; await size(offset);
      }
      await run(['/bin/sync', path, dir, base]); check((await hashes([path]))[0] === sha);
      await size(bytes.length); check(await identity(dir) === before); uploaded.set(path, sha);
    },
    async unpack(dir: string, name: 'package.tgz' | 'locked.deps', sha: string, expected: readonly string[]) {
      scope(dir, true); check(name === 'package.tgz' || name === 'locked.deps');
      const path = `${dir}/${name}`, pkg = `${dir}/package`, files = new Set(expected), dirs = new Set(['package']);
      for (const file of files) {
        relative(file); check(file.startsWith('node_modules/') === (name === 'locked.deps'));
        for (let p = posix.dirname(`package/${file}`); p !== '.'; p = posix.dirname(p)) dirs.add(p);
      }
      const before = await identity(dir); check(uploaded.get(path) === sha); uploaded.delete(path); await stats([path], 'file');
      check((await hashes([path]))[0] === sha);
      const listing = (await run(['/bin/tar', '-tvzf', path, '--numeric-owner', '--quoting-style=escape', '--absolute-names'])).toString().split('\n');
      check(listing.pop() === '');
      for (const row of listing) {
        const match = /^([-d])\S+\s+\d+\/\d+\s+\d+\s+\d{4}-\d\d-\d\d \d\d:\d\d (package\/.*)$/.exec(row);
        check(match);
        if (match[1] === 'd') check(dirs.has(match[2].replace(/\/$/, '')));
        else check(files.delete(match[2].slice(8)));
      }
      check(!files.size);
      if (name === 'package.tgz') await run(['/bin/mkdir', '-m', '700', pkg]);
      await stats([pkg], 'dir');
      await run(['/bin/tar', '-xzf', path, '--no-same-owner', '--no-same-permissions', '--strip-components=1', '--keep-old-files', '-C', pkg]);
      check(await identity(dir) === before); extracted.add(path);
    },
    async verify(dir: string, tree: StageFiles, packSha256: string, seal = false) {
      scope(dir, seal); const before = await identity(dir), dirs = new Set(['package']), rows = tree.map(x => ({ ...x }));
      const files = rows.map(({ path }) => {
        relative(path);
        for (let p = posix.dirname(`package/${path}`); p !== '.'; p = posix.dirname(p)) dirs.add(p);
        return `package/${path}`;
      });
      const expected = ['./', './package.tgz', './locked.deps', ...files.map(f => './' + f), ...Array.from(dirs, d => './' + d + '/')].sort();
      const archives = [`${dir}/package.tgz`, `${dir}/locked.deps`];
      if (seal) check(archives.every(path => extracted.has(path)));
      const archiveId = posix.basename(dir).replace(/^\.tmp-/, '').slice(0, 64);
      check(/^[a-f0-9]{64}$/.test(packSha256));
      async function inventory() {
        const names = (await run(['/bin/tar', '-cvf', '/dev/null', '--quoting-style=escape', '-C', dir, '--', '.'])).toString().split('\n');
        check(names.pop() === '' && names.length === expected.length && names.sort().every((x, i) => x === expected[i]));
      }
      const folders = Array.from(dirs, p => `${dir}/${p}`), paths = files.map(p => `${dir}/${p}`);
      await stats([folders[0]], 'dir', !seal); await inventory();
      for (const [items, kind] of [[folders, 'dir'], [paths, 'file']] as const) {
        await batches(items, async batch => {
          await stats(batch, kind, !seal);
          if (seal) await run(['/bin/chmod', kind === 'file' ? '600' : '700', '--', ...batch]);
          return [];
        });
      }
      if (seal) await batches([...paths, ...folders.reverse(), dir, base], async batch => { await run(['/bin/sync', ...batch]); return []; });
      const initial = await stats(archives, 'file'), [archive, pack] = await hashes(archives), current = await stats(archives, 'file');
      check(archive === archiveId && pack === packSha256 && initial.every((item, i) => item.id === current[i].id && item.size === current[i].size));
      await batches(folders, p => stats(p, 'dir'));
      const first = await batches(paths, p => stats(p, 'file')), sums = await batches(paths, hashes), last = await batches(paths, p => stats(p, 'file'));
      check(rows.every((row, i) => row.sha256 === sums[i] && first[i].id === last[i].id && first[i].size === row.size && last[i].size === row.size));
      await inventory(); check(await identity(dir) === before);
      if (seal) sealed.set(dir, { id: before, tree: rows, pack: packSha256 });
    },
    async publish(tmp: string) {
      scope(tmp); const proof = sealed.get(tmp); check(proof); sealed.delete(tmp);
      const dest = `${base}/${posix.basename(tmp).slice(5, 69)}`; scope(dest);
      const before = await identity(tmp); check(before === proof.id); reserved.delete(tmp);
      if (!await absent(dest)) await identity(dest);
      await exec(['/bin/mv', '-T', '-n', tmp, dest], undefined, 4096);
      const after = await identity(dest);
      if (await absent(tmp)) check(after === before);
      else check(await identity(tmp) === before && after !== before);
      await run(['/bin/sync', dest, base]); check(await identity(dest) === after);
      await channel.verify(dest, proof.tree, proof.pack);
      check(await identity(dest) === after);
      return dest;
    },
  };
  return Object.freeze(channel);
}
