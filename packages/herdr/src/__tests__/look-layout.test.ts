// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildGlassLayout } from '../look/layout.js';
import { composite, contrastRatio } from '../look/contrast.js';
import theme from '../../assets/themes/spider-glass.json' with { type: 'json' };

const layouts = new URL('./fixtures/herdr-0.1.12/layouts/', import.meta.url);
const names = { agents: 'spider-agents', spaces: 'spider-spaces', pane: 'spider-pane', tabs: 'spider-tabs', spider: 'spider-panel', chrome: 'spider-chrome', bodyFont: 'CaskaydiaCove Nerd Font' };
async function source(): Promise<any> {
  return JSON.parse(await readFile(new URL('main.json', layouts), 'utf8'));
}
function nodes(node: any): any[] {
  return [node, ...(node.children ?? []).flatMap(nodes)];
}

describe('generated glass layout', () => {
  it('adds extension blocks after the spider block and only when the rail is enabled', async () => {
    const stock = await source();
    const railEntries = [
      { mod: 'notes-panel', name: 'Notes', icon: 'icons/notes.svg', props: { section: 'work' }, badge: '~/notes-count.json' },
      { mod: 'reading-panel', name: 'Reading', icon: 'book.svg' },
    ];
    const layout = nodes(buildGlassLayout(stock, { ...names, rail: 'spider-rail', railEntries, props: { rail: { modId: 'spider-rail' } } }));
    expect(layout.find(node => node.id === 'panel-body').children.slice(-3)).toEqual([
      { id: 'spider', type: 'block', content: { mod: 'spider-panel', props: { rail: true } } },
      { id: 'ext-notes-panel', type: 'block', content: { mod: 'notes-panel', props: { section: 'work' } } },
      { id: 'ext-reading-panel', type: 'block', content: { mod: 'reading-panel' } },
    ]);
    expect(layout.find(node => node.id === 'notification-rail').content.props).toEqual({ modId: 'spider-rail', entries: [
      { id: 'ext-notes-panel', name: 'Notes', icon: 'mods/notes-panel/icons/notes.svg', badge: '~/notes-count.json' },
      { id: 'ext-reading-panel', name: 'Reading', icon: 'mods/reading-panel/book.svg' },
    ] });
    expect(buildGlassLayout(stock, { ...names, railEntries })).toEqual(buildGlassLayout(stock, names));
  });

  it('rebuilds the registered blocks from stock, updating and removing without duplicates', async () => {
    const stock = await source(), config = { ...names, rail: 'spider-rail' };
    const entry = { mod: 'notes-panel', name: 'Notes', icon: 'notes.svg' };
    const first = buildGlassLayout(stock, { ...config, railEntries: [entry] });
    expect(buildGlassLayout(stock, { ...config, railEntries: [entry] }, first)).toEqual(first);
    const edited = buildGlassLayout(stock, { ...config, railEntries: [{ ...entry, name: 'Work notes', props: { section: 'work' } }] }, first);
    expect(nodes(edited).filter(node => node.id === 'ext-notes-panel')).toEqual([
      { id: 'ext-notes-panel', type: 'block', content: { mod: 'notes-panel', props: { section: 'work' } } },
    ]);
    expect(nodes(edited).find(node => node.id === 'notification-rail').content.props.entries[0].name).toBe('Work notes');
    expect(buildGlassLayout(stock, { ...config, railEntries: [] }, edited)).toEqual(buildGlassLayout(stock, config));
    expect(nodes(buildGlassLayout(stock, config)).find(node => node.id === 'notification-rail').content.props).toEqual({});
  });

  it('keeps unrelated dock blocks and targets Reports instead of removed selections', async () => {
    const stock = await source(), body = nodes(stock).find(node => node.id === 'panel-body');
    const custom = { id: 'notes', type: 'block', content: { mod: 'notes' } };
    body.children.push(custom);
    const reports = { modId: 'spider-reports', nodePath: '/node', cliPath: '/cli.mjs' };
    const build = () => nodes(buildGlassLayout(stock, { ...names, rail: 'spider-rail', props: { reports } })).find(node => node.id === 'panel-body');
    for (const active of ['files', 'changes', 'notes']) {
      body.active = active;
      const result = build();
      expect(result.active).toBe(active === 'notes' ? active : 'reports');
      expect(result.children).toEqual([{ id: 'reports', type: 'block', content: { mod: 'spider-reports', props: reports } }, custom, expect.objectContaining({ id: 'spider' })]);
    }
    body.children.push({ id: 'reports', type: 'block', content: { mod: 'other' } });
    expect(build).toThrow(/stage from current main/);
  });

  it('rejects a reserved extension ID in the source layout', async () => {
    const stock = await source();
    stock.children.push({ id: 'ext-notes-panel', type: 'block', content: { mod: 'notes-panel' } });
    expect(() => buildGlassLayout(stock, { ...names, rail: 'spider-rail' })).toThrow(/stage from current main/);
  });
  it('defaults explicit terminal cell backgrounds to 60% opacity', async () => {
    expect(buildGlassLayout(await source(), { ...names, release: '0.1.18' }).cell_background_opacity).toBe(0.6);
  });

  it('keeps an explicit cell background opacity of zero', async () => {
    const layout = { ...await source(), cell_background_opacity: 0 };
    expect(buildGlassLayout(layout, { ...names, release: '0.1.18' }).cell_background_opacity).toBe(0);
  });

  it.each(['0.1.13', '0.1.16', '0.1.18'])('keeps the tab block transparent and overlays opaque on %s', async release => {
    const result = buildGlassLayout(await source(), { ...names, release });
    expect.soft(result.colors).toMatchObject({ popover: '#161618', surface: '#161618' });
    expect.soft(nodes(result).find(node => node.id === 'tabs')).not.toHaveProperty('background');
  });

  it('defaults the UI to CaskaydiaCove while preserving an explicit override', async () => {
    const { bodyFont: _bodyFont, ...defaults } = names;
    expect(buildGlassLayout(await source(), defaults).ui_font).toBe('CaskaydiaCove Nerd Font');
    expect(buildGlassLayout(await source(), { ...defaults, bodyFont: 'Custom Face' }).ui_font).toBe('Custom Face');
  });

  it.each([true, false])('uses the 0.1.18 shared glass gradient and keeps pane outlines with blur=%s', async windowBlur => {
    const input = JSON.parse(await readFile(new URL('./fixtures/herdr-0.1.18/layouts/main.json', import.meta.url), 'utf8'));
    const result = buildGlassLayout(input, { ...names, release: '0.1.18', windowBlur });
    expect.soft(result.window_blur).toBe(windowBlur ? true : undefined);
    expect.soft(result.background).toEqual({ gradient: ['#18181ab3', '#22201eb3'], angle: 176 });
    expect.soft(result.colors).toMatchObject({ background: '#00000000', canvas: '#00000000', chrome: '#00000000', hover: '#ffffff12', selected: '#ffffff14', raised: '#ffffff1c' });
    expect.soft(result.terminal_opacity).toBe(0);
    expect.soft(nodes(result).find(node => node.id === 'sidebar').background).toBe('#00000000');
    expect.soft(nodes(result).find(node => node.id === 'tabs')).not.toHaveProperty('background');
    expect.soft(nodes(result).find(node => node.id === 'panel')).toMatchObject({ background: '#16161833', border: { width: 1, color: '#58585b' } });
    const main = nodes(result).find(node => node.content?.tab === 'active');
    expect.soft(main.border).toEqual({ width: 0.5, color: '#58585b' });
    expect.soft(main.content.pane).toMatchObject({ background: '#16161833', border: { width: 0.5, color: '#58585b' }, focus: { width: 0.5, color: 'accent' } });
  });

  it('defaults to neutral window blur only for 0.1.16 and retains readable translucent chrome', async () => {
    const input = await source();
    const result = buildGlassLayout(input, { ...names, release: '0.1.16' });
    expect(result.window_blur).toBe(true);
    expect(result.background).toBe('#16161800');
    expect(result.colors).toMatchObject({ canvas: '#16161800', chrome: '#16161899' });
    expect(nodes(result).find(node => node.id === 'sidebar').background).toBe('#161618fa');
    const panel = nodes(result).find(node => node.id === 'panel');
    expect(panel.background).toBe('#161618fa');
    const baseline = buildGlassLayout(input, names);
    expect(panel.border).toEqual(nodes(baseline).find(node => node.id === 'panel').border);
    const pane = nodes(result).find(node => node.content?.tab === 'active').content.pane;
    expect(pane.background).toBe('#161618fa');
    const baselinePane = nodes(baseline).find(node => node.content?.tab === 'active').content.pane;
    expect(pane.border).toEqual(baselinePane.border);
    expect(pane.focus).toEqual(baselinePane.focus);
    for (const token of ['border', 'ring', 'hover', 'selected', 'raised', 'input']) expect((result.colors as Record<string, string>)[token]).toEqual((baseline.colors as Record<string, string>)[token]);
    expect(input).not.toHaveProperty('window_blur');
  });

  it.each(['0.1.13', '0.1.16'])('%s honors blur opt-out and never leaks an inherited field', async release => {
    const off = buildGlassLayout(await source(), { ...names, release, windowBlur: false });
    expect(off).not.toHaveProperty('window_blur');
    const input = { ...await source(), window_blur: true };
    const requested = buildGlassLayout(input, { ...names, release, windowBlur: release === '0.1.13' });
    expect(requested).not.toHaveProperty('window_blur');
    expect(requested.background).toEqual(off.background);
    expect(requested.terminal_menu).toBe('spider-menu');
  });
  it('keeps the same neutral surfaces when blur is switched off', async () => {
    const on = buildGlassLayout(await source(), { ...names, release: '0.1.16' });
    const off = buildGlassLayout(await source(), { ...names, release: '0.1.16', windowBlur: false });
    delete on.window_blur;
    expect(on).toEqual(off);
  });

  it('keeps body text AA over the brightest possible backdrop, including row fills', async () => {
    const result = buildGlassLayout(await source(), { ...names, release: '0.1.16' });
    const colors = result.colors as Record<string, string>;
    const pane = nodes(result).find(node => node.content?.tab === 'active').content.pane;
    const surfaces: Record<string, string> = Object.fromEntries(['sidebar', 'panel'].map(id => [id, nodes(result).find(node => node.id === id).background]));
    surfaces.pane = pane.background;
    const report = Object.entries(surfaces).map(([surface, paint]) => {
      const pairs = ['foreground', 'muted', 'dim'].flatMap(token => ['#00000000', colors.hover, colors.selected, colors.input, ...(token === 'dim' ? [] : [colors.raised])].map(fill => {
        const foreground = theme.colors[token as 'foreground' | 'muted' | 'dim'];
        const background = composite(fill, composite(paint, '#ffffff'));
        return { token, foreground, background, ratio: contrastRatio(foreground, background) };
      }));
      const worst = pairs.sort((a, b) => a.ratio - b.ratio)[0];
      expect(worst.ratio, surface).toBeGreaterThanOrEqual(4.5);
      return { surface, paint, ...worst };
    });
    expect(contrastRatio(theme.colors.dim, composite(colors.selected, composite('#161618cc', '#ffffff')))).toBeLessThan(4.5);
    expect(contrastRatio(theme.foreground, composite(pane.background, '#ffffff'))).toBeGreaterThanOrEqual(4.5);
    for (const token of ['hover', 'selected']) expect(parseInt(colors[token].slice(7), 16) / 255).toBeGreaterThanOrEqual(0.07);
    for (const token of ['hover', 'selected']) expect(parseInt(colors[token].slice(7), 16) / 255).toBeLessThanOrEqual(0.12);
    console.info('Blur contrast over white', JSON.stringify(report));
  });

  it('keeps the fixed Spaces and Agents split inside the two chrome blocks', async () => {
    const stock = await source();
    const build = (installed?: unknown) => buildGlassLayout(stock, { ...names, release: '0.1.18' }, installed);
    const result = build();
    const find = (id: string) => nodes(result).find(node => node.id === id);
    expect.soft(find('sidebar-lists')).toMatchObject({ resizable: false });
    expect.soft(find('sidebar-lists')).not.toHaveProperty('divider');
    expect.soft(find('spaces')).toMatchObject({ size: { px: 43 } });
    expect.soft(find('spaces')).not.toHaveProperty('min');
    expect.soft(find('agents')).toMatchObject({ size: { weight: 1 }, min: 90 });
    expect.soft(find('brand')).toMatchObject({ size: { px: 46 }, window_drag: true });
    expect.soft(find('sidebar-footer')).toMatchObject({ size: { px: 41 } });
    expect(build(result)).toEqual(result);
  });

  it('leaves a custom sidebar without the stock split alone', async () => {
    const stock = await source();
    const sidebar = nodes(stock).find(node => node.id === 'sidebar');
    const split = sidebar.children.find((node: { id: string }) => node.id === 'sidebar-lists');
    sidebar.children.splice(sidebar.children.indexOf(split), 1, ...split.children);
    const result = nodes(buildGlassLayout(stock, { ...names, release: '0.1.18' }));
    expect(result.find(node => node.id === 'sidebar-lists')).toBeUndefined();
    expect(result.find(node => node.id === 'spaces')).toMatchObject({ min: 90, size: { weight: 1 }, content: { mod: 'spider-spaces' } });
  });

  it.each(['fresh', 'upgrade'])('keeps the outline off both window edges in a %s 0.1.18 layout', async mode => {
    const stock = JSON.parse(await readFile(new URL('./fixtures/herdr-0.1.18/layouts/main.json', import.meta.url), 'utf8'));
    const settings = { ...names, release: '0.1.18' };
    const installed = mode === 'upgrade' ? buildGlassLayout(stock, settings) : undefined;
    if (installed) nodes(installed).find(node => node.id === 'work-body').padding = 0;

    const result = nodes(buildGlassLayout(stock, settings, installed));
    const tabs = result.find(node => node.id === 'tabs');
    const workBody = result.find(node => node.id === 'work-body');
    const [vertical, horizontal] = Array.isArray(workBody.padding) ? workBody.padding : [workBody.padding, workBody.padding];
    const deviceScale = 2;
    // The neutral main border starts after this strip of glass; the focus ring paints inside it.
    expect.soft(vertical * deviceScale).toBeGreaterThanOrEqual(1);
    expect.soft(vertical * deviceScale).toBeLessThanOrEqual(2);
    expect.soft(horizontal).toBe(0);
    expect.soft(tabs.size.px).toBe(0);
    expect.soft(result.find(node => node.id === 'work').children.map((node: { id: string }) => node.id)).toEqual(['tabs', 'work-body']);
  });

  it.each([
    { field: 'main', width: 0.5, frame: (layout: unknown) => nodes(layout).find(node => node.content?.tab === 'active') },
    { field: 'pane', width: 0.5, frame: (layout: unknown) => nodes(layout).find(node => node.content?.tab === 'active').content.pane },
    { field: 'dock', width: 1, frame: (layout: unknown) => nodes(layout).find(node => node.id === 'panel') },
  ])('updates the shipped $field border once and keeps custom borders', async ({ width, frame }) => {
    const stock = await source();
    const build = (installed?: unknown) => buildGlassLayout(stock, names, installed);
    const installed = build();
    const customColor = { width, color: '#abcdef' };
    const customWidth = { width: 2, color: '#38383a' };
    for (const [before, after] of [
      [{ width, color: '#38383a' }, { width, color: '#58585b' }],
      [customColor, customColor],
      [customWidth, customWidth],
    ]) {
      frame(installed).border = before;
      const upgraded = build(installed);
      expect.soft(frame(upgraded).border).toEqual(after);
      expect.soft(build(upgraded)).toEqual(upgraded);
    }
  });

  it('uses the 0.1.18 work padding on a fresh install and on a re-run', async () => {
    const stock = await source();
    const settings = { ...names, release: '0.1.18' };
    const installed = buildGlassLayout(stock, settings);
    expect(nodes(installed).find(node => node.id === 'work-body').padding).toEqual([1, 0]);
    expect(nodes(buildGlassLayout(stock, settings, installed)).find(node => node.id === 'work-body').padding).toEqual([1, 0]);
  });

  it.each([0, [0, 6], 8, undefined])('upgrades managed padding %j to the 0.1.18 value', async padding => {
    const stock = await source();
    const settings = { ...names, release: '0.1.18' };
    const installed = buildGlassLayout(stock, settings);
    const work = nodes(installed).find(node => node.id === 'work-body');
    if (padding === undefined) delete work.padding;
    else work.padding = padding;
    expect(nodes(buildGlassLayout(stock, settings, installed)).find(node => node.id === 'work-body').padding).toEqual([1, 0]);
  });

  it.each(['0.1.12', '0.1.13', '0.1.16', '0.1.18'])('preserves custom work padding on %s', async release => {
    const stock = await source();
    const settings = { ...names, release };
    const installed = buildGlassLayout(stock, settings);
    nodes(installed).find(node => node.id === 'work-body').padding = [3, 7];
    expect(nodes(buildGlassLayout(stock, settings, installed)).find(node => node.id === 'work-body').padding).toEqual([3, 7]);
  });

  it('replaces padding managed by another release with the target release value', async () => {
    const stock = await source();
    const installed = buildGlassLayout(stock, { ...names, release: '0.1.18' });
    const result = buildGlassLayout(stock, { ...names, release: '0.1.16' }, installed);
    expect(nodes(result).find(node => node.id === 'work-body').padding).toEqual(0);
  });

  it('reserves six pixels for tabs and keeps native window dragging', async () => {
    const result = buildGlassLayout(await source(), names);
    expect(nodes(result).find(node => node.id === 'tabs')).toMatchObject({ size: { px: 6 }, window_drag: true, content: { mod: 'spider-tabs', props: { autoHideTabs: true } } });
    expect(nodes(result).filter(node => node.window_drag).map(node => node.id)).toContain('tabs');
  });

  it('the opt-out restores the full tab block', async () => {
    const on = buildGlassLayout(await source(), names);
    const off = buildGlassLayout(await source(), { ...names, autoHideTabs: false });
    expect(nodes(on).find(node => node.id === 'tabs').size).not.toEqual(nodes(off).find(node => node.id === 'tabs').size);
    expect(nodes(off).find(node => node.id === 'tabs')).toMatchObject({ size: { px: 26 }, window_drag: true, content: { props: { autoHideTabs: false } } });
  });
  it('places a fixed square rail after flexible work and replaces only Files and Changes', async () => {
    const input = JSON.parse(await readFile(new URL('./fixtures/herdr-0.1.18/layouts/main.json', import.meta.url), 'utf8'));
    const before = structuredClone(input), rail = { feedRoot: '/fixture/feeds', modId: 'spider-rail' };
    const result = buildGlassLayout(input, { ...names, release: '0.1.18', rail: 'spider-rail', props: { rail } });
    const children = result.children as { id: string; size?: unknown }[];
    expect(children.map(child => child.id)).toEqual(['sidebar', 'work', 'notification-rail']);
    expect(children[1]?.size).toBeUndefined();
    // The rail's own min and max pin it; the row itself stays resizable so the sidebar edge can be dragged.
    expect(result).not.toHaveProperty('resizable');
    const reinstalled = buildGlassLayout({ ...structuredClone(input), resizable: false }, { ...names, release: '0.1.18', rail: 'spider-rail', props: { rail } }, result);
    expect(reinstalled).not.toHaveProperty('resizable');
    expect(children[2]).toMatchObject({ id: 'notification-rail', type: 'block', size: { px: 44 }, min: 44, max: 44, radius: 0, content: { mod: 'spider-rail', props: rail } });
    expect(nodes(result).find(node => node.id === 'panel')).toMatchObject({ hidden: true, radius: 0, size: { px: 368 }, background: '#16161833', padding: 5 });
    expect(nodes(result).find(node => node.id === 'panel-body').children.map((child: { id: string }) => child.id)).toEqual(['reports', 'spider']);
    expect(input).toEqual(before);
  });
  it('takes out the old side and bottom insets when updating an installed layout', async () => {
    const stock = await source();
    const installed = buildGlassLayout(stock, names);
    nodes(installed).find(node => node.id === 'work-body').padding = [0, 6];
    nodes(installed).find(node => node.id === 'work').children.push({ id: 'work-foot', type: 'row', size: { px: 6 }, children: [] });
    const result = buildGlassLayout(stock, { ...names, rail: 'spider-rail' }, installed);
    const work = nodes(result).find(node => node.id === 'work');
    expect.soft(work.children.map((node: { id: string }) => node.id)).toEqual(['tabs', 'work-body']);
    expect.soft(work.children[1]).toMatchObject({ padding: 0, gap: 0 });
    expect.soft(nodes(result).find(node => node.id === 'main').content.pane).toMatchObject({ gap: 0 });
  });
  it.each([
    { padding: 8, expected: 0 },
    { padding: [0, 6], expected: 0 },
    { padding: 0, expected: 0 },
    { padding: 12, expected: 12 },
    { padding: [3, 7], expected: [3, 7] },
  ])('upgrades owned padding and keeps custom padding $padding', async ({ padding, expected }) => {
    const stock = await source();
    const installed = buildGlassLayout(stock, names);
    nodes(installed).find(node => node.id === 'work-body').padding = padding;
    const result = buildGlassLayout(stock, names, installed);
    expect(nodes(result).find(node => node.id === 'work-body').padding).toEqual(expected);
  });

  it.each([
    { gap: 8, expected: 0 },
    { gap: 6, expected: 0 },
    { gap: undefined, expected: 0 },
    { gap: 0, expected: 0 },
    { gap: 3, expected: 3 },
  ])('puts the panel flush against the panes and keeps a custom gap $gap', async ({ gap, expected }) => {
    const stock = await source();
    const installed = buildGlassLayout(stock, names);
    const body = nodes(installed).find(node => node.id === 'work-body');
    if (gap === undefined) delete body.gap; else body.gap = gap;
    const once = buildGlassLayout(stock, names, installed);
    expect(nodes(once).find(node => node.id === 'work-body').gap).toBe(expected);
    const twice = buildGlassLayout(stock, names, once);
    expect(nodes(twice).find(node => node.id === 'work-body').gap).toBe(expected);
  });

  it('does not install the workspace status mod', async () => {
    const result = buildGlassLayout(await source(), names);
    expect(nodes(result).map(node => node.content?.mod).filter(Boolean)).not.toContain('workspace-status');
  });

  it('selects a terminal menu only on releases that provide its mod', async () => {
    const input = await source();
    expect(buildGlassLayout(input, names)).not.toHaveProperty('terminal_menu');
    for (const release of ['0.1.13', '0.1.16']) {
      expect(buildGlassLayout(input, { ...names, release }).terminal_menu).toBe('spider-menu');
    }
  });

  it('matches the desired layout bytes', async () => {
    const result = JSON.stringify(buildGlassLayout(await source(), names), null, 2);
    const expected = await readFile(new URL('Spider.json', layouts), 'utf8');
    expect(result).toBe(expected);
  });

  it('removes the status node even when its mod has changed', async () => {
    const input = await source();
    nodes(input).find(node => node.id === 'status').content.mod = 'other-mod';
    const result = buildGlassLayout(input, names);
    expect(nodes(result).find(node => node.id === 'status')).toBeUndefined();
  });
});
