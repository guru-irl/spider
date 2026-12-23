// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, watch } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished } from 'vitest';
import type { JsonObject } from '@earendil-works/pi-ai';
import { requestLinkBroker } from '@spider/intercom/broker/roam-link-client';
import { createMessageReader, writeMessage } from '@spider/intercom/broker/framing';
import { INTERCOM_LINK_FEATURE, type LinkDelivery, type PinnedEndpoint } from '@spider/intercom/roam-link';
import type { SessionInfo } from '@spider/intercom/types';
import { currentBoxLinkGeneration, currentHubLinkGeneration, submitBoxLinkOperation } from '@spider/roam/relocate/intercom-relay-route';
import type { Peer } from '@spider/roam/contracts';
import { sessionControlPath } from '@spider/roam/session-socket';
import { mark, parentTurns } from './child-scripts.js';
import { configureMachine, launchFixturePi, previousIntercomBuild, stageMachine, stageV0Homes, startFixtureBroker,
  type RelayEndpoint, type V0FixtureMachine } from './roam-relays.js';
import { HarnessError, scratchRoot } from '../harness/environment.js';
import ciStories from '../controls/ci-stories.json' with { type: 'json' };
import type { HcResult } from '../harness/hc.js';
import type { IntercomBuild } from '../harness/pack.js';
import { writeScript, type RpcDriver } from '../harness/pi.js';
import { spawnOwned, type OwnedProcess } from '../harness/processes.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';

type Side = 'hub' | 'box';
type Release = 'current' | 'previous' | 'deployed';
type ToolResult = { content: { text: string }[]; details: Record<string, unknown> };
export type LinkReceipt = { id: string; content: { text: string }; brokerDeliveredAt?: number; linkAsk?: true };
type SessionEntry = { type: string; customType?: string; content?: string; details?: { message?: LinkReceipt; from?: SessionInfo } };
export type LinkEndpoint = RelayEndpoint & { name: string; cwd: string };
interface SocketPeer {
  id: string;
  agent: string;
  machineId: string;
  roster(): Promise<SessionInfo[]>;
  registeredPin(sessionId: string): Promise<PinnedEndpoint>;
  close(): void;
}
type PollFault = { kind: 'wrong-origin'; messageId: string; machineId: string }
  | { kind: 'hold-picked-up'; messageId: string; socket: string; story: string };
export interface LinkFixture {
  hub: V0FixtureMachine;
  box: V0FixtureMachine;
  peer: Peer;
  builds: Record<Side, IntercomBuild>;
  broker: Record<Side, OwnedProcess>;
  brokerPeers: Partial<Record<Side, SocketPeer>>;
  timingFile: string;
  launch(machine: V0FixtureMachine, session: Pick<LinkEndpoint, 'id' | 'file' | 'cwd'>, name: string): Promise<LinkEndpoint>;
  resident(side: Side, name: string): Promise<LinkEndpoint>;
  homed(): Promise<{ hub: LinkEndpoint; box: LinkEndpoint }>;
  homedBox(): Promise<LinkEndpoint>;
  startHub(): Promise<OwnedProcess>;
  startBroker(side: Side): Promise<OwnedProcess>;
  negotiate(source: PinnedEndpoint, target: PinnedEndpoint, retired?: string): Promise<string>;
  configuredBoxRoutesToHub(): Promise<{ id: string }[]>;
  boxHelper(side: Side, operation: string[], input: unknown): Promise<HcResult>;
  changeRoute(connected: boolean): Promise<void>;
  armPollFault(fault: PollFault): Promise<void>;
  clearPollFault(): Promise<void>;
  legacyBoxCalls(): Promise<string[][]>;
}

export async function transcript(file: string): Promise<SessionEntry[]> {
  return (await readFile(file, 'utf8')).split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as SessionEntry);
}

export async function receiptsById(endpoint: LinkEndpoint, id: string): Promise<SessionEntry[]> {
  return (await transcript(endpoint.file)).filter(row => row.customType === 'intercom_message' && row.details?.message?.id === id);
}

export async function waitForMessage(endpoint: LinkEndpoint, predicate: (message: LinkReceipt) => boolean, signal?: AbortSignal): Promise<SessionEntry[]> {
  return waitFor('intercom receipt is persisted', async () => (await transcript(endpoint.file)).filter(row =>
    row.customType === 'intercom_message' && row.details?.message && predicate(row.details.message)), rows => rows.length > 0, deadline(30_000, signal), {
    subscribe: wake => { const watcher = watch(dirname(endpoint.file), wake); return () => watcher.close(); },
  });
}

