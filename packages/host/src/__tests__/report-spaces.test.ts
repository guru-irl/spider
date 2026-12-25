// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { paths } from '@spider/db-core';
import type { CoreId } from '@spider/herdr';
import { invokeCli, observeCoreIdentity } from '@spider/herdr/client/hc';
import { parsePanePresentation } from '@spider/herdr/panes/codec';
import { parseTerminal } from '@spider/herdr/client/parse';
import type { LayoutSnapshot } from '@spider/herdr/spaces/setup';
import { reportCatalog, type RemoteReport } from '../reports.js';
import { observeReportSpaces, resolveReportSpaces } from '../herdr/report-spaces.js';

vi.mock('@spider/herdr/client/hc', async importOriginal => ({
  ...await importOriginal<typeof import('@spider/herdr/client/hc')>(),
  invokeCli: vi.fn(), observeCoreIdentity: vi.fn(),
}));

const coreId = 'a'.repeat(32), localCore = 'b'.repeat(32), generation = 'c'.repeat(32);
const sessionId = 'agent:one', sha256 = 'd'.repeat(64);
function evidence() {
  const presentation = parsePanePresentation({ id: 'presentation', revision: 1, mode: 'proxy', role: 'agent',
    target: { coreId, terminalId: 'remote', address: `${coreId}/remote`, createdMs: 1, identityLabels: { 'spider.session': sessionId },
      alias: 'box', machineId: null, kind: 'session', sessionId, generation, homeEpoch: 1, runId: null, consoleId: null, name: null, cwd: null },
    proxy: `${localCore}/proxy`, slot: { space: 'here', tab: 'tab', pane: null }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null });
  const terminal = parseTerminal({ address: 'proxy', state: 'live', parent: null, status: null, exit_code: null, reason: null, signal: null, finished_ms: null,
    labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': presentation.id, 'spider.target-core': coreId,
      'spider.target-terminal': 'remote', 'spider.owner-generation': generation } });
  const layout = { spaces: [{ id: 'here', name: 'Private', tabs: [{ id: 'tab', name: 'Private', ownerSessionId: null, terminal: 'proxy' }] }] } as LayoutSnapshot;
  return { localCore, presentations: [presentation], terminals: [terminal], layout };
}

