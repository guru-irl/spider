import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHerdrHarness } from './isolated.js';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});
afterEach(() => { vi.restoreAllMocks(); });

test('close reports a fixture directory removal failure', async ({ onTestFinished }) => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const h = await createHerdrHarness('fake');
  onTestFinished(async () => { vi.mocked(rm).mockImplementation(actual.rm); await actual.rm(h.root, { recursive: true, force: true }); });
  const failure = Object.assign(new Error('fixture removal failed'), { code: 'ENOTEMPTY' });
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (path === h.root) throw failure;
    return actual.rm(path, options);
  });
  await expect(h.close()).rejects.toBe(failure);
  expect(await h.remainingOwnedResources()).toEqual([]);
});

test('reports the state and command of an owned process without its private arguments', async ({ onTestFinished }) => {
  const h = await createHerdrHarness('fake');
  const secret = 'fixture-private-value';
  const child = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000); /* ${secret} */`], {
    env: { ...process.env, FIXTURE_PRIVATE_VALUE: secret }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
  onTestFinished(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; await h.close(); });
  await once(child.stdout, 'data');
  h.trackProcess(child.pid!);
  const resource = (await h.remainingOwnedResources()).find(item => item.pid === child.pid);
  expect(resource).toMatchObject({ kind: 'process', id: String(child.pid), state: expect.stringMatching(/^[A-Z]/), command: expect.stringContaining(process.execPath) });
  expect(resource?.command).toContain('-e');
  expect(JSON.stringify(resource)).not.toContain(secret);
  let tick = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => tick += 10_000);
  let error: unknown;
  try { await h.close(); } catch (caught) { error = caught; } finally { clock.mockRestore(); }
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain('Owned resources survived cleanup:');
  const reported = JSON.parse(message.slice(message.indexOf('[')));
  expect(reported).toContainEqual(expect.objectContaining({ pid: child.pid, state: expect.stringMatching(/^[A-Z]/), command: expect.stringContaining(process.execPath) }));
  expect(message).toContain('-e');
  expect(message).not.toContain(secret);
});

test('a following harness starts and reports its fake cores after a removal failure', async () => {
  const h = await createHerdrHarness('fake');
  try {
    await h.start(); expect(h.owner).not.toBeNull();
    const cores = (await h.remainingOwnedResources()).filter(resource => resource.command?.includes('fake-hc.mjs'));
    expect(cores).toHaveLength(2);
    expect(cores.every(resource => resource.command?.endsWith('fake-hc.mjs --daemon'))).toBe(true);
  } finally { await h.close(); }
});
