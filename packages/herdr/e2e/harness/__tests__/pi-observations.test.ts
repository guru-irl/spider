// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unlinkSync } from 'node:fs';
import { createServer, Socket } from 'node:net';
import { createFixtureRoot } from '../environment.js';
import { after, launchPi, observe, readObserved } from '../pi.js';
import { deadline } from '../wait.js';
import observer from '../../fixtures/pi-observer.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(): Promise<string> {
  const root = await createFixtureRoot();
  roots.push(root);
  return root;
}

describe('observer record framing', () => {
  it.each([undefined, 123])('defers a torn last record until its newline arrives with pid %s', async pid => {
    const root = await fixture();
    const file = join(root, '123.jsonl');
    await writeFile(file, '{"at":2,"pid":123,"type":"ready"}\n\n{"at":1,"pid":123,"type":"par');
    expect(await readObserved(root, pid)).toEqual([{ at: 2, pid: 123, type: 'ready' }]);
    await appendFile(file, 'tial"}\n');
    expect(await readObserved(root, pid)).toEqual([
      { at: 1, pid: 123, type: 'partial' },
      { at: 2, pid: 123, type: 'ready' },
    ]);
  });

  it('defers a valid JSON record until its newline arrives', async () => {
    const root = await fixture();
    const file = join(root, '123.jsonl');
    await writeFile(file, '{"at":1,"pid":123,"type":"ready"}');
    expect(await readObserved(root, 123)).toEqual([]);
    await appendFile(file, '\n');
    expect(await readObserved(root, 123)).toEqual([{ at: 1, pid: 123, type: 'ready' }]);
  });

  it('rejects an invalid complete record', async () => {
    const root = await fixture();
    await writeFile(join(root, '123.jsonl'), '{"at":1,"pid":123,"type":"ready"}\nnot json\n');
    await expect(readObserved(root, 123)).rejects.toThrow(SyntaxError);
  });
});

describe('observation order', () => {
  const lines = (...records: object[]) => records.map(record => JSON.stringify(record) + '\n').join('');

  it('numbers records in one count per process, also when pi loads the observer afresh', async () => {
    const root = await fixture();
    const load = (factory: typeof observer) => {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
      vi.stubEnv('SPIDER_E2E_OBSERVER_DIR', root);
      try { factory({ on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler) } as never); } finally { vi.unstubAllEnvs(); }
      return handlers;
    };
    const first = load(observer);
    first.get('message_end')!({ message: { role: 'assistant', stopReason: 'stop', content: [] } }, {});
    first.get('agent_end')!({}, {});
    // pi evaluates extension modules afresh on /reload and on session replacement, in the same process and log.
    vi.resetModules();
    // test-lessons-allow T5: the case needs a second evaluation of the module; the static import above already transformed it.
    const again = (await import('../../fixtures/pi-observer.js')).default;
    expect(again).not.toBe(observer);
    load(again).get('agent_end')!({}, {});
    const observed = await readObserved(root, process.pid), [start] = observed.map(e => e.seq) as number[];
    expect(observed.map(e => [e.type, e.seq])).toEqual([['message_end', start], ['agent_end', start + 1], ['agent_end', start + 2]]);
    expect(await observe(root, () => process.pid).mark()).toBe(start + 2);
  });

  it('a mark excludes an earlier event from the same millisecond', async () => {
    const root = await fixture(), file = join(root, '123.jsonl');
    await writeFile(file, lines(
      { at: 5, seq: 1, pid: 123, type: 'message_end', errorMessage: 'previous turn' },
      { at: 5, seq: 2, pid: 123, type: 'agent_settled' },
    ));
    const observed = observe(root, () => 123), from = await observed.mark();
    expect(from).toBe(2);
    await appendFile(file, lines({ at: 5, seq: 3, pid: 123, type: 'message_end', errorMessage: 'this turn' }));
    expect((await observed.waitEvent('message_end', e => after(e, from), deadline(5_000))).errorMessage).toBe('this turn');
    // The timestamp boundary this replaces would take the previous turn's event.
    expect((await observed.events()).find(e => e.type === 'message_end' && e.at >= 5)?.errorMessage).toBe('previous turn');
    // A mark taken right after a message_end excludes that event too.
    const next = await observed.mark();
    await appendFile(file, lines({ at: 5, seq: 4, pid: 123, type: 'message_end', errorMessage: 'next turn' }));
    expect((await observed.waitEvent('message_end', e => after(e, next), deadline(5_000))).errorMessage).toBe('next turn');
  });

  it('marks 0 before the first record and refuses a record without seq', async () => {
    const root = await fixture();
    expect(await observe(root, () => 123).mark()).toBe(0);
    await writeFile(join(root, '123.jsonl'), lines({ at: 1, pid: 123, type: 'ready' }));
    await expect(observe(root, () => 123).mark()).rejects.toThrow(/no seq/);
  });

  it('fails at once when a process numbers two records the same', async () => {
    const root = await fixture();
    await writeFile(join(root, '123.jsonl'), lines({ at: 1, seq: 1, pid: 123, type: 'session_start' }, { at: 2, seq: 1, pid: 123, type: 'session_start' }));
    const observed = observe(root, () => 123);
    await expect(observed.mark()).rejects.toMatchObject({ code: 'observer-sequence-reset' });
    await expect(observed.waitEvent('agent_settled', () => true, deadline(5_000))).rejects.toMatchObject({ code: 'observer-sequence-reset' });
  });
});

