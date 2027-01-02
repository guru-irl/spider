// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
// Bounded process transport for JSON and raw byte replies.
import { spawn } from 'node:child_process';
import { HerdrError, parseJson, object, text } from './parse.js';
import { cliReplyByteLimit, SINGLE_REPLY_BYTES } from './limits.js';

export interface CliRequestOptions {
  timeoutMs?: number; signal?: AbortSignal; raw?: boolean; strictInput?: boolean;
  onStdinHandoff?: () => void;
  processObserver?: { started(pid: number): void; exited(pid: number): void };
}

export function hcErrorContext(argv: readonly string[]): { command?: string; address?: string } {
  const command = argv[0];
  switch (command) {
    case 'get': case 'read': case 'kill': case 'rm': case 'label': case 'keep': case 'send': {
      let index = 1;
      if (command === 'send') {
        while (argv[index] === '--json' || argv[index] === '--force') index++;
      }
      const address = argv[index];
      return address && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,255})?$/.test(address)
        ? { command, address } : { command };
    }
    // These commands do not address an existing terminal. Do not inspect their operands.
    case 'run': case 'server': case 'machine': case 'file': case 'exec': case 'ls': return { command };
    default: return {};
  }
}

export async function invokeCli(binary: string, argv: readonly string[], env: Readonly<NodeJS.ProcessEnv>, maxBytes: number = cliReplyByteLimit(argv), input?: Buffer, options: CliRequestOptions = {}): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) throw new HerdrError('invalid-cli-deadline', 'CLI deadline must be a finite nonnegative timer duration');
  if (options.signal?.aborted) throw new HerdrError('cli-aborted', 'CLI request aborted');
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...argv], { env: { ...env }, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    child.once('error', error => stop(new HerdrError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing-hc' : 'spawn-error', error.message, { pid: child.pid })));
    if (child.pid !== undefined) { try { options.processObserver?.started(child.pid); } catch { /* Observation must not change transport cleanup. */ } }
    const stdout: Buffer[] = []; const stderr: Buffer[] = []; let size = 0; let errorSize = 0; let failure: HerdrError | null = null;
    let finished = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined, reapTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => { clearTimeout(deadline); clearTimeout(killTimer); clearTimeout(reapTimer); options.signal?.removeEventListener('abort', aborted); };
    const stop = (error: HerdrError) => {
      if (finished || failure) return;
      failure = error;
      clearTimeout(deadline);
      if (child.pid !== undefined) child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.pid !== undefined) child.kill('SIGKILL');
        reapTimer = setTimeout(() => {
          finished = true; cleanup();
          reject(new HerdrError(error.code, error.message, { pid: child.pid, timeoutMs, unreaped: true }));
        }, 2000);
      }, 1000);
    };
    const aborted = () => stop(new HerdrError('cli-aborted', 'CLI request aborted', { pid: child.pid, timeoutMs }));
    const deadline = setTimeout(() => stop(new HerdrError('cli-timeout', `CLI request exceeded ${timeoutMs} ms`, { pid: child.pid, timeoutMs })), timeoutMs);
    options.signal?.addEventListener('abort', aborted, { once: true });
    const overflow = (limit: number, source: 'reply' | 'error-output') => stop(new HerdrError('reply-too-large', `CLI reply exceeded its byte limit (${limit} bytes)`, { pid: child.pid, limit, source }));
    child.stdout?.on('data', (bytes: Buffer) => { if (failure) return; size += bytes.length; if (size > maxBytes) overflow(maxBytes, 'reply'); else stdout.push(bytes); });
    const stderrLimit = options.raw ? SINGLE_REPLY_BYTES : Math.min(maxBytes, SINGLE_REPLY_BYTES);
    child.stderr?.on('data', (bytes: Buffer) => { if (failure) return; errorSize += bytes.length; if (errorSize > stderrLimit) overflow(stderrLimit, 'error-output'); else stderr.push(bytes); });
    child.once('close', (code, signal) => {
      if (finished) return;
      if (child.pid !== undefined) { try { options.processObserver?.exited(child.pid); } catch { /* Missing evidence stays unknown. */ } }
      finished = true; cleanup();
      if (failure) { reject(failure); return; }
      if (code !== 0) {
        if (options.raw) {
          const bytes = Buffer.concat(stderr);
          try {
            const kind = text(object(object(parseJson(bytes)).error).kind);
            if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(kind)) throw new Error('Invalid error kind');
            reject(new HerdrError(kind, `Remote execution failed (${kind})`, { exitCode: code, signal }));
          } catch {
            reject(new HerdrError('cli-exit', `CLI exited with ${code ?? signal}`, { exitCode: code, signal, stderr: bytes.subarray(0, 4096).toString('utf8') }));
          }
          return;
        }
        try {
          const error = object(object(parseJson(Buffer.concat(stderr))).error);
          reject(new HerdrError(text(error.kind), text(error.message), { exitCode: code, signal, hint: error.hint, ...hcErrorContext(argv) }));
        } catch { reject(new HerdrError('cli-exit', `CLI exited with ${code ?? signal}`, { exitCode: code, signal, stderr: Buffer.concat(stderr).toString('utf8'), stdout: Buffer.concat(stdout).toString('utf8') })); }
        return;
      }
      if (options.raw) { resolve(Buffer.concat(stdout)); return; }
      try { resolve(parseJson(Buffer.concat(stdout))); } catch (e) { reject(e); }
    });
    child.stdin?.on('error', () => {
      if ((options.raw || options.strictInput) && input !== undefined) stop(new HerdrError('stdin-error', 'CLI could not receive the complete request', { pid: child.pid }));
    });
    if (input !== undefined && options.onStdinHandoff) {
      const handoff = options.onStdinHandoff;
      let spawned = false, inputFinished = false;
      const reportHandoff = () => {
        if (spawned && inputFinished) {
          try { handoff(); } catch { /* Observation must not change transport cleanup. */ }
        }
      };
      child.once('spawn', () => { spawned = true; reportHandoff(); });
      child.stdin?.once('finish', () => { inputFinished = true; reportHandoff(); });
    }
    child.stdin?.end(input);
  });
}
