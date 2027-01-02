// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHerdrHarness } from './testutil.js';

const recorder = fileURLToPath(new URL('../../e2e/fixtures/hc-record.mjs', import.meta.url));
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }

it.each(['SIGTERM', 'SIGALRM'])('ends the real hc when %s arrives right after its start', async expectedSignal => {
  const h = await createHerdrHarness('fake'); await h.start();
  const pidFile = join(h.root, 'real.pid'), real = join(h.root, 'real-hc'), preload = join(h.root, 'stop-after-spawn.mjs');
  await writeFile(real, '#!/bin/sh\nexec sleep 20\n'); await chmod(real, 0o700);
  await writeFile(preload, `import childProcess from 'node:child_process'; import { writeFileSync } from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const { spawn } = childProcess;
childProcess.spawn = (...args) => { const child = spawn(...args); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); process.kill(process.pid, ${JSON.stringify(expectedSignal)}); return child; };
syncBuiltinESMExports();
`);
  const wrapper = spawn(process.execPath, ['--import', preload, recorder, 'events', '--json'], { stdio: 'ignore',
    env: { ...h.localEnv, HC_RECORD_LOG: join(h.root, 'records.jsonl'), HC_REAL_BINARY: real } });
  let pid = 0;
  try {
    const [, signal] = await once(wrapper, 'exit') as [number | null, string | null];
    pid = Number(await readFile(pidFile, 'utf8')); h.trackProcess(pid, 'real hc');
    expect(signal).toBe(expectedSignal);
    expect(alive(pid)).toBe(false);
  } finally {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    await h.close(); expect(await h.remainingOwnedResources()).toEqual([]);
  }
}, 10_000);
