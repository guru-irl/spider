// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { parseHerdrConfig } from '../config.js';
import type { CoreId, SessionId, TerminalAddress } from '../contracts.js';
import { atomicWrite, readJournal, saveJournal } from '../setup/backup.js';
import { createSessionLeases } from '../sessions/lease.js';
import { createProcessPresence } from '../sessions/presence.js';
import { writePrivateJson } from '../sessions/registry.js';
import { readCutoverRecovery } from '../spaces/setup.js';
import { assertNoRetiredTerminalReuse, setupHerdr, type SetupParts, type SetupPreflight, type SetupRequest } from '../setup/installer.js';

const terminal = 't1' as TerminalAddress;
const retiredSession = 'retired1-full' as SessionId;
const otherSession = 'other123-full' as SessionId;
const retired = [{ terminal, sessionId: retiredSession }];
const placed = (sessionId: SessionId) => ({ terminals: [terminal], identities: { [sessionId]: 'process-start' }, placements: [{ terminal, sessionId }] });
const unexpected = async (): Promise<never> => { throw new Error('Unexpected external call in setup fixture'); };

async function fixture(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const root = mkdtempSync(join(tmpdir(), 'retired-'));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const app = join(root, 'app'), globalRoot = join(root, 'global');
  const request: SetupRequest = { config: parseHerdrConfig({ app: { binary: '/usr/bin/false', home: app }, core: { binary: '/usr/bin/false', config: join(root, 'core.toml') },
    agentDirectory: join(root, 'agent'), globalRoot, shellRc: join(root, 'shellrc'), spaces: [], machines: [] }),
  configPath: join(globalRoot, 'herdr/config.json'), packageRoot: root, journalRoot: join(globalRoot, 'herdr/setup') };
  await mkdir(globalRoot);
  await writeFile(request.config.core.config, 'notes = true\n');
  const preflight: SetupPreflight = { fingerprint: 'assets', coreIdentity: { coreId: 'core' as CoreId, socket: join(root, 'core.sock'), sessionNamespace: 'fixture' },
    mods: [], targets: [], retiredTerminals: retired, layoutExport: true };
  const stageEmpty = async () => [];
  const parts: SetupParts = {
    preflight: async () => preflight,
    stageLook: stageEmpty, installFiles: stageEmpty, generateTemplates: stageEmpty, installResume: stageEmpty,
    probeMachineNode: unexpected, verifyRuntimeLocation: async () => {}, ensureRuntime: stageEmpty, bootstrapRuntime: unexpected,
    hc: { fileRead: unexpected, fileWrite: unexpected }, cutover: unexpected,
    verify: async () => ({ failures: [], warnings: [], probes: [] }), rollback: unexpected, warn: () => {},
  };
  return { request, preflight, parts };
}

async function interrupted(f: Awaited<ReturnType<typeof fixture>>) {
  f.parts.cutover = async () => { throw new Error('interrupted cutover'); };
  await expect(setupHerdr(f.request, f.parts)).rejects.toThrow('interrupted cutover');
  // The retry must use the frozen journal, not a new retirement list.
  f.preflight.retiredTerminals = [];
}

function adopt(f: Awaited<ReturnType<typeof fixture>>, sessionId: SessionId) {
  const cutover = placed(sessionId);
  // Preflight saw no placements; the session appeared before reconciliation.
  f.preflight.recoveredCutover = { terminals: [], identities: {} };
  f.parts.cutover = async (_request, context) => {
    await context.recordCutover(cutover);
    return cutover;
  };
}

const refused = { code: 'retired-terminal-reused' };

async function expectRefusal(pending: Promise<unknown>, message: string) {
  const error = await pending.then(() => null, (error: unknown) => error);
  expect(error).toMatchObject(refused);
  const lines = error instanceof Error ? error.message.split('\n').filter(line => !line.startsWith('Rollback: ')) : [];
  expect(lines).toEqual([message]);
}

test('setup completes when a pending retry adopts the retired owner at its own terminal', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  await interrupted(f);
  adopt(f, retiredSession);
  await setupHerdr(f.request, f.parts);
  expect(await readJournal(f.request.journalRoot)).toMatchObject({ verified: true, cutoverPending: false,
    cutover: { placements: [{ terminal, sessionId: retiredSession }] } });
});

