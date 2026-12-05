// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
export const GRID_COLUMNS = 8;

export function filterSpaceIcons(catalog, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return catalog;
  const words = needle.split(/\s+/);
  function rank({ id, tags }) {
    if (id === needle) return 0;
    if (id.startsWith(needle)) return 1;
    if (id.includes(needle)) return 2;
    const terms = tags.map(tag => tag.toLowerCase());
    if (terms.some(tag => tag.startsWith(needle))) return 3;
    if (terms.some(tag => tag.includes(needle))) return 4;
    if (words.length > 1 && words.every(word => id.includes(word) || terms.some(tag => tag.includes(word)))) return 5;
    return -1;
  }
  return catalog.map(icon => ({ icon, rank: rank(icon) }))
    .filter(match => match.rank >= 0).sort((a, b) => a.rank - b.rank).map(match => match.icon);
}

export function moveGridIndex(current, key, total, columns = GRID_COLUMNS) {
  if (total === 0) return -1;
  if (current < 0) return 0;
  const delta = { left: -1, right: 1, up: -columns, down: columns }[key];
  return Math.max(0, Math.min(current + delta, total - 1));
}

export function pruneSpaceIcons(currentMap, spaces, machines, validIds) {
  if (!currentMap || typeof currentMap !== 'object' || Array.isArray(currentMap)) return {};
  const liveIds = new Set(spaces.map(space => space.id));
  const readyMachines = new Set(machines.filter(machine => machine.layout === 'ready').map(machine => machine.name));
  return Object.fromEntries(Object.entries(currentMap).filter(([id, icon]) => {
    if (!validIds.has(icon)) return false;
    const slash = id.indexOf('/');
    return liveIds.has(id) || (slash >= 0 && !readyMachines.has(id.slice(0, slash)));
  }));
}

export function applySpaceIconSelection(currentMap, spaceId, iconId, spaces, machines, validIds) {
  const next = pruneSpaceIcons(currentMap, spaces, machines, validIds);
  if (iconId === null) delete next[spaceId];
  return validIds.has(iconId) ? { ...next, [spaceId]: iconId } : next;
}
