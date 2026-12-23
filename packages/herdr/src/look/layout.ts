// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import edits from '../../assets/look/layout-edits.json' with { type: 'json' };
import { HerdrError, object } from '../client/parse.js';
export const spacesALookVersions = ['0.1.13', '0.1.16', '0.1.18', '0.1.21'] as const;
export type SpacesALookVersion = typeof spacesALookVersions[number];
export const isSpacesALookVersion = (version: string | undefined): version is SpacesALookVersion => spacesALookVersions.some(release => release === version);
export const hasNativeLookFeatures = (version: string | undefined): version is Exclude<SpacesALookVersion, '0.1.13'> => isSpacesALookVersion(version) && version !== '0.1.13';
import { isRailEntryId, railEntryBlock, railEntryButton, type RailEntry } from './rail-entries.js';
export interface CloneNames { release?: string; menu?: string; windowBlur?: boolean; agents: string; spaces: string; pane: string; tabs: string; spider: string; chrome: string; rail?: string; railEntries?: readonly RailEntry[]; toast?: string; bodyFont?: string; autoHideTabs?: boolean; props?: Partial<Record<'agents' | 'spaces' | 'pane' | 'tabs' | 'spider' | 'chrome' | 'rail' | 'reports', Readonly<Record<string, unknown>>>> }
export interface GlassLayout { [key: string]: unknown }

const removedNodeIds: readonly string[] = edits.remove;
const releaseEdits: Record<SpacesALookVersion, { root: Record<string, unknown>; colors?: Record<string, string>; paneBackground?: string; workBody?: { padding: number | number[] } }> = edits.spacesA;

