// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { sessionHolderEvidence } from '../herdr/process-inventory.js';

test('matches only selected candidates that name or hold the session file', () => {
  const file = '/fixture/session one.jsonl';
  const rows = ` 123 pi --session ${file}\n 456 pi --session /fixture/other.jsonl\n 789 pi --session ${file}-other\n`;
  expect(sessionHolderEvidence(file, [123, 456, 789], rows, [456, 999])).toEqual([123, 456]);
});

test('matches an exact session ID named by an unrecorded process', () => {
  expect(sessionHolderEvidence('/fixture/selected.jsonl', [123, 456], ' 123 pi --session-id selected\n 456 pi --session-id selected-other\n', [], 'selected')).toEqual([123]);
});

test('unrelated process arguments and file holders do not block the selection', () => {
  expect(sessionHolderEvidence('/fixture/selected.jsonl', [123], ' 123 pi --session /fixture/other.jsonl\n', [456])).toEqual([]);
});
