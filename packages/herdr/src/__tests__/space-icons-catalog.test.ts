// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { SPACE_ICON_CATALOG, SPACE_ICON_IDS as catalogIds } from '../../assets/space-icons/catalog.js';
import { SPACE_ICON_IDS, spaceIconPath } from '../../assets/shared/look.js';

const asset = (path: string) => new URL(`../../assets/space-icons/${path}`, import.meta.url);

it('ships 200 searchable monochrome SVGs and the Lucide and Feather license text', () => {
  const ids = SPACE_ICON_CATALOG.map(({ id }: { id: string }) => id);
  expect(ids).toHaveLength(200);
  expect(new Set(ids).size).toBe(200);
  expect(readdirSync(asset('icons')).sort()).toEqual(ids.map((id: string) => `${id}.svg`).sort());
  expect([...catalogIds]).toEqual(ids);
  expect([...SPACE_ICON_IDS]).toEqual(ids);

  for (const { id, tags } of SPACE_ICON_CATALOG) {
    expect(id).toMatch(/^[a-z0-9-]+$/);
    expect(tags.length).toBeGreaterThan(0);
    const svg = readFileSync(asset(`icons/${id}.svg`), 'utf8');
    for (const attribute of ['xmlns="http://www.w3.org/2000/svg"', 'width="24"', 'height="24"', 'viewBox="0 0 24 24"', 'fill="none"', 'stroke="currentColor"', 'stroke-width="2"', 'stroke-linecap="round"', 'stroke-linejoin="round"']) {
      expect(svg, id).toContain(attribute);
    }
    expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', ''), id).not.toMatch(/<!--|\bclass\s*=|<script|https?:\/\/|\b(?:href|on\w+)\s*=|url\s*\(/i);
  }

  const license = readFileSync(asset('LICENSE-LUCIDE.txt'), 'utf8');
  expect(license).toContain('ISC License');
  expect(license).toContain('The MIT License (MIT)');
});

it('resolves only curated icon IDs and keeps each caller’s geometric fallback', () => {
  const identities = new Map([['s1', { shape: 'diamond' }]]);
  expect(spaceIconPath('s1', identities, { s1: 'rocket' })).toBe('mods/spider-space-icons/icons/rocket.svg');
  for (const invalid of [undefined, null, [], 42, {}, { s1: null }, { s1: 'unknown' }, { s1: '../chrome/x' }]) {
    expect(spaceIconPath('s1', identities, invalid)).toBe('mods/spider-agents/space-diamond.svg');
  }
  expect(spaceIconPath('missing', identities, null, { fallbackMod: 'spider-picker' })).toBe('mods/spider-picker/space-triangle.svg');
});
