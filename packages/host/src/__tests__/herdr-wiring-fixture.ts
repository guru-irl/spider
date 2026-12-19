import { installLedgerSchema, openDbAt, type Db, installLedgerReviewSchema, installLedgerPublicationSchema } from '@spider/db-core';
import { buildRuntimeArtifact } from '../../../herdr/src/__tests__/runtime-artifact.js';
import { expect, vi } from 'vitest';
import { resolve, join } from 'node:path';
import { configFixtureCwd } from './herdr-config-fixture.js';
import { writeWiringArtifacts } from './herdr-wiring-artifact.testutil.js';
import { shellQuote, writeRecordedHc } from './herdr-recorded-hc.testutil.js';

export function seedFeedLedger(store: Db | string, sessionId: string, ...others: string[]): {
  readonly project: 'worktree:fixture:owner'; readonly sessionId: string; readonly home: 'native';
} {
  const db = typeof store === 'string' ? openDbAt(store, 'worktree') : store;
  const owner = { project: 'worktree:fixture:owner', sessionId, home: 'native' } as const;
  try {
    installLedgerSchema(db);
    installLedgerReviewSchema(db);
    installLedgerPublicationSchema(db);
    db.prepare('UPDATE roam_meta SET store_key=?').run(owner.project);
    for (const id of [sessionId, ...others]) {
      db.prepare('INSERT INTO sessions(id, started_at, origin_machine) SELECT ?, ?, machine_id FROM roam_meta').run(id, Date.now());
    }
    return owner;
  } finally { if (typeof store === 'string') db.close(); }
}

function waitForGateFile(path: string): string {
  // Keep the real shell payload and gate, but don't fork sleep at every poll.
  const wait = `const fs = require('node:fs'); const file = process.argv[1];
if (!fs.existsSync(file)) {
  const timer = setInterval(() => { if (fs.existsSync(file)) clearInterval(timer); }, 50);
}`;
  return `${shellQuote(process.execPath)} -e ${shellQuote(wait)} ${shellQuote(path)}`;
}