function fixture() {
  const root = mkdtempSync(join(paths.globalRoot, 'report-space-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const state = evidence();
  const resolveSpaces = vi.fn(async (reports: readonly RemoteReport[]) => resolveReportSpaces(reports, state));
  const catalog = reportCatalog(root, async () => {}, { resolveSpaces });
  let seq = 0;
  function add(fields: Record<string, unknown>, origin?: Record<string, unknown>) {
    const id = (++seq).toString(16).padStart(64, '0'), dir = join(root, 'reports', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const metadata = JSON.stringify({ id, sha256, title: 'Title', agent: 'Same name', spaceId: null, createdAt: 1, extension: '.md', ...fields });
    writeFileSync(join(dir, 'metadata.json'), metadata, { flag: 'wx', mode: 0o600 });
    const file = join(dir, 'origin.json');
    if (origin) writeFileSync(file, JSON.stringify({ id, sha256, coreId, ...origin }), { flag: 'wx', mode: 0o600 });
    return { id, dir, metadata, file };
  }
  return { root, state, catalog, resolveSpaces, add };
}

it('reads placement without repair and requests only one local inventory and layout per list', async () => {
  const { root, add, state } = fixture();
  const dir = join(root, 'roam', 'placement');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const placement = JSON.stringify({ version: 2, revision: 1, slots: [], attempts: [], choices: [], launches: [], presentations: state.presentations });
  writeFileSync(join(dir, 'roam-placement.json'), placement, { flag: 'wx', mode: 0o600 });
  add({ sessionId, generation }, {}); add({ sessionId, generation }, {});
  onTestFinished(() => { vi.mocked(observeCoreIdentity).mockReset(); vi.mocked(invokeCli).mockReset(); });
  vi.mocked(observeCoreIdentity).mockResolvedValue({ coreId: localCore as CoreId, socket: root, sessionNamespace: 'fixture' });
  vi.mocked(invokeCli).mockResolvedValue({ terminals: state.terminals.map(t => ({ ...t, exit_code: null, finished_ms: null })) });
  const layout = vi.fn(async () => state.layout);
  const catalog = reportCatalog(root, async () => {}, {
    resolveSpaces: batch => observeReportSpaces(batch, root, 'fixture-hc', {}, layout),
  });
  expect((await catalog.list()).map(row => row.spaceId)).toEqual(['here', 'here']);
  expect(layout).toHaveBeenCalledTimes(1);
  expect(observeCoreIdentity).toHaveBeenCalledTimes(1);
  expect(vi.mocked(invokeCli).mock.calls.map(call => call[1])).toEqual([['ls', '--json', '--label', 'spider.kind=pane-proxy']]);
  expect(readdirSync(dir)).toEqual(['roam-placement.json']);
  expect(readFileSync(join(dir, 'roam-placement.json'), 'utf8')).toBe(placement);
});

it('groups a batch by current verified space without changing metadata or exposing origin fields', async () => {
  const { add, catalog, resolveSpaces, state } = fixture();
  const first = add({ sessionId, generation }, {}), second = add({ sessionId, generation }, {});
  const rows = await catalog.list();
  expect(resolveSpaces).toHaveBeenCalledTimes(1);
  expect(rows).toEqual([first, second].map(({ id }) => ({ id, title: 'Title', agent: 'Same name', sessionId, spaceId: 'here', createdAt: 1, unread: true, app: 'Zed' })));
  const slot = state.presentations[0].slot!;
  state.layout.spaces[0].id = slot.space = 'moved' as typeof slot.space;
  expect((await catalog.list()).map(row => row.spaceId)).toEqual(['moved', 'moved']);
  expect(readFileSync(join(first.dir, 'metadata.json'), 'utf8')).toBe(first.metadata);
  resolveSpaces.mockRejectedValueOnce(new Error('Missing private host config'));
  expect((await catalog.list()).map(row => row.spaceId)).toEqual([null, null]);
});

it('keeps local placement but never trusts a remote space, partial pair, or invalid origin', async () => {
  const { add, catalog, resolveSpaces } = fixture();
  const pair = { sessionId, generation };
  add({ spaceId: 'local' }); add({ spaceId: 'spoof' }, {}); add({}); add(pair); add({}, {}); add({ sessionId }, {}); add({ generation }, {});
  add({ ...pair, spaceId: 'spoof' }, {}); add({ ...pair, sessionId: 'bad/id' }, {});
  add({ ...pair, generation: generation.toUpperCase() }, {});
  for (const bad of [{ id: '0'.repeat(64) }, { sha256: '0'.repeat(64) }, { coreId: coreId.toUpperCase() }, { extra: true }]) add(pair, bad);
  chmodSync(add(pair, {}).file, 0o644);
  const linked = add(pair, {}).file;
  renameSync(linked, `${linked}.other`); symlinkSync(`${linked}.other`, linked);
  const badAccent = add({ localAuthor: { sessionId, accent: '#8b2020; color:red' } });
  const remoteAuthor = add({ localAuthor: { sessionId, accent: '#8b2020' }, spaceId: 'spoof' }, {});
  const rows = await catalog.list();
  expect(rows).toHaveLength(18);
  expect(rows[0].spaceId).toBe('local');
  expect(rows.slice(1).every(row => row.spaceId === null)).toBe(true);
  expect(rows.slice(0, 16).every(row => row.sessionId === undefined)).toBe(true);
  const badRow = rows.find(row => row.id === badAccent.id)!;
  const remoteRow = rows.find(row => row.id === remoteAuthor.id)!;
  expect(badRow.sessionId).toBe(sessionId);
  expect(badRow.accent).toBeUndefined();
  expect(remoteRow.sessionId).toBeUndefined();
  expect(remoteRow.accent).toBeUndefined();
  expect(resolveSpaces).not.toHaveBeenCalled();
});

it('rejects stale, ambiguous and nonlocal evidence even for identical display names', () => {
  const report = { id: 'e'.repeat(64), sessionId, generation, coreId };
  const state = evidence(), [p] = state.presentations, [t] = state.terminals;
  const spaces = (patch: Partial<typeof state>) => resolveReportSpaces([report], { ...state, ...patch });
  expect(spaces({}).get(report.id)).toBe('here');
  for (const changed of [{ sessionId: 'other' }, { generation: 'f'.repeat(32) }, { coreId: 'f'.repeat(32) }]) {
    expect(resolveReportSpaces([{ ...report, ...changed }], state).size).toBe(0);
  }
  for (const patch of [{ visibility: 'parked' }, { launch: 'claimed' }, { proxy: `${coreId}/proxy` }, { mode: 'native' },
    { role: 'shell' }, { slot: null }, { conversion: { state: 'waiting-readiness', source: { ...p.slot, pane: 'pane' }, sourceFocused: true, destination: null } }]) {
    expect(spaces({ presentations: [parsePanePresentation({ ...p, ...patch })] }).size).toBe(0);
  }
  expect(spaces({ localCore: coreId }).size).toBe(0);
  expect(spaces({ terminals: [] }).size).toBe(0);
  expect(spaces({ presentations: [] }).size).toBe(0);
  expect(spaces({ presentations: [p, { ...p, id: 'second' }] }).size).toBe(0);
  expect(spaces({ terminals: [t, t] }).size).toBe(0);
  const other = parseTerminal({ address: 'other', labels: t.labels, state: 'live', parent: null, status: null, exit_code: null, reason: null, signal: null, finished_ms: null });
  expect(spaces({ terminals: [t, other] }).size).toBe(0);
  const wrongSession = { ...p.target, identityLabels: { 'spider.session': 'other' } };
  expect(spaces({ presentations: [{ ...p, target: wrongSession }] }).size).toBe(0);
  expect(spaces({ terminals: [{ ...t, state: 'finished' }] }).size).toBe(0);
  for (const key of Object.keys(t.labels)) {
    expect(spaces({ terminals: [{ ...t, labels: { ...t.labels, [key]: 'wrong' } }] }).size).toBe(0);
  }
  const [space] = state.layout.spaces;
  expect(spaces({ layout: { spaces: [space, space] } }).size).toBe(0);
  expect(spaces({ layout: { spaces: [] } }).size).toBe(0);
  const tab = space.tabs[0];
  tab.id = 'other' as typeof tab.id;
  expect(spaces({}).size).toBe(0);
});
