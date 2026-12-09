// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { isPiProcessRow } from '../herdr/process-inventory.js';

test('recognizes the process title Pi actually exposes', () => {
  expect(isPiProcessRow('darwin', { title: 'pi', executable: 'node', args: 'pi' })).toBe(true);
  expect(isPiProcessRow('linux', { title: 'pi', executable: '/usr/bin/node', args: 'pi' })).toBe(true);
  expect(isPiProcessRow('linux', { title: 'node', executable: '/usr/bin/node', args: 'node unrelated.js' })).toBe(false);
});
