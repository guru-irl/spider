// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, test } from 'vitest';
import { relativeAge, selectedSpace } from '../../assets/mods/spider-panel/data.js';

describe('selected space and age', () => {
  test('uses the active space and never guesses when there is none', () => {
    const spaces = [{ id: 'one', name: 'One', active: false }, { id: 'two', name: 'Two', active: true }];
    expect(selectedSpace(spaces)).toEqual({ id: 'two', name: 'Two' });
    expect(selectedSpace([{ id: 'one', active: false }])).toBeNull();
    expect(selectedSpace(null)).toBeNull();
  });
  test('formats relative ages', () => {
    expect(relativeAge(20000)).toBe('just now'); expect(relativeAge(4 * 60000)).toBe('4m ago');
    expect(relativeAge(3 * 3600000)).toBe('3h ago'); expect(relativeAge(2 * 86400000)).toBe('2d ago');
  });
});
