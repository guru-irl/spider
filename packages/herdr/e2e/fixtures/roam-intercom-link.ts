// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, watch } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { requestLinkBroker } from '@spider/intercom/broker/roam-link-client';
import type { PinnedEndpoint } from '@spider/intercom/roam-link';
import { currentBoxLinkGeneration, currentHubLinkGeneration, submitBoxLinkOperation } from '@spider/roam/relocate/intercom-relay-route';
import type { Peer } from '@spider/roam/contracts';
import { mark, parentTurns } from './child-scripts.js';
import { configureMachine, launchFixturePi, previousIntercomBuild, stageMachine, startFixtureBroker, type RelayEndpoint, type V0FixtureMachine } from './roam-relays.js';
import { HarnessError } from '../harness/environment.js';
import type { PackedBuild } from '../harness/pack.js';
import { writeScript, type RpcDriver } from '../harness/pi.js';
import { spawnOwned, type OwnedProcess } from '../harness/processes.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';

type Side = 'hub' | 'box';
type Release = 'current' | 'previous';
type ToolResult = { content: { text: string }[]; details: Record<string, unknown> };
export type LinkReceipt = { id: string; content: { text: string }; brokerDeliveredAt?: number; linkAsk?: true };
type SessionEntry = { type: string; customType?: string; content?: string; details?: { message?: LinkReceipt } };
export type LinkEndpoint = RelayEndpoint & { name: string; cwd: string };

export async function transcript(file: string): Promise<SessionEntry[]> {
  return (await readFile(file, 'utf8')).split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as SessionEntry);
}

export async function receiptsById(endpoint: LinkEndpoint, id: string): Promise<SessionEntry[]> {
  return (await transcript(endpoint.file)).filter(row => row.customType === 'intercom_message' && row.details?.message?.id === id);
}

export async function waitForReceipt(endpoint: LinkEndpoint, id: string): Promise<SessionEntry[]> {
  return waitFor('intercom receipt is persisted', () => receiptsById(endpoint, id), rows => rows.length > 0, deadline(30_000), {
    subscribe: wake => { const watcher = watch(dirname(endpoint.file), wake); return () => watcher.close(); },
  });
}

export async function runLinkTool(suite: Suite, pi: RpcDriver, marker: string, args: Record<string, unknown>): Promise<ToolResult> {
  await writeScript(suite.pi.scriptPath, { story: suite.story,
    scripts: { [marker]: parentTurns({ steps: [{ tool: { id: marker, name: 'intercom', arguments: args } }] }) } });
  expect((await pi.prompt(mark(marker))).type).toBe('agent_settled');
  const result = (await pi.toolResult(marker, deadline(30_000))).result as ToolResult;
  if (!result?.details || typeof result.content?.[0]?.text !== 'string') throw new Error(`Missing intercom tool result for ${marker}`);
  return result;
}

export async function pin(endpoint: RelayEndpoint, scopeId: string | null = null): Promise<PinnedEndpoint> {
  const reply = await requestLinkBroker(endpoint.agent, { kind: 'lookup', scopeId, selector: { by: 'id', value: endpoint.id } });
  expect(reply).toMatchObject({ kind: 'matches', rows: [{ sessionId: endpoint.id }] });
  if (reply.kind !== 'matches' || reply.rows.length !== 1) throw new Error('Expected exactly one registered endpoint');
  const { endpointEpoch, pin } = reply.rows[0];
  return { machineId: endpoint.machineId, scopeId, sessionId: endpoint.id, endpointEpoch, pin };
}