export function waitForReceipt(endpoint: LinkEndpoint, id: string): Promise<SessionEntry[]> {
  return waitForMessage(endpoint, message => message.id === id);
}

export async function runLinkTool(suite: Suite, pi: RpcDriver, marker: string, args: JsonObject): Promise<ToolResult> {
  const script = JSON.parse(await readFile(suite.pi.scriptPath, 'utf8')) as Parameters<typeof writeScript>[1];
  script.scripts[marker] = parentTurns({ steps: [{ tool: { id: marker, name: 'intercom', arguments: args } }] });
  await writeScript(suite.pi.scriptPath, script);
  expect((await pi.prompt(mark(marker))).type).toBe('agent_settled');
  const result = (await pi.toolResult(marker, deadline(30_000))).result as ToolResult;
  if (!result?.details || typeof result.content?.[0]?.text !== 'string') throw new Error(`Missing intercom tool result for ${marker}`);
  return result;
}

export async function pin(endpoint: Pick<RelayEndpoint, 'agent' | 'machineId' | 'id'>, scopeId: string | null = null): Promise<PinnedEndpoint> {
  const reply = await waitFor('live intercom registration',
    () => requestLinkBroker(endpoint.agent, { kind: 'lookup', scopeId, selector: { by: 'id', value: endpoint.id } }),
    result => result.kind !== 'matches' || result.rows.length > 0, deadline(15_000));
  expect(reply, reply.kind === 'refused' ? `Broker lookup refused: ${reply.code}` : undefined)
    .toMatchObject({ kind: 'matches', rows: [{ sessionId: endpoint.id }] });
  if (reply.kind !== 'matches' || reply.rows.length !== 1) throw new Error('Expected exactly one registered endpoint');
  const { endpointEpoch, pin } = reply.rows[0];
  return { machineId: endpoint.machineId, scopeId, sessionId: endpoint.id, endpointEpoch, pin };
}

export function linkSend(generation: string, from: PinnedEndpoint, target: PinnedEndpoint, text: string): LinkDelivery & { delivery: 'send' } {
  return { kind: 'deliver', delivery: 'send', generation, operationId: randomUUID(), toMachineId: target.machineId,
    from, target, message: { id: randomUUID(), timestamp: Date.now(), text } };
}

/** A bounded recipient bucket at the real broker socket, without another Pi process. */
export async function socketPeer(machine: V0FixtureMachine): Promise<SocketPeer> {
  const id = randomUUID(), socket = createConnection(join(machine.agent, 'intercom', 'broker.sock'));
  onTestFinished(() => { socket.destroy(); });
  const frames: Record<string, unknown>[] = [];
  const ready = new Promise<void>((resolve, reject) => {
    socket.on('error', reject);
    socket.once('close', () => reject(new Error('Broker socket closed before registration')));
    socket.on('data', createMessageReader(frame => {
      const message = frame as Record<string, unknown>;
      if (message.type === 'registered' && message.sessionId === id) resolve();
      else if (message.type === 'error') reject(new Error('Broker refused fixture registration'));
      else if (message.type === 'message' || message.type === 'sessions') frames.push(message);
    }, reject));
  });
  const now = Date.now();
  socket.once('connect', () => writeMessage(socket, { type: 'register', sessionId: id, features: [INTERCOM_LINK_FEATURE],
    session: { cwd: machine.root, model: 'fixture', pid: process.pid, startedAt: now, lastActivity: now,
      address: { sessionId: id, scopeId: null } } }));
  await ready;
  async function roster(): Promise<SessionInfo[]> {
    const requestId = randomUUID();
    writeMessage(socket, { type: 'list', requestId });
    const response = await waitFor('broker session roster', () => frames.find(row => row.requestId === requestId), Boolean, deadline(10_000));
    frames.splice(frames.indexOf(response!), 1);
    return response!.sessions as SessionInfo[];
  }
  async function registeredPin(sessionId: string): Promise<PinnedEndpoint> {
    const endpointEpoch = await waitFor('active recipient registration', async () =>
      (await roster()).find(row => row.address?.sessionId === sessionId)?.endpointEpoch, Boolean, deadline(15_000));
    return { sessionId, endpointEpoch: endpointEpoch!, machineId: machine.machineId, scopeId: null, pin: { kind: 'resident' } };
  }
  return { id, agent: machine.agent, machineId: machine.machineId, roster, registeredPin, close: () => socket.destroy() };
}