export async function mountedFixture(mode: 'fake' | 'hc' = 'fake', sessionMode = 'tui', hasUI = true, child = false, hcOwner = true, launches = false, requested: boolean | 'auto' = true, deadSocket = false, failShortcutRegistration = false, coreAvailable = true, killAction?: (ctx: any, id: string) => Promise<unknown>, options: { automaticSubagentPanes?: boolean; admitted?: () => boolean; stopRequested?: () => boolean; allowMissingFeed?: boolean; fastInactive?: boolean; beforeStart?: (h: import('@spider/herdr/__tests__/isolated').HerdrHarness) => Promise<void> } = {}): Promise<{
    h: import("@spider/herdr/__tests__/isolated").HerdrHarness;
    pi: {
        getSessionName: () => undefined;
        registerTool(tool: {
            name: string;
        }): void;
        registerShortcut(key: string): void;
        on(name: string, handler: Function): () => boolean;
        sendMessage(message: unknown): void;
    };
    hooks: Map<string, Set<Function>>;
    mount: import("../herdr/mount.js").HerdrMount;
    store: import("@spider/subagents").RunStore;
    db: import("@spider/db-core").Db;
    globalDb: import("@spider/db-core").Db;
    owner: import("@spider/herdr").Owner | null;
    ctx: {
        cwd: string;
        mode: string;
        hasUI: boolean;
        isIdle: () => boolean;
        ui: {
            notify(message: string): void;
            setStatus(key: string, text: string | undefined): void;
            setWidget(name: string, factory: unknown): void;
        };
        sessionManager: {
            getSessionId: () => import("@spider/herdr").SessionId;
            getSessionFile: () => undefined;
            getEntries: () => never[];
            getBranch: () => never[];
        };
    };
    errors: unknown[];
    opened: string[];
    notices: unknown[];
    shimDirectory: string | undefined;
    captured: string[];
    terminal: any;
    config: {
        enabled: "auto" | boolean;
        app: {
            binary: string;
            home: string;
        };
        core: {
            binary: string;
            config: string;
        };
        agentDirectory: string;
        globalRoot: string;
        shellRc: string;
        spaces: never[];
        machines: {
            name: string;
            aliases: string[];
            runtime: {
                cwd: null;
                directory: string;
                commands: {};
            };
            nodePath: string;
        }[];
        limits: {
            auxiliaryPanes: number;
            completedRows: number;
            completedHours: number;
        };
        retention: {
            foregroundDays: number;
        };
        admin: {
            wrappers: never[];
        };
    };
    feed: any;
    ipc: import("../../../herdr/src/feed/ipc-client.js").SessionIpcClient | null;
    emit: (name: string, event?: unknown) => Promise<unknown>;
    feedPath: string;
    registrations: {
        tools: string[];
        shortcuts: string[];
    };
    statusMessages: string[];
    statusValues: Map<string, string | undefined>;
    calls: () => Promise<{
        argv: string[];
    }[]>;
    presence: import("../../../herdr/src/sessions/presence.js").ProcessPresenceStore;
    close(): Promise<void>;
}> {
  const { createHostHerdrHarness } = await import('./herdr-fixture-inventory.testutil.js');
  const { mountHerdr } = await import('../herdr/mount.js');
  const { installFixtureWarningFooter } = await import('./fixtures/warning-log.js');
  const { createProcessPresence } = await import('../../../herdr/src/sessions/presence.js');
  const { ProcessTerminal } = await import('@earendil-works/pi-tui');
  const { RunStore } = await import('../../../subagents/src/run-store.js');
  const { mkdir, writeFile, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { createSessionIpcClient } = await import('../../../herdr/src/feed/ipc-client.js');
  if (options.fastInactive && (mode !== 'fake' || launches || !(child || requested === false || requested === 'auto' && !hcOwner || options.admitted?.() === false))) {
    throw new Error('The process-free fixture is only for inactive sessions');
  }
  const h = await createHostHerdrHarness(mode);
  let inactiveCore: import('node:net').Server | undefined;
  if (options.fastInactive) {
    const { randomUUID } = await import('node:crypto');
    const { createServer } = await import('node:net');
    const { dirname } = await import('node:path');
    const terminal = { coreId: 'fixture-core', terminalId: 'fixture-owner', address: 'fixture-owner', socket: h.localSocket, sessionNamespace: h.namespace };
    h.owner = { sessionId: randomUUID(), generation: randomUUID(), terminal, cwd: h.root, sessionFile: null, name: 'fixture' } as import('@spider/herdr').Owner;
    h.localEnv.HC_TERMINAL_ID = terminal.terminalId;
    h.localEnv.HC_TERMINAL_SOCKET = h.localSocket;
    await mkdir(dirname(h.localSocket), { recursive: true });
    inactiveCore = createServer(socket => {
      socket.on('error', () => {});
      socket.on('data', () => socket.end(JSON.stringify({ exitCode: 2, stderr: '{"error":{"kind":"unavailable","message":"Unexpected hc call"}}' }) + '\n'));
    });
    await new Promise<void>((resolve, reject) => { inactiveCore!.once('error', reject); inactiveCore!.listen(h.localSocket, resolve); });
  } else await h.start();
  execFileSync('git', ['init', '-q', h.directories.local]);
  for (const [name, value] of Object.entries(h.localEnv)) if (value !== undefined && (name.startsWith('HC_') || name.startsWith('XDG_') || name.startsWith('HERDR_'))) vi.stubEnv(name, value);
  vi.stubEnv('PI_SUBAGENT_CHILD', child ? '1' : '0');
  vi.stubEnv('SPIDER_GLOBAL_ROOT', h.directories.global);
  if (!hcOwner) vi.stubEnv('HC_TERMINAL_ID', '');
  if (deadSocket) vi.stubEnv('HC_TERMINAL_SOCKET', join(h.root, 'dead.sock'));
  const dbPath = join(h.root, 'wiring-runs.db'), globalPath = join(h.root, 'wiring-global.db');
  const db = openDbAt(dbPath, 'worktree'), globalDb = openDbAt(globalPath, 'global'), store = new RunStore(db);
  const hooks = new Map<string, Set<Function>>(); const notices: unknown[] = [], opened: string[] = [], captured: string[] = [], errors: unknown[] = [];
  const terminal = Object.create(ProcessTerminal.prototype); Reflect.set(terminal, 'programStatusSupported', false); terminal.setProgramStatus({ state: 'done' });
  const statusMessages: string[] = []; const statusValues = new Map<string, string | undefined>();
  const ctx = { cwd: h.directories.local, mode: sessionMode, hasUI, isIdle: () => true, ui: { notify(message: string) { notices.push(message); }, setStatus(key: string, text: string | undefined) { statusValues.set(key, text); if (key === 'spider-herdr' && text !== undefined) statusMessages.push(text); }, setWidget(name: string, factory: unknown) { if (name === 'spider-herdr-status' && typeof factory === 'function') captured.push(name); if (typeof factory === 'function') factory({ terminal }); } }, sessionManager: { getSessionId: () => h.owner!.sessionId, getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] } };
  if (sessionMode === 'tui' && hasUI && !child) installFixtureWarningFooter(ctx);
  const registrations = { tools: [] as string[], shortcuts: [] as string[] };
  const pi = { getSessionName: () => undefined, registerTool(tool: { name: string }) { registrations.tools.push(tool.name); }, registerShortcut(key: string) { registrations.shortcuts.push(key); if (failShortcutRegistration) throw new Error('No shortcut API in this embedding'); }, on(name: string, handler: Function) { if (!hooks.has(name)) hooks.set(name, new Set()); hooks.get(name)!.add(handler); return () => hooks.get(name)!.delete(handler); }, sendMessage(message: unknown) { notices.push(message); } };
  const { admitted, stopRequested, allowMissingFeed, fastInactive: _fastInactive, beforeStart, ...configOptions } = options;
  const config = { ...configOptions, enabled: requested, app: { binary: h.appBinary, home: h.directories.app }, core: { binary: h.hcBinary, config: join(h.root, 'core.toml') }, agentDirectory: h.directories.agent, globalRoot: h.directories.global, shellRc: join(h.root, 'shellrc'), spaces: [], machines: [{ name: 'remote.invalid', aliases: ['managed.example.invalid'], runtime: { cwd: null, directory: join(h.directories.remote, 'programs'), commands: {} }, nodePath: process.execPath }], limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 }, retention: { foregroundDays: 7 }, admin: { wrappers: [] } };

  const { chmod } = await import('node:fs/promises');
  const { binary, calls } = await writeRecordedHc(h, 'recorded-hc', coreAvailable);
  config.core.binary = binary;
  if (launches || mode === 'hc') {
    const appScript = join(h.root, 'app-port.mjs'), parked = join(h.root, 'parked.json'); await writeFile(parked, '[]');
    await writeFile(appScript, `import { execFileSync } from 'node:child_process'; import { readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2), parkedPath = ${JSON.stringify(parked)};
const parked = JSON.parse(readFileSync(parkedPath, 'utf8'));
if (argv[0] === 'do') { if (argv[1] === 'terminal.park') { parked.push(argv[argv.indexOf('--terminal') + 1]); writeFileSync(parkedPath, JSON.stringify(parked)); } console.log('{}'); }
else { const core = JSON.parse(${mode === 'fake'
      ? `readFileSync(${JSON.stringify(join(h.directories.local, 'core.json'))}, 'utf8')`
      : `execFileSync(${JSON.stringify(h.hcBinary)}, ['ls', '--all', '--json'], { encoding: 'utf8' })`});
const terminals = core.terminals.filter(t => t.state === 'live' && !t.address.includes('/') && !parked.includes(t.address)).map(t => ({ terminal: t.address, pane: 'p-' + t.address }));
console.log(JSON.stringify({ spaces: [{ id: 's1', name: 'work', tabs: [{ id: 'tb1', name: 'owner', terminals }] }] })); }
`);
    const appBinary = join(h.root, 'app-port'); await writeFile(appBinary, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(appScript)} "$@"\n`); await chmod(appBinary, 0o700); config.app.binary = appBinary;
    if (launches) {
      await writeWiringArtifacts(join(h.root, 'dist/herdr'));
      const runtime = await buildRuntimeArtifact();
      await writeFile(join(h.root, 'dist/herdr/remote-runtime.mjs'), runtime);
      await writeFile(join(h.root, 'dist/herdr/pane-endpoint.mjs'), 'export const createProductionPaneEndpointPorts = digest => ({protocol:1,buildDigest:digest}); export const runPaneEndpointCli = async (args, create) => {const p = await create(); return JSON.stringify({version:1,op:"handshake",protocol:p.protocol,buildDigest:p.buildDigest})};');
      if (mode === 'fake') await writeFile(join(h.root, 'dist/herdr/viewer.mjs'), `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, [${JSON.stringify(join(h.root, 'dist/herdr/viewer-main.mjs'))}, ...process.argv.slice(2)], { stdio: ['pipe', 'inherit', 'inherit'] });
