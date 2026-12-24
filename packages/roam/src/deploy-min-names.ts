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
    if (!warned) console.warn('Warning: Could not preserve all Herdr names during deploy');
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
      const names = new Map<string, string>();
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
          for (const space of spaces.filter(space => space.machine === machine)) {
            const row = rows.get(space.id) ?? rows.get(localId(space.id));
            if (typeof row?.name === 'string') names.set(`space:${space.id}`, row.name);
            if (!Array.isArray(row?.tabs)) continue;
            const tabs = new Map(row.tabs.map(value => { const tab = object(value); return [text(tab.id), tab.name]; }));
            for (const { id } of space.tabs) {
              const name = tabs.get(id) ?? tabs.get(localId(id));
              if (typeof name === 'string') names.set(`tab:${id}`, name);
            }
          }
        } catch { warn(); }
      }));
      if (phase === 'save') {
        // The deploy already has one owner. Publish the first snapshot whole.
        const temp = `${file}.${process.pid}`;
        writeFileSync(temp, JSON.stringify(Object.fromEntries(names)), { mode: 0o600 });
        renameSync(temp, file);
        return;
      }
      const saved = object(JSON.parse(readFileSync(file, 'utf8')));
      for (const [key, current] of names) {
        if (signal.aborted) break;
        const name = saved[key];
        if (current !== '' || typeof name !== 'string' || name === '') continue;
        const split = key.indexOf(':'), id = key.slice(split + 1);
        try {
          const reply = object(await appCli(app, ['do', `${key.slice(0, split)}.rename`, JSON.stringify({ id, name })], env, undefined, undefined, { signal }));
          if (reply.error !== undefined) warn();
        } catch { warn(); }
      }
    } catch { warn(); }
    finally { clearTimeout(timer); }
  };
}
