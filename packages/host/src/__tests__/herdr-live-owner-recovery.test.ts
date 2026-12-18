// SPDX-License-Identifier: MIT
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createTerminalRegistry, writePrivateJson } from '../../../herdr/src/sessions/registry.js';
import { createProcessPresence } from '../../../herdr/src/sessions/presence.js';
import { startSessionEndpoint } from '../../../herdr/src/feed/ipc-server.js';
import { setupSpaces, readCutoverRecovery, recordSessionMove } from '../../../herdr/src/spaces/setup.js';
import { atomicWrite, readJournal, saveJournal } from '../../../herdr/src/setup/backup.js';
import { setupHerdr, rollbackHerdr } from '../../../herdr/src/setup/installer.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';

const appLayouts = new Map<string, { spaces: unknown[] }>();
vi.mock('@spider/herdr/client/cli-transport', async importOriginal => {
  const actual = await importOriginal<typeof import('@spider/herdr/client/cli-transport')>();
  const invokeCli: typeof actual.invokeCli = (...args) => {
    const layout = appLayouts.get(args[0]);
    return layout && args[1][0] === 'ls' ? Promise.resolve(layout) : actual.invokeCli(...args);
  };
  return { ...actual, invokeCli };
});
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
    if (args[0] === 'ps' && args[1]?.[0] === '-U') return '';
    if (appLayouts.has(args[0]) && args[1]?.[0] === '--version') return 'herdr-app 0.1.12';
    return actual.execFileSync(...args);
  } };
});
afterEach(async () => { appLayouts.clear(); for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

test('a reconciled setup does not repeat the initial app selection', async () => {
  const f = await focusedSetupFixture(), script = join(f.h.root, 'app-selection.mjs'), log = join(f.h.root, 'app-selection-log');
  const source = await readFile(script, 'utf8');
  const selectionBranch = "else if (a[0] === 'do' && ['layout.switch', 'app.theme'].includes(a[1])) {";
  expect(source).toContain(selectionBranch);
  await writeFile(script, `import { appendFileSync } from 'node:fs';\n` + source.replace(selectionBranch, `${selectionBranch} appendFileSync(${JSON.stringify(log)}, a[1] + '\\n');`));
  await setupHerdr(f.request, f.parts);
  expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['layout.switch', 'app.theme']);
  const preflight = f.parts.preflight;
  f.parts.preflight = async request => ({ ...await preflight(request), cutoverNeedsRecheck: true });
  await setupHerdr(f.request, f.parts);
  expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['layout.switch', 'app.theme']);
}, 60000);

