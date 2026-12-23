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

describe('Machines rail dock interactions', () => {
  it('opens Machines in the spider panel and closes on a second press', () => {
    const s = scene();
    expect(s.click('machines')).toEqual([['shared', 'spider.dock-view/a', { view: 'machines' }], select('spider'), show]);
    expect(s.pressed()).toBe('machines');
    expect(s.click('machines')).toEqual([hide]);
    expect(s.pressed()).toBeNull();
    expect(s.click('machines')).toEqual([select('spider'), show]);
  });

  it('restores Machines per space and follows native panel visibility', () => {
    const s = scene('spider', false);
    s.ports.setShared('spider.dock-view/a', { view: 'machines' });
    s.ports.setShared('spider.dock-view/b', { view: 'notifications', filter: 'status' });
    expect(s.pressed('a')).toBe('machines');
    expect(s.pressed('b')).toBe('status');
    s.body.active = 'reports';
    expect(s.pressed('a')).toBe('reports');
    s.body.active = 'spider'; s.panel.hidden = true;
    expect(s.pressed('a')).toBeNull();
  });

  it('switches Machines and existing spider views without hiding the panel', () => {
    const s = scene('spider', false);
    expect(s.click('machines')).toEqual([['shared', 'spider.dock-view/a', { view: 'machines' }]]);
    expect(s.click('status')).toEqual([write('status')]);
    expect(s.pressed()).toBe('status');
    expect(s.click('machines')).toEqual([['shared', 'spider.dock-view/a', { view: 'machines' }]]);
    expect(s.click('sessions')).toEqual([['shared', 'spider.dock-view/a', { view: 'sessions' }]]);
    expect(s.pressed()).toBe('sessions');
    expect(s.panel.hidden).toBe(false);
  });
});

describe('notification rail dock interactions', () => {
  it('opens a registered panel, follows native selection, and hides it on another press', () => {
    const s = scene();
    expect(s.click('ext-notes-panel')).toEqual([select('ext-notes-panel'), show]);
    expect(s.pressed()).toBe('ext-notes-panel');
    s.body.active = 'reports';
    expect(s.pressed()).toBe('reports');
    s.body.active = 'ext-notes-panel';
    expect(s.click('ext-notes-panel')).toEqual([hide]);
    expect(s.pressed()).toBeNull();
  });
  it('opens unfiltered Notifications from a hidden dock', () => {
    const s = scene();
    expect(s.pressed()).toBe(null);
    expect(s.click('all')).toEqual([write('all'), select('spider'), show]);
    expect(s.pressed()).toBe('all');
  });

  it.each(['decisions', 'status'] as const)('switches from %s to all Notifications without hiding the dock', filter => {
    const s = scene();
    s.click(filter);
    expect(s.pressed()).toBe(filter);
    expect(s.click('all')).toEqual([write('all')]);
    expect(s.panel.hidden).toBe(false);
    expect(s.pressed()).toBe('all');
  });

  it('closes the visible unfiltered view and reopens it without rewriting its selection', () => {
    const s = scene();
    s.click('all');
    expect(s.click('all')).toEqual([hide]);
    expect(s.pressed()).toBe(null);
    expect(s.click('all')).toEqual([select('spider'), show]);
    expect(s.pressed()).toBe('all');
  });

  it('changes filters without a layout command and collapses only the requested active filter', () => {
    const s = scene();
    s.click('all');
    expect(s.click('status')).toEqual([write('status')]);
    expect(s.pressed()).toBe('status');
    expect(s.click('decisions')).toEqual([write('decisions')]);
    expect(s.pressed()).toBe('decisions');
    expect(s.click('decisions')).toEqual([hide]);
    expect(s.pressed()).toBe(null);
    expect(s.click('status')).toEqual([write('status'), select('spider'), show]);
    expect(s.click('status')).toEqual([hide]);
  });

  it('switches Reports, Sessions and Notifications without closing the open dock first', () => {
    const s = scene('reports', false);
    expect(s.pressed()).toBe('reports');
    expect(s.click('reports')).toEqual([hide]);
    expect(s.click('reports')).toEqual([select('reports'), show]);
    expect(s.pressed()).toBe('reports');
    expect(s.click('sessions')).toEqual([select('spider')]);
    expect(s.pressed()).toBe('sessions');
    expect(s.click('all')).toEqual([write('all')]);
    expect(s.pressed()).toBe('all');
    expect(s.click('reports')).toEqual([select('reports')]);
    expect(s.click('all')).toEqual([select('spider')]);
    expect(s.click('sessions')).toEqual([['shared', 'spider.dock-view/a', { view: 'sessions' }]]);
    expect(s.pressed()).toBe('sessions');
    expect(s.click('sessions')).toEqual([hide]);
  });

  it('derives pressed state from restored native layout and the current space without restoring it itself', () => {
    const s = scene();
    s.click('status', 'a'); s.click('decisions', 'b');
    expect(s.pressed('a')).toBe('status'); expect(s.pressed('b')).toBe('decisions');
    s.panel.hidden = true;
    expect(s.pressed('a')).toBe(null); expect(s.pressed('b')).toBe(null);
    s.panel.hidden = false; s.body.active = 'reports';
    expect(s.pressed('b')).toBe('reports');
    s.body.active = 'spider';
    expect(s.pressed('b')).toBe('decisions');
    expect(s.click('reports', '')).toEqual([]);
  });
});
