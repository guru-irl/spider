// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { parseHerdrConfig } from '../config.js';

const config = {
  app: { binary: '/bin/app', home: '/app' }, core: { binary: '/bin/hc', config: '/core' },
  agentDirectory: '/agent', globalRoot: '/global', shellRc: '/shell', spaces: [],
};
const machine = {
  name: 'destination.invalid', aliases: [],
  runtime: { cwd: null, directory: '/runtime', commands: { javascript: ['node'] } },
};

test('resume defaults to an offer and accepts only offer or auto', () => {
  const base = { ...config, machines: [] };
  expect(parseHerdrConfig(base)).toMatchObject({ resume: 'offer' });
  for (const resume of ['offer', 'auto']) expect(parseHerdrConfig({ ...base, resume })).toMatchObject({ resume });
  for (const resume of ['', 'AUTO', true, null, 0, {}]) expect(() => parseHerdrConfig({ ...base, resume })).toThrow(/resume/);
});

test('full remains the default', () => {
  const base = { ...config, machines: [] };
  expect(parseHerdrConfig(base).mode).toBe('full');
  expect(parseHerdrConfig({ ...base, mode: 'full' }).app).toEqual(config.app);
  for (const app of [undefined, null, {}, { binary: 'relative', home: '/app' }]) {
    expect(() => parseHerdrConfig({ ...base, mode: 'full', app })).toThrow();
  }
  expect(() => parseHerdrConfig({ ...base, app: undefined })).toThrow();
}, 5000);

test('invalid Herdr modes are rejected instead of changing activation mode', () => {
  for (const mode of ['core', 'FULL', '', null, true]) {
    expect(() => parseHerdrConfig({ ...config, machines: [], mode })).toThrow();
  }
}, 5000);

test('the tab look setting defaults on and accepts a boolean opt-out', () => {
  const base = { ...config, machines: [] };
  expect(parseHerdrConfig(base)).toMatchObject({ look: { autoHideTabs: true } });
  expect(parseHerdrConfig({ ...base, look: { autoHideTabs: false } })).toMatchObject({ look: { autoHideTabs: false } });
  for (const autoHideTabs of ['false', 0, null, {}]) expect(() => parseHerdrConfig({ ...base, look: { autoHideTabs } })).toThrow(/autoHideTabs/);
});

test('window blur defaults on and requires a boolean opt-out', () => {
  const base = { ...config, machines: [] };
  expect(parseHerdrConfig(base).look).toMatchObject({ windowBlur: true });
  expect(parseHerdrConfig({ ...base, look: { windowBlur: false } }).look).toMatchObject({ windowBlur: false });
  expect(parseHerdrConfig({ ...base, look: { windowBlur: true } }).look).toMatchObject({ windowBlur: true });
  for (const windowBlur of ['true', null, 1, {}]) expect(() => parseHerdrConfig({ ...base, look: { windowBlur } })).toThrow(/windowBlur/);
});

test('intentional notification sound defaults on and only accepts a boolean', () => {
  const base = { ...config, machines: [] };
  expect(parseHerdrConfig(base).notifications).toEqual({ sound: true });
  expect(parseHerdrConfig({ ...base, notifications: {} }).notifications).toEqual({ sound: true });
  for (const sound of [true, false]) expect(parseHerdrConfig({ ...base, notifications: { sound } }).notifications).toEqual({ sound });
  for (const notifications of [null, [], 'muted', true]) expect(() => parseHerdrConfig({ ...base, notifications })).toThrow(/notifications/);
  for (const sound of ['false', null, 0, {}]) expect(() => parseHerdrConfig({ ...base, notifications: { sound } })).toThrow(/notifications\.sound/);
});

