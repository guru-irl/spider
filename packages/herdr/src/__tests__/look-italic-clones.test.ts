// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('keeps space, agent, child, pane and tab identities italic in the finished mods', async () => {
  const source = (kind: string) => readFile(new URL(`../../assets/mods/spider-${kind}/main.js`, import.meta.url), 'utf8');
  const [agents, spaces, pane, tabs] = await Promise.all(['agents', 'spaces', 'pane', 'tabs'].map(source));
  for (const code of [agents, spaces, pane, tabs]) expect(code).toContain('import { italicName }');
  expect(agents).toContain('italicName(SpiderItalicTextView, `agent-${key}`, name, idle ? t.muted : t.foreground)');
  expect(agents).toContain('italicName(SpiderItalicTextView, `child-${k.key}`');
  expect(agents).toContain('italicName(SpiderItalicTextView, `space-group-${g.id}`, g.label, t[g.status] ?? t.dim)');
  expect(agents).toContain('italicName(SpiderItalicTextView, `parked-${id}`, target.name, target.action ? t.foreground : t.dim)');
  expect(spaces).toContain('italicName(SpiderItalicTextView, `space-${w.id}`, w.name, t.foreground)');
  expect(pane).toContain('italicName(SpiderItalicTextView, `pane-name-${p.pane}`, sessionName ?? spiderName, namePill?.text ?? t.foreground)');
  expect(pane).toContain('italicName(SpiderItalicTextView, `pane-parent-${p.pane}`, spiderParent, parentPill?.text ?? t.muted ?? t.dim)');
  expect(tabs).toContain('italicName(SpiderItalicTextView, `tab-${c.id}`, name, c.active ? t.foreground : t.muted)');
});
