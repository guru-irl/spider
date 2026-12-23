import { readFile } from 'node:fs/promises';

export async function readFinishedMods(): Promise<Record<'agents' | 'spaces' | 'pane' | 'tabs' | 'workspace-chrome', string>> {
  const names = ['agents', 'spaces', 'pane', 'tabs', 'workspace-chrome'] as const;
  const entries = await Promise.all(names.map(async name => [name, await readFile(new URL(`../../assets/mods/spider-${name === 'workspace-chrome' ? 'chrome' : name}/main.js`, import.meta.url), 'utf8')] as const));
  return Object.fromEntries(entries) as Record<typeof names[number], string>;
}
