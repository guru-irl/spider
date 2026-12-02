// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DoctorFailure } from '../setup/doctor.js';

const REGISTRATION = 'spider-rail.json';
const REGISTRATION_BYTES = 16 * 1024;
const ENTRY_LIMIT = 4;
const controls = /[\p{Cc}\u2028\u2029]/u;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export interface RailEntry {
  mod: string;
  name: string;
  icon: string;
  props?: Record<string, unknown>;
  badge?: string;
}
interface Issue { mod: string; kind: 'invalid' | 'skipped'; reason: string }
interface RailEntries { entries: RailEntry[]; issues: Issue[] }

async function registration(path: string): Promise<unknown> {
  // Cap the read even if the file grows. A pipe must not block setup.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('registration must be a regular file');
    const buffer = Buffer.alloc(REGISTRATION_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > REGISTRATION_BYTES) throw new Error('registration exceeds 16 KiB');
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))); }
    catch { throw new Error('registration must be valid UTF-8 JSON'); }
  } finally { await file.close(); }
}

async function validate(directory: string, mod: string, input: unknown): Promise<RailEntry & { order: number }> {
  const fields = record(input);
  if (!fields) throw new Error('registration must be a JSON object');
  const { version, name, icon, order = 100, props, badge } = fields;
  if (version !== 1) throw new Error('version must be 1');
  if (typeof name !== 'string' || !name.trim() || Array.from(name).length > 32 || controls.test(name)) throw new Error('name must be nonblank, at most 32 characters, and contain no control characters');
  if (typeof icon !== 'string' || !icon.endsWith('.svg') || isAbsolute(icon) || icon.includes('..') || icon.includes('\\') || controls.test(icon)) throw new Error('icon must be a relative .svg path with no traversal, backslash, or control characters');
  if (typeof order !== 'number' || !Number.isFinite(order)) throw new Error('order must be a finite number');
  const panelProps = record(props);
  if (props !== undefined && !panelProps) throw new Error('props must be a JSON object');
  if (badge !== undefined && (typeof badge !== 'string' || (!isAbsolute(badge) && !badge.startsWith('~/')) || badge.includes('\0'))) throw new Error('badge must be an absolute path or start with ~/');
  const path = await realpath(join(directory, icon)).catch(() => undefined);
  if (!path || !(await stat(path).catch(() => undefined))?.isFile()) throw new Error('icon must name an existing file');
  const local = relative(await realpath(directory), path);
  if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error('icon must not point outside the mod folder');
  return { mod, name, icon, order, ...(panelProps ? { props: panelProps } : {}), ...(badge !== undefined ? { badge } : {}) };
}

export async function readRailEntries(appHome: string, managedMods: readonly string[]): Promise<RailEntries> {
  const mods = join(appHome, 'mods');
  const entries: Awaited<ReturnType<typeof validate>>[] = [], issues: Issue[] = [];
  let folders;
  try { folders = await readdir(mods, { withFileTypes: true }); }
  catch (error) {
    return { entries, issues: missing(error) ? [] : [{ mod: 'mods/', kind: 'invalid', reason: 'cannot list mod folders' }] };
  }
  for (const folder of folders) {
    if (!folder.isDirectory() && !folder.isSymbolicLink()) continue;
    const mod = folder.name, directory = join(mods, mod);
    try {
      const input = await registration(join(directory, REGISTRATION));
      if (!/^[a-z][a-z0-9-]*$/.test(mod)) throw new Error('mod name must start with a lowercase ASCII letter and contain only lowercase ASCII letters, digits, or hyphens');
      if (managedMods.includes(mod)) throw new Error('setup installs this mod');
      entries.push(await validate(directory, mod, input));
    } catch (error) {
      if (!missing(error) && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') {
        issues.push({ mod, kind: 'invalid', reason: error instanceof Error && !('code' in error) ? error.message : 'cannot read registration' });
      }
    }
  }
  entries.sort((a, b) => a.order - b.order || (a.mod < b.mod ? -1 : 1));
  for (const { mod } of entries.slice(ENTRY_LIMIT)) issues.push({ mod, kind: 'skipped', reason: `outside the limit of ${ENTRY_LIMIT} rail entries` });
  return { entries: entries.slice(0, ENTRY_LIMIT), issues };
}

