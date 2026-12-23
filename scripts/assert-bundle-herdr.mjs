import { lstatSync } from 'node:fs';
import { join } from 'node:path';

// BEGIN generated space icon IDs
// Run node scripts/vendor-space-icons.mjs --source <extracted-package-dir>.
export const spaceIconIds = [
  'terminal', 'square-terminal', 'code', 'code-xml', 'braces', 'brackets', 'binary',
  'git-branch', 'git-commit-horizontal', 'git-merge', 'git-pull-request', 'git-fork', 'git-compare',
  'bug', 'file-code', 'folder-code', 'folder-git-2', 'folder', 'folder-open', 'files',
  'blocks', 'component', 'puzzle', 'workflow', 'webhook', 'regex', 'diff', 'variable',
  'command', 'hash', 'sliders-horizontal', 'wrench',
  'server', 'database', 'hard-drive', 'cpu', 'microchip', 'memory-stick', 'circuit-board', 'gpu',
  'cloud', 'cloud-upload', 'cloud-download', 'container', 'box', 'boxes', 'package', 'layers',
  'network', 'globe', 'wifi', 'radio', 'antenna', 'satellite', 'router', 'cable',
  'plug', 'power', 'battery-charging', 'monitor', 'laptop', 'smartphone', 'tablet', 'keyboard',
  'bot', 'brain', 'brain-circuit', 'sparkles', 'wand-sparkles', 'flask-conical', 'flask-round', 'test-tube',
  'microscope', 'telescope', 'atom', 'dna', 'orbit', 'radar', 'scan-search', 'search',
  'eye', 'glasses', 'lightbulb', 'bar-chart-3', 'line-chart', 'pie-chart', 'trending-up', 'activity',
  'gauge', 'timer', 'watch', 'hourglass',
  'shield', 'shield-check', 'shield-alert', 'lock', 'unlock', 'key', 'key-round', 'fingerprint',
  'bug-off', 'siren', 'flame', 'fire-extinguisher', 'construction', 'hard-hat', 'hammer', 'anvil',
  'drill', 'cog', 'settings', 'life-buoy',
  'book', 'book-open', 'notebook', 'library', 'file-text', 'scroll-text', 'newspaper', 'bookmark',
  'tag', 'tags', 'inbox', 'mail', 'send', 'message-square', 'message-circle', 'messages-square',
  'bell', 'megaphone', 'radio-tower', 'podcast', 'calendar', 'clock', 'list-todo', 'check-square',
  'clipboard-list', 'kanban', 'table', 'pin',
  'rocket', 'plane', 'ship', 'anchor', 'compass', 'map', 'map-pin', 'navigation',
  'route', 'milestone', 'signpost', 'flag', 'car', 'train-front', 'bike', 'truck',
  'sailboat', 'footprints', 'mountain', 'tent', 'luggage', 'earth', 'waypoints', 'crosshair',
  'sun', 'moon', 'cloud-sun', 'cloud-rain', 'snowflake', 'wind', 'zap', 'rainbow',
  'leaf', 'sprout', 'trees', 'flower-2', 'feather', 'bird', 'cat', 'dog',
  'fish', 'turtle', 'paw-print', 'shell',
  'star', 'heart', 'crown', 'gem', 'trophy', 'medal', 'target', 'coffee',
  'cup-soda', 'pizza', 'apple', 'music', 'headphones', 'gamepad-2', 'camera', 'palette',
];
// END generated space icon IDs