export async function linkFixture(suite: Suite, options: { hub?: Release; box?: Release; remoteInbound?: 'replies' } = {}) {
  if (process.platform !== 'linux' || !suite.cores) throw new HarnessError('missing-prerequisite', 'The intercom link story needs two owned Linux cores');
  const { local, dest, machine: boxAlias, wrapper } = suite.cores;
  const dir = suite.ownPath(mkdtempSync(join(suite.root, 'i')));
  onTestFinished(async () => {
    // The story runner stops processes before this hook. Leave state for its
    // watchdog if the cleanup proof was not written.
    const proof = await readFile(suite.cleanupProofPath, 'utf8').catch(() => undefined);
    if (proof && JSON.parse(proof).clean === true) await rm(dir, { recursive: true, force: true });
  });
  const current = suite.packed;
  const previous = options.hub === 'previous' || options.box === 'previous' ? await previousIntercomBuild(suite) : undefined;
  const build: Record<Side, PackedBuild> = { hub: options.hub === 'previous' ? previous! : current, box: options.box === 'previous' ? previous! : current };
  const [hub, box] = await Promise.all([
    stageMachine(suite, local, randomUUID(), 'hub.invalid', relative(suite.root, join(dir, 'h')), build.hub),
    stageMachine(suite, dest, randomUUID(), boxAlias, relative(suite.root, join(dir, 'b')), build.box),
  ]);
  const machines = { hub, box };
  await configureMachine(suite, hub, 'hub', hub.machineId);
  await configureMachine(suite, box, 'box', hub.machineId);
  const peer: Peer = { machineId: box.machineId, alias: box.alias, globalRoot: box.root, agentDir: box.agent,
    node: process.execPath, pi: suite.pi.launcher, cli: box.cli, core: wrapper };
  const hubConfig = join(hub.root, 'roam', 'config.json');
  const config = JSON.parse(await readFile(hubConfig, 'utf8'));
  await writeFile(hubConfig, JSON.stringify({ ...config, peers: [peer] }), { mode: 0o600 });
  await writeFile(join(hub.root, 'roam', 'intercom-v0.json'), JSON.stringify({ version: 1, sendTo: [peer], acceptFrom: [] }), { mode: 0o600 });
  await writeFile(join(box.root, 'roam', 'intercom-v0.json'), JSON.stringify({ version: 1, sendTo: [],
    acceptFrom: [{ machineId: hub.machineId, alias: hub.alias }] }), { mode: 0o600 });
  for (const { agent } of [hub, box]) {
    const intercom = join(agent, 'intercom');
    await mkdir(intercom, { mode: 0o700 });
    await writeFile(join(intercom, 'config.json'), JSON.stringify({ inboundTrigger: 'never', ...(agent === hub.agent && options.remoteInbound ? { remoteInbound: options.remoteInbound } : {}) }), { mode: 0o600 });
  }
  await suite.evidence('link-packages.json', { hub: build.hub.digests, box: build.box.digests });
  const brokers: OwnedProcess[] = [], sessions: RpcDriver[] = [];
  const startBroker = (side: Side) => {
    const machine = machines[side];
    return startFixtureBroker(suite, machine.env, machine.agent, `${side}-broker-${brokers.length + 1}`, brokers, build[side].intercomBroker);
  };
  const broker = { hub: await startBroker('hub'), box: await startBroker('box') };
  async function launch(machine: V0FixtureMachine, session: { id: string; file: string; cwd: string }, name: string): Promise<LinkEndpoint> {
    const { id, file, cwd } = session;
    const pi = await launchFixturePi(suite, machine.env, cwd, file, name, id, `${name}-${sessions.length + 1}`, sessions);
    return { ...session, name, pi, root: machine.root, agent: machine.agent, machineId: machine.machineId, alias: machine.alias };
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
  async function configuredBoxRoutesToHub(): Promise<unknown[]> {
    const result = await suite.hc(['machine', 'ls', '--json'], 'dest');
    expect(result.exitCode, result.stderr).toBe(0);
    const rows = (result.json as { machines: { id: string }[] }).machines;
    expect(rows).toEqual([]);
    return rows.filter(row => row.id === local.coreId);
  }
  // The box broker has an open hold before the hub has a result from it. A
  // real lookup wakes that first hold instead of waiting for a hold to expire.
  async function negotiate(source: PinnedEndpoint, target: PinnedEndpoint): Promise<string> {
    const generation = await waitFor('box broker has a held poll', () => currentBoxLinkGeneration(box.agent, hub.machineId), Boolean, deadline(30_000));
    const result = await submitBoxLinkOperation(box.agent, hub.machineId, { kind: 'lookup', from: source, generation: generation!,
      toMachineId: hub.machineId, operationId: randomUUID(), selector: { by: 'id', value: target.sessionId } });
    expect(result).toMatchObject({ for: 'lookup', outcome: { kind: 'matches', rows: [{ sessionId: target.sessionId }] } });
    expect(await currentHubLinkGeneration(hub.root, box.machineId)).toBe(generation);
    return generation!;
  }
  return { hub, box, peer, dir, launch, resident, startHub, startBroker, broker, negotiate, configuredBoxRoutesToHub };
}
