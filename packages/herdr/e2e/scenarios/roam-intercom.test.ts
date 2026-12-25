// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { openDb, openDbReadOnly } from '@spider/db-core';
import { participantCaptureReady } from '@spider/roam/production-supervisor';
import { readFolderAssociation } from '@spider/db-core/roam/store-links';
import { IntercomClient } from '@spider/intercom/broker/client';
import { linkFixture, pin, receiptsById, runLinkTool, transcript, waitForMessage, waitForReceipt } from '../fixtures/roam-intercom-link.js';
import type { V0FixtureMachine } from '../fixtures/roam-relays.js';
import type { ScriptFile } from '../fixtures/scripted-provider.js';
import { held, mark, parentTurns, scripts, text, tool } from '../fixtures/child-scripts.js';
import { writeScript, type RpcDriver } from '../harness/pi.js';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';
import { adoption } from './intercom-fork.test.js';

const ready = () => parentTurns(tool('store-init', { action: 'index', source: 'fixture', content: 'intercom session' }));

// Register a separate local client so the receipt checks observe the real broker.
async function rosterProbe(agent: string, cwd: string): Promise<IntercomClient> {
  const client = new IntercomClient(), id = `probe-${randomUUID()}`;
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  let opening: Promise<void>;
  try { opening = client.connect({ address: { sessionId: id, scopeId: null }, cwd, model: 'fixture', pid: process.pid,
    name: id, startedAt: 1, lastActivity: 1, activationEpoch: id }, id); }
  finally { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; }
  await opening;
  return client;
}

