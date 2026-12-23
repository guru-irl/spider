// SPDX-License-Identifier: MIT
import { expect, onTestFinished, test, vi } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import net, { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { connectDurableChild } from '../durable-child';
import { probeProcessIdentityAsync, resetProcessStartTimeForTests } from '../process-identity';
import { freshDb, testScratchPath } from './helpers/testutil';
import { appendRunEvent } from '@spider/db-core';
import { RunStore } from '../run-store';
import { diagnoseDurableChildren } from '../durable-adoption';

function fixture() {
  const directory = fs.mkdtempSync(testScratchPath('identity-'));
  onTestFinished(() => { vi.useRealTimers(); vi.restoreAllMocks(); syncBuiltinESMExports(); resetProcessStartTimeForTests(); fs.rmSync(directory, { recursive: true, force: true }); });
  const start = process.platform === 'linux' ? 'linux:12345' : 'posix:Mon Jan  1 00:00:00 2001';
  const state = { version: 1, directory, runId: 'run', dbPath: 'db', sessionId: 'session', token: 'token', socket: join(directory, 'socket'), supervisorPid: process.pid, supervisorStartTime: start };
  const save = (name: string, value: unknown) => fs.writeFileSync(join(directory, name), JSON.stringify(value));
  const read = fs.readFileSync, exec = childProcess.execFileSync, execAsync = childProcess.execFile;
  let failures = 0, failUntil = Infinity, onFailure = () => {};
  vi.spyOn(fs, 'readFileSync').mockImplementation(((path: unknown, ...args: unknown[]) => {
    if (path === `/proc/${process.pid}/stat`) {
      if (failures < failUntil) { failures++; onFailure(); throw Object.assign(new Error('probe failed'), { code: 'EIO' }); }
      return `1 (pi) S ${Array(18).fill('0').join(' ')} 12345`;
    }
    return (read as Function)(path, ...args);
  }) as typeof fs.readFileSync);
  vi.spyOn(childProcess, 'execFileSync').mockImplementation(((file: unknown, args: unknown, ...rest: unknown[]) => {
    if (file === 'ps' && Array.isArray(args) && args[1] === String(process.pid)) {
      if (failures < failUntil) { failures++; onFailure(); throw Object.assign(new Error('ps timed out'), { code: 'ETIMEDOUT' }); }
      return 'Mon Jan  1 00:00:00 2001';
    }
    return (exec as Function)(file, args, ...rest);
  }) as typeof childProcess.execFileSync);
  vi.spyOn(childProcess, 'execFile').mockImplementation(((file: unknown, args: unknown, options: unknown, callback: Function) => {
    if (file === 'ps' && Array.isArray(args) && args[1] === String(process.pid)) {
      queueMicrotask(() => {
        if (failures < failUntil) { failures++; onFailure(); callback(Object.assign(new Error('ps timed out'), { code: 'ETIMEDOUT' }), '', ''); }
        else callback(null, 'Mon Jan  1 00:00:00 2001', '');
      });
      return {};
    }
    return (execAsync as Function)(file, args, options, callback);
  }) as typeof childProcess.execFile);
  syncBuiltinESMExports(); resetProcessStartTimeForTests(); vi.useFakeTimers();
  return { directory, state, save, failures: () => failures, allowAfter: (n: number) => { failUntil = n; }, onFailure: (fn: () => void) => { onFailure = fn; } };
}

function refuseConnections() {
  vi.spyOn(net, 'createConnection').mockImplementation((() => {
    const socket = Object.assign(new EventEmitter(), { writable: false, destroyed: false, unref() {}, destroy() { socket.destroyed = true; socket.emit('close'); } });
    queueMicrotask(() => socket.emit('close'));
    return socket;
  }) as unknown as typeof net.createConnection);
  syncBuiltinESMExports();
}

test.each([true, false])('a birthless supervisor uses its private capability (responds=%s)', async responds => {
  const directory = fs.mkdtempSync(testScratchPath('birthless-'));
  onTestFinished(() => { vi.useRealTimers(); vi.restoreAllMocks(); syncBuiltinESMExports(); fs.rmSync(directory, { recursive: true, force: true }); });
  fs.writeFileSync(join(directory, 'state.json'), JSON.stringify({ version: 1, directory, runId: 'run', dbPath: 'db', sessionId: 'session', token: 'token', socket: join(directory, 'socket'), supervisorPid: process.pid, supervisorStartTime: null }));
  vi.spyOn(net, 'createConnection').mockImplementation((() => {
    const socket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, unref() {}, destroy() { socket.destroyed = true; socket.emit('close'); } });
    Object.assign(socket, { write(line: string) {
      const request = JSON.parse(line);
      if (responds && request.token === 'token' && request.op === 'attach') queueMicrotask(() => socket.emit('data', Buffer.from('{"type":"attached"}\n{"type":"exit","exit":{"exitCode":0,"result":"attached"}}\n')));
    } });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  }) as unknown as typeof net.createConnection);
  syncBuiltinESMExports(); vi.useFakeTimers();
  const handle = connectDurableChild(directory);
  await vi.advanceTimersByTimeAsync(15000);
  expect(await handle.wait()).toEqual(responds ? { exitCode: 0, result: 'attached' } : { exitCode: 1, result: expect.stringMatching(/identity.*unavailable/i) });
});

