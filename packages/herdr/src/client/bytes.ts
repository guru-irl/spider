// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawn } from 'node:child_process';
import { invokeCli } from './cli-transport.js';
import { HerdrError } from './parse.js';

export type ExecResult = { exit: number | null; signal: string | null; stdout: Buffer; hcError?: string };

export async function invokeExecResult(
  binary: string, argv: readonly string[], env: Readonly<NodeJS.ProcessEnv>,
  options: { timeoutMs: number; maxStdout: number; stdin?: Buffer; signal?: AbortSignal },
): Promise<ExecResult> {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 600_000 ||
      !Number.isSafeInteger(options.maxStdout) || options.maxStdout < 0 || options.maxStdout > 8 * 1024 * 1024)
    throw new HerdrError('invalid-cli-deadline', 'Invalid bounded execution request');
  if (options.signal?.aborted) return { exit: null, signal: null, stdout: Buffer.alloc(0), hcError: 'cli-aborted' };
  return new Promise(resolve => {
    const child = spawn(binary, [...argv], { env: { ...env }, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32' });
    child.once('error', () => stop('spawn-error'));
    const out: Buffer[] = [], err: Buffer[] = [];
    let size = 0, errorSize = 0, failure: string | undefined;
    const stop = (reason: string) => {
      if (failure) return;
      failure = reason;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', aborted);
      try {
        if (child.pid !== undefined) {
          if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        }
      } catch { /* The group may already be gone. */ }
      // Detached descendants can outlive the group with a copy of a pipe.
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
      resolve({ exit: null, signal: null, stdout: Buffer.alloc(0), hcError: reason });
    };
    const aborted = () => stop('cli-aborted');
    const timer = setTimeout(() => stop('cli-timeout'), options.timeoutMs);
    options.signal?.addEventListener('abort', aborted, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.maxStdout) stop('reply-too-large');
      else out.push(Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = Math.max(0, 4096 - errorSize);
      if (remaining) err.push(Buffer.from(chunk.subarray(0, remaining)));
      errorSize += chunk.length;
    });
    child.stdin?.on('error', () => { if (options.stdin !== undefined) stop('stdin-error'); });
    child.once('close', (exit, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', aborted);
      if (failure) { resolve({ exit: null, signal: null, stdout: Buffer.alloc(0), hcError: failure }); return; }
      let hcError: string | undefined;
      const stderr = Buffer.concat(err).toString('utf8');
      if (errorSize > 4096 && /^\s*\{\s*"error"\s*:\s*\{/.test(stderr)) hcError = 'hc-error';
      if (errorSize <= 4096) {
        try {
          const parsed: unknown = JSON.parse(stderr);
          if (parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error && typeof parsed.error === 'object' &&
              'kind' in parsed.error && typeof parsed.error.kind === 'string') hcError = 'hc-error';
        } catch { /* The program's stderr need not be JSON. */ }
      }
      resolve({ exit, signal, stdout: Buffer.concat(out), ...(hcError ? { hcError } : {}) });
    });
    child.stdin?.end(options.stdin === undefined ? undefined : Buffer.from(options.stdin));
  });
}

export async function invokeBytes(
  binary: string,
  argv: readonly string[],
  env: Readonly<NodeJS.ProcessEnv>,
  options: { timeoutMs: number; maxBytes: number; stdin?: Buffer; signal?: AbortSignal; onStdinHandoff?: () => void },
): Promise<Buffer> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
    throw new HerdrError('invalid-byte-limit', 'Byte limit must be a nonnegative safe integer');
  }
  const input = options.stdin === undefined ? undefined : Buffer.from(options.stdin);
  return await invokeCli(binary, argv, env, options.maxBytes, input,
    { timeoutMs: options.timeoutMs, signal: options.signal, raw: true, onStdinHandoff: options.onStdinHandoff }) as Buffer;
}