function cellBackgroundOpacity(layout: unknown): number | undefined {
  if (!layout || typeof layout !== 'object' || !('cell_background_opacity' in layout)) return undefined;
  const value = layout.cell_background_opacity;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function buildGlassLayout(currentMain: unknown, names: CloneNames, installed?: unknown): GlassLayout {
  const root = structuredClone(object(currentMain));
  const nodes: Record<string, unknown>[] = [];
  const walk = (node: Record<string, unknown>): void => {
    nodes.push(node);
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) throw new HerdrError('layout-anchor-mismatch', 'Layout children must be nodes');
      const children = node.children.map(object).filter(child => typeof child.id !== 'string' || !removedNodeIds.includes(child.id));
      node.children = children;
      for (const child of children) walk(child);
    }
  };
  walk(root);
  const one = (id: string): Record<string, unknown> => {
    const found = nodes.filter(n => n.id === id);
    if (found.length !== 1) throw new HerdrError('layout-anchor-mismatch', `Expected one layout node: ${id}`);
    return found[0];
  };
  if (names.release === '0.1.21') {
    // Sheet options target its margins, rounded wrapper and stock header. Only
    // unwrap the exact shipped template, never a user's edited layout.
    if (createHash('sha256').update(JSON.stringify(currentMain)).digest('hex') !== 'c0588fbf1c2e4f88a37bf5b0c208b9b5eb6d7417fc3142f2a49e2c7d3d0c6570') {
      throw new HerdrError('layout-anchor-mismatch', 'Unknown Herdr 0.1.21 Sheet layout');
    }
    delete root.options;
    delete root.preview;
    Object.assign(one('sidebar-top'), { id: 'brand', content: { mod: 'workspace-chrome' } });
    one('sidebar-footer').content = { mod: 'workspace-chrome', props: { footer: true } };
    for (const id of ['spaces', 'agents', 'tabs']) one(id).content = { mod: id };
    one('work').children = [one('tabs'), one('work-body')];
    one('work-body').children = one('sheet').children;
    delete one('work-body').resizable;
    delete one('main').background;
    const pane = object(object(one('main').content).pane);
    delete pane.veil;
    delete pane.focus_lone;
    pane.header = { content: { mod: 'pane' }, height: 30, position: 'top', reveal: 'always' };
  }
  const panel = one('panel'), body = one('panel-body'), sidebar = one('sidebar'), work = one('work-body'), column = one('work');
  if (!Array.isArray(column.children) || !column.children.includes(work) || nodes.some(node => node.id === 'work-foot')) throw new HerdrError('layout-anchor-mismatch', 'Expected the work column without a bottom spacer');
  const installedNode = (id: unknown): Record<string, unknown> | undefined => {
    const find = (value: unknown): Record<string, unknown> | undefined => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const node = value as Record<string, unknown>;
      if (node.id === id) return node;
      return Array.isArray(node.children) ? node.children.map(find).find(Boolean) : undefined;
    };
    return typeof id === 'string' ? find(installed) : undefined;
  };
  const retained = (node: Record<string, unknown> | undefined, key: string, previous: unknown, fallback: unknown): unknown =>
    structuredClone(node && Object.hasOwn(node, key) && !isDeepStrictEqual(node[key], previous) ? node[key] : fallback);
  if (body.type !== 'stack' || !Array.isArray(body.children) || !(panel.children as unknown[]).includes(body)) throw new HerdrError('layout-anchor-mismatch', 'panel-body must be the panel stack');
  for (const id of ['files', 'changes']) if (!(body.children as unknown[]).includes(one(id))) throw new HerdrError('layout-anchor-mismatch', `${id} must remain in panel-body`);
  if (nodes.some(n => n.id === 'spider' || n.id === 'notification-rail' || (names.rail && (n.id === 'reports' || isRailEntryId(n.id))))) throw new HerdrError('layout-anchor-mismatch', 'New dock IDs already exist; stage from current main');
  const active = nodes.filter(n => (n.content as Record<string, unknown> | undefined)?.tab === 'active');
  if (active.length !== 1) throw new HerdrError('layout-anchor-mismatch', 'Expected one active tab pane');
  const pane = object(object(active[0].content).pane), header = object(pane.header), headerContent = object(header.content);
  if (headerContent.mod !== 'pane') throw new HerdrError('layout-anchor-mismatch', 'Expected the current pane header mod');
  for (const key of ['agents', 'spaces', 'pane', 'tabs', 'spider', 'chrome', 'rail'] as const) {
    if (key === 'rail' && names[key] === undefined) continue;
    if (!/^[a-z][a-z0-9-]*$/.test(names[key] ?? '')) throw new HerdrError('invalid-clone-name', 'Clone names must be simple mod names');
  }
  for (const node of nodes) {
    delete node.divider; delete node.shadow;
    const content = node.content as Record<string, unknown> | undefined;
    if ((node.id === 'brand' || node.id === 'sidebar-footer') && content?.mod === 'workspace-chrome') {
      content.mod = names.chrome; content.props = { ...object(content.props ?? {}), ...names.props?.chrome };
      if (node.id === 'sidebar-footer') Object.assign(node, structuredClone(edits.footer));
    }
    for (const key of ['agents', 'spaces', 'tabs'] as const) if (content?.mod === key) {
      content.mod = names[key]; content.props = { ...object(content.props ?? {}), ...names.props?.[key] };
      if (key === 'tabs') {
        const autoHideTabs = names.autoHideTabs !== false;
        const autoHideTabsEdge = autoHideTabs && (names.release === '0.1.18' || names.release === '0.1.21');
        const hiddenPx = autoHideTabsEdge ? 0 : edits.tabs.stripPx;
        node.size = { px: autoHideTabs ? hiddenPx : edits.tabs.fullPx };
        delete node.background;
        content.props = { ...object(content.props), autoHideTabs, ...(autoHideTabs && typeof node.id === 'string' ? { autoHideTabsBlock: node.id } : {}), ...(autoHideTabsEdge ? { autoHideTabsEdge } : {}) };
      }
    }
  }
  Object.assign(root, edits.root, {
    cell_background_opacity: cellBackgroundOpacity(installed) ?? cellBackgroundOpacity(root) ?? edits.root.cell_background_opacity,
    colors: { ...object(root.colors ?? {}), ...edits.root.colors },
  });
  if (installed && typeof installed === 'object' && 'terminal_padding' in installed) {
    root.terminal_padding = structuredClone(installed.terminal_padding);
  }
  if (Array.isArray(root.terminal_padding) && root.terminal_padding.length === 2 && root.terminal_padding[0] === 14 && root.terminal_padding[1] === 12) {
    root.terminal_padding = [13, 13];
  }
  delete root.window_blur;
  const release = isSpacesALookVersion(names.release) ? releaseEdits[names.release] : undefined;
  if (release) {
    Object.assign(root, structuredClone(release.root));
    // Native Settings shares the popover backing with other framed overlays.
    if ('colors' in release) Object.assign(object(root.colors), release.colors);
  }
  if (names.menu) root.terminal_menu = names.menu;
  if (names.toast) root.toast = names.toast;
  if (names.bodyFont) root.ui_font = names.bodyFont;
  const oldWork = installedNode('work-body'), oldPanel = installedNode('panel');
  const oldActive = installedNode(active[0].id);
  const oldContent = oldActive?.content as Record<string, unknown> | undefined;
  const oldPane = oldContent?.pane as Record<string, unknown> | undefined;
  sidebar.background = '#00000000';
  // Custom layouts need not use the stock sidebar split. Only change the
  // slots that the Spaces view can size and reconcile at runtime.
  const child = (parent: Record<string, unknown> | undefined, id: string) =>
    (parent?.children as Record<string, unknown>[] | undefined)?.find(node => node.id === id);
  const lists = child(sidebar, 'sidebar-lists');
  const spaces = child(lists, 'spaces');
  if (lists && spaces && child(lists, 'agents')) {
    Object.assign(lists, edits.sidebarLists);
    spaces.size = structuredClone(edits.spaces.size);
    delete spaces.min;
  }
  // Releases with the same border insets as 0.1.18 must carry its workBody edit.
  const workPadding = release?.workBody?.padding ?? edits.workBody.padding;
  const managedPadding = [edits.workBody.padding, [0, 6], ...Object.values(releaseEdits).flatMap(entry => entry.workBody ? [entry.workBody.padding] : [])];
  const oldPadding = oldWork?.padding;
  work.padding = managedPadding.some(value => isDeepStrictEqual(oldPadding, value))
    ? structuredClone(workPadding) : retained(oldWork, 'padding', 8, workPadding);
  // The panel sits flush against the panes. Herdr's stock 8 and the 6 this
  // look shipped before are ours to move; any other gap is the user's.
  work.gap = [8, 6].includes(oldWork?.gap as number) ? 0 : retained(oldWork, 'gap', 8, 0);
  const previousPaneBorder = { width: 0.5, color: '#38383a' };
  active[0].border = retained(oldActive, 'border', previousPaneBorder, retained(active[0], 'border', undefined, edits.main.border));
  Object.assign(pane, structuredClone(edits.pane)); delete pane.shadow;
  pane.gap = retained(oldPane, 'gap', 8, edits.pane.gap);
  pane.radius = retained(oldPane, 'radius', 12, edits.pane.radius);
  const invisible = { width: 0, color: '#00000000' };
  pane.border = isDeepStrictEqual(oldPane?.border, invisible) ? structuredClone(edits.pane.border) : retained(oldPane, 'border', { width: 1, color: '#38383a' }, edits.pane.border);
  if (isDeepStrictEqual(pane.border, previousPaneBorder)) pane.border = structuredClone(edits.pane.border);
  pane.focus = isDeepStrictEqual(oldPane?.focus, invisible) ? structuredClone(edits.pane.focus) : retained(oldPane, 'focus', { width: 1, color: 'accent' }, edits.pane.focus);
  headerContent.mod = names.pane; headerContent.props = { ...object(headerContent.props ?? {}), ...names.props?.pane };
  Object.assign(panel, structuredClone(edits.dock));
  panel.border = retained(oldPanel, 'border', { width: 1, color: '#38383a' }, edits.dock.border);
  panel.radius = retained(oldPanel, 'radius', 12, edits.dock.radius);
  if (hasNativeLookFeatures(names.release) && names.windowBlur !== false) root.window_blur = true;
  if (names.release === '0.1.16') {
    root.background = edits.blur.background;
    Object.assign(object(root.colors), edits.blur.colors);
    sidebar.background = edits.blur.sidebar;
    panel.background = pane.background = edits.blur.panel;
  }
  if (release && 'paneBackground' in release) panel.background = pane.background = release.paneBackground;
  // Earlier looks froze the whole top row to pin the rail, which also froze the sidebar edge.
  delete root.resizable;
  if (names.rail) {
    // Only replace the stock dock slots in the generated Spider layout.
    body.children.splice(body.children.indexOf(one('changes')), 1);
    body.children.splice(body.children.indexOf(one('files')), 1, {
      id: 'reports', type: 'block', content: { mod: 'spider-reports', props: { ...names.props?.reports } },
    });
    if (body.active === 'files' || body.active === 'changes') body.active = 'reports';
  }
  body.children.push({ id: 'spider', type: 'block', content: { mod: names.spider, props: { ...names.props?.spider, ...(names.rail ? { rail: true } : {}) } } });
  if (names.rail) {
    // Like the spider block, these come from setup, never the previous installed layout.
    const entries = names.railEntries ?? [];
    body.children.push(...entries.map(railEntryBlock));
    const children = (root.children as Record<string, unknown>[] | undefined) ?? [];
    const index = children.findIndex(child => child.id === 'work' || child === work);
    if (index < 0) throw new HerdrError('layout-anchor-mismatch', 'Expected work at the root before adding notification-rail');
    const width = 44;
    // min and max pin the rail; the row stays resizable so the sidebar edge can still be dragged.
    children.splice(index + 1, 0, { id: 'notification-rail', type: 'block', size: { px: width }, min: width, max: width, radius: 0,
      content: { mod: names.rail, props: { ...names.props?.rail, ...(entries.length ? { entries: entries.map(railEntryButton) } : {}) } } });
  }
  return root;
}
