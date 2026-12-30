// SPDX-License-Identifier: MIT
import { expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, open, rm, symlink, rename } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { installSshShim } from './shim.js';

test.each(['darwin', 'win32'] as const)('reinstall leaves an already-open %s shim intact', async platform => {
  const root = await mkdtemp(resolve('.spider/scratch/shim-atomic-'));
  const ssh = join(root, 'real-ssh');
  await writeFile(ssh, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const options = { platform, platformCheck: () => ({ ok: true }), shimDirectory: join(root, 'bin'), realSshBinary: ssh,
    shimProgram: join(root, 'first.mjs'), cacheDescriptor: { path: join(root, 'cache.json'), identity: { coreId: 'isolated' as never, sessionNamespace: 'isolated', socket: join(root, 'core.sock') } } };
  let reader;
  try {
    await mkdir(options.shimDirectory);
    await installSshShim(options);
    reader = await open(join(options.shimDirectory, platform === 'win32' ? 'ssh.cmd' : 'ssh'));
    const before = await reader.readFile('utf8');
    await installSshShim({ ...options, shimProgram: join(root, 'second.mjs') });
    const buffer = Buffer.alloc(Buffer.byteLength(before));
    await reader.read(buffer, 0, buffer.length, 0);
    expect(buffer.toString()).toBe(before);
  } finally { await reader?.close(); await rm(root, { recursive: true, force: true }); }
});

test('POSIX shim uses the enrolled Node after a bin switch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shim-path-'));
  try {
    const first = join(root, 'first'), second = join(root, 'second'), link = join(root, 'node-bin');
    await mkdir(first); await mkdir(second);
    for (const [bin, label] of [[first, 'first'], [second, 'second']])
      await writeFile(join(bin, 'node'), `#!/bin/sh\nprintf '${label}\\n'\nexec '${process.execPath}' "$@"\n`, { mode: 0o700 });
    await symlink(first, link);
    const ssh = join(root, 'real-ssh'), program = join(root, 'shim.mjs');
    await writeFile(ssh, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await writeFile(program, 'process.stdout.write(process.argv.slice(2).join(" "))');
    const options = { platform: 'darwin' as const, shimDirectory: join(root, 'bin'), realSshBinary: ssh,
      nodePath: join(link, 'node'), shimProgram: program, cacheDescriptor: { path: join(root, 'cache.json'), identity: { coreId: 'isolated' as never, sessionNamespace: 'isolated', socket: join(root, 'core.sock') } } };
    await installSshShim(options);
    await symlink(second, join(root, 'next')); await rename(join(root, 'next'), link); await rm(first, { recursive: true });
    expect(execFileSync(join(options.shimDirectory, 'ssh'), ['host.invalid'], { encoding: 'utf8' })).toBe('second\n--ssh-shim host.invalid');
  } finally { await rm(root, { recursive: true, force: true }); }
});
