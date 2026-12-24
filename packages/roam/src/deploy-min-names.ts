import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAppClient } from '@spider/herdr/client/app';
import { invokeCli as appCli } from '@spider/herdr/client/cli-transport';
import { invokeCli as coreCli } from '@spider/herdr/client/hc';
import { object, text } from '@spider/herdr/client/parse';

export function keepHerdrNames(dir: string, core: () => { binary: string; env: NodeJS.ProcessEnv }, app: string):
  (phase: 'save' | 'restore') => Promise<void> {
  const file = join(dir, 'herdr-names.json');
  let warned = false;
  const warn = () => {
    if (!warned) console.warn(`Warning: Could not keep all Herdr names. Saved names: ${file}`);
    warned = true;
  };
  return async (phase: 'save' | 'restore') => {
    if (existsSync(file) === (phase === 'save')) return;
    const deadline = new AbortController(), { signal } = deadline;
    // Four seconds per phase plus up to three seconds for CLI termination.
    const timer = setTimeout(() => deadline.abort(), 4000);
    try {
      const { binary, env } = core();
      const spaces = await createAppClient({ binary: app, env }, signal).listSpaces();
      const saved = phase === 'restore' ? object(JSON.parse(readFileSync(file, 'utf8'))) : undefined;
      const found = new Map<string, string>();
      // Each machine finishes alone, so one that hangs cannot use up the others' time.
      await Promise.all([...new Set(spaces.map(space => space.machine))].map(async machine => {
        try {
          const input = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'doc.get',
            params: { name: 'herdr-app', on: machine ?? undefined } }) + '\n');
          const reply = object(await coreCli(binary, ['connect'], env, undefined, input, { signal }));
          const raw = object(object(reply.result).value).spaces;
          if (!Array.isArray(raw)) throw Error('Missing Herdr spaces');
          const rows = new Map(raw.map(value => { const row = object(value); return [text(row.id), row]; }));
          const prefix = machine ? `${machine}/` : '';
          const localId = (id: string) => id.startsWith(prefix) ? id.slice(prefix.length) : id;
          const names: [kind: 'space' | 'tab', id: string, name: unknown][] = [];
          for (const space of spaces.filter(space => space.machine === machine)) {
            const row = rows.get(space.id) ?? rows.get(localId(space.id));
            names.push(['space', space.id, row?.name]);
            if (!Array.isArray(row?.tabs)) continue;
            const tabs = new Map(row.tabs.map(value => { const tab = object(value); return [text(tab.id), tab.name]; }));
            for (const { id } of space.tabs) names.push(['tab', id, tabs.get(id) ?? tabs.get(localId(id))]);
          }
          for (const [kind, id, current] of names) {
            const key = `${kind}:${id}`, name = saved?.[key];
            if (!saved) { if (typeof current === 'string') found.set(key, current); continue; }
            if (current !== '' || typeof name !== 'string' || name === '') continue;
            if (signal.aborted) break;
            try {
              const result = object(await appCli(app, ['do', `${kind}.rename`, JSON.stringify({ id, name })], env, undefined, undefined, { signal }));
              if (result.error !== undefined) warn();
            } catch { warn(); }
          }
        } catch { warn(); }
      }));
      if (saved) return;
      // The deploy already has one owner. Publish the first snapshot whole.
      const temp = `${file}.${process.pid}`;
      writeFileSync(temp, JSON.stringify(Object.fromEntries(found)), { mode: 0o600 });
      renameSync(temp, file);
    } catch { warn(); }
    finally { clearTimeout(timer); }
  };
}
