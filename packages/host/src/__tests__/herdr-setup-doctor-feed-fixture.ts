// SPDX-License-Identifier: MIT
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { startSessionEndpoint } from '../../../herdr/src/feed/ipc-server.js';
import { publishSessionFeed } from '../../../herdr/src/feed/publisher.js';
import { createProcessPresence } from '../../../herdr/src/sessions/presence.js';
import { createTerminalRegistry, type TerminalRegistry, type TerminalAssociation } from '../../../herdr/src/sessions/registry.js';
import { createClientFixture, terminal, type ClientFixture } from '../../../herdr/src/__tests__/testutil.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import { createProductionHerdrCliPorts } from '../herdr/ports.js';
import type { DoctorParts } from '../../../herdr/src/setup/doctor.js';
import { createBundledFixture } from './herdr-setup-bundled-writer.js';
import { runHerdrCli } from '../../../herdr/src/setup/cli.js';
import type { Owner, SessionFeed, SessionId, Generation, IpcDescriptor } from '../../../herdr/src/contracts.js';
import type { SetupRequest } from '../../../herdr/src/setup/installer.js';
import { cleanup, type SetupFixture } from './herdr-setup-fixture.js';

const feedWriterProgram = createBundledFixture('feed-writer', `import { publishSessionFeed } from ${JSON.stringify(resolve('packages/herdr/src/feed/publisher.ts'))};
import { createProcessPresence } from ${JSON.stringify(resolve('packages/herdr/src/sessions/presence.ts'))};
import { createTerminalRegistry, type TerminalRegistry, type TerminalAssociation } from ${JSON.stringify(resolve('packages/herdr/src/sessions/registry.ts'))};
import { processStartTime } from ${JSON.stringify(resolve('packages/subagents/src/process-identity.ts'))};
const [root, raw, agent] = process.argv.slice(2), feed = JSON.parse(raw), owner = feed.owner;
await publishSessionFeed(root, feed);
await createTerminalRegistry(root).record({owner, recordedAt:Date.now(), coreStartedAt:1, environment:{agentDirectory:agent, extensionArguments:[]}});
await createProcessPresence(root).record({pid:process.pid, startIdentity:processStartTime(process.pid), sessionId:owner.sessionId, sessionFile:null, sessionName:null, kind:'top-level', hcAddress:owner.terminal.address});
console.log('ready'); setInterval(()=>{},1000);\n`);
export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended;
}
export async function writer(f: SetupFixture, second = false): Promise<{ child: ChildProcess; owner: Owner; path: string }> {
  const terminal = second ? await f.h.hc.run({ argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], cwd: f.h.root, labels: {}, background: true, outliveParent: true, noNotify: true }) : null;
  const identity = terminal ? await f.h.hc.caller({ ...f.h.localEnv, HC_TERMINAL_ID: terminal.address }) : f.h.owner!.terminal;
  const owner: Owner = { ...f.h.owner!, terminal: identity, sessionId: randomUUID() as SessionId, generation: randomUUID() as Generation };
  const feed = liveFeed(owner, 0);
  const root = join(f.request.config.globalRoot, 'herdr'), cli = await feedWriterProgram(f.h.root);
  const child = spawn(process.execPath, [cli, root, JSON.stringify(feed), f.request.config.agentDirectory], { env: f.h.localEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  cleanup.push(() => stop(child));
  await new Promise<void>((resolve, reject) => { let output = ''; child.stdout!.on('data', chunk => { output += String(chunk); if (output.includes('ready')) resolve(); }); child.once('error', reject); child.once('exit', code => reject(new Error(`feed writer exited ${code}`))); });
  return { child, owner, path: join(root, 'sessions', owner.sessionId, 'session.json') };
}
export async function doctor(f: SetupFixture): Promise<{ code: number; output: string }> {
  let output = '';
  const code = await runHerdrCli(['doctor', '--config', f.request.configPath], { ...f.ports, stdout: message => { output += message; } });
  return { code, output };
}

function liveFeed(owner: Owner, updatedAt: number): SessionFeed {
  return { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt, owner,
    placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null },
    runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
    pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [], notifications: [], ipc: null, errors: [] };
}

