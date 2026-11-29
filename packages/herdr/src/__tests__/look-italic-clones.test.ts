// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import patchSet from '../../assets/look/patches.json' with { type: 'json' };
import crossMachine from '../../assets/look/cross-machine-patches.json' with { type: 'json' };
import { applyLookPatches, type HerdrClones, type LookPatchSet } from '../look/patches.js';
import { loadSpacesAFiles, type SpacesAVersion } from './spaces-a-fixture.js';
import { replaySpacesBRecipe } from './spaces-b-fixture.js';

it('keeps space, agent, child, pane and tab identities italic across releases', async () => {
  const helper = await import('../look/sharp-icons.js');
  expect(typeof (helper as any).italicizeClone).toBe('function');
  if (typeof (helper as any).italicizeClone !== 'function') return;
  const italicize = (helper as any).italicizeClone as (source: string, mod: string) => string;
  const clones = {} as HerdrClones, fixture = process.env.SPIDER_HERDR_MOD_FIXTURE!;
  for (const kind of ['agents', 'spaces', 'pane', 'tabs', 'workspace-chrome'] as const) clones[kind] = {
    name: `spider-${kind}`, clonedFrom: { name: kind, version: '0.1.12' }, files: {
      'main.js': await readFile(join(fixture, kind, 'main.js'), 'utf8'), 'mod.json': await readFile(join(fixture, kind, 'mod.json'), 'utf8'),
    },
  };
  const first = await applyLookPatches(clones, patchSet as LookPatchSet);
  const stage = (helper as any).stageItalicNames;
  expect(typeof stage).toBe('function');
  if (typeof stage !== 'function') return;
  const staged = ['agents', 'spaces', 'pane', 'tabs'].map(kind => ({ path: `/fixture/mods/spider-${kind}/main.js`, bytes: Buffer.from(first[kind as 'agents' | 'spaces' | 'pane' | 'tabs'].files['main.js']!) }));
  stage(staged, '/fixture/mods');
  expect(staged.every(file => file.bytes.toString().includes('import { italicName }'))).toBe(true);
  for (const version of ['0.1.12', '0.1.13', '0.1.16', '0.1.18'] as const) {
    const later = version === '0.1.12' ? null : replaySpacesBRecipe(version as SpacesAVersion, loadSpacesAFiles(version as SpacesAVersion), crossMachine.versions[version] as any);
    const source = (kind: 'agents' | 'spaces' | 'pane' | 'tabs') => italicize(later ? later[kind]!['main.js']! : first[kind].files['main.js']!, kind);
    const agents = source('agents'), spaces = source('spaces'), pane = source('pane'), tabs = source('tabs');
    for (const [kind, code] of Object.entries({ agents, spaces, pane, tabs })) {
      const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: code, encoding: 'utf8' });
      expect.soft(checked.status, `${version} ${kind}: ${checked.stderr}`).toBe(0);
    }
    expect.soft(agents, version).toContain('italicName(SpiderItalicTextView, `agent-${key}`, name, idle ? t.muted : t.foreground)');
    expect.soft(agents, version).toContain('italicName(SpiderItalicTextView, `child-${k.key}`');
    expect.soft(spaces, version).toContain('italicName(SpiderItalicTextView, `space-${w.id}`, w.name, t.foreground)');
    expect.soft(pane, version).toContain('italicName(SpiderItalicTextView, `pane-name-${p.pane}`, sessionName ?? spiderName, namePill?.text ?? t.foreground)');
    expect.soft(pane, version).toContain('italicName(SpiderItalicTextView, `pane-parent-${p.pane}`, spiderParent, parentPill?.text ?? t.muted ?? t.dim)');
    expect.soft(tabs, version).toContain('italicName(SpiderItalicTextView, `tab-${c.id}`, name, c.active ? t.foreground : t.muted)');
    expect.soft(agents, version).toContain('.child(machine)');
    expect.soft(agents, version).toContain('italicName(SpiderItalicTextView, `space-group-${g.id}`, g.label, t[g.status] ?? t.dim)');
    if (version !== '0.1.12') expect.soft(agents, version).toContain('italicName(SpiderItalicTextView, `parked-${id}`, target.name, target.action ? t.foreground : t.dim)');
  }
});
