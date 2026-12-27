// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { invokeCli as invokeTransport } from './cli-transport.js';
import { isHerdrConnectivityFailure, trackAvailability } from './availability.js';
import { operationObservation } from './operation.js';
import childProcess from 'node:child_process';
import { requireCoreAvailable } from './liveness.js';
import { realpathSync, existsSync } from 'node:fs';
import { resolve, relative, dirname, basename, join, isAbsolute, sep } from 'node:path';
import type { HcClient, HcClientOptions, HcCallOptions, TerminalAddress, TerminalId, TerminalSummary, HcEventStream, Disposable, MachineName, MachineSummary, CoreId, CoreIdentity } from '../contracts.js';
import { HERDR_LABELS } from '../contracts.js';
import { createHcEventStream } from './events.js';
import { HerdrError, parseCore, parseTerminal, object, text, selectedSocket } from './parse.js';

export async function invokeCli(binary: string, argv: readonly string[], env: Readonly<NodeJS.ProcessEnv>, maxBytes?: number, input?: Buffer, callOptions: HcCallOptions = {}): Promise<unknown> {
  const environment = Object.freeze({ ...env, HC_SOCKET: selectedSocket(env) });
  if (callOptions.signal?.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted');
  try { await requireCoreAvailable(environment, callOptions.signal); }
  catch (error) { if (callOptions.signal?.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted'); throw error; }
  // hc has no no-autostart mode. Keep the unavoidable check-then-call race to
  // this immediate spawn; a core exiting in that gap can still be auto-started.
  const invoke = () => invokeTransport(binary, argv, environment, maxBytes, input, callOptions);
  return argv.length === 3 && argv[0] === 'server' && argv[1] === 'status' && argv[2] === '--json'
    ? operationObservation(JSON.stringify(['core', binary, environment.HC_SOCKET, env.HC_SESSION]), invoke) : invoke();
}
function physicalPath(path: string): string {
  const tail: string[] = []; let parent = resolve(path);
  while (!existsSync(parent) && dirname(parent) !== parent) { tail.unshift(basename(parent)); parent = dirname(parent); }
  return join(realpathSync(parent), ...tail);
}
function guardTestSocket(options: HcClientOptions): void {
  const checkout = process.env.SPIDER_TEST_FIXTURE_CHECKOUT || options.env.SPIDER_TEST_FIXTURE_CHECKOUT;
  if (!checkout) return;
  const root = physicalPath(join(checkout, '.spider/scratch'));
  const inside = (path: string) => { const suffix = relative(root, physicalPath(path)); return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`); };
  const socket = selectedSocket(options.env);
  if ((!options.env.HC_SOCKET && (!options.env.HC_SESSION || options.env.HC_SESSION === 'default')) ||
      !inside(socket) || (options.env.HC_TERMINAL_SOCKET && !inside(options.env.HC_TERMINAL_SOCKET)))
    throw new HerdrError('isolation-unproved', 'Tests must use a socket inside their owned scratch root with an explicit fixture identity');
  const proof = options.isolationProof;
  if (proof && (!proof.sockets.includes(socket) || proof.sessionNamespace !== (options.env.HC_SESSION || 'default') || physicalPath(proof.checkout) !== physicalPath(checkout) || proof.coreIds.length !== proof.sockets.length || proof.coreIds.length === 0 || proof.sockets.some(path => !inside(path)))) throw new HerdrError('isolation-unproved', 'Isolation proof does not match the selected core');
}
export async function observeCoreIdentity(binary: string, env: Readonly<NodeJS.ProcessEnv>, options: HcCallOptions = {}): Promise<CoreIdentity> {
  guardTestSocket({ binary, env });
  return parseCore(await invokeCli(binary, ['server', 'status', '--json'], env, undefined, undefined, options), env);
}
/** Keep private restart fields out of ordinary terminal summaries and event streams. */
export async function getTerminalRecord(binary:string, env:Readonly<NodeJS.ProcessEnv>, coreId:string, address:string):Promise<unknown> {
  const options={timeoutMs:5000};
  const before=await observeCoreIdentity(binary,env,options);
  if (before.coreId!==coreId || !/^[A-Za-z0-9_-]{1,64}$/.test(address)) throw new HerdrError('core-mismatch','Terminal core changed');
  const record=object(await invokeCli(binary,['get',address,'--json'],env,1048576,undefined,options));
  const after=await observeCoreIdentity(binary,env,options);
  if (after.coreId!==coreId || after.socket!==before.socket || after.sessionNamespace!==before.sessionNamespace || record.address!==address)
    throw new HerdrError('core-mismatch','Terminal identity changed');
  return record;
}
export function machineAliases(m: Record<string, unknown>): string[] {
  const name = text(m.name);
  const target = m.via ? (typeof m.target === 'string' && /^(?:[\w.-]+@)?[\w.-]+$/.test(m.target) ? m.target : '') : text(m.target);
  const aliases = [name, text(m.host), ...(target ? [target.replace(/^.*@/, '')] : [])].map(v => v.toLowerCase().replace(/\.$/, ''));
  return [...new Set(aliases)];
}

export async function processContainsCaller(pid: unknown, env: Readonly<NodeJS.ProcessEnv>, callerPid: number = process.pid): Promise<boolean> {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === callerPid) return true;
  // A failed snapshot proves nothing. Retry it, but never retry a successful mismatch.
  const windows = process.platform === 'win32';
  const argv = windows ? ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'] : ['-eo', 'pid=,ppid='];
  const deadline = performance.now() + 10_000;
  let output: string | null = null;
  while (performance.now() < deadline) {
    // Node refuses a fractional timeout.
    const timeout = Math.max(1, Math.ceil(Math.min(5000, deadline - performance.now())));
    let missing = false;
    output = await new Promise<string | null>(resolve => {
      let child: childProcess.ChildProcess | undefined, settled = false;
      const finish = (value: string | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      // execFile's timeout only sends a signal: a stuck child may never call back.
      const timer = setTimeout(() => {
        finish(null);
        try { child?.kill(); child?.stdout?.destroy(); child?.stderr?.destroy(); child?.unref(); } catch { /* The probe is already unavailable. */ }
      }, timeout);
      try {
        child = childProcess.execFile(windows ? 'powershell.exe' : 'ps', argv, { env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
          if (!settled && (error as NodeJS.ErrnoException | null)?.code === 'ENOENT') missing = true;
          finish(error ? null : stdout);
        });
      } catch (error) { missing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'; finish(null); }
    });
    if (output !== null || missing) break;
    const remaining = deadline - performance.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
  }
  if (output === null) throw new HerdrError('caller-probe-unavailable', 'Cannot verify the Herdr terminal process ancestry');
  const parents = new Map<number, number>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  const visited = new Set<number>();
  for (let current: number | undefined = callerPid; current && !visited.has(current); current = parents.get(current)) {
    if (current === pid) return true;
    visited.add(current);
  }
  return false;
}
export interface HcAvailabilitySource {
  /** Successful remote file operations, not cached machine metadata. */
  onMachineAvailable(listener: (machine: MachineName) => void): () => void;
}
export interface HcLiveTerminalLookup {
  /** Resolve a live name on an exact core to an immutable core/terminal address. */
  findLiveTerminalByName(coreId: CoreId, name: string): Promise<TerminalSummary | null>;
}
export function createHcClient(options: HcClientOptions, available?: (key: string) => void): HcClient & Disposable & HcAvailabilitySource & Partial<HcLiveTerminalLookup> {
  guardTestSocket(options);
  const env = Object.freeze({ ...options.env, HC_SOCKET: selectedSocket(options.env) });
  let selectedCore: CoreId | undefined = options.isolationProof?.coreIds[options.isolationProof.sockets.indexOf(selectedSocket(env))];
  type MachineGroup = { id: string; name: string; names: Set<string>; aliases: Set<string>; keys: string[] };
  const machineNames = new Map<string, MachineGroup>();
  const aliasLookups = new Map<string, { retryAt: number; pending?: Promise<void> }>();
  const nameKey = (name: string) => name.toLowerCase().replace(/\.$/, '');
  const machineScope = (name: string) => {
    const group = machineNames.get(nameKey(name));
    return group ? { key: `machine-core:${nameKey(group.id)}`, machine: group.name, aliases: group.keys }
      : { key: `machine:${nameKey(name)}`, machine: name };
  };
  const machineListeners = new Set<(machine: MachineName) => void>();
  const machineAvailable = (machine: MachineName) => {
    const scope = machineScope(machine), names = new Set([machine, ...(machineNames.get(nameKey(machine))?.names ?? [])]);
    for (const key of [scope.key, ...(scope.aliases ?? [])]) {
      try { available?.(key); } catch { /* Reporting cannot fail the completed operation. */ }
    }
    for (const name of names) for (const listener of machineListeners) {
      try { listener(name as MachineName); } catch { /* Recovery observers do not own the completed operation. */ }
    }
  };
  const call = async (argv: readonly string[], input?: Buffer, callOptions?: HcCallOptions) => {
    const separator = argv.indexOf('--'), flags = separator < 0 ? argv : argv.slice(0, separator);
    const on = flags.indexOf('--on');
    const candidate = on >= 0 ? flags[on + 1] : ['get', 'read', 'kill', 'rm', 'label'].includes(argv[0]) && argv[1]?.includes('/') ? argv[1].split('/')[0] : undefined;
    const machine = candidate && candidate !== selectedCore ? candidate : undefined;
    const scope = machine ? machineScope(machine) : { key: `hc:${argv[0]}:${['server', 'machine', 'file'].includes(argv[0]) ? argv[1] : ''}` };
    try {
      // A CLI success or metadata lookup alone does not prove that the destination recovered.
      return await trackAvailability(scope, () => invokeCli(options.binary, argv, env, options.maxReplyBytes, input, callOptions), machine ? undefined : available);
    } catch (error) {
      if (machine && error instanceof HerdrError && isHerdrConnectivityFailure(error) && !machineNames.has(nameKey(machine)) && !callOptions?.signal?.aborted) {
        const key = nameKey(machine), now = Date.now();
        for (const [name, entry] of aliasLookups) if (!entry.pending && now >= entry.retryAt) aliasLookups.delete(name);
        let entry = aliasLookups.get(key);
        if (!entry) {
          entry = { retryAt: now + 30_000 }; aliasLookups.set(key, entry);
          const current = entry;
          current.pending = machines({ timeoutMs: Math.min(callOptions?.timeoutMs ?? 1000, 1000), signal: callOptions?.signal }).then(() => {}, () => {}).finally(() => {
            if (aliasLookups.get(key) !== current) return;
            if (machineNames.has(key)) aliasLookups.delete(key);
            else { current.pending = undefined; current.retryAt = Date.now() + 30_000; }
          });
        }
        await entry.pending;
        const resolved = machineScope(machine);
        if (error.availability && resolved.key !== error.availability.key) throw new HerdrError(error.code, error.message, error.details, resolved);
      }
      throw error;
    }
  };
  const identity = async (callOptions?: HcCallOptions): Promise<CoreIdentity> => {
    const core = parseCore(await call(['server', 'status', '--json'], undefined, callOptions), env);
    if (selectedCore !== undefined && selectedCore !== core.coreId) throw new HerdrError('core-mismatch', "this session's Herdr terminal belongs to a core that is no longer running; start a new session in Herdr", core);
    selectedCore = core.coreId; return core;
  };
  const get: HcClient['get'] = async (address, callOptions) => {
    const terminal = parseTerminal(await call(['get', address, '--json'], undefined, callOptions));
    if (terminal.address === address) return terminal;
    const parts = address.split('/');
    const local = parts.length === 2 ? await identity(callOptions) : null;
    const routes = local && parts[0] !== local.coreId ? await machines(callOptions) : [];
    const matching = (rows: readonly MachineSummary[], prefix: string) => rows.filter(row => row.id === prefix || row.name === prefix || row.aliases.includes(prefix));
    const sameCore = (rows: readonly MachineSummary[]) => rows.length > 0 && rows.every(row => row.id === rows[0].id && row.sessionNamespace === rows[0].sessionNamespace);
    const routeSignature = (rows: readonly MachineSummary[]) => rows.map(row => JSON.stringify([row.id, row.name, [...row.aliases].sort(), row.sessionNamespace])).sort().join('\n');
    const matches = matching(routes, parts[0]);
    const route = sameCore(matches) ? matches[0] : null;
    const coreId = route?.id ?? local?.coreId;
    if (local && parts[0] !== local.coreId && !route) throw new HerdrError('caller-mismatch', 'Requested terminal route is not uniquely verified');
    if (!local) {
      if (terminal.address !== address) throw new HerdrError('caller-mismatch', 'Returned terminal address differs from the requested address', { expectedAddress: address, actualAddress: terminal.address });
      return terminal;
    }
    const reply = terminal.address.split('/');
    const replyRoutes = matching(routes, reply[0]);
    const prefix = reply.length === 1 ? coreId : reply[0] === coreId ? coreId
      : route && sameCore(replyRoutes) && replyRoutes[0].id === route.id && replyRoutes[0].sessionNamespace === route.sessionNamespace ? route.id : null;
    if (reply.length > 2 || prefix === null || `${prefix}/${reply.at(-1)}` !== `${coreId}/${parts[1]}`)
      throw new HerdrError('caller-mismatch', 'Returned terminal address differs from the requested address', { expectedAddress: address, actualAddress: terminal.address });
    const after = await identity(callOptions);
    if (after.socket !== local.socket || after.sessionNamespace !== local.sessionNamespace) throw new HerdrError('core-mismatch', 'Selected terminal core changed during lookup');
    if (route) {
      const currentRoutes = await machines(callOptions);
      const prefixes = [parts[0], ...(reply.length === 2 ? [reply[0]] : [])];
      if (prefixes.some(prefix => routeSignature(matching(currentRoutes, prefix)) !== routeSignature(matching(routes, prefix)))) throw new HerdrError('caller-mismatch', 'Terminal route changed during lookup');
    }
    return { ...terminal, address };
  };
  let eventStream: HcEventStream | undefined;
  let disposal: Promise<void> | undefined;
  const machines: HcClient['machines'] = async callOptions => {
    const rows = object(await call(['machine', 'ls', '--json'], undefined, callOptions)).machines;
    if (!Array.isArray(rows)) throw new HerdrError('invalid-reply', 'Expected machine list');
    const parsed = rows.map(value => {
      const m = object(value); const name = text(m.name);
      return { id: text(m.id) as CoreId, name: name as MachineName, aliases: machineAliases(m), state: m.state === 'connected' ? 'connected' : 'disconnected', sessionNamespace: m.session === null || m.session === undefined ? 'default' : text(m.session), runtime: null } satisfies MachineSummary;
    });
    const groups = new Map<string, MachineGroup>();
    for (const row of parsed) {
      let group = groups.get(row.id);
      if (!group) groups.set(row.id, group = { id: row.id, name: row.name, names: new Set(), aliases: new Set(), keys: [] });
      if (row.name < group.name) group.name = row.name;
      group.names.add(row.name);
      for (const value of [row.id, row.name, ...row.aliases]) group.aliases.add(nameKey(value));
    }
    const aliases = new Map<string, MachineGroup | null>();
    for (const group of groups.values()) for (const key of group.aliases) {
      const previous = aliases.get(key);
      if (previous === null) continue;
      if (previous && previous.id !== group.id) aliases.set(key, null);
      else aliases.set(key, group);
    }
    machineNames.clear();
    for (const [key, group] of aliases) if (group) { group.keys.push(`machine:${key}`); machineNames.set(key, group); }
    return parsed;
  };
  const machineValidations = new Map<MachineName, { promise: Promise<MachineSummary>; expiresAt: number | null }>();
  const selectedMachine = (rows: MachineSummary[], on: MachineName) => {
    const matches = rows.filter(row => row.name === on || String(row.id) === String(on));
    if (matches.length !== 1) throw new HerdrError('machine-not-found', 'No unique configured machine matches on');
    return matches[0];
  };
  const machine = (on: MachineName, callOptions?: HcCallOptions): Promise<MachineSummary> => {
    if (callOptions) return machines(callOptions).then(rows => selectedMachine(rows, on));
    const now = Date.now(), cached = machineValidations.get(on);
    if (cached && (cached.expiresAt === null || now < cached.expiresAt)) return cached.promise;
    for (const [name, entry] of machineValidations) if (entry.expiresAt !== null && now >= entry.expiresAt) machineValidations.delete(name);
    const promise = machines().then(rows => {
      const m = selectedMachine(rows, on);
      const entry = machineValidations.get(on); if (entry?.promise === promise) entry.expiresAt = Date.now() + 5000;
      return m;
    }).catch(error => { if (machineValidations.get(on)?.promise === promise) machineValidations.delete(on); throw error; });
    machineValidations.set(on, { promise, expiresAt: null }); return promise;
  };
  const terminalIdPattern = /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$/;
  return {
    identity, get, machines,
    findLiveTerminalByName: async (coreId, name) => {
      if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(name) || terminalIdPattern.test(name))
        throw new HerdrError('invalid-terminal-name', 'Expected a terminal name, not an address');
      const local = (await identity()).coreId === coreId;
      const routes = local ? [] : await machines();
      const onCore = (rows: readonly MachineSummary[], prefix: string) => {
        const matches = rows.filter(row => row.id === prefix || row.name === prefix);
        return matches.some(row => row.state === 'connected') && matches.every(row => row.id === coreId);
      };
      if (!local && !onCore(routes, coreId)) throw new HerdrError('core-mismatch', 'Named terminal core is unavailable');
      let reply: Record<string, unknown>;
      try { reply = object(await call(['get', `${coreId}/${name}`, '--json'])); }
      catch (error) { if (error instanceof HerdrError && error.code === 'not_found') return null; throw error; }
      const terminal = parseTerminal(reply);
      const parts = terminal.address.split('/'), id = parts.at(-1)!;
      if (reply.name !== name || !terminalIdPattern.test(id))
        throw new HerdrError('caller-mismatch', 'Named lookup returned a different terminal selector');
      await identity();
      const currentRoutes = local ? [] : await machines();
      if (local ? parts.length !== 1 && (parts.length !== 2 || parts[0] !== coreId)
        : parts.length !== 2 || !onCore(routes, parts[0]) || !onCore(currentRoutes, parts[0]) || !onCore(currentRoutes, coreId))
        throw new HerdrError('core-mismatch', 'Named lookup returned a different terminal core');
      return terminal.state === 'live' ? { ...terminal, address: `${coreId}/${id}` as TerminalAddress } : null;
    },
    read: async (address, { lines }) => {
      const reply = object(await call(['read', address, '--json', '--lines', String(lines)]));
      if (typeof reply.text !== 'string') throw new HerdrError('invalid-reply', 'Expected a terminal screen'); return reply.text;
    },
    caller: async callerEnv => {
      const core = await identity();
      if (!callerEnv.HC_TERMINAL_ID || callerEnv.HC_TERMINAL_SOCKET !== core.socket || (callerEnv.HC_SESSION || 'default') !== core.sessionNamespace)
        throw new HerdrError('caller-mismatch', 'Caller does not belong to the selected core');
      const reply = object(await call(['get', callerEnv.HC_TERMINAL_ID, '--json']));
      const terminal = parseTerminal(reply);
      if (terminal.address !== callerEnv.HC_TERMINAL_ID) throw new HerdrError('caller-mismatch', 'Returned terminal address differs from the requested address');
      if (terminal.state !== 'live' || !await processContainsCaller(reply.pid, callerEnv))
        throw new HerdrError('terminal-core-mismatch', `this process is not running inside this session's Herdr terminal (${callerEnv.HC_TERMINAL_ID}); start this session inside that terminal`);
      // Recheck identity after the process probe so a replaced core cannot be claimed.
      await identity();
      return { ...core, terminalId: callerEnv.HC_TERMINAL_ID as TerminalId, address: terminal.address };
    },
    run: async request => {
      const coreId = request.on ? (await machine(request.on)).id : (await identity()).coreId;
      if (request.on && request.parent !== undefined && request.parent !== null) throw new HerdrError('remote-parent', 'Remote launches cannot specify a parent terminal');
      const argv = ['run', '--json'];
      if (request.background) argv.push('--bg');
      if (request.name !== undefined) argv.push('--name', request.name);
      argv.push('--no-notify');
      if (request.outliveParent) argv.push('--outlive-parent');
      if (request.on) argv.push('--on', request.on);
      if (request.cwd !== null) argv.push('--cwd', request.cwd);
      if (request.parent === null) argv.push('--no-parent');
      else if (request.parent !== undefined) argv.push('--parent', request.parent);
      for (const [key, value] of Object.entries(request.labels)) argv.push('--label', `${key}=${value}`);
      argv.push('--', ...request.argv);
      return { address: text(object(await call(argv)).address) as import('../contracts.js').TerminalAddress, coreId };
    },
    kill: async (address, callOptions) => { await call(['kill', address, '--json'], undefined, callOptions); },
    rm: async (address, callOptions) => { await call(['rm', address, '--json'], undefined, callOptions); },
    setLabels: async (address, labels) => {
      const entries = Object.entries(labels);
      const allowedKeys: readonly string[] = Object.values(HERDR_LABELS);
      const identifierKeys: readonly string[] = [HERDR_LABELS.paneId, HERDR_LABELS.paneOperation, HERDR_LABELS.targetCore, HERDR_LABELS.targetTerminal, HERDR_LABELS.ownerGeneration];
      if (entries.length === 0 || entries.some(([key, value]) => !allowedKeys.includes(key) || value !== null && (
        identifierKeys.includes(key) && (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value))
        || key === HERDR_LABELS.paneRole && value !== 'subagent' && value !== 'console')))
        throw new HerdrError('invalid-labels', 'Expected canonical Herdr labels with valid values');
      await call(['label', address, ...entries.map(([key, value]) => `${key}=${value ?? ''}`), '--json']);
    },
    fileRead: async (on, path) => { await machine(on); const reply = object(await call(['file', 'read', '--json', '--on', on, path])); if (typeof reply.text !== 'string') throw new HerdrError('invalid-reply', 'Expected text file'); machineAvailable(on); return Buffer.from(reply.text); },
    fileWrite: async (on, path, bytes, callOptions) => { await machine(on, callOptions); object(await call(['file', 'write', '--json', '--on', on, path], bytes, callOptions)); machineAvailable(on); },
    onMachineAvailable: listener => { machineListeners.add(listener); return () => { machineListeners.delete(listener); }; },
    events: () => {
      if (disposal) throw new HerdrError('disposed', 'Hc client disposed');
      const source = eventStream ??= createHcEventStream({ ...options, env });
      const subscriptions = new Set<() => void>();
      let disposed = false;
      const waits = new Set<(error: Error) => void>();
      function wait<T>(promise: Promise<T>): Promise<T> {
        if (disposed) return Promise.reject(new HerdrError('disposed', 'Event view disposed'));
        return new Promise<T>((resolve, reject) => {
          waits.add(reject);
          void promise.then(value => { waits.delete(reject); resolve(value); }, error => { waits.delete(reject); reject(error); });
        });
      }
      return {
        get ready() { return wait(source.ready); },
        lookup: address => {
          if (disposed) return Promise.reject(new HerdrError('disposed', 'Event view disposed'));
          return wait(source.lookup(address));
        },
        subscribe: listener => {
          if (disposed) throw new HerdrError('disposed', 'Event view disposed');
          const unsubscribe = source.subscribe(listener);
          const remove = () => { unsubscribe(); subscriptions.delete(remove); };
          subscriptions.add(remove);
          return remove;
        },
        dispose: () => {
          if (disposed) return;
          disposed = true;
          for (const reject of waits) reject(new HerdrError('disposed', 'Event view disposed'));
          waits.clear();
          for (const remove of subscriptions) remove();
        },
      };
    },
    dispose: () => disposal ??= Promise.resolve(eventStream?.dispose()).then(() => { machineListeners.clear(); aliasLookups.clear(); }),
  };
}
