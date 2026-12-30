import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as processIdentity from '../../../subagents/src/process-identity.js';
import { hash, withProcessLock, writePrivateJson } from '../sessions/registry.js';

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});

let root: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fs.readFileSync).mockReset();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

it.each(['zombie', 'unreadable', 'malformed', 'reused', 'busy thread'] as const)('handles a cached holder that becomes %s', async state => {
  const base = resolve('.spider/scratch');
  await mkdir(base, { recursive: true });
  root = await mkdtemp(join(base, 'lock-ended-'));
  const pid = 414141, birth = 'linux:123', directory = join(root, 'locks', hash('source-stop'));
  await writePrivateJson(join(directory, 'holder.json'), { version: 1, pid, startIdentity: birth, number: 1 });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const actualKill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => target === pid && signal === 0 ? true : actualKill(target, signal));
  let ended = false, observed!: () => void;
  const firstObservation = new Promise<void>(resolve => { observed = resolve; });
  const originalStart = processIdentity.processStartTime;
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(target => {
    if (target === pid) { observed(); return ended ? state === 'reused' ? 'linux:456' : null : birth; }
    return target === process.pid ? 'fixture-self' : originalStart(target);
  });
  const readFile = vi.mocked(fs.readFileSync).getMockImplementation()!;
  vi.mocked(fs.readFileSync).mockImplementation((...args) => {
    if (args[0] === `/proc/${pid}/stat`) {
      if (ended && state === 'unreadable') throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
      if (ended && state === 'malformed') return ' Z' as never;
      return `${pid} (pi) ${ended ? 'Z' : 'S'} ${'0 '.repeat(16)}${state === 'busy thread' ? 2 : 1} 0` as never;
    }
    return Reflect.apply(readFile, fs, args);
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  let ran = false;
  const waiting = withProcessLock(root, 'source-stop', async () => { ran = true; }, {
    identity: { pid: process.pid, startIdentity: 'fixture-self' }, timeoutMs: 500,
  }).then(() => 'acquired', error => error.code as string);
  try {
    expect(await Promise.race([firstObservation.then(() => 'observed'), waiting])).toBe('observed');
    expect(ran).toBe(false);
    ended = true;
    const result = await waiting;
    if (state !== 'reused') expect(fs.readFileSync).toHaveBeenCalledWith(`/proc/${pid}/stat`, 'utf8');
    if (state === 'zombie') {
      expect(result).toBe('acquired');
      expect(await readdir(directory)).toEqual([]);
    } else {
      expect(result).toBe('lock-owner-uncertain');
      expect(ran).toBe(false);
      expect(await readdir(directory)).toEqual(['holder.json']);
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
    await waiting;
  }
});