it('waits for the pty broker to answer when its socket path is not yet listening', async () => {
  const root = await fixture(), cwd = join(root, 'project');
  await mkdir(cwd);
  let socketPath = '', refusals = 0;
  const server = createServer(socket => socket.once('data', () => socket.end(JSON.stringify({ pid: process.pid, brokerPid: process.pid, terminal: 't1' }) + '\n')));
  const connect = Socket.prototype.connect;
  const spy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args: Parameters<Socket['connect']>) {
    this.once('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
        refusals++; unlinkSync(socketPath); server.listen(socketPath);
      }
    });
    return Reflect.apply(connect, this, args) as Socket;
  });
  const state = { cores: [{ side: 'local', coreId: 'core-a' }], terminals: [], processes: [] };
  const ledger = { read: () => state, update: (edit: (value: typeof state) => void) => edit(state) };
  const hc = vi.fn(async (argv: string[]) => {
    socketPath = argv[argv.indexOf('--socket') + 1];
    const pending = createServer();
    await new Promise<void>(resolve => pending.listen(socketPath + '.binding', resolve));
    await rename(socketPath + '.binding', socketPath);
    await new Promise<void>(resolve => pending.close(() => resolve()));
    return { exitCode: 0, json: { address: 't1' } };
  });
  try {
    const driver = await launchPi({ root, env: {}, observerDir: join(root, 'o'), launcher: '/fixture/pi' } as never, ledger as never,
      { mode: 'interactive', cwd }, { local: { coreId: 'core-a' }, hc } as never);
    expect(refusals).toBe(1);
    expect(driver).toMatchObject({ pid: process.pid, terminal: 't1' });
    expect(state.processes).toHaveLength(2);
    expect(hc).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 5000);

it.each([
  { side: 'missing', coreId: 'core-a' },
  { side: 'owned', coreId: 'core-b' },
])('rejects a terminal launch when the ledger side does not own the selected core', async ({ side, coreId }) => {
  const root = await fixture(), cwd = join(root, 'project');
  await mkdir(cwd);
  const hc = vi.fn().mockRejectedValue(new Error('unexpected hc call'));
  const ledger = { read: () => ({ cores: [{ side: 'owned', coreId: 'core-a' }] }) };
  await expect(launchPi({ root, env: {} } as never, ledger as never,
    { mode: 'interactive', cwd, terminalSide: side } as never,
    { local: { coreId }, hc } as never)).rejects.toThrow('terminal-core-unowned');
  expect(hc).not.toHaveBeenCalled();
}, 5000);
