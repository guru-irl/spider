// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { execFile, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readlink, rename, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import type { CoreId, HcArgvClient } from '../../../herdr/src/contracts.js';
import { PANE_PACKAGE_FILES } from '../../../herdr/src/panes/package-layout.js';
import { PANE_ENDPOINT_BOOTSTRAP } from '../herdr/pane-installation.js';
import { PANE_PACKAGE_INSTALLER } from '../herdr/pane-package-installer.js';
import { readPanePackage } from '../herdr/pane-package.js';
import { createPaneRemoteRequest } from '../herdr/pane-transport.js';
import { fixtureRoot, syntheticRelease } from './herdr-pane-installation-fixture.js';

// Runs on CI artifacts. A missing bundle is an error, not a skipped proof.
test('install, real stage, bootstrap and list', async () => {
  const root = fixtureRoot(), source = join(root, 'installed-build'), socket = join(root, 's.sock');
  const active = new Map<ChildProcess, Promise<unknown>>();
  const server = createServer(connection => connection.end());
  onTestFinished(async () => {
    for (const child of active.keys()) child.kill('SIGKILL');
    await Promise.allSettled(active.values());
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const hc = join(root, 'fixture-hc');
  await writeFile(hc, `#!/bin/sh
[ "$#" -eq 3 ] && [ "$1" = server ] && [ "$2" = status ] && [ "$3" = --json ] || exit 91
printf '%s\\n' '{"version":"0.1.22","core":{"id":"fixture-core"}}'
`, { mode: 0o700 });
  await mkdir(join(root, 'herdr'), { mode: 0o700 });
  await writeFile(join(root, 'herdr/config.json'), JSON.stringify({
    mode: 'core-only', globalRoot: root, core: { binary: hc, config: join(root, 'core.toml') },
    machines: [], agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'),
  }), { mode: 0o600 });
  await mkdir(join(source, 'dist/herdr'), { recursive: true });
  const endpoint = await readFile(new URL('../../../../dist/herdr/pane-endpoint.mjs', import.meta.url));
  for (const file of PANE_PACKAGE_FILES) {
    await writeFile(join(source, file), file === 'dist/herdr/pane-endpoint.mjs' ? endpoint : file === 'package.json' ? '{}' : '// fixture\n');
  }
  const pkg = await readPanePackage(source), { packageKey } = pkg.header, { endpointDigest: digest } = pkg;
  const pushed = join(root, 'herdr/packages', packageKey), registry = join(root, 'herdr/installation.json');
  const releaseA = await syntheticRelease(root, 'a'), releaseB = await syntheticRelease(root, 'b');
  const env = {
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: root,
    HC_SOCKET: socket, HC_SESSION: 'fixture', SPIDER_GLOBAL_ROOT: root,
    SPIDER_TEST_FIXTURE_CHECKOUT: process.cwd(),
  };
  const listening = once(server, 'listening');
  server.listen(socket);
  await listening;

  function run(argv: readonly string[], options: { stdin?: Buffer; modules?: string; timeoutMs: number; maxBytes: number }) {
    let child!: ChildProcess;
    let inputError: Error | undefined;
    const result = new Promise<{ status: number; stdout: Buffer; stderr: string }>((resolve, reject) => {
      child = execFile(argv[0], argv.slice(1), {
        cwd: root, env: { ...env, ...(options.modules ? { SPIDER_PANE_MODULES: options.modules } : {}) },
        encoding: 'buffer', timeout: options.timeoutMs, maxBuffer: options.maxBytes,
      }, (error, stdout, stderr) => {
        if (inputError) { reject(inputError); return; }
        const status = error ? error.code : 0;
        if (typeof status !== 'number') { reject(error); return; }
        resolve({ status, stdout, stderr: stderr.toString('utf8') });
      });
      child.stdin?.on('error', error => { inputError = error; });
      child.stdin?.end(options.stdin);
    });
    active.set(child, result);
    return result.finally(() => active.delete(child));
  }

  const calls: string[] = [];
  const install = async (modules: string) => {
    calls.push('installer');
    const result = await run([process.execPath, '-e', PANE_PACKAGE_INSTALLER, root, packageKey], {
      stdin: pkg.stdin, modules, timeoutMs: 20_000, maxBytes: 4096,
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout.toString('utf8'));
  };
  const coreId = 'fixture-core' as CoreId;
  const route = { on: coreId, coreId, nodePath: process.execPath, globalRoot: root };
  const machine = { key: 'source.invalid', alias: 'source.invalid', label: 'source.invalid', coreId, machineId: null, state: 'connected' as const };
  const request = createPaneRemoteRequest({ buildDigest: digest, resolveMachine: async () => route,
    exec: async (on: Parameters<HcArgvClient['exec']>[0], argv: Parameters<HcArgvClient['exec']>[1], options: Parameters<HcArgvClient['exec']>[2]) => {
      expect(on).toBe(coreId);
      expect(argv.slice(0, 5)).toEqual(['/usr/bin/env', `SPIDER_GLOBAL_ROOT=${root}`, process.execPath, '-e', PANE_ENDPOINT_BOOTSTRAP]);
      expect(options?.stdin).toBeUndefined();
      calls.push(JSON.parse(argv.at(-1)!).op);
      const result = await run(argv, { timeoutMs: options?.timeoutMs ?? 5000, maxBytes: options?.maxBytes ?? 4096 });
      if (result.status !== 0) throw new HerdrError('cli-exit', 'Fixture endpoint refused', { stderr: result.stderr });
      return result.stdout;
    },
  });
  const list = { version: 1, op: 'list', cursor: null } as const;
  const page = { version: 1, op: 'list', page: { version: 1, rows: [], next: null, complete: true } };
  const handshake = { version: 1, op: 'handshake', protocol: 1, buildDigest: digest } as const;
  const renewViewers = { version: 1, op: 'renew-viewers', leases: [] } as const;
  const raw = (value: typeof list | typeof handshake | typeof renewViewers) => run([process.execPath, '-e', PANE_ENDPOINT_BOOTSTRAP, digest, '1', JSON.stringify(value)], {
    timeoutMs: 5000, maxBytes: 4096,
  });
  expect(await install(releaseA.modules)).toEqual({ ok: true, packageKey, endpointDigest: digest, reused: false, pruned: 0 });
  expect(JSON.parse(await readFile(registry, 'utf8'))).toEqual({
    version: 1, packageRoot: pushed, endpoint: { digest, protocol: 1, file: `endpoints/pane-endpoint-${digest}.mjs` },
  });
  await expect(request(machine, list)).resolves.toEqual(page);
  expect(calls).toEqual(['installer', 'handshake', 'list']);

  const inode = (await stat(join(pushed, 'dist/herdr/pane-endpoint.mjs'))).ino;
  // A dangling package link must not let the proof use the checkout's modules.
  for (const name of ['better-sqlite3', 'sqlite-vec']) {
    const fallback = join(root, 'node_modules', name);
    await mkdir(fallback, { recursive: true });
    await writeFile(join(fallback, 'package.json'), JSON.stringify({ main: './index.js' }));
    await writeFile(join(fallback, 'index.js'), `throw new Error(${JSON.stringify(`Unexpected parent dependency: ${name}`)});\n`);
  }
  await rename(dirname(releaseA.modules), join(root, 'retired-release'));
  const admitted = await raw(handshake);
  expect(admitted.status, admitted.stderr).toBe(0);
  expect(JSON.parse(admitted.stdout.toString('utf8'))).toEqual(handshake);
  for (const value of [list, renewViewers]) {
    const stale = await raw(value);
    expect(stale.status, `${value.op}: ${stale.stderr}`).toBe(1);
    expect(stale.stdout).toHaveLength(0);
    expect(JSON.parse(stale.stderr)).toEqual({ code: 'pane-endpoint-stale' });
  }

  expect(await install(releaseB.modules)).toEqual({ ok: true, packageKey, endpointDigest: digest, reused: true, pruned: 0 });
  expect(await readlink(join(pushed, 'node_modules'))).toBe(releaseB.modules);
  expect((await stat(join(pushed, 'dist/herdr/pane-endpoint.mjs'))).ino).toBe(inode);
  await expect(request(machine, list)).resolves.toEqual(page);
});
