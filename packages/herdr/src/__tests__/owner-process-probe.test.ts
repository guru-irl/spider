// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import { probeOwnerProcess } from '../feed/owner-liveness.js';

vi.mock('../../../subagents/src/process-identity.js', async original => ({
  ...await original<typeof import('../../../subagents/src/process-identity.js')>(),
  processStartTime: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.mocked(processStartTime).mockReset(); });

function denySignal() {
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }); });
}

test('reads the identity of a process that cannot be signalled', async () => {
  denySignal();
  vi.mocked(processStartTime).mockReturnValue('different-start');
  expect(await probeOwnerProcess(12345)).toEqual({ kind: 'live', startIdentity: 'different-start' });
});

test('does not claim a denied process is absent when its identity is unreadable', async () => {
  denySignal();
  vi.mocked(processStartTime).mockReturnValue(null);
  expect(await probeOwnerProcess(12345)).toEqual({ kind: 'unknown' });
});
