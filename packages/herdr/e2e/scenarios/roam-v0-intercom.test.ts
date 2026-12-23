// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { mark, parentTurns } from '../fixtures/child-scripts.js';
import { stageMachine, startFixtureBroker } from '../fixtures/roam-relays.js';
import { HarnessError } from '../harness/environment.js';
import type { HcResult } from '../harness/hc.js';
import type { IntercomBuild } from '../harness/pack.js';
import { after, writeScript, type RpcDriver } from '../harness/pi.js';
import type { OwnedProcess } from '../harness/processes.js';
import { storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';

const localBody = 'ordinary offline replay';

interface Message { id: string; content: { text: string } }
type PersistedMessage = Message & { origin?: { machineId: string; machineAlias: string; remote?: true } };
interface Entry { type: string; customType?: string; details?: { message?: Message; from?: PersistedMessage['origin'] } }
interface ToolResult { content: { text: string }[]; details: Record<string, unknown> }

async function messages(file: string): Promise<PersistedMessage[]> {
  return (await readFile(file, 'utf8')).split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as Entry)
    .flatMap(row => row.type === 'custom_message' && row.customType === 'intercom_message' && row.details?.message
      ? [{ ...row.details.message, origin: row.details.from }] : []);
}

function checkHc(result: HcResult): HcResult {
  expect(result.exitCode, result.stderr).toBe(0);
  return result;
}

function messageId(result: ToolResult): string {
  const id = result.details.messageId;
  if (typeof id !== 'string' || !id) throw new Error('intercom result has no message ID');
  return id;
}

async function tool(suite: Suite, pi: RpcDriver, marker: string, args: Record<string, string>): Promise<ToolResult> {
  await writeScript(suite.pi.scriptPath, { story: suite.story,
    scripts: { [marker]: parentTurns({ steps: [{ tool: { id: marker, name: 'intercom', arguments: args } }] }) } });
  // Reopening a recipient may already be processing its queued message.
  // Queue our instruction and correlate settlement with this tool call, not the preceding turn.
  const limit = deadline(60_000);
  await pi.rpc({ type: 'prompt', message: mark(marker), streamingBehavior: 'followUp' }, limit);
  const event = await pi.toolResult(marker, limit);
  if (typeof event.seq !== 'number') throw new Error(`unsequenced ${marker} tool result`);
  await pi.waitEvent('agent_settled', settled => after(settled, event.seq!), limit);
  const result = event.result as ToolResult;
  if (!result?.details || typeof result.content?.[0]?.text !== 'string') throw new Error(`missing ${marker} tool result`);
  await suite.evidence(`R22-${marker}.json`, result);
  return result;
}

/** Stop fixture Pi before its broker, but let the suite ledger retry any failed stop. */
async function stopFixture(sessions: RpcDriver[], brokers: OwnedProcess[]): Promise<void> {
  const errors: unknown[] = [];
  for (const session of sessions.reverse()) try { await session.close(); } catch (error) { errors.push(error); }
  for (const broker of brokers.reverse()) try { await broker.stop(); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, 'could not close packed intercom fixtures');
}

