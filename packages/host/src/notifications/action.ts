// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { stripVTControlCharacters } from 'node:util';
import { scrubSecrets } from '@spider/memory';

export function cleanNotificationText(message: string): string {
  return scrubSecrets(stripVTControlCharacters(message).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g, ' ')).text.trim();
}