// A real live PID with the OS start-time probe temporarily failing, not a dead PID.
test.skipIf(process.platform === 'win32')('a live supervisor survives transient start-time probe failures', async () => {
  const f = fixture(); f.allowAfter(3); f.save('state.json', f.state); refuseConnections();
  const handle = connectDurableChild(f.directory);
  let result: unknown;
  void handle.wait().then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(500);
  expect(result).toBeUndefined();
  expect(f.failures()).toBeGreaterThan(0);
  f.save('exit.json', { exitCode: 0, result: 'saved' });
  await vi.advanceTimersByTimeAsync(250);
  expect(await handle.wait()).toEqual({ exitCode: 0, result: 'saved' });
});

test.skipIf(process.platform === 'win32')('a supervisor reconnects and sends its outcome after start-time read failures', async () => {
  const f = fixture(); f.allowAfter(3); vi.useRealTimers();
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    let input = '';
    socket.on('data', data => {
      input += data.toString();
      if (!input.includes('\n')) return;
      const request = JSON.parse(input.slice(0, input.indexOf('\n')));
      if (request.token === 'token' && request.op === 'attach') {
        f.save('exit.json', { exitCode: 0, result: 'reconnected' });
        socket.end('{"type":"attached"}\n{"type":"exit","exit":{"exitCode":1,"result":"stale"}}\n');
      } else socket.destroy();
    });
  });
  onTestFinished(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  f.save('state.json', { ...f.state, socket: { host: '127.0.0.1', port: address.port } });
  const handle = connectDurableChild(f.directory);
  expect(await handle.wait()).toEqual({ exitCode: 0, result: 'reconnected' });
});

test.skipIf(process.platform === 'win32')('a missing supervisor is settled even when its start time cannot be read', async () => {
  const f = fixture(); f.save('state.json', f.state);
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); });
  const handle = connectDurableChild(f.directory);
  expect(await handle.wait()).toMatchObject({ exitCode: 1, result: expect.stringContaining('exited') });
  expect(f.failures()).toBe(0);
});

test.skipIf(process.platform === 'win32')('persistent unreadable identity eventually settles as unverified, not exited', async () => {
  const f = fixture(); f.save('state.json', f.state); refuseConnections();
  const handle = connectDurableChild(f.directory);
  let result: unknown;
  void handle.wait().then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(14999);
  expect(result).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(await handle.wait()).toMatchObject({ exitCode: 1, result: expect.stringMatching(/identity.*(unavailable|unverified)/i) });
});

test.skipIf(process.platform === 'win32')('an exit receipt saved during the final failed identity read wins', async () => {
  const f = fixture(); f.save('state.json', f.state); refuseConnections();
  f.onFailure(() => { if (Date.now() >= deadline) f.save('exit.json', { exitCode: 0, result: 'finished while probing' }); });
  const deadline = Date.now() + 15000;
  const handle = connectDurableChild(f.directory);
  await vi.advanceTimersByTimeAsync(15000);
  expect(await handle.wait()).toEqual({ exitCode: 0, result: 'finished while probing' });
});

test.skipIf(process.platform === 'win32')('a different start time settles without signalling that PID', async () => {
  const f = fixture(); f.allowAfter(0); f.save('state.json', { ...f.state, supervisorStartTime: 'a different start' });
  const kill = vi.spyOn(process, 'kill');
  const handle = connectDurableChild(f.directory);
  expect(await handle.wait()).toMatchObject({ exitCode: 1, result: expect.stringContaining('exited') });
  expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
});

