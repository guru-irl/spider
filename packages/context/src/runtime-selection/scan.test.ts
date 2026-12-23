// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PolyglotExecutor } from '../executor.js';

// Runtime discovery must not depend on the user's PATH or home at import time.
const environment = vi.hoisted(() => {
  const windows = process.platform === 'win32', system = process.env.SystemRoot ?? 'C:\\Windows';
  const home = `${process.cwd()}/.spider/scratch/runtime-selection/empty-home`;
  const bin = process.execPath.slice(0, Math.max(process.execPath.lastIndexOf('/'), process.execPath.lastIndexOf('\\')));
  const values = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    PATH: [bin, ...(windows ? [`${system}\\System32`] : [])].join(windows ? ';' : ':'),
    SHELL: windows ? `${system}\\System32\\cmd.exe` : '/bin/sh' };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  return { values, previous };
});
beforeEach(() => { Object.assign(process.env, environment.values); });
afterEach(() => { for (const [key, value] of Object.entries(environment.previous)) {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
} });

function projectFixture(onTestFinished: (cleanup: () => void) => void) {
  const parent = join(process.cwd(), '.spider', 'scratch', 'runtime-selection');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { projectRoot: root, project: { projectKey: root, realPath: root, cwd: root, worktreeRoot: root,
    dbPath: join(root, 'runs.db'), repoDbPath: join(root, 'repo.db'), stateRoot: join(root, '.spider'), storage: 'native' as const } };
}

it('runs shell commands without probing unrelated language runtimes', async ({ onTestFinished }) => {
  const project = projectFixture(onTestFinished);
  const calls: string[] = [], original = childProcess.execSync;
  const spy = vi.spyOn(childProcess, 'execSync').mockImplementation(((command: string, ...args: unknown[]) => {
    calls.push(command);
    return Reflect.apply(original, childProcess, [command, ...args]);
  }) as typeof childProcess.execSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const executor = new PolyglotExecutor(project);
  const result = await executor.execute({ language: 'shell', code: 'echo runtime-ok' });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('runtime-ok');
  expect(calls.filter(command => /\b(bun|tsx|ts-node|python3?|ruby|go|rustc|php|perl|Rscript|elixir|dotnet-script)\b/i.test(command))).toEqual([]);
  const shellProbeCount = calls.length;
  expect((await executor.execute({ language: 'shell', code: 'echo again' })).stdout).toContain('again');
  expect(calls.length).toBe(shellProbeCount);
  expect((await executor.execute({ language: 'javascript', code: 'console.log("javascript-ok")' })).stdout).toContain('javascript-ok');
  expect(calls.filter(command => /\b(python3?|ruby|go|rustc|php|perl|Rscript|elixir|dotnet-script)\b/i.test(command))).toEqual([]);
});

it('honours an explicitly unavailable injected runtime', async ({ onTestFinished }) => {
  const runtimes = { javascript: null, typescript: null, python: null, shell: 'sh', ruby: null, go: null, rust: null,
    php: null, perl: null, r: null, elixir: null, csharp: null };
  const executor = new PolyglotExecutor({ ...projectFixture(onTestFinished), runtimes });
  await expect(executor.execute({ language: 'javascript', code: 'console.log(1)' })).rejects.toThrow('No JavaScript runtime available');
  await expect(executor.execute({ language: 'python', code: 'print(1)' })).rejects.toThrow('No Python runtime available');
});
