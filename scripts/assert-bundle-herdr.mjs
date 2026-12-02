import { lstatSync } from 'node:fs';
import { join } from 'node:path';

export const entries = ['cli.mjs', 'feed-reader.mjs', 'pane-endpoint.mjs', 'remote-runtime.mjs', 'subagent-supervisor.mjs', 'viewer-pi.mjs', 'viewer.mjs'];
export const assets = [
  'look/brand/spider-mark.svg', 'look/brand/spider-mark-light.svg', 'look/brand/spider-wordmark.svg',
  'spaces/local.js', 'spaces/sidebar.js', 'look/spaces-a-sidebar/agents-mod.json', 'agents/grouping.js', 'agents/connections.js', 'agents/console-groups.js',
  ...['archive', 'branch', 'check', 'chevron-down', 'chevron-left', 'chevron-right', 'circle-check', 'clock', 'file-text', 'files', 'folder-plus', 'folder', 'git-branch', 'git-compare', 'layers', 'minus', 'monitor', 'panel-bottom', 'panel-left', 'panel-right', 'pin-off', 'pin', 'plus', 'search', 'server', 'settings', 'sidebar', 'square-pen', 'square', 'terminal', 'x', 'more'].map(name => `sharp/${name}.svg`),
  'shared/navigation.js', 'shared/presentations.js', 'shared/open-failure.js', 'picker/model.js', 'pane/park.js', 'pane/machine.js', 'pane/actions.js',
  'shared/move-progress.js', 'agents/move-rows.js', 'toast/move-progress.js',
  'agents/quick-exit.js',
  'machines/picker.js', 'machines/actions.js', 'agent-machine/main.js', 'agent-machine/roam-actions.js',
  'picker/main.js', 'picker/mod.json', 'picker/NOTICE', 'mods/spider/sound.js', 'toast/main.js', 'toast/main-0.1.18.js', 'toast/mod.json', 'toast/filter.js', 'toast/NOTICE',
  'look/spaces-a-sidebar/agents-0.1.13.json', 'look/spaces-a-sidebar/agents-0.1.16.json', 'look/spaces-a-sidebar/agents-0.1.18.json',
  'look/spaces-a-sidebar/spaces-0.1.13.json', 'look/spaces-a-sidebar/spaces-0.1.16.json', 'look/spaces-a-sidebar/spaces-0.1.18.json',
  'look/spaces-a-goto/menu-0.1.13.json', 'look/spaces-a-goto/menu-0.1.16.json', 'look/spaces-a-goto/menu-0.1.18.json',
  'look/native-navigation-0.1.16.json', 'look/native-panel-0.1.16.json', 'look/native-picker-0.1.16.json',
  'look/pane-navigation-b.json', 'look/pane-panel-b.json', 'look/pane-picker-b.json', 'shared/pane-service-state.js',
  'agents/children.js', 'agents/move.js', 'agents/move-menu.js', 'agents/bot.svg', 'agents/list.svg', 'agents/bell.svg', 'agents/chevron-up.svg', 'agents/corner-up-left.svg', 'agents/space-pentagon.svg', 'agents/space-heptagon.svg', 'agents/space-octagon.svg', 'agents/space-triangle.svg', 'agents/space-diamond.svg', 'agents/space-hexagon.svg', 'agents/space-star.svg', 'tabs/spider.svg', 'tabs/autohide.js', 'shared/feed.js', 'shared/look.js', 'shared/italic.js', 'look/layout-edits.json', 'look/patches.json', 'look/cross-machine-patches.json', 'look/NOTICE',
  'mods/spider/data.js', 'mods/spider/main.js', 'mods/spider/mod.json',
  'mods/spider-rail/main.js', 'mods/spider-rail/mod.json', 'mods/spider-rail/LICENSE-APACHE-2.0.txt',
  ...['folder_open', 'compare_arrows', 'terminal', 'notifications', 'balance', 'route'].map(icon => `mods/spider-rail/icons/${icon}.svg`),
  'themes/dracula-plus-glass.json', 'themes/spider-glass.json', 'keys.json',
  'shell/resume.sh', 'templates/role.md', 'templates/role-instructions.md',
];

export function assertHerdrRequired(root = '.') {
  const assetRoot = 'packages/herdr/assets';
  const required = ['packages/herdr/LICENSE', 'licenses/herdr-apache-2.0.txt', 'LICENSE', 'NOTICE.md', ...entries.map(name => `dist/herdr/${name}`), ...assets.map(name => `${assetRoot}/${name}`)];
  for (const path of required) {
    const info = lstatSync(join(root, path));
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`Herdr asset missing or invalid: ${path}`);
  }
}