export const feedItems: readonly ['feed-permissions', 'feed-freshness', 'ipc-authentication'] = ['feed-permissions', 'feed-freshness', 'ipc-authentication'];

interface FeedFixture {
  hc: ClientFixture;
  root: string;
  request: SetupRequest;
  ports: ReturnType<typeof createProductionHerdrCliPorts>;
  registry: TerminalRegistry;
  owner(address: string, sessionId?: string): Owner;
  mapping(owner: Owner): Omit<TerminalAssociation, 'version'>;
  activate(owner: Owner): Promise<{ feed: SessionFeed & { ipc: IpcDescriptor }; path: string; writerPath: string }>;
  inspect(): Promise<Awaited<ReturnType<DoctorParts['inspect']>>[]>;
  terminal: typeof terminal;
}

// Run the production doctor against a local fake hc and real private feed/IPC state.
export async function feedChecks(): Promise<FeedFixture> {
  const hc = await createClientFixture(); cleanup.push(() => hc.close());
  const globalRoot = join(hc.root, 'g'), root = join(globalRoot, 'herdr'), agentDirectory = join(hc.root, 'a');
  await mkdir(globalRoot, { mode: 0o700 }); await mkdir(agentDirectory, { mode: 0o700 });
  const packageRoot = resolve('.');
  const config = parseHerdrConfig({ app: { binary: hc.appBinary, home: join(hc.root, 'app') }, core: { binary: hc.hcBinary, config: join(hc.root, 'core.toml') }, globalRoot, agentDirectory, shellRc: join(hc.root, 'shellrc'), spaces: [], machines: [] });
  const request = { config, packageRoot, configPath: join(hc.root, 'config.json'), journalRoot: join(root, 'setup') };
  const ports = createProductionHerdrCliPorts(packageRoot, { ...hc.localEnv, SPIDER_GLOBAL_ROOT: globalRoot });
  cleanup.push(() => ports.dispose());
  const registry = createTerminalRegistry(root);
  const owner = (address: string, sessionId = randomUUID() as string): Owner => ({
    sessionId: sessionId as SessionId, generation: randomUUID() as Generation,
    terminal: { coreId: 'local-core' as Owner['terminal']['coreId'], terminalId: address as Owner['terminal']['terminalId'], address: hc.address(address), socket: hc.localSocket, sessionNamespace: hc.namespace },
    sessionFile: null, cwd: hc.root, name: null,
  });
  const mapping = (owner: Owner) => ({ owner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory, extensionArguments: [] } });
  const activate = async (owner: Owner) => {
    await registry.record(mapping(owner));
    const startIdentity = processStartTime(process.pid);
    if (!startIdentity) throw new Error('No process identity in fixture');
    await createProcessPresence(root).record({ pid: process.pid, startIdentity, sessionId: owner.sessionId, sessionFile: owner.sessionFile, sessionName: null, kind: 'top-level', hcAddress: owner.terminal.address });
    const endpoint = await startSessionEndpoint(owner, {
      currentOwner: () => owner, liveCapabilities: () => ({ native: 'idle', effective: 'idle' }),
      ownsRun: () => false, subscribeRun: () => ({ dispose() {} }), steerRun: () => { throw new Error('No runs'); },
      openView() {}, openRun: () => null, ownsJob: () => false, openJob: () => null,
    }, root);
    cleanup.push(async () => { await endpoint.dispose(); });
    const feed = { ...liveFeed(owner, Date.now()), ipc: endpoint.descriptor };
    await publishSessionFeed(root, feed);
    return { feed, path: join(root, 'sessions', owner.sessionId, 'session.json'), writerPath: join(root, 'feed-writers', `${owner.sessionId}.json`) };
  };
  const inspect = async () => {
    const parts = await ports.doctorParts(request);
    return Promise.all(feedItems.map(item => parts.inspect(item, request)));
  };
  return { hc, root, request, ports, registry, owner, mapping, activate, inspect, terminal };
}