type TimingPhase = 'admitted' | 'pickedUp' | 'accepted' | 'acknowledged';
type TimingRow = { messageId: string; phase: TimingPhase; ns: string };
type TimingViolation = { violation: 'unexpected fields' | 'invalid values' };
export type DeliveryEvent = { messageId: string; admittedMs: number; pickedUpMs: number; acceptedMs: number; acknowledgedMs: number };
export async function deliveryEvents(file: string, messageIds: readonly string[]): Promise<DeliveryEvent[]> {
  const records = (await readFile(file, 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line) as TimingRow | TimingViolation);
  const violation = records.find((row): row is TimingViolation => 'violation' in row);
  if (violation) throw new Error(`Intercom delivery timing event has ${violation.violation}`);
  const rows = records as TimingRow[];
  return messageIds.map(messageId => {
    const matching = rows.filter(row => row.messageId === messageId);
    expect(matching.map(row => row.phase), 'Broker delivery timing phases').toEqual(['admitted', 'pickedUp', 'accepted', 'acknowledged']);
    const clocks = matching.map(row => BigInt(row.ns));
    if (clocks.some((clock, i) => i > 0 && clock < clocks[i - 1])) throw new Error('Broker delivery times are out of sequence');
    const [admittedMs, pickedUpMs, acceptedMs, acknowledgedMs] = clocks.map(clock => Number(clock) / 1e6);
    return { messageId, admittedMs, pickedUpMs, acceptedMs, acknowledgedMs };
  });
}

