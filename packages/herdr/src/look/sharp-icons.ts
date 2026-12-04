// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';

interface StagedAsset { path: string; bytes: Buffer }
interface IconAsset { name: string; bytes: Buffer }

export function italicizeClone(source: string, mod: string): string {
  const one = (old: string, next: string): void => {
    if (source.split(old).length !== 2) throw new Error(`Italic ${mod} anchor changed`);
    source = source.replace(old, () => next);
  };
  if (mod === 'agents') {
    one('const nameText = (name, idle) =>', 'const nameText = (name, idle, key) =>');
    one('.text_color(idle ? t.muted : t.foreground).child(name);', '.text_color(idle ? t.muted : t.foreground).child(italicName(SpiderItalicTextView, `agent-${key}`, name, idle ? t.muted : t.foreground));');
    one('.child(k.name || k.template || k.program?.name || k.address)', '.child(italicName(SpiderItalicTextView, `child-${k.key}`, k.name || k.template || k.program?.name || k.address, on ? t.foreground : t.muted))');
    one('.child(name)) : nameText(name, idle))', '.child(italicName(SpiderItalicTextView, `agent-${a.address}`, name, idle ? t.muted : t.foreground))) : nameText(name, idle, a.address))');
    one('nameText(more, idle)', 'nameText(more, idle, `${a.address}-detail`)');
    one('.child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))', '.child(div().truncate().text_color(t[g.status] ?? t.dim).child(!byPriority && g.id !== "pinned" ? italicName(SpiderItalicTextView, `space-group-${g.id}`, g.label, t[g.status] ?? t.dim) : g.label))');
    source = source.replace('.child(target.name)', '.child(italicName(SpiderItalicTextView, `parked-${id}`, target.name, target.action ? t.foreground : t.dim))');
  } else if (mod === 'spaces') {
    one('.child(w.name))', '.child(italicName(SpiderItalicTextView, `space-${w.id}`, w.name, t.foreground)))');
    // Releases before the machine groups have no remote rows.
    if (source.includes('.child(remoteName))')) one('.child(remoteName))', '.child(italicName(SpiderItalicTextView, `space-${w.id}`, remoteName, t.foreground)))');
  } else if (mod === 'pane') {
    one('.child(sessionName ?? spiderName)', '.child(italicName(SpiderItalicTextView, `pane-name-${p.pane}`, sessionName ?? spiderName, namePill?.text ?? t.foreground))');
    one('.child(spiderParent)))', '.child(italicName(SpiderItalicTextView, `pane-parent-${p.pane}`, spiderParent, parentPill?.text ?? t.muted ?? t.dim))))');
  } else if (mod === 'tabs') {
    one('.child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))', '.child(div().max_w(170).truncate().child(program?.agent || name === space?.name ? italicName(SpiderItalicTextView, `tab-${c.id}`, name, c.active ? t.foreground : t.muted) : name).when(c.zoomed, el => el.child(" Z")))');
  } else return source;
  return 'import { TextView as SpiderItalicTextView } from "gpui-base";\nimport { italicName } from "./shared/italic.js";\n' + source;
}

export function stageItalicNames(files: StagedAsset[], mods: string): void {
  const changed = new Map<string, Buffer>();
  for (const file of files) {
    const parts = relative(mods, file.path).split(sep);
    if (parts.length !== 2 || parts[1] !== 'main.js' || !['spider-agents', 'spider-spaces', 'spider-pane', 'spider-tabs'].includes(parts[0])) continue;
    file.bytes = Buffer.from(italicizeClone(file.bytes.toString('utf8'), parts[0].slice('spider-'.length)));
    changed.set(file.path, file.bytes);
  }
  updateHashes(files, mods, changed);
}

/** Redirect spider-owned mods to their chrome clone, leaving built-ins untouched. */
export function stageSharpIcons(files: StagedAsset[], mods: string, icons: readonly IconAsset[]): void {
  const changed = new Map<string, Buffer>();
  const clones = new Set(['spider-agents', 'spider-spaces', 'spider-pane', 'spider-tabs', 'spider-chrome', 'spider-menu', 'spider-new-menu']);
  for (const file of files) {
    const parts = relative(mods, file.path).split(sep);
    if (parts.length !== 2 || !clones.has(parts[0]) || parts[1] !== 'main.js') continue;
    const original = file.bytes.toString('utf8');
    let rewritten = original.replaceAll('mods/workspace-chrome/', 'mods/spider-chrome/')
      .replaceAll('mods/pane/close.svg', 'mods/spider-chrome/x.svg');
    if (parts[0] === 'spider-pane') rewritten = rewritten.replaceAll('mods/spider-chrome/terminal.svg', 'mods/workspace-chrome/terminal.svg');
    if (rewritten !== original) { file.bytes = Buffer.from(rewritten); changed.set(file.path, file.bytes); }
  }
  for (const icon of icons) {
    if (!/^[a-z0-9-]+\.svg$/.test(icon.name)) throw new Error('Invalid sharp icon name');
    const path = join(mods, 'spider-chrome', icon.name);
    const matches = files.filter(file => file.path === path);
    if (matches.length > 1) throw new Error(`Duplicate staged icon: ${icon.name}`);
    if (matches.length) matches[0].bytes = icon.bytes;
    else files.push({ path, bytes: icon.bytes });
    changed.set(path, icon.bytes);
  }
  updateHashes(files, mods, changed);
}

function updateHashes(files: StagedAsset[], mods: string, changed: ReadonlyMap<string, Buffer>): void {
  for (const manifest of files) {
    const rel = relative(mods, manifest.path), parts = rel.split(sep);
    if (parts.length !== 2 || !parts[0].startsWith('spider-') || parts[1] !== 'mod.json') continue;
    const data = JSON.parse(manifest.bytes.toString('utf8'));
    const hashes = data.patchState?.files;
    if (!hashes || typeof hashes !== 'object') continue;
    let updated = false;
    for (const [path, bytes] of changed) {
      const name = relative(join(mods, parts[0]), path);
      if (Object.hasOwn(hashes, name)) { hashes[name] = createHash('sha256').update(bytes).digest('hex'); updated = true; }
    }
    if (updated) manifest.bytes = Buffer.from(JSON.stringify(data));
  }
}
