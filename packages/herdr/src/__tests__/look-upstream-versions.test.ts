import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

const source = (name: string) => readFile(new URL(`../../assets/mods/spider-${name}/main.js`, import.meta.url), 'utf8');

it('keeps the only sidebar tile in chrome', async () => {
  const [chrome, spaces] = await Promise.all([source('chrome'), source('spaces')]);
  expect(chrome.match(/image\(`mods\/spider-chrome\/spider-mark/g)).toHaveLength(1);
  expect(chrome).toContain('mods/spider-chrome/spider-wordmark.svg');
  expect(chrome).toContain('Expand sidebar');
  expect(spaces).not.toMatch(/spider-mark|frame\/welcome\/herdr\.png/);
});

it('ships valid modules including their imports', async () => {
  for (const name of ['agents', 'spaces', 'pane', 'tabs', 'chrome', 'menu', 'new-menu']) {
    const checked = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: await source(name), encoding: 'utf8' });
    expect(checked.status, `${name}: ${checked.stderr}`).toBe(0);
  }
});

it('keeps old pins pending until core echoes them, including offline terminals', async () => {
  const code = (await source('agents'))
    .replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '')
    .replace('export default class ', 'return class ');
  const actions: unknown[] = [], writes: unknown[] = [];
  const Agents = new Function('View', 'run', 'localStorage', code)(class {}, (...args: unknown[]) => actions.push(args), {
    setItem: (...args: unknown[]) => writes.push(args), removeItem: (...args: unknown[]) => writes.push(args),
  });
  const view = new Agents();
  view.pendingPins = ['t1', 'remote.invalid/t2']; view.migratingPins = new Set();
  const local = { address: 't1', state: 'live', labels: {} as Record<string, string> };
  view.migratePins([local]); view.migratePins([local]);
  expect(actions).toEqual([['terminal.pin', { terminal: 't1', pinned: true }]]);
  expect(view.pendingPins).toEqual(['t1', 'remote.invalid/t2']);
  expect(writes).toEqual([]);
  local.labels['herdr.pinned'] = 'true'; view.migratePins([local]);
  expect(view.pendingPins).toEqual(['remote.invalid/t2']);
  expect(writes).toEqual([['pins', '["remote.invalid/t2"]']]);
  const remote = { address: 'remote.invalid/t2', state: 'live', labels: {} as Record<string, string> };
  view.migratePins([local, remote]);
  expect(actions).toHaveLength(2);
  expect(actions[1]).toEqual(['terminal.pin', { terminal: remote.address, pinned: true }]);
  remote.labels['herdr.pinned'] = 'true'; view.migratePins([local, remote]);
  expect(view.pendingPins).toEqual([]);
  expect(writes.at(-1)).toEqual(['pins']);
});