async function ordinaryLocal(suite: Suite, logs: Set<string>, packed: IntercomBuild): Promise<void> {
  const base = suite.ownPath(mkdtempSync(join(suite.root, 'o')));
  onTestFinished(async () => {
    const proof = await readFile(suite.cleanupProofPath, 'utf8').catch(() => undefined);
    if (proof && JSON.parse(proof).clean === true) await rm(base, { recursive: true, force: true });
  });
  const core = suite.cores!.local;
  const { root, agent, env } = await stageMachine(suite, { ...core, env: { ...core.env, HOME: join(base, 'h') } },
    randomUUID(), 'local.invalid', relative(suite.root, base), packed);
  const sessions: RpcDriver[] = [], brokers: OwnedProcess[] = [];
  const body = localBody;
  expect(existsSync(join(root, 'roam', 'intercom-v0.json'))).toBe(false);
  async function launch(label: string, cwd: string, args: string[]) {
    logs.add(join(suite.root, 'logs', `${label}.err`));
    const pi = await suite.launchPi({ mode: 'rpc', cwd, args, extraEnv: env, label });
    if (pi.mode !== 'rpc') throw new Error('RPC driver required');
    sessions.push(pi);
    const start = await pi.waitEvent('session_start', () => true, deadline(30_000));
    if (typeof start.sessionId !== 'string' || typeof start.sessionFile !== 'string') throw new Error('local Pi has no session identity');
    return { pi, id: start.sessionId, file: suite.ownPath(start.sessionFile) };
  }
  try {
    logs.add(join(suite.root, 'R22-local-broker.log'));
    await startFixtureBroker(suite, env, agent, 'R22-local-broker', brokers, packed.intercomBroker);
    const cwd = await suite.project('ordinary-local');
    const sender = await launch('R22-local-sender', cwd, ['--name', 'local-sender']);
    const target = await launch('R22-local-target', cwd, ['--name', 'local-recipient']);
    const status = (pi: RpcDriver, marker: string) => tool(suite, pi, marker, { action: 'status' });
    expect((await status(target.pi, 'local-target-status')).details).toMatchObject({ connected: true, sessionId: target.id });
    expect((await status(sender.pi, 'local-sender-status')).details).toMatchObject({ connected: true, sessionId: sender.id });
    const roster = await tool(suite, sender.pi, 'local-list', { action: 'list' });
    expect(roster.content[0].text).toContain('local-sender');
    expect(roster.content[0].text).toContain('local-recipient');
    await target.pi.close();
    let listAttempt = 0;
    await waitFor('ordinary recipient is offline', () => tool(suite, sender.pi, `local-offline-${++listAttempt}`, { action: 'list' }),
      result => !result.details.error && result.content[0].text.includes('No other sessions connected.'), deadline(30_000));
    const queued = await tool(suite, sender.pi, 'local-queued', { action: 'send', to: target.id, message: body });
    expect(queued.details).toMatchObject({ delivered: true, delivery: 'queued' });
    const id = messageId(queued);
    expect(await messages(target.file)).toEqual([]);
    const reopen = async (label: string) => {
      const receiver = await launch(label, cwd, ['--session', target.file, '--name', 'local-recipient']);
      expect(receiver.id).toBe(target.id);
      expect(receiver.file).toBe(target.file);
      expect((await status(receiver.pi, `${label}-status`)).details).toMatchObject({ connected: true, sessionId: target.id });
      return receiver.pi;
    };
    const reopened = await reopen('local-reopen');
    await waitFor('ordinary queued message is written on reopen', () => messages(target.file), rows => rows.some(row => row.id === id), deadline(30_000));
    await reopened.close();
    const again = await reopen('local-reopen-again');
    await again.close();
    const persisted = await messages(target.file);
    expect(persisted.map(row => ({ id: row.id, body: row.content.text }))).toEqual([{ id, body }]);
    await suite.evidence('R22-local-receipt.json', { id, persisted });
  } finally { await stopFixture(sessions, brokers); }
  expect(existsSync(join(agent, 'intercom', 'broker.sock'))).toBe(false);
}

async function packedIntercom(suite: Suite): Promise<void> {
  if (process.platform !== 'linux' || !suite.cores) throw new HarnessError('missing-prerequisite', 'R22 needs owned Linux cores');
  const unrelated = suite.ownPath(join(suite.root, 'unrelated'));
  await mkdir(unrelated, { mode: 0o700 });
  const sentinel = join(unrelated, 'keep.txt');
  await writeFile(sentinel, 'unrelated fixture bytes\n', { mode: 0o600 });
  const snapshot = async () => ({ files: await readdir(unrelated), bytes: await readFile(sentinel, 'utf8'), mode: (await lstat(sentinel)).mode });
  const before = await snapshot();
  const terminal = checkHc(await suite.hc(['run', '--bg', '--no-notify', '--outlive-parent', '--keep', '--json', '--cwd', unrelated, '--', '/bin/sleep', '600']));
  const address = (terminal.json as { address?: string } | null)?.address;
  if (!address) throw new Error('unrelated fixture terminal did not start');
  suite.ledger.update(ledger => { ledger.terminals.push({ side: 'local', address }); });
  const terminalState = async () => checkHc(await suite.hc(['get', address, '--json'])).json;
  expect(await terminalState()).toMatchObject({ address, state: 'live' });
  const logs = new Set<string>([suite.cores.recordLog, suite.cores.viaLog]);
  try {
    await ordinaryLocal(suite, logs, suite.packed);
  } finally {
    for (const [index, log] of [...logs].entries()) {
      if (!existsSync(log)) continue;
      const name = `R22-log-${index}-${log.split('/').at(-1)}`;
      await suite.keepEvidence(log, name);
      const containsBody = (await readFile(log, 'utf8')).includes(localBody);
      expect(containsBody, `${name} must not log the message body`).toBe(false);
    }
    const after = await snapshot(), state = await terminalState();
    await suite.evidence('R22-isolation.json', { before, after, terminal: state });
    expect(after).toEqual(before);
    expect(state).toMatchObject({ address, state: 'live' });
  }
  console.log('R22: ordinary offline replay recorded once; fixture isolation verified');
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R22'), title: 'packed ordinary local intercom replay', tiers: ['headless'], run: packedIntercom },
];
