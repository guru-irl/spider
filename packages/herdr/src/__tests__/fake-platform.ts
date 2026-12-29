// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { onTestFinished } from 'vitest';

export function usePlatform(platform: NodeJS.Platform): void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  onTestFinished(() => { Object.defineProperty(process, 'platform', original); });
}