test.skipIf(process.platform === 'win32')('doctor keeps a finished run whose processes live but cannot be read, and calls them alive', () => {
  const f = fixture(), db = freshDb(), store = new RunStore(db);
  onTestFinished(() => { const path = db.raw.name; db.close(); for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path + suffix, { force: true }); });
  const { id } = store.create({ sessionId: 'session', agent: 'worker' });
  store.start(id); store.finish(id, { status: 'done', result: 'done' });
  f.save('state.json', { ...f.state, runId: id, childPid: process.pid, childStartTime: f.state.supervisorStartTime });
  appendRunEvent(db, { runId: id, sessionId: 'session', ts: Date.now(), type: 'child_supervisor', payload: { version: 1, directory: f.directory } });
  expect(diagnoseDurableChildren({ db, sessionId: 'session' })).toEqual([
    expect.objectContaining({ runId: id, supervisor: 'alive', child: 'alive' }),
  ]);
});

test.skipIf(process.platform === 'win32')('an unreadable start time still allows a healthy supervisor to finish and receive stop', async () => {
  const f = fixture(); f.save('state.json', f.state);
  let stopped = false;
  vi.spyOn(net, 'createConnection').mockImplementation((() => {
    const socket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, unref() {}, destroy() { socket.destroyed = true; socket.emit('close'); } });
    Object.assign(socket, { write(line: string) {
      const request = JSON.parse(line);
      if (request.token !== 'token') return;
      if (request.op === 'attach') queueMicrotask(() => socket.emit('data', Buffer.from('{"type":"attached"}\n')));
      if (request.op === 'stop') {
        stopped = true;
        queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify({ type: 'reply', id: request.id, value: { accepted: true } }) + '\n' + JSON.stringify({ type: 'exit', exit: { exitCode: 0, result: 'real answer' } }) + '\n')));
      }
    } });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  }) as unknown as typeof net.createConnection);
  syncBuiltinESMExports();
  const handle = connectDurableChild(f.directory);
  await vi.advanceTimersByTimeAsync(16000);
  expect(handle.isAttached?.()).toBe(true);
  const stopping = handle.killAsync!();
  await vi.advanceTimersByTimeAsync(0);
  await stopping;
  expect(stopped).toBe(true);
  expect(await handle.wait()).toEqual({ exitCode: 0, result: 'real answer' });
});

test.skipIf(process.platform !== 'darwin')('release and rebind do not attach a stale identity check', async () => {
  const f = fixture(); f.save('state.json', f.state);
  let connections = 0;
  vi.spyOn(net, 'createConnection').mockImplementation((() => {
    connections++;
    const socket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, unref() {}, destroy() { socket.destroyed = true; socket.emit('close'); } });
    Object.assign(socket, { write() { queueMicrotask(() => socket.emit('data', Buffer.from('{"type":"attached"}\n'))); } });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  }) as unknown as typeof net.createConnection);
  syncBuiltinESMExports();
  const handle = connectDurableChild(f.directory);
  handle.release!();
  handle.bindEvents!(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(handle.isAttached?.()).toBe(true);
  expect(connections).toBe(1);
  handle.release!();
});

test.skipIf(process.platform !== 'darwin')('six pending process probes allow other work before supervisors attach', async () => {
  const f = fixture();
  const replies: Function[] = [];
  vi.spyOn(childProcess, 'execFile').mockImplementation(((_file: unknown, _args: unknown, _options: unknown, callback: Function) => {
    replies.push(callback); return {};
  }) as typeof childProcess.execFile);
  vi.spyOn(net, 'createConnection').mockImplementation((() => {
    const socket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, unref() {}, destroy() { socket.destroyed = true; socket.emit('close'); } });
    Object.assign(socket, { write(line: string) {
      if (JSON.parse(line).token === 'token') queueMicrotask(() => socket.emit('data', Buffer.from('{"type":"attached"}\n')));
    } });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  }) as unknown as typeof net.createConnection);
  syncBuiltinESMExports();
  const handles = Array.from({ length: 6 }, (_, index) => {
    const directory = join(f.directory, String(index)); fs.mkdirSync(directory);
    fs.writeFileSync(join(directory, 'state.json'), JSON.stringify({ ...f.state, directory, runId: String(index) }));
    return connectDurableChild(directory);
  });
  onTestFinished(() => { for (const handle of handles) handle.release?.(); });
  await vi.advanceTimersByTimeAsync(0);
  expect(replies).toHaveLength(6);
  let otherWorkRan = false;
  queueMicrotask(() => { otherWorkRan = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(otherWorkRan).toBe(true);
  expect(handles.every(handle => !handle.isAttached?.())).toBe(true);
  for (const reply of replies) reply(new Error('ps unavailable'), '', '');
  await vi.advanceTimersByTimeAsync(0);
  expect(handles.every(handle => handle.isAttached?.())).toBe(true);
});

