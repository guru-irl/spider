// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const helper = resolve('packages/herdr/assets/shared/italic.js');
it('renders identity text as italic without interpreting its contents as HTML', async () => {
  expect(existsSync(helper)).toBe(true);
  if (!existsSync(helper)) return;
  const { italicName } = await import('../../assets/shared/italic.js');
  const fake = { html: (id: string, html: string) => {
    const result = { id, html, selectable: true, scrollable: true, clipped: false, nowrap: false, color: null as string | null,
      select(value: boolean) { this.selectable = value; return this; },
      scroll(value: boolean) { this.scrollable = value; return this; },
      clip() { this.clipped = true; return this; } };
    return { selectable(value: boolean) { result.select(value); return this; }, scrollable(value: boolean) { result.scroll(value); return this; },
      min_w() { return this; }, overflow_hidden() { result.clip(); return this; }, whitespace_nowrap() { result.nowrap = true; return this; }, text_color(value: string) { result.color = value; return this; }, snapshot: result };
  } };
  const view = italicName(fake, 'session-1', '<a href="x">Ada & Bob</a>', '#888888');
  expect(view.snapshot).toEqual({ id: 'session-1', html: '<i>&lt;a href=&quot;x&quot;&gt;Ada &amp; Bob&lt;/a&gt;</i>', selectable: false, scrollable: false, clipped: true, nowrap: true, color: '#888888', select: expect.any(Function), scroll: expect.any(Function), clip: expect.any(Function) });
});