test('setup preflight adopts a live replacement terminal without retiring or relaunching it', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts);
  const root = join(f.request.config.globalRoot, 'herdr'), file = join(f.h.directories.agent, 'sessions/session-one.jsonl'), id = 'session-one', address = f.h.owner!.terminal.address;
  await writeFile(file, JSON.stringify({ type: 'session', id, cwd: f.h.root }) + '\n');
  f.request.config.spaces = [{ name: 'Group', sessions: [{ file }] }]; f.request.config.layout = 'panes';
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  await once(child, 'spawn'); cleanup.push(async () => { child.kill(); });
  const identity = { pid: child.pid!, startIdentity: processStartTime(child.pid!)! };
  const owner = { ...f.h.owner!, sessionId: id as never, generation: 'current-generation' as never, sessionFile: file, cwd: f.h.root };
  await createTerminalRegistry(root).record({ owner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: f.h.directories.agent, extensionArguments: [] } });
  await createProcessPresence(root).record({ ...identity, sessionId: id as never, sessionFile: file, sessionName: 'Session', kind: 'top-level', hcAddress: address });
  const endpoint = await startSessionEndpoint(owner, { currentOwner: () => owner, liveCapabilities: () => ({ native: 'idle', effective: 'idle' }), ownsRun: () => false, subscribeRun: () => ({ dispose() {} }), steerRun: () => { throw new Error('No runs'); }, openView() {}, openRun: () => null, ownsJob: () => false, openJob: () => null }, root);
  cleanup.push(async () => { await endpoint.dispose(); });
  const feed = { version: 2, sessionId: id, generation: owner.generation, revision: 1, updatedAt: Date.now(), owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [], notifications: [], ipc: { address: endpoint.descriptor.address, capabilityFile: endpoint.descriptor.capabilityFile }, errors: [] };
  await writePrivateJson(join(root, 'sessions', id, 'session.json'), feed);
  const target = { file, sessionId: id, cwd: f.h.root, name: 'Session', spaceName: 'Group', spaceOrder: 0, sessionOrder: 0, extensionArguments: [] };
  await writePrivateJson(join(root, 'spaces/spaces.json'), { version: 1, spaces: [{ name: 'Group', id: 'group', adopted: false }], tabs: [{ target, placement: { space: 'group', tab: 'old-tab', terminal: 'old-terminal' }, result: { pid: 999999, startIdentity: 'old', sessionId: id, sessionFile: file, cwd: f.h.root }, failure: null }], intents: [], retired: [], focused: true });
  const script = join(f.h.root, 'reconcile-app.mjs'), binary = join(f.h.root, 'reconcile-app'), commands = join(f.h.root, 'reconcile-commands');
  await writeFile(script, `import { appendFileSync } from 'node:fs';\nconst a=process.argv.slice(2);\nif(a[0]==='--version') console.log('herdr-app 0.1.12');\nelse if(a[0]==='ls') console.log(JSON.stringify({spaces:[{id:'group',name:'Group',tabs:[{id:'tab',name:'Group',terminals:[{terminal:${JSON.stringify(address)}}]}]}]}));\nelse { appendFileSync(${JSON.stringify(commands)},a.join(' ')+'\\n'); console.log('{}'); }\n`);
  await writeFile(binary, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o700 });
  f.request.config.app.binary = binary;
  const parts = await f.ports.setupParts(f.request), before = await f.h.calls();
  const result = await setupHerdr(f.request, parts);
  expect(result.cutover?.terminals).toEqual([address]);
  expect(result.cutover?.identities[id]).toBe(identity.startIdentity);
  expect((await readCutoverRecovery(join(root, 'spaces'))).entries[0].placement.terminal).toBe(address);
  // Doctor inspects native key commands and pane capabilities separately; neither mutates the app.
  expect(await readFile(commands, 'utf8')).toBe('commands\ncommands\n');
  const launches = (await f.h.calls()).slice(before.length).filter(call => call.argv[0] === 'run' && !call.argv.includes('--probe'));
  expect(launches).toEqual([]);
  const observed = await f.ports.spacePorts(f.request).layoutSnapshot();
  expect(await recordSessionMove(join(root, 'spaces'), { sessionId: id, terminal: address }, observed)).toBe(true);
  const exited = once(child, 'exit'); child.kill(); await exited;
  await createProcessPresence(root).remove(identity);
  await writeFile(script, `console.log(JSON.stringify({spaces:[{id:'group',name:'Group',tabs:[]}]}));\n`);
  await rollbackHerdr(f.request, parts);
  expect((await readCutoverRecovery(join(root, 'spaces'))).entries).toEqual([]);

}, 60000);

test('non-pending preflight freezes the owner of a terminal outside the spaces journal', async () => {
  const f = await focusedSetupFixture();
  const owner = f.h.owner!;
  const { terminal, sessionId } = owner;
  appLayouts.set(f.request.config.app.binary, { spaces: [] });
  await createTerminalRegistry(join(f.request.config.globalRoot, 'herdr')).record({ owner, recordedAt: 1, coreStartedAt: 1,
    environment: { agentDirectory: f.h.directories.agent, extensionArguments: [] } });
  const preflight = await f.parts.preflight(f.request);
  expect(preflight.retiredTerminals).toEqual([{ terminal: terminal.address, sessionId }]);
});

async function recordedSetupOwner(state: 'adopted' | 'stopped' | 'invalid-feed' | 'different-file') {
  const f = await focusedSetupFixture();
  const root = join(f.request.config.globalRoot, 'herdr');
  const file = join(f.h.directories.agent, 'sessions/session-one.jsonl');
  const ownerFile = state === 'different-file' ? join(f.h.directories.agent, 'sessions/other.jsonl') : file;
  const sessionId = 'session-one' as NonNullable<typeof f.h.owner>['sessionId'];
  const owner = { ...f.h.owner!, sessionId, sessionFile: ownerFile, cwd: f.h.root };
  const terminal = owner.terminal.address;
  const placement = { space: 'group', tab: 'tab', terminal: state === 'adopted' ? 'old-terminal' : terminal };
  const target = { file, sessionId, cwd: f.h.root, name: 'Session', spaceName: 'Group', spaceOrder: 0, sessionOrder: 0, extensionArguments: [] };
  await atomicWrite(file, Buffer.from(JSON.stringify({ type: 'session', id: sessionId, cwd: f.h.root }) + '\n'));
  f.request.config.spaces = [{ name: 'Group', sessions: [{ file }] }];
  const identity = state === 'stopped' ? { pid: 2147483647, startIdentity: 'stopped-owner' }
    : { pid: process.pid, startIdentity: processStartTime(process.pid)! };
  const result = { ...identity, sessionId, sessionFile: ownerFile, cwd: f.h.root };
  await createTerminalRegistry(root).record({ owner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: f.h.directories.agent, extensionArguments: [] } });
  if (state !== 'stopped') {
    await createProcessPresence(root).record({ ...identity, sessionId, sessionFile: ownerFile, sessionName: 'Session', kind: 'top-level', hcAddress: terminal });
    const feed = state === 'invalid-feed' ? {} : { version: 2, sessionId, generation: owner.generation, revision: 1, updatedAt: Date.now(), owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [], notifications: [], ipc: null, errors: [] };
    await writePrivateJson(join(root, 'sessions', sessionId, 'session.json'), feed);
  }
  await writePrivateJson(join(root, 'spaces/spaces.json'), { version: 1, spaces: [{ name: 'Group', id: 'group', adopted: false }], tabs: [{ target, placement, result, failure: null, tabName: 'Group' }], focused: true });
  appLayouts.set(f.request.config.app.binary, { spaces: [{ id: 'group', name: 'Group', tabs: [{ id: 'tab', name: 'Group', terminals: [{ terminal }] }] }] });
  return { ...f, terminal, sessionId };
}

