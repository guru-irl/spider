// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { hostname } from 'node:os';

export function localMachineLabel(readHostname: () => string = hostname): string {
  return readHostname().split('.')[0] || '(unknown machine)';
}