export const entries = ['cli.mjs', 'feed-reader.mjs', 'pane-endpoint.mjs', 'remote-runtime.mjs', 'subagent-supervisor.mjs', 'viewer-pi.mjs', 'viewer.mjs'];
export const assets = [
  'look/brand/spider-mark.svg', 'look/brand/spider-mark-light.svg', 'look/brand/spider-wordmark.svg',
  'spaces/local.js', 'spaces/sidebar.js', 'agents/grouping.js', 'agents/connections.js', 'agents/console-groups.js',
  ...['archive', 'branch', 'check', 'chevron-down', 'chevron-left', 'chevron-right', 'circle-check', 'clock', 'file-text', 'files', 'folder-plus', 'folder', 'git-branch', 'git-compare', 'layers', 'minus', 'monitor', 'panel-bottom', 'panel-left', 'panel-right', 'pin-off', 'pin', 'plus', 'search', 'server', 'settings', 'sidebar', 'square-pen', 'square', 'terminal', 'x', 'more'].map(name => `sharp/${name}.svg`),
  'shared/navigation.js', 'shared/presentations.js', 'shared/open-failure.js', 'picker/model.js', 'pane/park.js', 'pane/machine.js', 'pane/actions.js',
  'shared/move-progress.js', 'agents/move-rows.js', 'toast/move-progress.js',
  'agents/quick-exit.js',
  'machines/picker.js', 'machines/actions.js', 'agent-machine/main.js', 'agent-machine/roam-actions.js',
  'picker/main.js', 'picker/mod.json', 'picker/NOTICE', 'mods/spider-panel/sound.js', 'toast/main.js', 'toast/mod.json', 'toast/filter.js', 'toast/NOTICE',
  'shared/pane-service-state.js',
  'agents/children.js', 'agents/move.js', 'agents/move-menu.js', 'agents/bot.svg', 'agents/list.svg', 'agents/bell.svg', 'agents/chevron-up.svg', 'agents/corner-up-left.svg', 'agents/space-pentagon.svg', 'agents/space-heptagon.svg', 'agents/space-octagon.svg', 'agents/space-triangle.svg', 'agents/space-diamond.svg', 'agents/space-hexagon.svg', 'agents/space-star.svg', 'tabs/spider.svg', 'tabs/autohide.js', 'shared/feed.js', 'shared/look.js', 'shared/italic.js', 'look/layout-edits.json', 'look/upstream-mod-hashes.json', 'look/NOTICE',
  ...['agents', 'spaces', 'pane', 'tabs', 'chrome', 'menu', 'new-menu', 'machine-picker', 'machine-picker-right', 'machine-picker-down', 'agent-machine-menu', 'pane-waiting'].flatMap(name => [`mods/spider-${name}/main.js`, `mods/spider-${name}/mod.json`]),
  ...['archive', 'branch', 'check', 'chevron-down', 'chevron-left', 'chevron-right', 'circle-check', 'clock', 'file-text', 'files', 'folder', 'folder-plus', 'git-branch', 'git-compare', 'layers', 'minus', 'monitor', 'more', 'panel-bottom', 'panel-left', 'panel-right', 'pin', 'pin-off', 'plus', 'search', 'server', 'settings', 'sidebar', 'spider-mark', 'spider-mark-light', 'spider-wordmark', 'spinner', 'square', 'square-pen', 'terminal', 'x'].map(name => `mods/spider-chrome/${name}.svg`),
  ...['close', 'split-down', 'split-right', 'unzoom', 'zoom'].map(name => `mods/spider-pane/${name}.svg`),
  ...['win-close', 'win-max', 'win-min', 'win-restore'].map(name => `mods/spider-tabs/${name}.svg`),
  'mods/spider-panel/data.js', 'mods/spider-panel/main.js', 'mods/spider-panel/mod.json',
  'mods/spider-reports/main.js', 'mods/spider-reports/backend.js', 'mods/spider-reports/mod.json',
  'mods/spider-rail/main.js', 'mods/spider-rail/mod.json', 'mods/spider-rail/LICENSE-APACHE-2.0.txt',
  ...['folder_open', 'compare_arrows', 'terminal', 'dns', 'notifications', 'balance', 'route'].map(icon => `mods/spider-rail/icons/${icon}.svg`),
  'space-icons/main.js', 'space-icons/mod.json', 'space-icons/model.js', 'space-icons/catalog.js', 'space-icons/LICENSE-LUCIDE.txt',
  ...spaceIconIds.map(id => `space-icons/icons/${id}.svg`),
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
