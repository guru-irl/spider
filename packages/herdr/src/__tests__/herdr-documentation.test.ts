// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';

const guide = () => readFile(new URL('../../../../docs/guide/herdr.md', import.meta.url), 'utf8');
test('the guide lists the supported app and core releases', async () => {
  const doc = await guide();
  expect(doc).toContain('`hc` `0.1.16` and `0.1.17`');
  expect(doc).toContain('`herdr-app` `0.1.12`');
  expect(doc).toContain('string-only target ids');
  expect(doc).toContain('`watch()` root-path batches');
});
test('the guide describes notification choices, dismissal and human memory approval', async () => {
  const doc = await guide();
  expect(doc).toContain('**Current space** or **All**');
  expect(doc).toContain('**All**, **Decisions**, or **Status updates**');
  expect(doc).toContain('**Clear this space**');
  expect(doc).toContain('**Clear all spaces**');
  expect(doc).toContain('one row per session and type');
  expect(doc).toContain('a human shell outside Pi');
  expect(doc).toContain('memory approve --scope global --uuid <uuid>');
  expect(doc).toContain('native toasts for new decisions and status updates');
  expect(doc).not.toContain('memory review in the panel');
  expect(doc).not.toContain('dismissible cards');
  expect(doc).not.toContain('The panel does not post Herdr toasts for feed notices.');
  expect(doc).not.toContain("opens spider's todos view in that session");
  expect(doc).toContain('`workspace-chrome`');
});

test('the guide describes local pane creation, the close guard, and rollback', async () => {
  const doc = await guide();
  expect(doc).toContain('a custom Cmd-Shift-W binding in the `Spider` layout stops setup even with `--overwrite-unowned-keys`');
  expect(doc).toContain('The tab **+** and **Go to** then **New tab** always open on this computer.');
  expect(doc).toContain('the pane split controls and the context menu\'s split and **New tab** items also open on this computer.');
  expect(doc).toContain('In a native remote space, those controls act on that space\'s machine.');
  expect(doc).toContain("Use the pane header's machine pill to switch machines.");
  expect(doc).toContain('the state before the first setup that owned each file');
  expect(doc).toContain('In a local space, Cmd-T opens a tab, Cmd-D splits right, and Cmd-Shift-D splits down on this computer.');
  expect(doc).toContain('In a native remote space, those stock shortcuts act on that space\'s machine.');
  expect(doc).toContain('Setup replaces the old machine picker bindings for global Cmd-T, Cmd-D, and Cmd-Shift-D with the values those keys had before spider changed them.');
  expect(doc).toContain('Herdr leaves a key unbound when `keys.json` does not list it.');
  expect(doc).toContain("removes spider's Cmd-Shift-W");
  expect(doc).toContain('Retired Cmd-T, Cmd-D, and Cmd-Shift-D shortcuts stay as they are.');
});

test('the guide separates subagent pills from session and console paths', async () => {
  const doc = await guide();
  expect(doc).toContain('A subagent viewer has a bot icon, a run-name pill and a parent pill.');
  expect(doc).not.toContain("A viewer's header also shows");
  expect(doc).toContain('Named pi sessions show the program logo, a session-name pill and the path.');
});