test('setup refuses a fresh launch for a different session at a retired terminal', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  f.parts.cutover = async () => placed(otherSession);
  await expectRefusal(setupHerdr(f.request, f.parts),
    'Setup refused terminal t1: it was retired from session retired1 and now holds session other123. Quit that session, resume it in a new terminal, then run setup again.');
});

test('setup refuses a pending retry that adopts a different session at a retired terminal', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  await interrupted(f);
  adopt(f, otherSession);
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject(refused);
  await expectUnpublished(f, otherSession);
});

async function expectUnpublished(f: Awaited<ReturnType<typeof fixture>>, sessionId: SessionId) {
  const journal = await readJournal(f.request.journalRoot);
  expect(journal).toMatchObject({ cutoverPending: true, verified: false });
  expect(journal.cutover).not.toEqual(placed(sessionId));
}

for (const sessionId of [retiredSession, otherSession]) {
  test(`a legacy retirement refuses placement of ${sessionId}`, async ({ onTestFinished }) => {
    const f = await fixture(onTestFinished);
    const journal = await readJournal(f.request.journalRoot);
    await writePrivateJson(join(f.request.journalRoot, 'journal.json'), { ...journal, retiredTerminals: [terminal], cutoverPending: true });
    f.preflight.retiredTerminals = (await readJournal(f.request.journalRoot)).retiredTerminals;
    adopt(f, sessionId);
    await expectRefusal(setupHerdr(f.request, f.parts),
      `Setup refused terminal t1: setup retired it without recording its session, and it now holds session ${sessionId.slice(0, 8)}. Quit that session, resume it in a new terminal, then run setup again.`);
    await expectUnpublished(f, sessionId);
  });
}

test('a placed terminal without session evidence is refused even when the retired owner is known', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  f.parts.cutover = async () => ({ terminals: [terminal], identities: {} });
  await expectRefusal(setupHerdr(f.request, f.parts),
    "Setup refused terminal t1: setup can't prove which session holds it now. Close that terminal, or quit the session in it and resume it in a new terminal, then run setup again.");
});

test('setup names a proved stopped session without allowing it through the guard', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  f.parts.cutover = async () => ({ terminals: [terminal], identities: {}, stopped: retired });
  await expectRefusal(setupHerdr(f.request, f.parts),
    'Session retired1 stopped in retired terminal t1. Close that terminal, or resume the session in a new one, then run setup again.');
});

test('a pending setup completes after the retired pane closes and its terminal finishes', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  const { config } = f.request;
  const journalRoot = join(config.globalRoot, 'herdr/spaces');
  const file = join(config.globalRoot, 'session.jsonl');
  await writePrivateJson(file, { type: 'session', id: retiredSession, cwd: config.globalRoot });
  config.spaces = [{ name: 'Group', sessions: [{ file }] }];
  await interrupted(f);
  expect(await readJournal(f.request.journalRoot)).toMatchObject({ cutoverPending: true, verified: false, retiredTerminals: retired });

  const target = { file, sessionId: retiredSession, cwd: config.globalRoot, name: 'Session', spaceName: 'Group', spaceOrder: 0, sessionOrder: 0, extensionArguments: [] };
  await writePrivateJson(join(journalRoot, 'spaces.json'), {
    version: 1, focused: true, spaces: [{ name: 'Group', id: 'group', adopted: false }],
    tabs: [{ target, placement: { space: 'group', tab: 'tab', terminal }, tabName: 'Session', failure: null,
      result: { pid: 101, startIdentity: 'stopped-owner', sessionId: retiredSession, sessionFile: file, cwd: target.cwd } }],
  });
  f.parts.preflight = async () => {
    const recovery = await readCutoverRecovery(journalRoot, { spaces: [] }, config, {
      terminalState: async tab => tab.terminal === terminal ? 'finished' : 'absent',
      processInventory: { presence: createProcessPresence(journalRoot), leases: createSessionLeases(journalRoot),
        processes: async () => [], probe: async () => ({ kind: 'absent' }) },
    });
    return { ...f.preflight, recoveredCutover: {
      terminals: recovery.createdTabs.map(tab => tab.terminal),
      identities: Object.fromEntries(recovery.recoveredCutover?.launched.map(owner => [owner.sessionId, owner.startIdentity]) ?? []),
      placements: recovery.recoveredCutover?.placements ?? [], stopped: recovery.recoveredCutover?.stopped,
    } };
  };
  f.parts.cutover = async (_request, context) => {
    if (!context.priorCutover) throw new Error('Pending retry did not recover its cutover');
    return context.priorCutover;
  };

  expect((await setupHerdr(f.request, f.parts)).cutover?.terminals).toEqual([]);
  expect(await readJournal(f.request.journalRoot)).toMatchObject({ verified: true, cutoverPending: false,
    retiredTerminals: retired, cutover: { terminals: [] } });
});