test('setup records the adopted live placement in the verified cutover', async () => {
  const f = await recordedSetupOwner('adopted');
  const before = (await f.h.calls()).length;
  await setupHerdr(f.request, f.parts);
  expect(await readJournal(f.request.journalRoot)).toMatchObject({ verified: true, cutoverPending: false,
    cutover: { placements: [{ terminal: f.terminal, sessionId: f.sessionId }] } });
  expect((await f.h.calls()).slice(before).filter(call => call.argv[0] === 'run' && !call.argv.includes('--probe'))).toEqual([]);
});

test('setup refuses a recorded stopped session in a retired terminal without relaunching it', async () => {
  const f = await recordedSetupOwner('stopped');
  const stopped = [{ terminal: f.terminal, sessionId: f.sessionId }];
  expect((await f.parts.preflight(f.request)).recoveredCutover?.stopped).toEqual(stopped);
  expect((await f.parts.persistCutover!(f.request)).stopped).toEqual(stopped);
  const saved = await readJournal(f.request.journalRoot);
  await saveJournal(f.request.journalRoot, { ...saved, cutoverPending: true, retiredTerminals: stopped });
  const preflight = await f.parts.preflight(f.request);
  expect(preflight.recoveredCutover).toMatchObject({ stopped, placements: [] });
  const before = (await f.h.calls()).length;
  const error = await setupHerdr(f.request, f.parts).then(() => null, (error: unknown) => error);
  expect(error).toMatchObject({ code: 'retired-terminal-reused' });
  expect(error instanceof Error && error.message.split('\n')[0]).toBe(
    `Session session- stopped in retired terminal ${f.terminal}. Close that terminal, or resume the session in a new one, then run setup again.`);
  expect((await f.h.calls()).slice(before).filter(call => call.argv[0] === 'run' && !call.argv.includes('--probe'))).toEqual([]);
});

test('an invalid feed cannot prove a pending owner absent or allow rollback to close it', async () => {
  const f = await recordedSetupOwner('invalid-feed');
  const saved = await readJournal(f.request.journalRoot);
  await saveJournal(f.request.journalRoot, { ...saved, cutoverPending: true });
  const before = (await f.h.calls()).length;
  const preflight = await f.parts.preflight(f.request);
  expect(preflight.cutoverProvedAbsent).toBe(false);
  expect(preflight.recoveredCutover).toMatchObject({ terminals: [f.terminal], placements: [] });
  await expect(f.parts.rollback(preflight.recoveredCutover!)).rejects.toMatchObject({ code: 'cutover-owner-live' });
  expect((await f.h.calls()).slice(before).filter(call => call.argv[0] === 'run')).toEqual([]);
});

test('reconcile does not pair a live proof with a different selected session file', async () => {
  const f = await recordedSetupOwner('different-file');
  const cutover = await f.parts.reconcileCutover!(f.request, f.context);
  expect(cutover.terminals).toEqual([f.terminal]);
  expect(cutover.placements).toEqual([]);
});