export const isRailEntryId = (id: unknown): id is `ext-${string}` => typeof id === 'string' && id.startsWith('ext-');
interface RailEntryBlock { id: `ext-${string}`; type: 'block'; content: Pick<RailEntry, 'mod' | 'props'> }
interface RailEntryButton extends Pick<RailEntry, 'name' | 'icon' | 'badge'> { id: `ext-${string}` }
export const railEntryBlock = ({ mod, props }: RailEntry): RailEntryBlock => ({ id: `ext-${mod}`, type: 'block', content: { mod, ...(props === undefined ? {} : { props }) } });
export const railEntryButton = ({ mod, name, icon, badge }: RailEntry): RailEntryButton => ({ id: `ext-${mod}`, name, icon: `mods/${mod}/${icon}`, ...(badge === undefined ? {} : { badge }) });

export async function inspectRailEntries(appHome: string, managedMods: readonly string[], layout: unknown): Promise<DoctorFailure[]> {
  const issue = (code: string, message: string): DoctorFailure => ({ item: 'layout-theme', code, message, repair: 'Check the rail registrations and rerun /herdr-setup.' });
  const drift = (message: string) => issue('rail-layout-drift', message);
  const { entries, issues } = await readRailEntries(appHome, managedMods);
  const warnings = issues.map(({ mod, kind, reason }) => issue(kind === 'invalid' ? 'rail-registration-invalid' : 'rail-entry-skipped', `${JSON.stringify(mod)}: ${reason}.`));
  const records = (value: unknown): Record<string, unknown>[] => {
    const values: unknown[] = Array.isArray(value) ? value : [];
    return values.map(record).filter(node => node !== undefined);
  };
  const nodes: Record<string, unknown>[] = [];
  const walk = (value: unknown) => {
    const node = record(value);
    if (!node) return;
    nodes.push(node);
    records(node.children).forEach(walk);
  };
  walk(layout);
  const panel = nodes.find(node => node.id === 'panel');
  const body = records(panel?.children).find(node => node.id === 'panel-body');
  const blocks = records(body?.children).filter(node => isRailEntryId(node.id));
  const rail = nodes.find(node => node.id === 'notification-rail');
  const buttons = records(record(record(rail?.content)?.props)?.entries);
  const ids = entries.map(({ mod }) => `ext-${mod}`);
  const selected = new Set(ids);
  const skipped = new Set(issues.filter(issue => issue.kind === 'skipped').map(issue => `ext-${issue.mod}`));
  for (const id of new Set([...nodes, ...buttons].map(node => node.id).filter(isRailEntryId))) {
    if (!selected.has(id)) warnings.push(drift(`${JSON.stringify(id)} ${skipped.has(id) ? 'is installed but no longer in the first four registrations' : 'has no valid registration'}.`));
  }
  for (const entry of entries) {
    const expected = railEntryBlock(entry), matching = blocks.filter(node => node.id === expected.id), rows = buttons.filter(node => node.id === expected.id);
    if (!matching.length || !rows.length) warnings.push(drift(`${entry.mod} is missing from the installed panel stack or rail.`));
    else if (matching.length !== 1 || rows.length !== 1 || matching[0]!.type !== expected.type || !isDeepStrictEqual(matching[0]!.content, expected.content) || !isDeepStrictEqual(rows[0], railEntryButton(entry))) {
      warnings.push(drift(`${entry.mod} differs from its installed rail entry.`));
    }
  }
  for (const installed of [blocks, buttons]) {
    const order = installed.map(node => node.id).filter(id => typeof id === 'string' && selected.has(id));
    const present = new Set(order);
    if (order.length === present.size && !isDeepStrictEqual(order, ids.filter(id => present.has(id)))) {
      warnings.push(drift(`Installed rail entry order differs from the registrations: ${ids.join(', ')}.`));
      break;
    }
  }
  return warnings;
}