test('another owner can keep a birthless supervisor unavailable beyond 15 seconds', async () => {
  const f = fixture(); f.save('state.json', { ...f.state, supervisorStartTime: null });
  let busy = true;
  vi.spyOn(net, 'createConnection').mockImplementation((() => {
    const socket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, unref() {}, destroy() { socket.destroyed = true; socket.emit('close'); } });
    Object.assign(socket, { write(line: string) {
      const request = JSON.parse(line);
      if (request.token !== 'token' || request.op !== 'attach') return;
      queueMicrotask(() => socket.emit('data', Buffer.from(busy ? '{"type":"unavailable","reason":"owned"}\n' : '{"type":"attached"}\n{"type":"exit","exit":{"exitCode":0,"result":"done"}}\n')));
    } });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  }) as unknown as typeof net.createConnection);
  syncBuiltinESMExports();
  const handle = connectDurableChild(f.directory);
  let result: unknown;
  void handle.wait().then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(16000);
  expect(result).toBeUndefined();
  busy = false;
  await vi.advanceTimersByTimeAsync(250);
  expect(await handle.wait()).toEqual({ exitCode: 0, result: 'done' });
});

test('doctor reports living supervisor and child with no recorded start as alive', () => {
  const f = fixture(), db = freshDb(), store = new RunStore(db);
  onTestFinished(() => { const path = db.raw.name; db.close(); for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path + suffix, { force: true }); });
  const { id } = store.create({ sessionId: 'session', agent: 'worker' }); store.start(id);
  f.save('state.json', { ...f.state, runId: id, supervisorStartTime: null, childPid: process.pid, childStartTime: null });
  appendRunEvent(db, { runId: id, sessionId: 'session', ts: Date.now(), type: 'child_supervisor', payload: { version: 1, directory: f.directory } });
  expect(diagnoseDurableChildren({ db, sessionId: 'session' })).toEqual([
    expect.objectContaining({ runId: id, supervisor: 'alive', child: 'alive' }),
  ]);
});

test.skipIf(process.platform === 'win32')('startup timeout does not signal a supervisor whose start identity was not saved', async () => {
  const f = fixture();
  f.save('starting.json', { version: 1, supervisorPid: process.pid, supervisorStartTime: null, startedAt: Date.now() - 11000 });
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  const handle = connectDurableChild(f.directory);
  expect(await handle.wait()).toMatchObject({ exitCode: 1, result: expect.stringContaining("didn't start in time") });
  expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
});

test.skipIf(process.platform !== 'darwin')('a ps that never returns is given up on and does not hold the process open', async () => {
  const unref = vi.fn();
  const mock = vi.spyOn(childProcess, 'execFile').mockImplementation((() => ({ unref })) as never);
  syncBuiltinESMExports(); onTestFinished(() => { mock.mockRestore(); syncBuiltinESMExports(); vi.useRealTimers(); });
  vi.useFakeTimers();
  const probe = probeProcessIdentityAsync(process.pid, 'posix:Tue Dec 22 10:00:00 2026');
  await vi.advanceTimersByTimeAsync(1100);
  await expect(probe).resolves.toBe('unknown');
  expect(unref).toHaveBeenCalledOnce();
});

test.skipIf(process.platform !== 'darwin')('a ps that cannot be started leaves the identity unknown', async () => {
  const mock = vi.spyOn(childProcess, 'execFile').mockImplementation((() => { throw new Error('spawn E2BIG'); }) as never);
  syncBuiltinESMExports(); onTestFinished(() => { mock.mockRestore(); syncBuiltinESMExports(); });
  await expect(probeProcessIdentityAsync(process.pid, 'posix:Tue Dec 22 10:00:00 2026')).resolves.toBe('unknown');
});
