// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { FullHerdrConfig, HerdrConfig, HerdrConfigBase, MachineName, MachineRuntime } from './contracts.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { HerdrError, object, text, absolutePath } from './client/parse.js';
function list(value: unknown): unknown[] { if (!Array.isArray(value)) throw new HerdrError('invalid-config', 'Expected a list'); return value; }
function limit(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new HerdrError('invalid-config', 'Configured limit is out of range'); return value;
}
function layout(value: unknown): 'panes' | 'tabs' {
  if (value !== 'panes' && value !== 'tabs') throw new HerdrError('invalid-config', 'layout must be panes or tabs');
  return value;
}
function wrapperIdentity(value: unknown): HerdrConfig['admin']['wrappers'][number] {
  if (typeof value === 'string') {
    const path = absolutePath(value);
    let current: string;
    try { current = createHash('sha256').update(readFileSync(path)).digest('hex'); }
    catch { throw new HerdrError('invalid-config', `Admin wrapper ${JSON.stringify(path)} requires {path, sha256}; cannot read wrapper to compute its current sha256`); }
    throw new HerdrError('invalid-config', `Admin wrapper ${JSON.stringify(path)} requires {path, sha256}. Review the file before approving it. Current sha256: ${current}`);
  }
  const wrapper = object(value), path = absolutePath(wrapper.path);
  if (typeof wrapper.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(wrapper.sha256))
    throw new HerdrError('invalid-config', 'Wrapper sha256 must be 64 lowercase hexadecimal characters');
  return { path, sha256: wrapper.sha256 };
}
export function parseHerdrConfig<T extends { app: unknown; mode?: 'full' }>(value: T): FullHerdrConfig;
export function parseHerdrConfig(value: unknown): HerdrConfig;
export function parseHerdrConfig(value: unknown): HerdrConfig {
  const c = object(value);
  const mode = c.mode === undefined ? 'full' : c.mode;
  if (mode !== 'full' && mode !== 'core-only') throw new HerdrError('invalid-config', 'mode must be full or core-only');
  const app = mode === 'full' ? object(c.app) : null, core = object(c.core);
  const limits = object(c.limits ?? {}), retention = object(c.retention ?? {}), admin = object(c.admin ?? {}), look = object(c.look ?? {});
  if (c.notifications !== undefined && (!c.notifications || typeof c.notifications !== 'object' || Array.isArray(c.notifications))) throw new HerdrError('invalid-config', 'notifications must be an object');
  const notifications = object(c.notifications ?? {});
  if (notifications.sound !== undefined && typeof notifications.sound !== 'boolean') throw new HerdrError('invalid-config', 'notifications.sound must be boolean');
  if (look.windowBlur !== undefined && typeof look.windowBlur !== 'boolean') throw new HerdrError('invalid-config', 'look.windowBlur must be boolean');
  if (look.autoHideTabs !== undefined && typeof look.autoHideTabs !== 'boolean') throw new HerdrError('invalid-config', 'look.autoHideTabs must be boolean');
  if (c.enabled !== undefined && c.enabled !== 'auto' && typeof c.enabled !== 'boolean') throw new HerdrError('invalid-config', 'enabled must be auto or boolean');
  if (c.automaticSubagentPanes !== undefined && typeof c.automaticSubagentPanes !== 'boolean') throw new HerdrError('invalid-config', 'automaticSubagentPanes must be boolean');
  if (c.paneSource !== undefined && typeof c.paneSource !== 'boolean') throw new HerdrError('invalid-config', 'paneSource must be boolean');
  if (c.resume !== undefined && c.resume !== 'offer' && c.resume !== 'auto') throw new HerdrError('invalid-config', 'resume must be offer or auto');
  const spaces = (c.spaces === undefined && mode === 'core-only' ? [] : list(c.spaces)).map(value => {
    const s = object(value); return { name: text(s.name), ...(s.layout === undefined ? {} : { layout: layout(s.layout) }), sessions: list(s.sessions).map(value => {
      const selector = object(value);
      if (selector.file !== undefined) return { file: absolutePath(selector.file) };
      return { name: text(selector.name), ...(selector.sessionId === undefined ? {} : { sessionId: text(selector.sessionId) }) };
    }) };
  });
  const machines = list(c.machines).map(value => {
    const m = object(value), r = object(m.runtime), commands = object(r.commands);
    if (m.paneSource !== undefined && typeof m.paneSource !== 'boolean') throw new HerdrError('invalid-config', 'machines[].paneSource must be boolean');
    let globalRoot: string | undefined;
    if (m.globalRoot !== undefined) {
      try { globalRoot = absolutePath(m.globalRoot); }
      catch { throw new HerdrError('invalid-config', 'machines[].globalRoot must be an absolute path'); }
      if (/[\x00-\x1f\x7f-\x9f]/.test(globalRoot)) throw new HerdrError('invalid-config', 'machines[].globalRoot must not contain control characters');
    }
    const nodePath = m.nodePath === undefined ? undefined : absolutePath(m.nodePath);
    if (globalRoot !== undefined && nodePath !== undefined && (!posix.isAbsolute(nodePath) || nodePath.includes('=')))
      throw new HerdrError('invalid-config', 'machines[].nodePath must be an absolute POSIX path without = when globalRoot is set');
    const parsedCommands: Record<string, readonly string[]> = {};
    for (const [language, command] of Object.entries(commands)) parsedCommands[language] = list(command).map(text);
    const runtime: MachineRuntime = { cwd: r.cwd === null || r.cwd === undefined ? null : absolutePath(r.cwd), directory: absolutePath(r.directory), commands: parsedCommands };
    return { name: text(m.name) as MachineName, aliases: list(m.aliases ?? []).map(text), runtime, paneSource: m.paneSource === true, ...(nodePath === undefined ? {} : { nodePath }), ...(globalRoot === undefined ? {} : { globalRoot }) };
  });
  let fonts: HerdrConfig['fonts'];
  if (c.fonts !== undefined) {
    const f = object(c.fonts); fonts = {};
    for (const kind of ['body', 'label', 'paths'] as const) if (f[kind] !== undefined) {
      const font = object(f[kind]); fonts[kind] = { path: absolutePath(font.path), license: absolutePath(font.license) };
    }
  }
  const shared: HerdrConfigBase = { paneSource: c.paneSource !== false, notifications: { sound: notifications.sound !== false }, look: { autoHideTabs: look.autoHideTabs !== false, windowBlur: look.windowBlur !== false }, automaticSubagentPanes: c.automaticSubagentPanes === true, layout: c.layout === undefined ? 'panes' : layout(c.layout), enabled: c.enabled === undefined ? 'auto' : c.enabled as 'auto' | boolean,
    core: { binary: absolutePath(core.binary), config: absolutePath(core.config) },
    agentDirectory: absolutePath(c.agentDirectory), globalRoot: absolutePath(c.globalRoot), shellRc: absolutePath(c.shellRc), resume: c.resume === 'auto' ? 'auto' : 'offer', spaces, machines,
    ...(fonts ? { fonts } : {}), limits: { auxiliaryPanes: limit(limits.auxiliaryPanes, 2, 1, 6), completedRows: limit(limits.completedRows, 50, 1, 10000), completedHours: limit(limits.completedHours, 24, 1, 8760) },
    retention: { foregroundDays: limit(retention.foregroundDays, 7, 1, 3650) }, admin: { wrappers: list(admin.wrappers ?? []).map(wrapperIdentity) } };
  return app ? { ...shared, mode: 'full', app: { binary: absolutePath(app.binary), home: absolutePath(app.home) } } : { ...shared, mode: 'core-only' };
}
