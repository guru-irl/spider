import { execFile } from 'node:child_process';
import { constants, lstatSync, openSync, fstatSync, closeSync, readSync, readdirSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { posix } from 'node:path';
import { createArgvClient } from '@spider/herdr/client/argv-client';
import { invokeCli, machineAliases } from '@spider/herdr/client/hc';
import type { CliRequestOptions } from '@spider/herdr/client/cli-transport';
import { HerdrError, object, parseCore, parseJson, selectedSocket, text } from '@spider/herdr/client/parse';
import { identifier } from "@spider/intercom/roam-link";
import { DEFAULT_LIMITS } from './contracts';
import { BOOTSTRAP_HOME_SCRIPT, BOOTSTRAP_AGENT_DIRECTORY_SCRIPT, BOOTSTRAP_IDENTITY_SCRIPT, BOOTSTRAP_LEGACY_PAIR_SCRIPT, BOOTSTRAP_SCRIPT, BOOTSTRAP_SETTINGS_SCRIPT } from './bootstrap-script';
import { getProvisionRemoteScript, isProvisionAction, isProvisionCause, isProvisionReplyCode, UnsupportedProvisioningNodeError } from './provision-remote-script';
import { validIntercomReadiness } from './intercom-readiness';
import { isCorePinStatus } from './enrollment';
import { isPiUsage, releaseReason, releaseValue } from './release-receipt';
import { isMachineId } from './machine-id';
import { normalizeConfiguredClis, normalizeCoreUnit, parseBootstrapInventory, sanitizeBootstrapError } from './bootstrap-reply';
import type { BootstrapPeer, CallOptions, Journal, Peer, Transport } from './contracts';
import type { AgentDirectoryProbe, CoreFence, LegacyPairStatus } from './provision-contracts';
import type { EnrollmentReservation } from "./peer-reservations";
import { LEGACY_PAIR_INVENTORY_FAILURES } from './provision-contracts';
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

interface TransportOptions { binary: string; env: Readonly<NodeJS.ProcessEnv>; readonly enrolled: readonly Peer[] }
const INTERCOM_ROUTE_CHECK_MS = 10_000;
export interface IntercomRoutePin { handle: Peer; coreId: string }
export interface IntercomRouteFence {
  readonly localCoreId: string;
  readonly coreId: string;
  readonly namespace: string;
}
export function sameIntercomRouteFence(a: IntercomRouteFence, b: IntercomRouteFence): boolean {
  return a.localCoreId === b.localCoreId && a.coreId === b.coreId && a.namespace === b.namespace;
}
export type IntercomRouteObservation =
  | { kind: 'connected'; fence: IntercomRouteFence }
  | { kind: 'unavailable'; code: 'machine-not-found' | 'machine-ambiguous' | 'machine-disconnected' | 'invalid-reply'; coreIds: readonly string[]; complete: boolean };
export type IntercomTopologyRead = { kind: 'inventory'; bytes: Buffer } | { kind: 'timeout' };
export interface IntercomRouteTransport {
  transport: Transport;
  readRoutes(peers: readonly Peer[], signal: AbortSignal): Promise<ReadonlyMap<string, IntercomRouteObservation>>;
  pin(peer: Peer, signal: AbortSignal, fence: IntercomRouteFence): Promise<IntercomRoutePin>;
  checkPin(pin: IntercomRoutePin, signal: AbortSignal, fence: IntercomRouteFence): Promise<void>;
  readBoxMachines(peer: Peer, signal: AbortSignal, fence: IntercomRouteFence): Promise<IntercomTopologyRead>;
}

function intercomNamespace(value: unknown): string {
  if (value === null) return 'default';
  if (typeof value !== 'string' || !namespace(value)) throw new HerdrError('invalid-reply', 'Invalid remote core namespace');
  return value;
}
function validIntercomCoreId(value: unknown): value is string {
  return identifier(value, 4096) && value.trim() === value;
}
function intercomCommandTimeout(error: unknown): boolean {
  return error instanceof HerdrError && error.code === 'cli-timeout';
}
async function boundedIntercomRead<T>(signal: AbortSignal, read: (active: AbortSignal, remaining: () => number) => Promise<T>): Promise<T> {
  const end = performance.now() + INTERCOM_ROUTE_CHECK_MS;
  const budget = AbortSignal.timeout(INTERCOM_ROUTE_CHECK_MS);
  const active = AbortSignal.any([signal, budget]);
  const cancelled = () => new HerdrError('cli-aborted', 'Intercom route check cancelled');
  const timeout = () => new HerdrError('cli-timeout', 'Intercom route check timed out');
  const remaining = () => {
    if (signal.aborted) throw cancelled();
    const ms = Math.floor(end - performance.now());
    if (budget.aborted || ms <= 0) throw timeout();
    return ms;
  };
  remaining();
  try {
    const value = await read(active, remaining);
    remaining();
    return value;
  } catch (error) {
    if (signal.aborted) throw cancelled();
    // Do not turn evidence of a changed route or malformed reply into a timeout.
    if (budget.aborted && error instanceof HerdrError && error.code === 'cli-aborted') throw timeout();
    throw error;
  }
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

function transportPorts(options: TransportOptions, journal?: Journal, reservation?: EnrollmentRoute): ProvisionTransport & IntercomRouteTransport {
  const pinnedEnrollment = reservation && { alias: reservation.alias, core: { ...reservation.core } };
  const binary = options.binary;
  const client = createArgvClient({ binary, env: options.env });
  const env = Object.freeze({ ...options.env, HC_SOCKET: selectedSocket(options.env) });
  const current = new Map<string, Resolved>();
  const handles = new WeakMap<Peer, Resolved>();
  const provisionCores = new Map<string, CoreObservation>();

  async function observe(alias: string, signal: AbortSignal) {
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
    if (matches.length !== 1 || !samePeer(matches[0], peer)) {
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
    options?: { signal?: AbortSignal; onConnected?: (connected: boolean) => void }): Promise<{ value: T; core: CoreObservation }> {
    const alias = route.peer.alias;
    const observed = expected ?? current.get(alias);
    const requireEnrollment = () => {
      if (route.kind === 'bootstrap') return;
      try { enrollment(route.peer); }
      catch (error) { invalidate(alias, observed); throw error; }
    };
    deadline(timeoutMs);
    const aborter = new AbortController();
    const aborted = () => aborter.abort();
    if (options?.signal?.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted');
    options?.signal?.addEventListener('abort', aborted, { once: true });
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
      options?.onConnected?.(before.connected);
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
      if (options?.signal?.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted');
      throw error;
    } finally { clearTimeout(timer); options?.signal?.removeEventListener('abort', aborted); }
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
        const stdin = Buffer.from(JSON.stringify({ ...request, coreId: core.remote }));
        if (stdin.length > 300_000) throw new HerdrError('invalid-bootstrap-request', 'Invalid bootstrap probe request');
        const bytes = await client.exec(target.alias, [target.node, '-e', BOOTSTRAP_SCRIPT],
          { timeoutMs: remainingMs, maxBytes: Math.min(maxBytes, 64 * 1024), stdin, signal });
        const inventory = parseBootstrapInventory(bytes, target, checks.length, coreUnit);
        if (legacyHome === undefined) return inventory;
        const pairInput = Buffer.from(JSON.stringify({ home: legacyHome, globalRoot: target.globalRoot }));
        let pairBytes: Buffer;
        try { pairBytes = await client.exec(target.alias, [target.node, '--input-type=module-typescript', '-e', BOOTSTRAP_LEGACY_PAIR_SCRIPT],
          { timeoutMs: remainingMs, maxBytes: Math.min(maxBytes, 8192), stdin: pairInput, signal }); }
        catch (error) {
          if (signal.aborted || error instanceof HerdrError && ['cli-aborted', 'cli-timeout', 'core-changed', 'core-unavailable',
            'machine-not-found', 'machine-ambiguous', 'peer-invalidated'].includes(error.code)) throw error;
          return { ...inventory, legacyPairs: 'legacy-upgrade-unverified' as const };
        }
        let legacyPairs: LegacyPairStatus;
        try { legacyPairs = parseLegacyPairReply(pairBytes); } catch { legacyPairs = 'legacy-upgrade-unverified'; }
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

  async function requireIntercomRoute(peer: Peer, expected: IntercomRouteFence, signal: AbortSignal): Promise<void> {
    enrollment(peer);
    const { core, remoteSession } = await observeRoute(binary, env, peer.alias, signal, true);
    if (!sameIntercomRouteFence(expected, { localCoreId: core.local, coreId: core.remote, namespace: intercomNamespace(remoteSession) }))
      throw coreChanged();
    enrollment(peer);
  }

  return {
    transport,
    async readRoutes(peers, signal) {
      const configured = peers.map(enrollment);
      return boundedIntercomRead(signal, async (active, remaining) => {
        const call = (argv: string[]) => invokeCli(binary, argv, env, DEFAULT_LIMITS.replyBytes, undefined,
          { timeoutMs: remaining(), signal: active });
        const readLocal = async () => parseCore(await call(['server', 'status', '--json']), env).coreId;
        const localCoreId = await readLocal();
        if (!validIntercomCoreId(localCoreId)) throw new HerdrError('invalid-reply', 'Invalid local core identity');
        const { machines } = object(await call(['machine', 'ls', '--json']));
        if (!Array.isArray(machines)) throw new HerdrError('invalid-reply', 'Expected a machine list');
        const byName = new Map<string, Record<string, unknown>[]>();
        for (const value of machines) {
          const row = object(value), name = text(row.name);
          const matches = byName.get(name);
          if (matches) matches.push(row); else byName.set(name, [row]);
        }
        if (await readLocal() !== localCoreId) throw coreChanged();
        return new Map(configured.map((peer): [string, IntercomRouteObservation] => {
          enrollment(peer);
          const matches = byName.get(peer.alias) ?? [];
          const ids = matches.map(row => row.id).filter(validIntercomCoreId);
          const coreIds = [...new Set(ids)], complete = ids.length > 0 && ids.length === matches.length;
          const unavailable = (code: Extract<IntercomRouteObservation, { kind: 'unavailable' }>['code']): [string, IntercomRouteObservation] =>
            [peer.machineId, { kind: 'unavailable', code, coreIds, complete }];
          if (matches.length === 0) return unavailable('machine-not-found');
          if (matches.length > 1) return unavailable('machine-ambiguous');
          const row = matches[0];
          if (typeof row.state !== 'string') return unavailable('invalid-reply');
          if (row.state !== 'connected') return unavailable('machine-disconnected');
          if (!complete || ids[0] === localCoreId) return unavailable('invalid-reply');
          let namespace: string;
          try { namespace = intercomNamespace(row.session); } catch { return unavailable('invalid-reply'); }
          return [peer.machineId, { kind: 'connected', fence: { localCoreId, coreId: ids[0], namespace } }];
        }));
      });
    },
    async pin(peer, signal, fence) {
      const configured = Object.freeze({ ...enrollment(peer) });
      const { alias } = configured, previous = current.get(alias);
      const core = { local: fence.localCoreId, remote: fence.coreId };
      const provisioned = provisionCores.get(alias);
      let identityCommand = false;
      try {
        const bytes = await boundedIntercomRead(signal, async (active, remaining) => {
          await requireIntercomRoute(configured, fence, active);
          if (provisioned && !sameCore(core, provisioned)) throw coreChanged();
          const timeoutMs = remaining();
          identityCommand = true;
          const identity = await client.exec(alias, ['cat', '--', posix.join(configured.globalRoot, 'roam', 'machine.json')],
            { timeoutMs, maxBytes: DEFAULT_LIMITS.replyBytes, signal: active });
          remaining();
          identityCommand = false;
          await requireIntercomRoute(configured, fence, active);
          return identity;
        });
        const matches = () => { try { return object(parseJson(bytes)).machineId === configured.machineId; } catch { return false; } };
        if (!matches()) throw new HerdrError('machine-mismatch', 'Cannot verify the enrolled machine identity');
        // Only a successful UUID read can register a handle that sends work.
        const existing = current.get(alias);
        const state = existing && sameCore(existing.core, core) && samePeer(existing.peer, configured)
          ? existing : { peer: configured, core };
        if (existing && state !== existing) existing.invalidated = sameCore(existing.core, core) ? 'peer-invalidated' : 'core-changed';
        current.set(alias, state);
        handles.set(configured, state);
        return { handle: configured, coreId: core.remote };
      } catch (error) {
        invalidate(alias, previous, error instanceof HerdrError && error.code === 'core-changed' ? 'core-changed' : 'peer-invalidated');
        if (identityCommand && intercomCommandTimeout(error))
          throw new HerdrError('identity-command-timeout', 'The enrolled machine identity read timed out');
        throw error;
      }
    },
    async checkPin(pin, signal, fence) {
      const state = resolved(pin.handle);
      if (state.core.local !== fence.localCoreId || state.core.remote !== fence.coreId || pin.coreId !== fence.coreId) throw coreChanged();
      await boundedIntercomRead(signal, active => requireIntercomRoute(state.peer, fence, active));
      if (resolved(pin.handle) !== state) throw invalidHandle(state);
    },
    async readBoxMachines(peer, signal, fence) {
      const configured = Object.freeze({ ...enrollment(peer) });
      await boundedIntercomRead(signal, active => requireIntercomRoute(configured, fence, active));
      let receivedInventory = false;
      const read = await boundedIntercomRead(signal, async (active, remaining) => {
        const call = (argv: readonly string[]) => client.exec(configured.alias,
          ['/usr/bin/env', `HC_SESSION=${fence.namespace}`, configured.core, ...argv],
          { timeoutMs: remaining(), signal: active, maxBytes: DEFAULT_LIMITS.replyBytes });
        const requireCore = async () => {
          const status = await call(['server', 'status', '--json']);
          if (parseCore(parseJson(status), env).coreId !== fence.coreId) throw coreChanged();
        };
        await requireCore();
        const bytes = await call(['machine', 'ls', '--json']);
        receivedInventory = true;
        await requireCore();
        return bytes;
      }).then(bytes => ({ ok: true as const, bytes }), error => ({ ok: false as const, error }));
      // A fresh local fence is required even on timeout. A locally unverified
      // route or a returned but unfenced inventory cannot retain an old proof.
      await boundedIntercomRead(signal, active => requireIntercomRoute(configured, fence, active));
      if (read.ok) return { kind: 'inventory', bytes: read.bytes };
      if (!receivedInventory && intercomCommandTimeout(read.error)) return { kind: 'timeout' };
      throw read.error;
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
      const hasCause = Object.hasOwn(reply, 'cause');
      const cause = hasCause && reply.error === 'provision-failed' && Object.keys(reply).length === 4 &&
        isProvisionCause(reply.cause) ? { cause: reply.cause } : undefined;
      if (reply.kind !== 'provision' || reply.version !== 1 ||
          (hasCause ? !cause : !(Object.keys(reply).length === 3 && reply.error !== 'release-in-progress' &&
            reply.error !== 'destination-permissions-unsafe' || blocked || permission || agentFailure))) {
        throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
      }
      if (Object.hasOwn(reply, 'error')) {
        if (typeof reply.error !== 'string' || !isProvisionReplyCode(reply.error)) throw new HerdrError('invalid-provision-reply', 'Invalid provisioning reply');
        if (reply.error === 'core-changed') { invalidate(state.peer.alias, state, 'core-changed'); throw coreChanged(); }
        throw new HerdrError(reply.error, agentFailure ? agentModeRefusal(agentFailure) : blocked ? `Provisioning is blocked by operation ${reply.operationId}` : 'Provisioning operation failed',
          blocked ? { blockingOperationId: reply.operationId } : permission ? { path: reply.path, ...(recursive ? { recursive: true } : {}) } : agentFailure ?? cause);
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
        if (Object.keys(value).length !== 1 || !['applied', 'already', 'migration-pending'].includes(String(value.status))) {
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

/** Topology reads never register a handle. Only pinning an enrolled identity can. */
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
