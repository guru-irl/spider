// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { usePlatform } from '../../../herdr/src/__tests__/fake-platform.js';
import { mountedFixture } from './herdr-wiring-fixture.js';

test.each(['other', 'broken'] as const)('Herdr starts with a %s Node link', async kind => {
  usePlatform('darwin');
  const f = await mountedFixture('fake', 'tui', true, false, true, false, true, false, false, true, undefined, {
    allowMissingFeed: true,
    beforeStart: async h => {
      await chmod(h.directories.global, 0o700);
      const bin = join(h.root, 'new-bin'); await mkdir(bin);
      if (kind === 'other') await writeFile(join(bin, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o700 });
      await symlink(bin, join(h.directories.global, 'node-bin'));
    },
  });
  try {
    expect(f.mount.enabled()).toBe(true);
    expect(f.owner).not.toBeNull(); expect(f.feed).not.toBeNull();
    expect(f.mount.execution().remote).toBeDefined();
    expect(f.registrations.tools).toContain('bash'); expect(f.registrations.shortcuts).toHaveLength(5);
    const wrapper = join(f.shimDirectory!, 'ssh');
    if (kind === 'other') {
      // A prior session has published the shared wrapper; this older Pi writes last.
      await writeFile(wrapper, 'previous session wrapper\n');
      await f.emit('session_shutdown', { reason: 'reload' });
      await f.emit('session_start', { reason: 'startup' });
      expect(await readFile(wrapper, 'utf8')).toContain(`exec '${join(f.config.globalRoot, 'node-bin/node')}'`);
    } else {
      expect(await readFile(wrapper, 'utf8')).toContain(`exec '${process.execPath}'`);
    }
  } finally { await f.close(); vi.unstubAllEnvs(); }
}, 30_000);
