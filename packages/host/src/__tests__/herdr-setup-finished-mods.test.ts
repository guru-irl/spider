import { afterEach, expect, test } from 'vitest';
import { cp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fixture, cleanup } from './herdr-setup-fixture.js';
import { useStaticSetupApp } from './herdr-setup-focused-fixture.js';

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

test('stages finished mods after checking the stock mod sources', async () => {
  const f = await fixture('fake', false, { startCores: false, localOnly: true });
  await cp(resolve('packages/herdr/src/__tests__/fixtures/herdr-0.1.21/layouts/main.json'), join(f.h.directories.app, 'layouts/main.json'));
  await useStaticSetupApp(f, '0.1.21');
  const names = ['agents', 'spaces', 'pane', 'tabs', 'panel', 'rail', 'reports', 'chrome', 'picker', 'space-icons', 'machine-picker', 'machine-picker-right', 'machine-picker-down', 'agent-machine-menu', 'pane-waiting', 'menu', 'new-menu', 'toast'];
  const context = { ...f.context, modProps: names.map(name => ({ directory: join(f.h.directories.app, 'mods', `spider-${name}`), props: { ...f.context.modProps[0]!.props, modId: `spider-${name}` } })) };
  const files = await f.parts.stageLook(f.request, context, 'export');
  for (const name of ['agents', 'spaces', 'pane', 'tabs', 'chrome', 'menu', 'new-menu']) {
    const path = `spider-${name}/main.js`;
    const staged = files.find(file => file.path === join(f.h.directories.app, 'mods', path));
    expect(staged?.bytes).toEqual(await readFile(resolve('packages/herdr/assets/mods', path)));
  }
  for (const path of ['spider-menu/machines/actions.js', 'spider-new-menu/machines/actions.js', 'spider-machine-picker/picker.js', 'spider-machine-picker/actions.js', 'spider-machine-picker-right/picker.js', 'spider-machine-picker-down/picker.js', 'spider-agent-machine-menu/roam-actions.js', 'spider-pane-waiting/main.js', 'spider-toast/main.js', 'spider-toast/move-progress.js', 'spider-toast/shared/move-progress.js', 'spider-toast/shared/feed.js']) {
    expect(files.some(file => file.path === join(f.h.directories.app, 'mods', path)), path).toBe(true);
  }
  for (const name of ['machine-picker', 'machine-picker-right', 'machine-picker-down', 'agent-machine-menu']) {
    const config = files.find(file => file.path === join(f.h.directories.app, 'mods', `spider-${name}`, 'config.json'));
    expect(config?.mode).toBe(0o600);
  }
});
