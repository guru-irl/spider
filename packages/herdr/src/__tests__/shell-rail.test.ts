// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, it } from 'vitest';
import * as data from '../../assets/mods/spider-panel/data.js';
import type { DockButton } from '../../assets/mods/spider-panel/data.js';

function scene(active = 'reports', hidden = true) {
  const body = { id: 'panel-body', type: 'stack', active, children: ['reports', 'spider', 'ext-notes-panel'].map(id => ({ id })) };
  const panel = { id: 'panel', hidden, children: [body] };
  const root = { id: 'root', children: [{ id: 'work', children: [panel] }] };
  const shared = new Map<string, unknown>(), calls: unknown[] = [];
  const ports = {
    shared: (key: string) => shared.get(key),
    setShared(key: string, value: unknown) { shared.set(key, value); calls.push(['shared', key, value]); },
    run(name: string, args: Record<string, string>) {
      calls.push([name, args]);
      if (name === 'layout.select') body.active = args.child!;
      if (name === 'layout.show') panel.hidden = false;
      if (name === 'layout.hide') panel.hidden = true;
    },
  };
  const click = (button: DockButton, space = 'a') => {
    calls.length = 0;
    data.pressDockButton(root, space, button, ports);
    return [...calls];
  };
  const pressed = (space = 'a') => data.dockPressedButton(root, data.readDockSelection(space, ports.shared));
  return { root, panel, body, ports, calls, click, pressed };
}
const select = (child: string) => ['layout.select', { stack: 'panel-body', child }];
const show = ['layout.show', { id: 'panel' }], hide = ['layout.hide', { id: 'panel' }];
const write = (filter: string, space = 'a') => ['shared', `spider.dock-view/${space}`, { view: 'notifications', filter }];

describe('rail dock interactions', () => {
  it.each([undefined, null, {}, { view: 'sessions' }, { view: 'memories' }, { view: 'notifications', filter: 'wrong' }])
    ('reads old or invalid selections as Notifications without writing them', value => {
      const s = scene('spider', false);
      if (value !== undefined) s.ports.setShared('spider.dock-view/a', value);
      s.calls.length = 0;
      expect(data.readDockSelection('a', s.ports.shared)).toEqual({ view: 'notifications', filter: 'all' });
      expect(s.pressed()).toBe('all');
      expect(s.calls).toEqual([]);
    });

  it.each(['all', 'decisions', 'status'] as const)('reopens the saved %s type without rewriting it', filter => {
    const s = scene('spider', false);
    s.ports.setShared('spider.dock-view/a', { view: 'notifications', filter });
    expect(s.pressed()).toBe('all');
    expect(s.click('all')).toEqual([hide]);
    expect(s.pressed()).toBeNull();
    expect(s.click('all')).toEqual([select('spider'), show]);
    expect(data.readDockSelection('a', s.ports.shared)).toEqual({ view: 'notifications', filter });
  });

  it('switches Machines and the bell without closing the dock', () => {
    const s = scene('spider', false);
    expect(s.click('machines')).toEqual([['shared', 'spider.dock-view/a', { view: 'machines' }]]);
    expect(s.pressed()).toBe('machines');
    expect(s.click('all')).toEqual([write('all')]);
    expect(s.pressed()).toBe('all');
    expect(s.panel.hidden).toBe(false);
  });

  it('opens, marks and toggles registered external panels independently', () => {
    const s = scene();
    expect(s.click('ext-notes-panel')).toEqual([select('ext-notes-panel'), show]);
    expect(s.pressed()).toBe('ext-notes-panel');
    expect(s.click('ext-notes-panel')).toEqual([hide]);
    expect(s.click('ext-notes-panel')).toEqual([select('ext-notes-panel'), show]);
    expect(s.click('all')).toEqual([select('spider')]);
    expect(s.click('reports')).toEqual([select('reports')]);
    expect(s.pressed()).toBe('reports');
    expect(s.click('reports')).toEqual([hide]);
  });

  it('follows per-space selection and native visibility without restoring the layout', () => {
    const s = scene('spider', false);
    s.ports.setShared('spider.dock-view/a', { view: 'machines' });
    s.ports.setShared('spider.dock-view/b', { view: 'notifications', filter: 'status' });
    expect(s.pressed('a')).toBe('machines'); expect(s.pressed('b')).toBe('all');
    s.panel.hidden = true;
    expect(s.pressed('a')).toBeNull(); expect(s.pressed('b')).toBeNull();
    s.panel.hidden = false; s.body.active = 'reports';
    expect(s.pressed('b')).toBe('reports');
    expect(s.click('all', '')).toEqual([]);
  });
});
