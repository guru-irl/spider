// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
const colors = ['ansi2', 'ansi4', 'ansi5', 'ansi6', 'ansi12', 'ansi13'];
const shapes = ['triangle', 'diamond', 'pentagon', 'hexagon', 'heptagon', 'octagon', 'star'];
function hashName(name) {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16777619) >>> 0;
  return hash;
}

// Up to seven spaces get distinct shapes. Past seven, later spaces in name order reuse their preferred shape.
export function assignSpaceIdentities(spaces) {
  const occupied = new Set(), result = new Map();
  const ordered = [...spaces].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const space of ordered) {
    let slot = hashName(space.name) % shapes.length;
    while (occupied.has(slot) && occupied.size < shapes.length) slot = (slot + 1) % shapes.length;
    occupied.add(slot);
    result.set(space.id, { shape: shapes[slot] });
  }
  return result;
}

// BEGIN generated space icon IDs
// Run node scripts/vendor-space-icons.mjs --source <extracted-package-dir>.
export const SPACE_ICON_IDS = new Set([
  'terminal',
  'square-terminal',
  'code',
  'code-xml',
  'braces',
  'brackets',
  'binary',
  'git-branch',
  'git-commit-horizontal',
  'git-merge',
  'git-pull-request',
  'git-fork',
  'git-compare',
  'bug',
  'file-code',
  'folder-code',
  'folder-git-2',
  'folder',
  'folder-open',
  'files',
  'blocks',
  'component',
  'puzzle',
  'workflow',
  'webhook',
  'regex',
  'diff',
  'variable',
  'command',
  'hash',
  'sliders-horizontal',
  'wrench',
  'server',
  'database',
  'hard-drive',
  'cpu',
  'microchip',
  'memory-stick',
  'circuit-board',
  'gpu',
  'cloud',
  'cloud-upload',
  'cloud-download',
  'container',
  'box',
  'boxes',
  'package',
  'layers',
  'network',
  'globe',
  'wifi',
  'radio',
  'antenna',
  'satellite',
  'router',
  'cable',
  'plug',
  'power',
  'battery-charging',
  'monitor',
  'laptop',
  'smartphone',
  'tablet',
  'keyboard',
  'bot',
  'brain',
  'brain-circuit',
  'sparkles',
  'wand-sparkles',
  'flask-conical',
  'flask-round',
  'test-tube',
  'microscope',
  'telescope',
  'atom',
  'dna',
  'orbit',
  'radar',
  'scan-search',
  'search',
  'eye',
  'glasses',
  'lightbulb',
  'bar-chart-3',
  'line-chart',
  'pie-chart',
  'trending-up',
  'activity',
  'gauge',
  'timer',
  'watch',
  'hourglass',
  'shield',
  'shield-check',
  'shield-alert',
  'lock',
  'unlock',
  'key',
  'key-round',
  'fingerprint',
  'bug-off',
  'siren',
  'flame',
  'fire-extinguisher',
  'construction',
  'hard-hat',
  'hammer',
  'anvil',
  'drill',
  'cog',
  'settings',
  'life-buoy',
  'book',
  'book-open',
  'notebook',
  'library',
  'file-text',
  'scroll-text',
  'newspaper',
  'bookmark',
  'tag',
  'tags',
  'inbox',
  'mail',
  'send',
  'message-square',
  'message-circle',
  'messages-square',
  'bell',
  'megaphone',
  'radio-tower',
  'podcast',
  'calendar',
  'clock',
  'list-todo',
  'check-square',
  'clipboard-list',
  'kanban',
  'table',
  'pin',
  'rocket',
  'plane',
  'ship',
  'anchor',
  'compass',
  'map',
  'map-pin',
  'navigation',
  'route',
  'milestone',
  'signpost',
  'flag',
  'car',
  'train-front',
  'bike',
  'truck',
  'sailboat',
  'footprints',
  'mountain',
  'tent',
  'luggage',
  'earth',
  'waypoints',
  'crosshair',
  'sun',
  'moon',
  'cloud-sun',
  'cloud-rain',
  'snowflake',
  'wind',
  'zap',
  'rainbow',
  'leaf',
  'sprout',
  'trees',
  'flower-2',
  'feather',
  'bird',
  'cat',
  'dog',
  'fish',
  'turtle',
  'paw-print',
  'shell',
  'star',
  'heart',
  'crown',
  'gem',
  'trophy',
  'medal',
  'target',
  'coffee',
  'cup-soda',
  'pizza',
  'apple',
  'music',
  'headphones',
  'gamepad-2',
  'camera',
  'palette',
]);
// END generated space icon IDs

export function customSpaceIcon(spaceId, customIcons) {
  const custom = customIcons && typeof customIcons === 'object' && !Array.isArray(customIcons)
    && Object.hasOwn(customIcons, spaceId) ? customIcons[spaceId] : null;
  return SPACE_ICON_IDS.has(custom) ? custom : null;
}

export function spaceIconPath(spaceId, identities, customIcons, { fallbackMod = 'spider-agents' } = {}) {
  const custom = customSpaceIcon(spaceId, customIcons);
  if (custom) return `mods/spider-space-icons/icons/${custom}.svg`;
  const shape = identities.get(spaceId)?.shape ?? 'triangle';
  return `mods/${fallbackMod}/space-${shape}.svg`;
}

export function threadKeylines(div, lines, height = 26, { start = 0, x = 24, first = 7 } = {}) {
  const paint = element => element.absolute().bg("#3a3a3d");
  const elbow = height / 2 - 0.5;
  return lines.flatMap((line, depth) => {
    const left = x + depth * 26 - 0.5;
    const segments = [];
    if (line === "│" || line === "├") segments.push(paint(div()).left(left).top(start).bottom(0).w(1));
    if (line === "└" && start <= elbow) segments.push(paint(div()).left(left).top(start).w(1).h(elbow - start + 1));
    if (line === "└" || line === "├") segments.push(paint(div()).left(left).top(elbow).w(26 - first + 0.5).h(1));
    return segments;
  });
}

export const DEFAULT_SESSION_ACCENT = '#82aaff';

export function sessionAccent({ labels, sessionId }) {
  const value = labels?.['spider.session-accent'];
  const accent = typeof value === 'string' && /^([^:]+):(#[0-9a-f]{6})$/i.exec(value);
  return accent && (!sessionId || accent[1] === sessionId) ? accent[2] : undefined;
}

export function identityPill(name, t, session) {
  return accentPill(session ? sessionAccent(session) ?? DEFAULT_SESSION_ACCENT : t[colors[hashName(name) % 6]], t);
}

// Use the focused header over the lightest glass stop as a conservative backdrop.
export function accentPill(color, t) {
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return null;
  const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  const luminance = values => values.reduce((sum, value, i) => {
    const c = value / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  const background = rgb.map((value, i) => value * 0.2 + [43, 43, 45][i] * 0.8);
  const fg = luminance(rgb), bg = luminance(background);
  const contrast = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  return { background: color + "33", text: contrast >= 4.5 ? color : t.foreground };
}