test('setup accepts a fresh new feed generation for the same live terminal and process', async () => {
  const f = await focusedSetupFixture(), root = join(f.request.config.globalRoot, 'herdr');
  const file = join(f.h.directories.agent, 'sessions/session-one.jsonl'), id = 'session-one', address = f.h.owner!.terminal.address;
  await writeFile(file, JSON.stringify({ type: 'session', id, cwd: f.h.root }) + '\n');
  f.request.config.spaces = [{ name: 'Group', sessions: [{ file }] }]; f.request.config.layout = 'panes';
  const target = { file, sessionId: id, cwd: f.h.root, name: 'Session', spaceName: 'Group', spaceOrder: 0, sessionOrder: 0, extensionArguments: [] };
  const identity = { pid: process.pid, startIdentity: processStartTime(process.pid)! };
  const owner = { ...f.h.owner!, sessionId: id as never, generation: 'old-generation' as never, sessionFile: file, cwd: f.h.root };
  await createTerminalRegistry(root).record({ owner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: f.h.directories.agent, extensionArguments: [] } });
  await createProcessPresence(root).record({ ...identity, sessionId: id as never, sessionFile: file, sessionName: 'Session', kind: 'top-level', hcAddress: address });
  const now = Date.now(), generation = 'new-generation';
  const feed = { version: 2, sessionId: id, generation, revision: 1, updatedAt: now - 60_000, owner: { ...owner, generation }, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [], notifications: [], ipc: null, errors: [] };
  await writePrivateJson(join(root, 'sessions', id, 'session.json'), feed);
  await writePrivateJson(join(root, 'sessions', id, 'heartbeat.json'), { version: 1, sessionId: id, generation, updatedAt: now });
  const spaceRoot = join(root, 'spaces');
  await writePrivateJson(join(spaceRoot, 'spaces.json'), { version: 1, spaces: [{ name: 'Group', id: 'group', adopted: false }], tabs: [{ target, placement: { space: 'group', tab: 'tab', terminal: address }, result: { ...identity, sessionId: id, sessionFile: file, cwd: f.h.root }, failure: null, tabName: 'Group' }], intents: [], retired: [], focused: true });
  const script = join(f.h.root, 'read-layout.mjs'), binary = join(f.h.root, 'read-layout');
  await writeFile(script, `if (process.argv[2] === '--version') console.log('herdr-app 0.1.12');\nelse console.log(JSON.stringify({spaces:[{id:'group',name:'Group',tabs:[{id:'tab',name:'Group',terminals:[{terminal:${JSON.stringify(address)}}]}]}]}));\n`);
  await writeFile(binary, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o700 });
  f.request.config.app.binary = binary;
  const spaces = f.ports.spacePorts(f.request), reports: string[] = [];
  spaces.reportLive = records => { for (const record of records) reports.push(String(record.pid)); };
  spaces.verifyOwner = async () => { throw new Error('The saved generation is older'); };
  spaces.app.command = async command => { throw new Error(`Unexpected command ${command}`); };
  await writePrivateJson(join(root, 'sessions', id, 'heartbeat.json'), { version: 1, sessionId: id, generation: 'other-generation', updatedAt: now });
  expect(await spaces.liveSessionFeed?.(target as never)).toBeNull();
  await writePrivateJson(join(root, 'sessions', id, 'heartbeat.json'), { version: 1, sessionId: id, generation, updatedAt: now });
  await writePrivateJson(join(root, 'sessions', id, 'session.json'), { ...feed, owner: { ...feed.owner, terminal: { ...feed.owner.terminal, coreId: 'stale-core' } } });
  expect(await spaces.liveSessionFeed?.(target as never)).toBeNull();
  await writePrivateJson(join(root, 'sessions', id, 'session.json'), feed);
  expect(await spaces.liveSessionFeed?.(target as never)).toMatchObject({ generation });
  const result = await setupSpaces(f.request.config, spaces);
  expect(result.launched).toMatchObject([{ ...identity, sessionId: id, sessionFile: file }]);
  expect(result.tabs).toMatchObject([{ terminal: address, tab: 'tab' }]);
  expect(reports).toEqual([]);
  expect((await readCutoverRecovery(spaceRoot)).entries).toHaveLength(1);
  const bytes = await readFile(join(root, 'sessions', id, 'session.json'));
  expect(JSON.parse(bytes.toString()).generation).toBe(generation);
  const saved = await readJournal(f.request.journalRoot); saved.cutoverPending = true;
  await saveJournal(f.request.journalRoot, saved);
  await writePrivateJson(join(root, 'sessions', id, 'session.json'), { ...feed, owner: { ...feed.owner, terminal: { ...feed.owner.terminal, address: 'another-pane' } } });
  const before = await f.h.calls(), parts = await f.ports.setupParts(f.request);
  const pending = await parts.preflight(f.request);
  expect(pending.cutoverActions?.join('\n')).toContain('Setup left "Session" running');
  expect(pending.cutoverProvedAbsent).toBe(false);
  expect((await f.h.calls()).slice(before.length).filter(call => call.argv[0] === 'run')).toEqual([]);

}, 60000);
