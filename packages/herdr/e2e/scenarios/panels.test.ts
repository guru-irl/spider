// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect } from 'vitest';
import { readFile, writeFile, rename, readdir } from 'node:fs/promises';
import { identityAlive } from '../harness/resources.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerScenarios, storyId } from '../harness/scenario.js';
import type { ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';
import { HarnessError } from '../harness/environment.js';
import { waitFor, deadline } from '../harness/wait.js';
import { spawnOwned, jsonLines } from '../harness/processes.js';
import { counterInput, appCalls, installPanelFixture, startPanelParent, mountPanel, tools, readFeed, waitFeed, waitNativeViewerRuns, activateChildAction, holdJob, coreRows } from '../fixtures/panel-inputs.js';
async function disconnectOwnedVia(suite: Suite): Promise<() => Promise<void>> {
    const directory = suite.ledger.read().viaDirectory;
    if (!directory || directory !== join(suite.root, 'via-processes')) throw new HarnessError('missing-prerequisite', 'disconnect requires the registered local destination transport');
    const wrapper = suite.ownPath(join(suite.root, 'bin/via-d')), original = await readFile(wrapper);
    const replacement = suite.ownPath(wrapper + '.disconnected');
    await writeFile(replacement, '#!/bin/sh\nprintf "fixture transport intentionally disconnected\\n" >&2\nexit 94\n', { mode: 0o700 });
    await rename(replacement, wrapper);
    const stopped: unknown[] = [];
    for (const name of await readdir(directory)) {
        if (!/^\d+\.json$/.test(name)) continue;
        const registration = JSON.parse(await readFile(suite.ownPath(join(directory, name)), 'utf8')) as { pid: number; start: string; child?: { pid: number; start: string } };
        for (const identity of [registration.child, registration]) if (identity && identityAlive(identity)) { process.kill(identity.pid, 'SIGTERM'); stopped.push(identity); }
    }
    await suite.evidence('disconnected-owned-via.json', { wrapper, directory, stopped });
    return async () => { await writeFile(replacement, original, { mode: 0o700 }); await rename(replacement, wrapper); };
}
async function nativeGate(suite: Suite): Promise<void> {
    if (suite.options.tier === 'app')
        await (await suite.app()).uiSnapshot();
}
const child = (name: string) => ({ agent: 'worker', name, model: 'e2e-fixture/scripted', thinking: 'off', task: `[[e2e:${name}]] Work inline. Do not start children.` });
// The panel re-reads feed snapshots (`node -e <reader> <feed root>`) whenever a session feed changes, so a click's count leaves those out.
const decision = (title: string) => ({ action: 'ask', op: 'post', title, waiting: false,
    why: 'The fixture needs a decision to check the notification panel.', question: 'Which option should the fixture use?',
    options: [{ label: 'First', effect: 'Use the first option for this fixture.' }, { label: 'Second', effect: 'Use the second option for this fixture.' }] });
const decisionRow = (sessionId: string, id: string | null) => `notification-[${JSON.stringify('decision')},${JSON.stringify(sessionId)},${JSON.stringify(id)}]`;
async function budgetCase(outer: Suite, threshold: '80' | '100'): Promise<void> {
    const { createSuite } = await import('../harness/suite.js');
    const suite = await createSuite({ tier: 'headless', story: storyId(`S41-${threshold}`) });
    try {
        const f = await installPanelFixture(suite), socket = suite.ownPath(join(suite.root, 'q.s')), config = suite.ownPath(join(suite.root, 'counter.json'));
        await writeFile(config, JSON.stringify({ root: suite.root, socket, body: counterInput(threshold), holdFirst: true, logPath: join(suite.root, 'counter-requests.jsonl') }), { mode: 0o600 });
        await writeFile(join(suite.directories.PI_CODING_AGENT_DIR, 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'fixture-only-oauth', access: 'fixture-only-access', expires: 0 } }), { mode: 0o600 });
        const launcher = await readFile(suite.pi.launcher, 'utf8');
        if (launcher.split('\nexec ').length !== 2)
            throw new HarnessError('fixture-launcher-anchor', 'owned launcher needs one exec anchor');
        await writeFile(suite.pi.launcher, launcher.replace('\nexec ', `\nexport SPIDER_HERDR_E2E_COUNTER_SOCKET='${socket}'\nexec `), { mode: 0o700 });
        const server = spawnOwned(suite.ledger, { label: 'fixture-counter', command: process.execPath, args: [fileURLToPath(new URL('../fixtures/counter-server.mjs', import.meta.url)), config], env: { ...suite.env }, cwd: suite.root, stdio: 'pipe' });
        const observed: Record<string, unknown>[] = [];
        server.child.stdout!.on('data', jsonLines(value => observed.push(value as Record<string, unknown>), (_line, error) => { throw error; }));
        await waitFor('private counter socket ready', () => observed, rows => rows.some(r => r.type === 'counter-ready'), deadline(15000));
        const parent = await startPanelParent(f, 'budget-owner');
        await tools(f, parent, `budget-config-${threshold}`, [{ action: 'control', command: 'config', op: 'set', scope: 'global', key: 'usage.monthlyBudget', value: 100 }]);
        const panel = await mountPanel(f, 'spider-panel');
        try {
            await panel.host.waitForUi('Notifications mounted before budget input', ui => ui.nodes.some(n => n.id === 'notifications-list'), 20000);
            expect(panel.posts).toEqual([]);
            const second = await startPanelParent(f, 'budget-second');
            await tools(f, second, `budget-second-config-${threshold}`, [{ action: 'control', command: 'config', op: 'set', scope: 'global', key: 'usage.monthlyBudget', value: 100 }]);
            await tools(f, parent, `budget-poll-${threshold}`, [{ action: 'control', command: 'config', op: 'set', scope: 'global', key: 'usage.counter.poll', value: true }]);
            await waitFor('real usage worker requested first counter', () => observed, rows => rows.some(r => r.type === 'counter-request' && r.seq === 1), deadline(15000));
            server.child.stdin!.write('{"op":"release","seq":1}\n');
            await tools(f, second, `budget-second-poll-${threshold}`, [{ action: 'control', command: 'config', op: 'set', scope: 'global', key: 'usage.counter.poll', value: true }]);
            const secondFeed = await waitFeed(second, 'second real session observes shared account reading', feed => feed.pace.used === Number(threshold), 45000);
            const feed = await waitFeed(parent, 'real host computed budget threshold', feed => feed.pace.used === Number(threshold) && feed.pace.budget === 100, 45000);
            expect(feed.pace.remaining).toBe(100 - Number(threshold));
            const stable = `budget:${feed.pace.periodStart}:${threshold}`;
            expect(feed.notifications.filter(n => n.kind === 'budget')).toEqual([]);
            expect(secondFeed.notifications.filter(n => n.kind === 'budget')).toEqual([]);
            // Budget crossings remain in the feed but do not produce panel notices or toasts.
            await panel.refresh();
            const budgetUi = await panel.host.waitForUi('Notifications remains available after budget input', ui => ui.nodes.some(n => n.id === 'notifications-list'), 15000);
            expect(budgetUi.nodes.some(n => n.id === 'spider-pace')).toBe(false);
            expect(panel.posts.filter(p => p.action?.name?.includes(encodeURIComponent(stable)))).toEqual([]);
            expect(panel.posts).toEqual([]);
            expect(panel.actions.filter(a => a.name === 'pane.focus')).toEqual([]);
            await panel.close();
            const reloaded = await mountPanel(f, 'spider-panel');
            try {
                await reloaded.host.waitForUi('mod reload shows Notifications', ui => ui.nodes.some(n => n.id === 'notifications-list'), 20000);
                expect((await reloaded.host.uiSnapshot()).nodes.some(n => n.id === 'spider-pace')).toBe(false);
                expect(reloaded.posts).toEqual([]);
            }
            finally {
                await reloaded.close();
            }
            const logs = await readFile(join(suite.root, 'counter-requests.jsonl'), 'utf8');
            expect(logs).not.toContain('fixture-only-oauth');
            expect(logs).not.toContain('Authorization');
            await suite.evidence(`budget-${threshold}.json`, { feed, secondFeed, posts: panel.posts, requests: logs, projected: { status: 'retired by design', reason: 'The projected-budget case is covered by the host unit test, not the live UI story' } });
            await outer.evidence(`budget-${threshold}-evidence.json`, { path: suite.evidenceDirectory, cleanupProof: suite.cleanupProofPath });
        }
        finally {
            await panel.close();
            server.child.stdin!.end();
        }
    }
    finally {
        const proof = await suite.close();
        expect(proof.clean).toBe(true);
    }
}
export const scenarios: readonly ScenarioDefinition[] = [
    { id: storyId('S39'), title: 'Notifications follows the active space and can show all spaces', tiers: ['headless', 'app'], async run(suite) {
            await nativeGate(suite);
            const f = await installPanelFixture(suite), parent = await startPanelParent(f, 'panel-first');
            await tools(f, parent, 'first-decision', [decision('First fixture decision')]);
            const first = await waitFeed(parent, 'first real decision in feed', feed => Boolean(feed.needs?.decision && feed.needs.openDecisions));
            const second = await startPanelParent(f, 'panel-second');
            await tools(f, second, 'second-decision', [decision('Second fixture decision')]);
            const other = await waitFeed(second, 'second real decision in feed', feed => Boolean(feed.needs?.decision && feed.needs.openDecisions));
            const firstRow = decisionRow(parent.sessionId, first.needs!.decision!.id), otherRow = decisionRow(second.sessionId, other.needs!.decision!.id);
            await f.app.command('pane.focus', { terminal: parent.pi.terminal });
            const panel = await mountPanel(f, 'spider-panel');
            try {
                const current = await panel.host.waitForUi('only the current space decision is shown', ui => ui.nodes.some(n => n.id === firstRow), 20000);
                expect(current.nodes.some(n => n.id === otherRow)).toBe(false);
                expect(current.nodes.some(n => n.id === `session-${parent.sessionId}` || n.id === 'need-memory')).toBe(false);
                await panel.host.activate('notifications-all');
                const all = await panel.host.waitForUi('all spaces includes both decisions', ui => ui.nodes.some(n => n.id === firstRow) && ui.nodes.some(n => n.id === otherRow), 20000);
                await panel.host.activate('notifications-current');
                await f.app.command('pane.focus', { terminal: second.pi.terminal }); await panel.refresh();
                const switched = await panel.host.waitForUi('switching spaces shows the second owner', ui => ui.nodes.some(n => n.id === otherRow) && !ui.nodes.some(n => n.id === firstRow), 20000);
                await f.app.command('pane.focus', { terminal: parent.pi.terminal }); await panel.refresh();
                await panel.host.waitForUi('returning shows the first owner', ui => ui.nodes.some(n => n.id === firstRow) && !ui.nodes.some(n => n.id === otherRow), 20000);
                await suite.evidence('panel-space-filter.json', { first, other, current, all, switched });
            } finally { await panel.close(); }
        } },
    { id: storyId('S40'), title: 'panel controls call real views without touching the owned draft', tiers: ['headless', 'app'], async run(suite) {
            await nativeGate(suite);
            const f = await installPanelFixture(suite), parent = await startPanelParent(f), panel = await mountPanel(f, 'spider-panel'), sidebar = await mountPanel(f, 'spider-agents'), gates = await suite.gates();
            try {
                await panel.host.waitForUi('Notifications mounted', ui => ui.nodes.some(n => n.id === 'notifications-list'), 20000);
                const [created] = await tools(f, parent, 'view-run', [{ action: 'run', ...child('view-child') }], { 'view-child': [{ steps: [{ text: 'view child work' }, { gate: 'view-child-held' }] }, { steps: [{ text: 'view child result' }] }] });
                await gates.ready('view-child-held', deadline(30000));
                const feed = await waitFeed(parent, 'real view action run', feed => feed.runs.rows.some(row => row.id === created.run.id));
                const run = { ...feed.runs.rows.find(row => row.id === created.run.id)! };
                expect(run.ownerSessionId).toBe(parent.sessionId);
                await sidebar.refresh();
                await sidebar.host.waitForUi('real owned run rendered in Agents', ui => ui.nodes.some(node => node.id === `sub-${run.id}`), 20000);
                const viewers = (world: any) => world.spaces.flatMap((space: any) => space.tabs.flatMap((tab: any) => tab.terminals.filter((pane: any) => pane.terminal === run.viewer)));
                expect((await coreRows(suite)).filter(row => row.state === 'live' && row.labels['spider.kind'] === 'subagent-viewer' && row.labels['spider.run'] === run.id)).toEqual([]);
                await activateChildAction(sidebar, `sub-${run.id}`, { op: 'openRun', runId: run.id });
                run.viewer = (await waitNativeViewerRuns(suite, { ...feed, runs: { ...feed.runs, rows: [run] } }))[0].viewer;
                const beforeRun = await waitFor('explicit viewer placement before reuse', () => f.app.ls(), world => viewers(world).length === 1, deadline(20000), { reconcileMs: 250 });
                await activateChildAction(sidebar, `sub-${run.id}`, { op: 'openRun', runId: run.id });
                await activateChildAction(sidebar, `sub-${run.id}`, { op: 'openRun', runId: run.id });
                const afterRun = await f.app.ls() as any;
                expect(viewers(beforeRun)).toHaveLength(1);
                expect(viewers(afterRun)).toEqual(viewers(beforeRun));
                await suite.evidence('run-action-reuse.json', { run, beforeRun, afterRun, commands: sidebar.commands });
                await tools(f, parent, 'view-decision', [decision('Draft fixture decision')]);
                const decisionFeed = await waitFeed(parent, 'real decision for open action', value => Boolean(value.needs?.decision && value.needs.openDecisions));
                const row = decisionRow(parent.sessionId, decisionFeed.needs!.decision!.id);
                await panel.refresh();
                await panel.host.waitForUi('decision row rendered', ui => ui.nodes.some(node => node.id === row), 20000);
                await parent.pi.key('draft 界🙂');
                await parent.pi.key('\x1b[D');
                const draft = await parent.pi.draft(), before = panel.commands.length;
                await panel.host.activate(`notification-body-${row.slice('notification-'.length)}`);
                const opened = await waitFor('decision IPC completed', () => panel.commands.slice(before).find(command => {
                    const index = command.argv.indexOf('--request');
                    return index >= 0 && JSON.parse(command.argv[index + 1]).op === 'openDecisions';
                }), Boolean, deadline(20000), { reconcileMs: 250 });
                expect(opened?.exitCode).toBe(0);
                expect(panel.actions.some(action => action.name === 'pane.focus' && action.args?.terminal === parent.pi.terminal)).toBe(true);
                expect(await parent.pi.draft()).toBe(draft);
                await parent.pi.key('\x1b');
                await parent.pi.key('X');
                expect(await waitFor('typed character proves the preserved multibyte cursor', () => parent.pi.draft(), value => value === 'draft 界X🙂', deadline(10000))).toBe('draft 界X🙂');
                await suite.evidence('panel-actions.json', { actions: panel.actions, commands: panel.commands.slice(before), run, decisionFeed });
            }
            finally {
                gates.release('view-child-held');
                await sidebar.close(); await panel.close();
            }
        } },
    { id: storyId('S41'), title: 'real result and budget inputs never post duplicate notices', tiers: ['headless', 'app'], async run(suite) {
            await nativeGate(suite);
            const f = await installPanelFixture(suite), parent = await startPanelParent(f), gates = await suite.gates();
            const [historical] = await tools(f, parent, 'historical-notice', [{ action: 'run', ...child('historical-child') }], { 'historical-child': [{ steps: [{ text: 'historical child completed' }] }] });
            const history = await waitFeed(parent, 'actual historical result before first panel mount', feed => feed.runs.rows.some(row => row.id === historical.run.id && row.status === 'done'), 30000);
            const historicalIds = new Set(history.notifications.map(row => row.id));
            const panel = await mountPanel(f, 'spider-panel');
            let noticeHeld = false;
            try {
                await panel.host.waitForUi('Notifications mounted before child starts', ui => ui.nodes.some(n => n.id === 'notifications-list'), 20000);
                expect(panel.posts).toEqual([]);
                await tools(f, parent, 'notice-child', [{ action: 'run', ...child('notice-work') }], { 'notice-work': [{ steps: [{ text: 'ESCALATION[warning]: fixture escalation\n' }, { gate: 'notice-held' }, { text: 'fixture child completed' }] }] });
                await gates.ready('notice-held', deadline(30000)); noticeHeld = true;
                const job = await holdJob(f, parent, 'notice-job');
                await writeFile(job.releasePath, 'release');
                gates.release('notice-held'); noticeHeld = false;
                const feed = await waitFeed(parent, 'real completed run', feed => feed.runs.rows.some(row => row.name === 'notice-work' && row.status === 'done'), 30000);
                await panel.refresh();
                expect(feed.runs.rows.find(row => row.name === 'notice-work')?.result).toContain('fixture child completed');
                expect(feed.notifications.filter(n => ['subagent-result', 'escalation', 'job-result', 'budget'].includes(n.kind))).toEqual([]);
                expect(panel.posts).toEqual([]);
                expect(feed.sessionId).toBe(parent.sessionId);
                expect(feed.owner.sessionId).toBe(parent.sessionId);
                expect(feed.owner.terminal.address).toBe(parent.pi.terminal);
                await panel.close();
                const reloaded = await mountPanel(f, 'spider-panel');
                try {
                    await reloaded.host.waitForUi('reloaded panel shows Notifications', ui => ui.nodes.some(n => n.id === 'notifications-list'), 20000);
                    expect(reloaded.posts).toEqual([]);
                }
                finally {
                    await reloaded.close();
                }
                await suite.evidence('session-notifications.json', { history, historicalIds: [...historicalIds], feed, posts: panel.posts, projected: { status: 'retired by design', reason: 'The projected-budget case is covered by the host unit test, not the live UI story' } });
            }
            finally {
                if (noticeHeld) gates.release('notice-held');
                await panel.close();
            }
            await budgetCase(suite, '80');
            await budgetCase(suite, '100');
            await suite.evidence('projected-budget-retired.json', { status: 'retired by design', reason: 'The projected-budget case is covered by the host unit test. The 80 and 100 pace readings do not produce budget notifications' });
        } },
    { id: storyId('S42'), title: 'configured machines add no sidebar section or focus effects', tiers: ['headless', 'app'], run: async (suite) => {
        await nativeGate(suite);
        const f = await installPanelFixture(suite), parent = await startPanelParent(f), sidebar = await mountPanel(f, 'spider-agents');
        try {
            const configured = (f.config.machines as any[]).filter(m => !m.temporary);
            expect(configured.length).toBeGreaterThan(0);
            const before = await coreRows(suite), focusBefore = await f.app.status();
            const ui = await sidebar.host.waitForUi('owned agent appears without machine rows', ui => ui.nodes.some(node => node.id === `ag-${parent.pi.terminal}`), 20000);
            expect(ui.nodes.some(node => node.id === 'spider-machines' || node.id.startsWith('machine-row-'))).toBe(false);
            expect(ui.nodes.some(node => node.id.startsWith('agents-filter-') || node.id === 'agents-clear-filters')).toBe(false);
            expect(await coreRows(suite)).toEqual(before);
            expect(await f.app.status()).toEqual(focusBefore);
            expect(sidebar.actions).toEqual([]);
            await suite.evidence('machine-section-absent.json', { configured, ui, before, focusBefore, actions: sidebar.actions });
        } finally { await sidebar.close(); }
    } },
    { id: storyId('S43'), title: 'an unreachable destination creates no sidebar machine control or wake action', tiers: ['headless', 'app'], run: async (suite) => {
        await nativeGate(suite);
        const f = await installPanelFixture(suite), parent = await startPanelParent(f), sidebar = await mountPanel(f, 'spider-agents');
        let restore: (() => Promise<void>) | undefined;
        try {
            await sidebar.host.waitForUi('owned agent appears', ui => ui.nodes.some(node => node.id === `ag-${parent.pi.terminal}`), 20000);
            restore = await disconnectOwnedVia(suite);
            const before = await coreRows(suite), callsBefore = (await appCalls(suite)).length;
            const inventory = await waitFor('native inventory reports the unreachable destination', () => suite.hc(['machine', 'ls', '--json']), value => {
                const native = (value.json as any).machines.find((m: any) => m.name === suite.cores!.machine);
                return native?.state === 'unreachable' && String(native.why).includes('fixture transport intentionally disconnected');
            }, deadline(20000)).catch(async error => { await suite.evidence('disconnect-last-native-inventory.json', { error: String(error), last: error.details?.last }); throw error; });
            await sidebar.refresh();
            const ui = await sidebar.host.waitForUi('agent remains visible with no machine section', ui => ui.nodes.some(node => node.id === `ag-${parent.pi.terminal}`), 20000);
            expect(ui.nodes.some(node => node.id === 'spider-machines' || node.id.startsWith('machine-row-'))).toBe(false);
            expect(await coreRows(suite)).toEqual(before);
            expect((await appCalls(suite)).slice(callsBefore).filter(call => ['space.new', 'tab.new', 'terminal.new'].includes(call.name))).toEqual([]);
            expect(sidebar.commands.filter(command => command.argv.some(arg => arg.includes('/proc/') || arg.includes('lock')))).toEqual([]);
            await suite.evidence('machine-disconnect-no-sidebar.json', { inventory, ui, commands: sidebar.commands });
        } finally { await sidebar.close(); await restore?.(); }
    } },
    { id: storyId('S44'), title: 'machine shell action is not available', tiers: ['headless', 'app'], run: async (suite) => {
        await nativeGate(suite);const f=await installPanelFixture(suite),parent=await startPanelParent(f),sidebar=await mountPanel(f,'spider-agents'),panel=await mountPanel(f,'spider-panel');
        try {const left=await sidebar.host.uiSnapshot(),right=await panel.host.uiSnapshot();expect(f.installed.mods['spider-machines']).toBeUndefined();expect([...left.nodes,...right.nodes].some(node=>node.id.startsWith('open-shell-'))).toBe(false);await suite.evidence('S44-retired-by-design.json',{reason:'The machine shell action is absent. S42 checks that focus stays unchanged',left,right});}
        finally{await sidebar.close();await panel.close();}
    } },

];
registerScenarios(scenarios);