const timingPreload = fileURLToPath(new URL('./roam-intercom-timing.mjs', import.meta.url));
const pollHook = fileURLToPath(new URL('./roam-intercom-poll-hook.mjs', import.meta.url));
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export async function linkFixture(suite: Suite, options: { hub?: Release; box?: Release; remoteInbound?: 'replies'; timing?: true;
  pollFault?: true; traceLegacy?: boolean; defaultHubNames?: true } = {}): Promise<LinkFixture> {
  if (process.platform !== 'linux' || !suite.cores) throw new HarnessError('missing-prerequisite', 'The intercom link story needs two owned Linux cores');
  const { local, dest, machine: boxAlias, wrapper, hc } = suite.cores;
  const dir = suite.ownPath(mkdtempSync(join(suite.root, 'i')));
  // The runner already allocates a different root per case. Keep machine
  // directories shallow so the managed session control socket fits as well.
  const machineDirs = ['m0', 'm1'] as const;
  onTestFinished(async () => {
    // The story runner stops processes before this hook. Leave state for its
    // watchdog if the cleanup proof was not written.
    const proof = await readFile(suite.cleanupProofPath, 'utf8').catch(() => undefined);
    if (proof && JSON.parse(proof).clean === true)
      await Promise.all([dir, ...machineDirs.map(name => join(suite.root, name))].map(path => rm(path, { recursive: true, force: true })));
  });
  const current = suite.packed;
  const previous = options.hub === 'previous' || options.box === 'previous' ? await previousIntercomBuild(suite) : undefined;
  const deployed = options.hub === 'deployed' || options.box === 'deployed'
    ? await previousIntercomBuild(suite, join(scratchRoot(), 'compat-deployed'), ciStories.deployedIntercom.revision) : undefined;
  const select = (release?: Release) => release === 'previous' ? previous! : release === 'deployed' ? deployed! : current;
  const build: Record<Side, IntercomBuild> = { hub: select(options.hub), box: select(options.box) };
  const [hub, box] = await Promise.all([
    stageMachine(suite, local, randomUUID(), 'hub.invalid', machineDirs[0], build.hub),
    stageMachine(suite, dest, randomUUID(), boxAlias, machineDirs[1], build.box),
  ]);
  const machines = { hub, box };
  const legacyTrace = join(dir, 'legacy-box-cli.jsonl');
  if (options.traceLegacy) {
    await writeFile(legacyTrace, '', { mode: 0o600 });
    const wrapper = await readFile(box.cli, 'utf8');
    const trace = `import { appendFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\n` +
      `if (args.some((arg, i) => arg === '--v0' && args[i + 1] === 'intercom')) appendFileSync(${JSON.stringify(legacyTrace)}, JSON.stringify(args) + '\\n');\n`;
    await writeFile(`${box.cli}.next`, trace + wrapper, { mode: 0o600 });
    await rename(`${box.cli}.next`, box.cli);
  }
  async function legacyBoxCalls(): Promise<string[][]> {
    return (await readFile(legacyTrace, 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line) as string[]);
  }
  await configureMachine(suite, hub, 'hub', hub.machineId);
  await configureMachine(suite, box, 'box', hub.machineId);
  const faultFile = join(dir, 'poll-fault.json');
  async function armPollFault(fault: PollFault): Promise<void> {
    await writeFile(`${faultFile}.next`, JSON.stringify(fault), { mode: 0o600 });
    await rename(`${faultFile}.next`, faultFile);
  }
  async function clearPollFault(): Promise<void> { await rm(faultFile); }
  let node = process.execPath;
  if (options.pollFault) {
    node = join(dir, 'box-node');
    await writeFile(node, `#!/bin/sh
if [ "$#" -eq 8 ] && [ "$7" = intercom-link ] && [ "$8" = poll ]; then
  exec ${quote(process.execPath)} ${quote(pollHook)} ${quote(faultFile)} "$@"
fi
exec ${quote(process.execPath)} "$@"
`, { mode: 0o700 });
  }
  const peer: Peer = { machineId: box.machineId, alias: box.alias, globalRoot: box.root, agentDir: box.agent,
    node, pi: suite.pi.launcher, cli: box.cli, core: wrapper };
  const hubConfig = join(hub.root, 'roam', 'config.json');
  const config = JSON.parse(await readFile(hubConfig, 'utf8'));
  // The default hub selector is "hub". Box enrollment persists its own alias separately.
  if (options.defaultHubNames) delete config.intercom.machineAlias;
  await writeFile(`${hubConfig}.next`, JSON.stringify({ ...config, peers: [peer] }), { mode: 0o600, flag: 'wx' });
  await rename(`${hubConfig}.next`, hubConfig);
  await writeFile(join(hub.root, 'roam', 'intercom-v0.json'), JSON.stringify({ version: 1, sendTo: [peer], acceptFrom: [] }), { mode: 0o600 });
  await writeFile(join(box.root, 'roam', 'intercom-v0.json'), JSON.stringify({ version: 1, sendTo: [],
    acceptFrom: [{ machineId: hub.machineId, alias: options.defaultHubNames ? 'mac' : hub.alias }] }), { mode: 0o600 });
  for (const { agent } of [hub, box]) {
    const intercom = join(agent, 'intercom');
    await mkdir(intercom, { mode: 0o700 });
    await writeFile(join(intercom, 'config.json'), JSON.stringify({ inboundTrigger: 'never', ...(agent === hub.agent && options.remoteInbound ? { remoteInbound: options.remoteInbound } : {}) }), { mode: 0o600 });
  }
  await suite.evidence('link-packages.json', { hub: build.hub.digests, box: build.box.digests });
  const brokers: OwnedProcess[] = [], sessions: RpcDriver[] = [], timingFile = join(dir, 'timing.jsonl');
  if (options.timing) await writeFile(timingFile, '', { mode: 0o600 });
  const startBroker = (side: Side) => {
    const machine = machines[side];
    const env = options.timing ? { ...machine.env, SPIDER_E2E_LINK_TIMING_FILE: timingFile } : machine.env;
    return startFixtureBroker(suite, env, machine.agent, `${side}-broker-${brokers.length + 1}`, brokers,
      build[side].intercomBroker, options.timing ? ['--import', timingPreload] : []);
  };
  // Staging homes and starting Pi can exceed a broker's five-second empty-session lifetime.
  // Hold a real registration until teardown; the proof still uses the Pi endpoints below.
  const keepBrokers = options.hub === 'deployed' || options.box === 'deployed';
  const brokerPeers: Partial<Record<Side, SocketPeer>> = {};
  const hubBroker = await startBroker('hub');
  if (keepBrokers) brokerPeers.hub = await socketPeer(hub);
  const boxBroker = await startBroker('box');
  if (keepBrokers) brokerPeers.box = await socketPeer(box);
  const broker = { hub: hubBroker, box: boxBroker };
  async function launch(machine: V0FixtureMachine, session: { id: string; file: string; cwd: string }, name: string): Promise<LinkEndpoint> {
    const { id, file, cwd } = session;
    const pi = await launchFixturePi(suite, machine.env, cwd, file, name, id, `${name}-${sessions.length + 1}`, sessions);
    const alias = machine === hub && options.defaultHubNames ? 'hub' : machine.alias;
    return { ...session, name, pi, root: machine.root, agent: machine.agent, machineId: machine.machineId, alias };
  }
  async function resident(side: Side, name: string): Promise<LinkEndpoint> {
    const machine = machines[side], id = randomUUID(), cwd = join(dir, 'p'), file = join(machine.agent, 'sessions', `${id}.jsonl`);
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    await writeFile(file, [
      { type: 'session', version: 3, id, cwd, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'message', id: 'seed', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'fixture history', timestamp: 1 } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    return launch(machine, { id, cwd, file }, name);
  }
  async function homedEndpoints(sides: readonly Side[]) {
    const { ids, files, cwds } = await stageV0Homes(suite, 'link', hub, [hub, box], sides.map(side => machines[side]));
    return Promise.all(sides.map((side, i) => {
      const machine = machines[side];
      sessionControlPath(join(machine.root, 'roam', 's'), ids[i]);
      return launch(machine, { id: ids[i], file: files[i], cwd: cwds[i] }, `${side}-home`);
    }));
  }
  async function homed() {
    const [hub, box] = await homedEndpoints(['hub', 'box']);
    return { hub, box };
  }
  async function startHub(): Promise<OwnedProcess> {
    const log = suite.ownPath(join(suite.root, 'hub-service.log'));
    const processHandle = spawnOwned(suite.ledger, { label: 'intercom-hub', command: process.execPath,
      args: [hub.cli, 'roam', 'hub-v0'], env: hub.env, cwd: dir, stdio: { log } });
    const control = join(hub.root, 'roam', 'relocate.sock');
    await waitFor('packaged hub opens its control socket', () => {
      if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) throw new Error('The packaged hub exited before opening control');
      try { return lstatSync(control).isSocket(); } catch { return false; }
    }, Boolean, deadline(30_000));
    return processHandle;
  }
  async function configuredBoxRoutesToHub(): Promise<{ id: string }[]> {
    const result = await suite.hc(['machine', 'ls', '--json'], 'dest');
    expect(result.exitCode, result.stderr).toBe(0);
    const rows = (result.json as { machines: { id: string }[] }).machines;
    expect(rows).toEqual([]);
    return rows.filter(row => row.id === local.coreId);
  }
  async function boxHelper(side: Side, operation: string[], input: unknown) {
    const machine = machines[side];
    return hc(['exec', ...(side === 'box' ? ['--on', box.alias] : []), '--timeout', '15', '--stdin', '--',
      '/usr/bin/env', `PI_CODING_AGENT_DIR=${machine.agent}`, process.execPath, machine.cli, '--global-root', machine.root,
      'roam', 'agent', '--v0', ...operation], 'local', { input: JSON.stringify(input) + '\n' });
  }
  async function changeRoute(connected: boolean): Promise<void> {
    const argv = connected ? ['machine', 'add', '--via', join(suite.root, 'bin', 'via-d'), '--name', box.alias, '--session', dest.namespace, '--json']
      : ['machine', 'rm', box.alias, '--json'];
    const result = await hc(argv, 'local');
    expect(result.exitCode, result.stderr).toBe(0);
    const listing = await hc(['machine', 'ls', '--json'], 'local');
    expect(listing.exitCode, listing.stderr).toBe(0);
    expect(listing.json).toMatchObject({ machines: connected ? [expect.objectContaining({ name: box.alias, id: dest.coreId })] : [] });
  }
  // The box broker has an open hold before the hub has a result from it. A
  // real lookup wakes that first hold instead of waiting for a hold to expire.
  async function negotiate(source: PinnedEndpoint, target: PinnedEndpoint, retired?: string): Promise<string> {
    const generation = await waitFor('box broker has a current held poll', () => currentBoxLinkGeneration(box.agent, hub.machineId),
      value => value !== null && value !== retired, deadline(30_000));
    const result = await submitBoxLinkOperation(box.agent, hub.machineId, { kind: 'lookup', from: source, generation: generation!,
      toMachineId: hub.machineId, operationId: randomUUID(), selector: { by: 'id', value: target.sessionId } });
    expect(result).toMatchObject({ for: 'lookup', outcome: { kind: 'matches', rows: [{ sessionId: target.sessionId }] } });
    expect(await currentHubLinkGeneration(hub.root, box.machineId)).toBe(generation);
    return generation!;
  }
  return { hub, box, peer, builds: build, launch, resident, homed, homedBox: async () => (await homedEndpoints(['box']))[0],
    startHub, startBroker, broker, brokerPeers, negotiate, configuredBoxRoutesToHub, timingFile, armPollFault, clearPollFault, legacyBoxCalls, boxHelper, changeRoute };
}