async function assertUnlinkedBoxSession(suite: Suite, hub: V0FixtureMachine, box: V0FixtureMachine, values: ScriptFile['scripts']): Promise<void> {
  const global = openDb(join(box.root, 'spider.db'), { fileMustExist: true });
  try { global.prepare('UPDATE roam_meta SET capture_enabled=1 WHERE id=1').run(); }
  finally { global.close(); }
  expect(participantCaptureReady(box.root, box.machineId)).toBe(true);
  const cwd = suite.ownPath(join(box.env.HOME, 'unlinked-project'));
  await mkdir(cwd, { mode: 0o700 });
  const id = randomUUID(), file = suite.ownPath(join(box.agent, 'sessions', `${id}.jsonl`));
  await writeFile(file, JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n', { mode: 0o600, flag: 'wx' });
  const replies = { 'box-local-first': 'ordinary local reply', 'box-local-second': 'another ordinary local reply' };
  await writeScript(suite.pi.scriptPath, { story: suite.story, scripts: { ...values,
    ...Object.fromEntries(Object.entries(replies).map(([key, reply]) => [key, parentTurns(text(reply))])),
    'box-local-index': parentTurns(tool('box-local-index', { action: 'index', source: 'fixture', content: 'ordinary box session' })),
    'box-local-index-again': parentTurns(tool('box-local-index-again', { action: 'index', source: 'fixture', content: 'another ordinary write' })),
  } });
  // Count notifications over RPC without linking this fresh folder.
  const pi = await suite.launchPi({ mode: 'rpc', cwd, label: 'R11-unlinked-box', args: ['--session', file, '--name', 'ordinary-box'],
    extraEnv: { ...box.env, GIT_CEILING_DIRECTORIES: suite.root } }) as RpcDriver;
  try {
    expect(await pi.waitEvent('session_start', () => true, deadline(30_000))).toMatchObject({ sessionId: id, sessionFile: file });
    expect(openDbReadOnly(join(cwd, '.spider', 'project.db'))).toBeUndefined();
    for (const [marker, reply] of Object.entries(replies)) {
      const limit = deadline(60_000);
      await pi.rpc({ type: 'prompt', message: mark(marker) }, limit);
      await waitFor(`ordinary box reply and settlement: ${marker}`, pi.events, rows => {
        const answer = rows.findIndex(row => row.type === 'message_end' && row.role === 'assistant' &&
          JSON.stringify(row.content).includes(JSON.stringify(reply)));
        return answer >= 0 && rows.slice(answer + 1).some(row => row.type === 'agent_settled');
      }, limit, { reconcileMs: 250 });
    }
    expect(openDbReadOnly(join(cwd, '.spider', 'project.db'))).toBeUndefined();
    const assertNotMovable = async () => {
      const move = await suite.invoke(process.execPath, [hub.cli, 'roam', 'relocate', id, 'mac', '--json'], hub.env);
      expect(move.exitCode, move.stderr).toBe(1);
      expect(JSON.parse(move.stdout)).toMatchObject({ ok: false, step: 'check', home: null, refusal: { code: 'source-binding-unproved' } });
    };
    await assertNotMovable();
    const notices = () => pi.records().filter(row => row.type === 'extension_ui_request' && row.method === 'notify' &&
      String(row.message).includes('participant-store-mapping-failed'));
    expect(notices().length).toBeLessThanOrEqual(1);
    for (const marker of ['box-local-index', 'box-local-index-again']) {
      await pi.prompt(mark(marker), deadline(60_000));
      expect(await pi.toolResult(marker, deadline(60_000))).toMatchObject({ isError: false });
      expect(notices()).toEqual([expect.objectContaining({ notifyType: 'warning' })]);
    }
    await suite.evidence('R11-unlinked-box.json', { sessionId: id, notices: notices() });
    const catalog = openDbReadOnly(join(box.root, 'spider.db'));
    let project: ReturnType<typeof openDbReadOnly>;
    try {
      project = openDbReadOnly(join(cwd, '.spider', 'project.db'));
      if (!catalog || !project) throw new Error('ordinary box write did not create its native project');
      expect(readFolderAssociation(catalog, cwd)).toBeUndefined();
      expect(catalog.prepare('SELECT 1 FROM session_homes WHERE session_id=?').get(id)).toBeUndefined();
      expect(catalog.prepare('SELECT 1 FROM roam_locations WHERE session_id=?').get(id)).toBeUndefined();
      expect(project.prepare('SELECT 1 FROM sessions WHERE id=?').get(id)).toBeDefined();
      expect(project.prepare('SELECT 1 FROM roam_sessions WHERE session_id=?').get(id)).toBeUndefined();
    } finally { project?.close(); catalog?.close(); }
    await assertNotMovable();
  } finally { await pi.close(); }
}

async function actions(suite: Suite): Promise<void> {
  const unrelated = suite.ownPath(join(suite.root, 'unrelated'));
  const roots = ['agent', 'global', 'home'].map(name => join(unrelated, name));
  for (const [index, root] of roots.entries()) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'sentinel.json'), JSON.stringify({ fixture: `unrelated-${index}` }), { mode: 0o600 });
  }
  const fingerprint = async () => {
    const rows: { path: string; kind: string; mode: number; mtimeMs: number; sha256?: string }[] = [];
    const visit = async (path: string): Promise<void> => {
      const info = await lstat(path);
      if (info.isDirectory()) {
        rows.push({ path, kind: 'directory', mode: info.mode, mtimeMs: info.mtimeMs });
        for (const entry of (await readdir(path)).sort()) await visit(join(path, entry));
      } else if (info.isFile()) {
        rows.push({ path, kind: 'file', mode: info.mode, mtimeMs: info.mtimeMs, sha256: createHash('sha256').update(await readFile(path)).digest('hex') });
      } else throw new Error('unexpected unrelated fixture entry');
    };
    for (const root of roots) await visit(root);
    return rows;
  };
  const unrelatedBefore = await fingerprint();
  const terminal = await suite.hc(['run', '--bg', '--no-notify', '--outlive-parent', '--keep', '--json', '--cwd', unrelated, '--', '/bin/sleep', '600']);
  const address = (terminal.json as { address?: string } | null)?.address;
  if (terminal.exitCode !== 0 || !address) throw new Error('unrelated fixture terminal did not start');
  suite.ledger.update(ledger => { ledger.terminals.push({ side: 'local', address }); });
  const terminalBefore = await suite.hc(['get', address, '--json']);
  expect(terminalBefore.json).toMatchObject({ state: 'live' });

  const values: ScriptFile['scripts'] = { ready: ready() };
  const gates = await scripts(suite, values);
  const fixture = await linkFixture(suite);
  const sender = await fixture.resident('hub', 'coordinator');
  const recipient = await fixture.resident('box', 'helper');
  const duplicate = await fixture.resident('box', 'helper');
  const hiddenId = randomUUID(), hiddenFile = join(fixture.box.agent, 'sessions', `${hiddenId}.jsonl`);
  await writeFile(hiddenFile, JSON.stringify({ type: 'session', version: 3, id: hiddenId, cwd: recipient.cwd }) + '\n', { mode: 0o600, flag: 'wx' });
  const hidden = await fixture.launch({ ...fixture.box, env: { ...fixture.box.env, PI_INTERCOM_SCOPE_ID: 'private-scope' } },
    { id: hiddenId, file: hiddenFile, cwd: recipient.cwd }, 'private-worker');
  const privateId = randomUUID(), privateFile = join(fixture.hub.agent, 'sessions', `${privateId}.jsonl`);
  await writeFile(privateFile, JSON.stringify({ type: 'session', version: 3, id: privateId, cwd: sender.cwd }) + '\n', { mode: 0o600, flag: 'wx' });
  const privateSender = await fixture.launch({ ...fixture.hub, env: { ...fixture.hub.env, PI_INTERCOM_SCOPE_ID: 'private-scope' } },
    { id: privateId, file: privateFile, cwd: sender.cwd }, 'private-coordinator');
  const hubService = await fixture.startHub();
  const senderPin = await pin(sender), recipientPin = await pin(recipient);
  expect(senderPin.pin).toMatchObject({ kind: 'resident' });
  expect(recipientPin.pin).toMatchObject({ kind: 'resident' });
  expect((await pin(duplicate)).pin).toMatchObject({ kind: 'resident' });
  const hiddenPin = await pin(hidden, 'private-scope'), privatePin = await pin(privateSender, 'private-scope');
  expect(hiddenPin.scopeId).toBe('private-scope');
  const generation = await fixture.negotiate(recipientPin, senderPin);
  await fixture.negotiate(hiddenPin, privatePin);

  const roster = await runLinkTool(suite, sender.pi, 'roster', { action: 'list', to: fixture.box.alias });
  expect(roster.details.error).not.toBe(true);
  expect(roster.content[0].text).toContain(recipient.name);
  expect(roster.content[0].text).not.toContain(hidden.name);
  const privateRoster = await runLinkTool(suite, privateSender.pi, 'private-roster', { action: 'list', to: fixture.box.alias });
  expect(privateRoster.details.error).not.toBe(true);
  expect(privateRoster.content[0].text).toContain(hidden.name);
  expect(privateRoster.content[0].text).not.toContain(recipient.name);
  const cwd = await runLinkTool(suite, sender.pi, 'cwd', { action: 'list-cwd' });
  expect(cwd.content[0].text).toContain('No other sessions in this directory');
  const status = await runLinkTool(suite, sender.pi, 'status', { action: 'status' });
  expect(status.content[0].text).toContain('Connected: Yes');
  const ambiguousBody = 'ambiguous must not arrive';
  const ambiguous = await runLinkTool(suite, sender.pi, 'ambiguous', { action: 'send', to: `${fixture.box.alias}/helper`, message: ambiguousBody });
  expect(ambiguous.details).toMatchObject({ error: true, code: 'ambiguous' });
  for (const endpoint of [recipient, duplicate, hidden])
    expect((await transcript(endpoint.file)).filter(row => row.details?.message?.content.text === ambiguousBody)).toEqual([]);
  const hiddenBody = 'private scope must not arrive';
  const refused = await runLinkTool(suite, sender.pi, 'hidden', { action: 'send', to: `${fixture.box.alias}/${hidden.id}`, message: hiddenBody });
  expect(refused.details.error).toBe(true);
  expect((await transcript(hidden.file)).filter(row => row.details?.message?.content.text === hiddenBody)).toEqual([]);

  const sent = await runLinkTool(suite, sender.pi, 'send', { action: 'send', to: `${fixture.box.alias}/${recipient.id}`, message: 'synthetic intercom message' });
  expect(sent.details).toMatchObject({ delivered: true, delivery: 'socket_delivered', messageId: expect.any(String) });
  const sentId = String(sent.details.messageId);
  expect(await waitForReceipt(recipient, sentId)).toHaveLength(1);
  expect(await receiptsById(duplicate, sentId)).toEqual([]);
  expect(await receiptsById(hidden, sentId)).toEqual([]);

  const ask = runLinkTool(suite, sender.pi, 'ask', { action: 'ask', to: `${fixture.box.alias}/${recipient.id}`, message: 'question by id' });
  const waiting = new AbortController();
  let question: Awaited<ReturnType<typeof waitForMessage>>;
  try {
    question = await Promise.race([waitForMessage(recipient, message => message.content.text === 'question by id', waiting.signal),
      ask.then(result => { throw new Error(`Ask returned before the recipient received it: ${JSON.stringify(result.details)}`); })]);
  } finally { waiting.abort(); }
  expect(question).toHaveLength(1);
  const askId = question[0].details!.message!.id;
  const pending = await runLinkTool(suite, recipient.pi, 'pending', { action: 'pending' });
  expect(pending.content[0].text).toContain('question by id');
  const reply = await runLinkTool(suite, recipient.pi, 'reply', { action: 'reply', replyTo: askId, message: 'answer by id' });
  expect(reply.details).toMatchObject({ delivered: true, replyTo: askId });
  const answer = await ask;
  expect(answer.details).toMatchObject({ delivery: 'replied', messageId: askId });
  expect(answer.content[0].text).toContain('answer by id');
  expect(await receiptsById(recipient, askId)).toHaveLength(1);

  const probe = await rosterProbe(fixture.hub.agent, fixture.hub.root);
  const rpcReceiver = await suite.launchPi({ mode: 'rpc', cwd: await suite.project('rpc-reload-queue'),
    args: ['--name', 'rpc-queue', '--extension', join(process.cwd(), 'packages/herdr/e2e/fixtures/roam-abort.mjs')],
    extraEnv: fixture.hub.env }) as RpcDriver;
  let retainedQueue: object;
  try {
    const start = await rpcReceiver.waitEvent('session_start', () => true, deadline(30_000));
    const rpcId = String(start.sessionId), rpcFile = String(start.sessionFile);
    const rpcStatus = await runLinkTool(suite, rpcReceiver, 'rpcStatus', { action: 'status' });
    expect(rpcStatus.content[0].text).toContain('Connected: Yes');
    await waitFor('RPC receiver is visible to the real local broker', () => probe.listSessions(),
      list => list.some(session => session.id === rpcId), deadline(30_000));
    values.rpcBusy = [held('rpc-busy', 'RPC receiver finishes held work')];
    const current = JSON.parse(await readFile(suite.pi.scriptPath, 'utf8')) as { story: string; scripts: ScriptFile['scripts'] };
    current.scripts.rpcBusy = values.rpcBusy;
    await writeScript(suite.pi.scriptPath, current);
    await rpcReceiver.rpc({ type: 'prompt', message: mark('rpcBusy') });
    await gates.ready('rpc-busy', deadline(30_000));
    const rpcMessageId = randomUUID(), receipts: { messageId: string; status: string; evidence?: unknown }[] = [];
    const offReceipt = probe.onMessageReceipt((_from, receipt) => { if (receipt.messageId === rpcMessageId) receipts.push(receipt); });
    const rpcSend = await probe.send(rpcId, { messageId: rpcMessageId, text: 'retained Pi queue after reload' });
    expect(rpcSend.delivered).toBe(true);
    await waitFor('RPC receiver accepted its queued steer', () => readFile(rpcFile, 'utf8'),
      file => file.split('\n').some(line => line.includes('intercom_pending') && line.includes(rpcMessageId)), deadline(30_000));
    await rpcReceiver.rpc({ type: 'abort' });
    await waitFor('RPC queued steer is unknown after abort', () => receipts,
      rows => rows.some(receipt => receipt.status === 'unknown'), deadline(30_000));
    await rpcReceiver.prompt('/fixture-reload');
    expect(receipts.some(receipt => receipt.status === 'not_injected')).toBe(false);
    const beforeDrain = (await readFile(rpcFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(beforeDrain.filter(entry => entry.type === 'custom_message' && entry.details?.message?.id === rpcMessageId)).toHaveLength(0);
    await rpcReceiver.rpc({ type: 'prompt', message: mark('ready') });
    const drained = await rpcReceiver.waitEvent('message_end', event => event.customType === 'intercom_message' && JSON.stringify(event.content).includes('retained Pi queue after reload'), deadline(60_000));
    expect(JSON.stringify(drained)).toContain(rpcMessageId);
    await waitFor('original Pi queue produces physical consumption proof', () => receipts,
      rows => rows.some(receipt => receipt.status === 'injected'), deadline(30_000));
    const afterDrain = (await readFile(rpcFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const entries = afterDrain.filter(entry => entry.type === 'custom_message' && entry.details?.message?.id === rpcMessageId);
    expect(entries).toHaveLength(1);
    expect(receipts.some(receipt => receipt.status === 'not_injected')).toBe(false);
    expect(receipts.find(receipt => receipt.status === 'injected')).toMatchObject({ messageId: rpcMessageId, status: 'injected',
      evidence: { kind: 'entry', sessionId: rpcId, entryId: entries[0].id } });
    offReceipt();
    retainedQueue = { rpcId, send: rpcSend, receipts, drained };
  } finally { await rpcReceiver.close(); await probe.disconnect(); }

  await assertUnlinkedBoxSession(suite, fixture.hub, fixture.box, values);
  await suite.evidence('R11-actions.json', { generation, senderPin, recipientPin, roster, privateRoster, cwd, status, ambiguous, refused, sent, question, pending, reply, answer, retainedQueue });
  for (const endpoint of [privateSender, hidden, duplicate, recipient, sender]) await endpoint.pi.close();
  await hubService.stop();
  await fixture.broker.box.stop();
  await fixture.broker.hub.stop();
  await adoption(suite);
  const unrelatedAfter = await fingerprint(), terminalAfter = await suite.hc(['get', address, '--json']);
  expect(unrelatedAfter).toEqual(unrelatedBefore);
  expect(terminalAfter.json).toMatchObject({ state: 'live' });
  expect((terminalAfter.json as { address?: string }).address).toBe((terminalBefore.json as { address?: string }).address);
  await suite.evidence('R11-isolation.json', { unrelatedBefore, unrelatedAfter, terminalBefore: terminalBefore.json, terminalAfter: terminalAfter.json });
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R11'), title: 'Packaged intercom actions on isolated machines', tiers: ['headless'], run: actions },
];
registerScenarios(scenarios);