test('setup saves retirement addresses separately from proved owners', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  await interrupted(f);
  const raw = JSON.parse(await readFile(join(f.request.journalRoot, 'journal.json'), 'utf8'));
  expect(raw.retiredTerminals).toEqual([terminal]);
  expect(raw.retiredOwners).toEqual({ [terminal]: retiredSession });
});

test('setup refuses a same-session retry after an older writer drops the owner map', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  await interrupted(f);
  const path = join(f.request.journalRoot, 'journal.json');
  const raw = JSON.parse(await readFile(path, 'utf8'));
  delete raw.retiredOwners;
  await writePrivateJson(path, raw);
  adopt(f, retiredSession);
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject(refused);
  await expectUnpublished(f, retiredSession);
});

test.each([[null], [[]], [{ t1: '' }], [{ t1: 42 }]] as const)('readJournal rejects malformed retiredOwners: %j', async (retiredOwners) => {
  const f = await fixture(onTestFinished);
  const journal = await readJournal(f.request.journalRoot);
  await writePrivateJson(join(f.request.journalRoot, 'journal.json'), { ...journal, retiredTerminals: [terminal], retiredOwners });
  await expect(readJournal(f.request.journalRoot)).rejects.toMatchObject({ code: 'setup-journal-invalid', message: expect.stringContaining('retiredOwners') });
});

test.each([
  ['two retired owners', [{ terminal, sessionId: otherSession }, ...retired], retired],
  ['a legacy retirement and a known owner', [{ terminal }, ...retired], retired],
  ['two placed owners', retired, [{ terminal, sessionId: otherSession }, ...retired]],
] as const)('the guard refuses conflicting evidence: %s', (_description, retiredTerminals, placements) => {
  expect(() => assertNoRetiredTerminalReuse(retiredTerminals, { ...placed(retiredSession), placements })).toThrow(expect.objectContaining(refused));
});

test('saving a legacy retirement leaves the journal bytes unchanged', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  const path = join(f.request.journalRoot, 'journal.json');
  await saveJournal(f.request.journalRoot, await readJournal(f.request.journalRoot));
  const legacy = { ...await readJournal(f.request.journalRoot), retiredTerminals: [terminal] };
  await atomicWrite(path, Buffer.from(JSON.stringify(legacy, null, 2) + '\n'));
  const before = await readFile(path, 'utf8');
  await saveJournal(f.request.journalRoot, await readJournal(f.request.journalRoot));
  expect(await readFile(path, 'utf8')).toBe(before);
});

test('saving conflicting retirement evidence cannot turn it into a known owner', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  await saveJournal(f.request.journalRoot, { ...await readJournal(f.request.journalRoot),
    retiredTerminals: [{ terminal, sessionId: otherSession }, ...retired] });
  const journal = await readJournal(f.request.journalRoot);
  expect(() => assertNoRetiredTerminalReuse(journal.retiredTerminals, placed(retiredSession))).toThrow(expect.objectContaining(refused));
});

test('readJournal ignores an owner for an address that was not retired', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  const journal = await readJournal(f.request.journalRoot);
  await writePrivateJson(join(f.request.journalRoot, 'journal.json'), { ...journal, retiredTerminals: [terminal], retiredOwners: { t2: otherSession } });
  expect((await readJournal(f.request.journalRoot)).retiredTerminals).toEqual([{ terminal }]);
});

test('saving a cutover does not write stopped-session evidence', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  const cutover = { terminals: [terminal], identities: {}, stopped: retired };
  await saveJournal(f.request.journalRoot, { ...await readJournal(f.request.journalRoot), cutover });
  const raw = JSON.parse(await readFile(join(f.request.journalRoot, 'journal.json'), 'utf8'));
  expect(raw.cutover).not.toHaveProperty('stopped');
});

test('a cutover saved without placement pairs still parses', async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  const journal = await readJournal(f.request.journalRoot);
  const cutover = { terminals: [terminal], identities: { [retiredSession]: 'process-start' } };
  await saveJournal(f.request.journalRoot, { ...journal, cutover });
  expect((await readJournal(f.request.journalRoot)).cutover).toEqual(cutover);
});