for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.once(signal, () => child.kill(signal)); child.once('exit', code => { child.stdin.destroy(); process.exit(code ?? 1); });`);
      else await writeFile(join(h.root, 'dist/herdr/viewer.mjs'), await readFile(join(h.root, 'dist/herdr/viewer-main.mjs')));
    }
  }
  const ledgerOwner = seedFeedLedger(db, ctx.sessionManager.getSessionId());
  const mount = mountHerdr(pi as never, { packageRoot: h.root, admitted, stopRequested, ...(killAction ? { killAction } : {}), readConfig: async () => config as never, actionContext: () => ({ db, globalDb, sessionId: h.owner!.sessionId, pi }), reportError: error => errors.push(error),
    views: { agents: { open: async () => { opened.push('agents'); } }, ledger: { handler: async () => { opened.push('ledger'); } }, usage: { handler: async () => { opened.push('usage'); } }, memory: async () => { opened.push('memory'); }, loop: { handler: async () => { opened.push('triggers'); } } },
    dataSource: { resolveRunDb: () => ({ db: openDbAt(dbPath, 'worktree'), dbPath, ledgerOwner }), openApprovalDbs: () => ({ global: openDbAt(globalPath, 'global'), repo: null }), readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }), scheduler: { listTriggers: () => [], subscribe: () => () => {} } },
  });
  const emit = async (name: string, event: unknown = {}) => { let result: unknown; for (const handler of [...hooks.get(name) ?? []]) { const next = await handler(event, ctx); if (next !== undefined) result = next; } return result; };
  await beforeStart?.(h);
  await emit('session_start', { reason: 'startup' });
  const owner = mount.owner();
  const descriptor = mount.execution().environmentPolicy(process.env).SPIDER_HERDR_SSH_DESCRIPTOR;
  const shimDirectory: string | undefined = descriptor ? JSON.parse(descriptor).shimDirectory : undefined;
  const feedPath = join(config.globalRoot, 'herdr/sessions', h.owner!.sessionId, 'session.json');
  const feed = owner && !child ? JSON.parse(await readFile(feedPath, 'utf8').catch(error => {
    if (allowMissingFeed && error.code === 'ENOENT') return 'null';
    throw error;
  })) : null;
  const ipc = feed ? createSessionIpcClient({ version: 1, sessionId: feed.sessionId, generation: feed.generation, ...feed.ipc }) : null;
  return { h, pi, hooks, mount, store, db, globalDb, owner, ctx, errors, opened, notices, shimDirectory, captured, terminal, config, feed, ipc, emit, feedPath, registrations, statusMessages, statusValues,
    calls,
    presence: createProcessPresence(join(config.globalRoot, 'herdr')),
    async close() {
      ipc?.dispose(); await emit('session_shutdown', { reason: 'quit' }); await mount.dispose(); db.close(); globalDb.close();
      if (inactiveCore) await new Promise<void>((resolve, reject) => inactiveCore!.close(error => error ? reject(error) : resolve()));
      await h.close();
    },
  };
}

export async function heldObserverScenario(mode: 'fake' | 'hc', timing: 'before' | 'after', hooks?: {
  afterMount?(f: Awaited<ReturnType<typeof mountedFixture>>): Promise<void>;
  afterFinish?(f: Awaited<ReturnType<typeof mountedFixture>>, id: string): Promise<void>;
}): Promise<void> {
  const f = await mountedFixture(mode, 'tui', true, false, true, true);
  const { createProductionHerdrCliPorts } = await import('../herdr/ports.js');
  const { setupHerdr } = await import('../../../herdr/src/setup/installer.js'); const { writeFile } = await import('node:fs/promises');
  const ports = configFixtureCwd(createProductionHerdrCliPorts(f.h.root, process.env), f.ctx.cwd);
  let executing: ReturnType<NonNullable<ReturnType<typeof f.mount.execution>['remote']>['execute']> | undefined;
  const finish = join(f.h.directories.remote, 'finish-observed-job');
  try {
    await hooks?.afterMount?.(f);
    const request = { config: f.config as never, configPath: join(f.h.root, 'config.json'), packageRoot: f.h.root, journalRoot: join(f.config.globalRoot, 'herdr/setup') };
    await writeFile(request.configPath, JSON.stringify(f.config)); const parts = await ports.setupParts(request);
    await setupHerdr(request, { ...parts,
      preflight: async () => ({ fingerprint: 'fixture', coreIdentity: f.owner!.terminal, mods: [], targets: [{ machine: 'remote.invalid' as never, nodePath: process.execPath, coreStartedAt: 'fixture' }], retiredTerminals: [], layoutExport: true }),
      stageLook: async () => [], installFiles: async () => [], generateTemplates: async () => [], installResume: async () => [],
      cutover: async () => ({ terminals: [], identities: {} }), verify: async () => ({ failures: [], warnings: [], probes: [] }),
    });
    executing = f.mount.execution().remote!.execute({ owner: f.owner!, on: 'remote.invalid' as never, source: { kind: 'code', language: 'shell', code: `printf 'first line\\n'; ${waitForGateFile(finish)}; printf 'last line\\n'; exit 23` } });
    void executing.catch(() => {});
    let id: string | undefined;
    await vi.waitFor(async () => {
      const listed = await f.h.cli(['ls', '--all', '--json']) as { terminals: { address: string }[] };
      const terminals = await Promise.all(listed.terminals.map(row => f.h.hc.get(row.address as never)));
      id = terminals.find(row => row.labels['spider.kind'] === 'exec')?.labels['spider.job']; expect(id).toBeDefined();
    }, { timeout: 10000 });
    const { readJobJournal } = await import('../herdr/ports.js');
    await vi.waitFor(async () => {
      const job = (await readJobJournal(join(f.config.globalRoot, 'herdr/jobs'), f.owner!)).find(job => job.id === id);
      expect(job && 'address' in job.phase).toBe(true);
    }, { timeout: 10000 });
    if (timing === 'before') { await writeFile(finish, 'done'); expect(await executing).toMatchObject({ exitCode: 23, stdout: 'first line\nlast line\n' }); }
    const reply = await f.ipc!.openJob(id as never); expect(reply).toMatchObject({ ok: true, op: 'openJob' });
    if (!reply.ok || reply.op !== 'openJob') throw new Error('Observer did not open');
    if (timing === 'after') { await writeFile(finish, 'done'); expect(await executing).toMatchObject({ exitCode: 23, stdout: 'first line\nlast line\n' }); }
    await hooks?.afterFinish?.(f, id!);
    await vi.waitFor(async () => {
      const text = await f.h.hc.read(reply.viewer, { lines: 100 });
      expect(text).toContain('first line'); expect(text).toContain('last line'); expect(text).toContain('Finished, exit 23.');
      expect(text).not.toContain('observer-removal-timeout');
    }, { timeout: 5000 });
    expect((await f.h.hc.get(reply.viewer)).state).toBe('live');
    const { createAppClient } = await import('../../../herdr/src/client/app.js');
    expect(await createAppClient({ binary: f.config.app.binary, env: { ...process.env } }).ownerPlacement(reply.viewer)).toMatchObject({ space: 's1', tab: 'tb1' });
    const events = f.h.hc.events();
    try {
      let resolveRemoved!: (exitCode: number | null | undefined) => void;
      const removed = new Promise<number | null | undefined>(resolve => { resolveRemoved = resolve; });
      let exitCode: number | null | undefined;
      events.subscribe(event => {
        if (!('terminal' in event) || event.terminal !== reply.viewer) return;
        if (event.type === 'finished') exitCode = event.data.exitCode;
        else if (event.type === 'removed') resolveRemoved(exitCode);
      });
      // The pane actor removes the finished viewer once it leaves the layout.
      // Subscribe before kill so we can check the exit code even if the row is gone.
      await events.ready;
      await f.h.hc.kill(reply.viewer);
      expect(await removed).toBe(0);
    } finally { await events.dispose(); }
    expect(f.errors).toEqual([]);
  } finally { await writeFile(finish, 'done').catch(() => {}); await ports.dispose(); await f.close(); await executing?.catch(() => {}); }
  expect(await f.h.remainingOwnedResources()).toEqual([]);
  expect(f.h.cleanupProof).toMatchObject({ remaining: [], defaultCoreUnchanged: true });
}

export function assertNoNativeNotes(calls: readonly { argv: readonly string[] }[]): {
    argv: readonly string[];
}[] {
  const runs = calls.filter(call => call.argv[0] === 'run'); expect(runs.length).toBeGreaterThan(0);
  for (const run of runs) expect(run.argv).toContain('--no-notify');
  return runs;
}

export async function launchScenario(mode: 'fake' | 'hc'): Promise<void> {
  const f = await mountedFixture(mode, 'tui', true, false, true, true);
  const { createProductionHerdrCliPorts } = await import('../herdr/ports.js');
  const { probeLaunch } = await import('../../../herdr/src/setup/doctor.js');
  const { readFile, writeFile } = await import('node:fs/promises'); const { join } = await import('node:path');
  const ports = configFixtureCwd(createProductionHerdrCliPorts(f.h.root, process.env), f.ctx.cwd);
  try {
    expect(f.errors).toEqual([]);
    const { existsSync } = await import('node:fs');
    expect(existsSync(f.config.machines[0].runtime.directory)).toBe(false);
    const request = { config: f.config as never, configPath: join(f.h.root, 'config.json'), packageRoot: f.h.root, journalRoot: join(f.h.directories.global, 'herdr/setup') };
    const parts = await ports.setupParts(request);
    await writeFile(request.configPath, JSON.stringify(f.config));
    const { setupHerdr } = await import('../../../herdr/src/setup/installer.js');
    const setup = await setupHerdr(request, { ...parts,
      preflight: async () => ({ fingerprint: 'fixture', coreIdentity: f.owner!.terminal, mods: [], targets: [{ machine: 'remote.invalid' as never, nodePath: process.execPath, coreStartedAt: 'fixture' }], retiredTerminals: [], layoutExport: true }),
      stageLook: async () => [], installFiles: async () => [], generateTemplates: async () => [], installResume: async () => [],
      cutover: async () => ({ terminals: [], identities: {} }), verify: async () => ({ failures: [], warnings: [], probes: [] }),
    });
    expect(setup.writes).toContain(f.config.core.config);
    const { readJournal } = await import('../../../herdr/src/setup/backup.js');
    const installed = (await readJournal(request.journalRoot)).runtimes[0];
    expect(installed.path).toMatch(/spider-remote-runtime-[a-f0-9]{16}\.mjs$/);
    expect(existsSync(f.config.machines[0].runtime.directory)).toBe(true);
    const first = await f.mount.execution().remote!.execute({ owner: f.owner!, on: 'remote.invalid' as never, source: { kind: 'code', language: 'shell', code: "printf 'bootstrap-ready'" } });
    expect(first).toMatchObject({ stdout: 'bootstrap-ready', stderr: '', exitCode: 0, outcome: 'exited' });
    const run = f.store.create({ sessionId: f.owner!.sessionId, agent: 'worker' }); f.store.start(run.id); f.store.setLaunch(run.id, { childMode: 'print' });
    const opened = await f.ipc!.openRun(run.id as never); expect(opened).toMatchObject({ ok: true, op: 'openRun' });
    // The launcher's temporary event view has closed. The pane actor and job monitor must still work.
    const result = await f.mount.execution().remote!.execute({ owner: f.owner!, on: 'remote.invalid' as never, source: { kind: 'code', language: 'shell', code: "printf 'output\\n'; printf 'diagnostic\\n' >&2; exit 23" } });
    expect(result).toMatchObject({ stdout: 'output\n', stderr: 'diagnostic\n', exitCode: 23, outcome: 'exited' });
    const view = await f.ipc!.openJob(result.remote.jobId); expect(view).toMatchObject({ ok: true, op: 'openJob' });
    expect((await f.calls()).filter(call => call.argv[0] === 'events')).toHaveLength(2);
    const doctor = await ports.doctorParts(request); const target = { machine: 'remote.invalid' as never, nodePath: process.execPath, coreStartedAt: 'fixture' };
    expect(await doctor.probeMachineNode(target, probeLaunch(target))).toContain(process.version);
    const runs = assertNoNativeNotes(await f.calls());
    for (const kind of ['exec', 'remote-observer', 'subagent-viewer', 'setup-probe']) expect(runs.some(call => call.argv.includes('spider.kind=' + kind))).toBe(true);
  } finally { await ports.dispose(); await f.close(); }
  expect(await f.h.remainingOwnedResources()).toEqual([]);
  expect(f.h.localSocket).not.toContain('/default/default.sock'); expect(f.h.remoteSocket).not.toContain('/default/default.sock');
  expect(f.h.remoteSocket).not.toBe(f.h.localSocket);
  expect(f.h.cleanupProof).toMatchObject({ defaultCoreUnchanged: true, remaining: [] });
  await writeFile(resolve(`.spider/scratch/herdr-host-proof-${mode}.json`), JSON.stringify({ localSocket: f.h.localSocket, remoteSocket: f.h.remoteSocket, appHome: f.config.app.home, appBinary: f.config.app.binary, appTests: process.env.SPIDER_HERDR_APP_TESTS ?? null, cleanup: f.h.cleanupProof }, null, 2));
}

export async function installFixtureRuntime(f: Awaited<ReturnType<typeof mountedFixture>>): Promise<void> {
  const { createProductionHerdrCliPorts } = await import('../herdr/ports.js');
  const { setupHerdr } = await import('../../../herdr/src/setup/installer.js');
  const { readJournal } = await import('../../../herdr/src/setup/backup.js');
  const { writeFile } = await import('node:fs/promises');
  const ports = configFixtureCwd(createProductionHerdrCliPorts(f.h.root, process.env), f.ctx.cwd);
  try {
    const configPath = join(f.h.root, 'config.json');
    await writeFile(configPath, JSON.stringify(f.config));
    const request = await ports.request(configPath);
    const parts = await ports.setupParts(request);
    await setupHerdr(request, { ...parts,
      preflight: async () => ({ fingerprint: 'fixture', coreIdentity: f.owner!.terminal, mods: [], targets: [{ machine: 'remote.invalid' as never, nodePath: f.config.machines[0].nodePath, coreStartedAt: 'fixture' }], retiredTerminals: [], layoutExport: true }),
      stageLook: async () => [], installFiles: async () => [], generateTemplates: async () => [], installResume: async () => [],
      cutover: async () => ({ terminals: [], identities: {} }), verify: async () => ({ failures: [], warnings: [], probes: [] }),
    });
    const installed = (await readJournal(request.journalRoot)).runtimes[0];
    expect(installed.path).toMatch(/spider-remote-runtime-[a-f0-9]{16}\.mjs$/);
    expect((await f.h.hc.fileRead('remote.invalid' as never, installed.path)).length).toBeGreaterThan(0);
  } finally { await ports.dispose(); }
}

export async function closePaneScenario(mode: 'fake' | 'hc', pane: 'observer' | 'console', beforeReadConsole?: () => void, forcedOrder?: 'inventory' | 'inventory-error' | 'viewer-get' | 'viewer-rm' | 'viewer-error' | 'payload-get' | 'actor-removes', hooks?: {
  beforeStart?(h: import('@spider/herdr/__tests__/isolated').HerdrHarness): Promise<void>;
  afterOpen?(): Promise<void>;
}): Promise<void> {
  const f = await mountedFixture(mode, 'tui', true, false, true, true, true, false, false, true, undefined, { beforeStart: hooks?.beforeStart });
  const { HerdrError } = await import('../../../herdr/src/client/parse.js');
  let removalStream: ReturnType<typeof f.h.hc.events> | undefined;
  let restoreFault: (() => void) | undefined;
  const { writeFile, access } = await import('node:fs/promises');
  const gate = join(f.h.directories.remote, 'finish-payload');
  const started = join(f.h.directories.remote, 'payload-started');
  const abort = new AbortController();
  const installed = installFixtureRuntime(f);
  const executing = (async () => {
    await installed;
    return f.mount.execution().remote!.execute({ owner: f.owner!, on: 'remote.invalid' as never, signal: abort.signal,
      source: { kind: 'code', language: 'shell', code: `printf 'started\\n'; printf yes > '${started}'; ${waitForGateFile(gate)}; printf 'completed\\n'; exit 23` } });
  })();
  void executing.catch(() => {});
  const hcCall = async <T>(command: string, address: string, call: () => Promise<T>): Promise<T> => {
    try { return await call(); }
    catch (error) {
      if (error instanceof HerdrError) {
        const original = error.message;
        error.message = `${original} (hc ${command}${address ? ` ${address}` : ''})`;
        if (error.stack) error.stack = error.stack.replace(`${error.name}: ${original}`, `${error.name}: ${error.message}`);
      }
      throw error;
    }
  };
  const get = (address: string) => hcCall('get', address, () => f.h.hc.get(address as never));
  const kill = (address: string) => hcCall('kill', address, () => f.h.hc.kill(address as never));
  const remove = (address: string) => hcCall('rm', address, () => f.h.hc.rm(address as never));
  const ifPresent = async <T>(call: () => Promise<T>): Promise<T | null> => {
    try { return await call(); }
    catch (error) { if (error instanceof HerdrError && error.code === 'not_found') return null; throw error; }
  };
  const inventory = async (afterList?: (addresses: string[]) => Promise<void>) => {
    const listed = await hcCall('ls --all --json', '', () => f.h.cli(['ls', '--all', '--json'])) as { terminals: { address: string }[] };
    await afterList?.(listed.terminals.map(t => t.address));
    const terminals = await Promise.all(listed.terminals.map(t => ifPresent(() => get(t.address))));
    return terminals.filter(t => t !== null);
  };
  try {
    await installed;
    let target: { address: string; labels: Readonly<Record<string, string>> } | undefined;
    if (pane === 'console') {
      await vi.waitFor(() => access(started), { timeout: 10000 });
      const { readJournal } = await import('../../../herdr/src/setup/backup.js');
      const { openRetainedConsole } = await import('../../../herdr/src/__tests__/console-view-fixture.js');
      const { readRetainedAgentConsole } = await import('../../../herdr/src/remote/console.js');
      expect((await inventory()).filter(terminal => terminal.labels['spider.kind'] === 'remote-console')).toEqual([]);
      const installed = (await readJournal(join(f.config.globalRoot, 'herdr/setup'))).runtimes[0];
      const on = 'remote.invalid' as never;
      const request = { owner: f.owner!, on, target: { on, ...f.config.machines[0].runtime, environment: {}, nodePath: f.h.nodeBinary, runtimePath: installed.path, runtimeSha256: installed.after }, source: { kind: 'code' as const, language: 'shell' as const, code: 'explicit console view' } };
      beforeReadConsole?.();
      const retained = await readRetainedAgentConsole(request, f.h.hc, f.h.localEnv); expect(retained).not.toBeNull();
      expect(await openRetainedConsole(request, f.h.hc, f.h.localEnv)).toMatchObject({ consoleId: retained!.consoleId });
    }
    await vi.waitFor(async () => {
      target = (await inventory()).find(t => t.labels['spider.kind'] === (pane === 'console' ? 'remote-console' : 'exec'));
      expect(target).toBeDefined();
    }, { timeout: 10000 });
    await vi.waitFor(() => access(started), { timeout: 10000 });
    const transient = forcedOrder === 'inventory' || forcedOrder === 'inventory-error' ? await hcCall('run', '', () => f.h.hc.run({ argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], cwd: f.h.root, labels: {}, parent: null, outliveParent: true, background: true, noNotify: true })) : undefined;
    const original = (await inventory(transient ? async addresses => {
      expect(addresses).toContain(transient.address);
      if (forcedOrder === 'inventory-error') {
        await f.h.scenario({ steps: [{ argvPrefix: ['get', transient.address], once: true, exitCode: 3, stderr: { error: { kind: 'fixture-error', message: 'Injected inventory error' } } }] });
      } else {
        await kill(transient.address);
        await remove(transient.address);
      }
    } : undefined)).find(t => t.labels['spider.kind'] === 'exec');
    if (!original) {
      if (pane === 'observer') await get(target!.address);
      throw new Error('Exec terminal missing from inventory');
    }
    expect((await get(original.address)).state).toBe('live');
    const id = (pane === 'console' ? `console:${target!.address}` : target!.labels['spider.job']) as never;
    const opened = await f.ipc!.openJob(id);
    if (!opened.ok || opened.op !== 'openJob') {
      const reported = f.errors.map(error => error instanceof Error ? { name: error.name, message: error.message, code: 'code' in error ? error.code : undefined, details: 'details' in error ? error.details : undefined, stack: error.stack } : error);
      throw new Error(`openJob returned ${JSON.stringify(opened)}; reported ${JSON.stringify(reported)}`);
    }
    expect(opened).toMatchObject({ ok: true, op: 'openJob' });
    await hooks?.afterOpen?.();
    const viewer = await get(opened.viewer);
    expect(viewer.labels).toMatchObject({ 'spider.kind': 'remote-observer', 'spider.machine': 'remote.invalid' });
    expect(viewer.parent).toBeNull();
    // The readiness marker can precede attach; exercise closure only after output is visible.
    await vi.waitFor(async () => expect(await hcCall('read', opened.viewer, () => f.h.hc.read(opened.viewer, { lines: 100 }))).toContain('started'), { timeout: 10000 });
    let removedByActor: Promise<void> | undefined;
    if (forcedOrder === 'actor-removes') {
      removalStream = f.h.hc.events();
      await removalStream.ready;
      removedByActor = new Promise(resolve => {
        removalStream!.subscribe(event => { if (event.type === 'removed' && event.terminal === opened.viewer) resolve(); });
      });
    }
    await kill(opened.viewer);
    if (removedByActor) await removedByActor;
    if (forcedOrder === 'viewer-get') await ifPresent(() => remove(opened.viewer));
    await vi.waitFor(async () => {
      const current = await ifPresent(() => get(opened.viewer));
      if (current) expect(current.state).toBe('finished');
    }, { timeout: 5000 });
    if (forcedOrder === 'viewer-rm') await ifPresent(() => remove(opened.viewer));
    if (forcedOrder === 'viewer-error') {
      const realRemove = f.h.hc.rm.bind(f.h.hc);
      const spy = vi.spyOn(f.h.hc, 'rm').mockImplementation(address => address === opened.viewer ? Promise.reject(new HerdrError('fixture-error', 'Injected viewer error')) : realRemove(address));
      restoreFault = () => spy.mockRestore();
    }
    await ifPresent(() => remove(opened.viewer));
    if (forcedOrder === 'payload-get') {
      await kill(original.address);
      await remove(original.address);
    }
    expect((await get(target!.address)).state).toBe('live');
    expect((await get(original.address)).state).toBe('live');
    expect((await f.calls()).filter(c => c.argv[0] === 'kill' && c.argv[1] === original.address)).toEqual([]);
    await writeFile(gate, 'finish');
    expect(await executing).toMatchObject({ outcome: 'exited', exitCode: 23, stdout: 'started\ncompleted\n' });
  } catch (error) {
    // Cancellation needs the job monitor and cores to stay up until execution settles.
    abort.abort();
    await executing.catch(() => {});
    restoreFault?.();
    try { await removalStream?.dispose(); } catch { /* Preserve the first scenario error. */ }
    await f.close().catch(() => {}); // Preserve the first scenario error.
    throw error;
  }
  restoreFault?.();
  await removalStream?.dispose();
  await f.close();
  expect(await f.h.remainingOwnedResources()).toEqual([]);
  expect(f.h.cleanupProof).toMatchObject({ remaining: [], defaultCoreUnchanged: true });
}