test('pane sources default to local only and accept explicit booleans', () => {
  const base = { ...config, machines: [machine] };
  expect(parseHerdrConfig(base)).toMatchObject({ paneSource: true, machines: [{ paneSource: false }] });
  for (const paneSource of [true, false]) {
    expect(parseHerdrConfig({ ...base, paneSource, machines: [{ ...machine, paneSource }] }))
      .toMatchObject({ paneSource, machines: [{ paneSource }] });
  }
  for (const paneSource of ['true', 1, null, {}]) {
    expect(() => parseHerdrConfig({ ...base, paneSource })).toThrow(/paneSource/);
    expect(() => parseHerdrConfig({ ...base, machines: [{ ...machine, paneSource }] })).toThrow(/paneSource/);
  }
});

test('preserves each configured per-machine nodePath', () => {
  const parsed = parseHerdrConfig({ ...config, machines: [
    { ...machine, nodePath: '/bin/node-a' },
    { ...machine, name: 'other.invalid', nodePath: '/opt/node-b' },
  ] });
  expect(parsed.machines).toMatchObject([
    { name: 'destination.invalid', nodePath: '/bin/node-a' },
    { name: 'other.invalid', nodePath: '/opt/node-b' },
  ]);
});

test('rejects a relative configured nodePath', () => {
  expect(() => parseHerdrConfig({ ...config, machines: [{ ...machine, nodePath: 'bin/node' }] })).toThrow();
});

test('leaves an omitted nodePath available for destination PATH resolution', () => {
  expect(parseHerdrConfig({ ...config, machines: [machine] }).machines[0]).not.toHaveProperty('nodePath');
});

test('new configs default to panes and allow a global tabs choice with per-space overrides', () => {
  const base = { ...config, machines: [], spaces: [{ name: 'Group', sessions: [] }] };
  expect(parseHerdrConfig(base)).toMatchObject({ layout: 'panes' });
  expect(parseHerdrConfig({ ...base, layout: 'tabs', spaces: [{ name: 'Group', layout: 'panes', sessions: [] }] })).toMatchObject({ layout: 'tabs', spaces: [{ layout: 'panes' }] });
  expect(parseHerdrConfig({ ...base, spaces: [{ name: 'Group', layout: 'tabs', sessions: [] }] }).spaces[0]).toMatchObject({ layout: 'tabs' });
});
test('invalid global and per-space layout choices are rejected', () => {
  for (const layout of ['grid', '', null, 2, {}]) {
    expect(() => parseHerdrConfig({ ...config, machines: [], layout })).toThrow();
    expect(() => parseHerdrConfig({ ...config, machines: [], spaces: [{ name: 'Group', sessions: [], layout }] })).toThrow();
  }
});

test('automatic subagent panes are off by default and accept only an explicit boolean opt-in', () => {
  const base = { ...config, machines: [] };
  expect(parseHerdrConfig(base)).toMatchObject({ automaticSubagentPanes: false });
  expect(parseHerdrConfig({ ...base, automaticSubagentPanes: true })).toMatchObject({ automaticSubagentPanes: true });
  expect(parseHerdrConfig({ ...base, automaticSubagentPanes: false })).toMatchObject({ automaticSubagentPanes: false });
  for (const automaticSubagentPanes of ['true', 1, null, {}]) expect(() => parseHerdrConfig({ ...base, automaticSubagentPanes })).toThrow();
});


test('machine globalRoot accepts an absolute path and preserves omission', () => {
  expect(parseHerdrConfig({ ...config, machines: [{ ...machine, globalRoot: '/srv/spider/global' }] }).machines[0]).toMatchObject({ globalRoot: '/srv/spider/global' });
  expect(parseHerdrConfig({ ...config, machines: [machine] }).machines[0]).not.toHaveProperty('globalRoot');
});
test.each(['relative/root', 42, '', null, '/bad\0path'])('machine globalRoot rejects invalid value %s as invalid-config', globalRoot => {
  expect(() => parseHerdrConfig({ ...config, machines: [{ ...machine, globalRoot }] })).toThrow(expect.objectContaining({ code: 'invalid-config' }));
});
