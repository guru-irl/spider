import { expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { buildFixture } from '../../../../scripts/test-bundle';
import { RunStore } from '../run-store';
import { readSupervisorState, supervisorIsAlive } from '../durable-child';
import { freshDb } from './helpers/testutil';

async function runFreshInstall(open: typeof freshDb = freshDb, parent = dirname(resolve('.'))) {
  const root = mkdtempSync(join(parent, 'fresh-subagent-'));
  const directory = join(root, 'run'), dist = join(root, 'dist', 'herdr');
  let db: ReturnType<typeof freshDb> | undefined;
  try {
    db = open();
    const store = new RunStore(db);
    const probe = createRequire(join(root, 'probe.cjs'));
    for (const name of ['typebox', '@earendil-works/pi-tui']) expect(() => probe.resolve(name)).toThrow();
    mkdirSync(dist, { recursive: true }); mkdirSync(join(root, 'node_modules'));
    for (const name of ['better-sqlite3', 'sqlite-vec', 'fastembed', 'turndown']) {
      symlinkSync(resolve('node_modules', name), join(root, 'node_modules', name), 'junction');
    }
    const supervisor = join(dist, 'subagent-supervisor.mjs');
    copyFileSync(resolve('dist/herdr/subagent-supervisor.mjs'), supervisor);
    const parent = join(root, 'parent.mjs'), child = join(root, 'child.mjs');
    await buildFixture({ stdin: { resolveDir: resolve('.'), sourcefile: 'fresh-parent.ts', contents: `
      import { spawnDurableChild } from ${JSON.stringify(resolve('packages/subagents/src/durable-child.ts'))};
      import { readFileSync } from 'node:fs';
      const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
      const handle = spawnDurableChild(spec);
      console.log(JSON.stringify(await handle.wait()));
    ` }, outfile: parent, external: ['better-sqlite3', 'sqlite-vec'] });
    writeFileSync(child, `import Database from 'better-sqlite3';
      const db = new Database(process.env.FIXTURE_DB);
      db.prepare('INSERT INTO run_events (run_id,session_id,ts,type,summary,payload) VALUES (?,?,?,?,?,?)')
        .run(process.env.FIXTURE_RUN, 'fixture-parent', Date.now(), 'message', 'Fixture completed', JSON.stringify({stopReason:'stop'}));
      db.close();
    `);
    const { id } = store.create({ sessionId: 'fixture-parent', agent: 'worker', task: 'Return a result' });
    store.start(id); store.setLaunch(id, { childMode: 'print' });
    const dbPath = db.raw.name;
    const spec = { argv: [process.execPath, child], cwd: root, childMode: 'print',
      env: { FIXTURE_DB: dbPath, FIXTURE_RUN: id },
      supervisor: { entry: supervisor, directory, dbPath, runId: id, sessionId: 'fixture-parent' } };
    const request = join(root, 'parent.json'); writeFileSync(request, JSON.stringify(spec));
    const result = spawnSync(process.execPath, [parent, request], { cwd: root, encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: join(root, 'pi') } });
    const log = existsSync(join(directory, 'supervisor.log')) ? readFileSync(join(directory, 'supervisor.log'), 'utf8') : '';
    expect(result.error, log).toBeUndefined();
    expect(result.status, `${result.stderr}\n${log}`).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ exitCode: 0, result: 'Fixture completed' });
    expect(store.get(id)).toMatchObject({ status: 'done', result: 'Fixture completed' });
    expect(JSON.parse(readFileSync(join(directory, 'exit.json'), 'utf8'))).toEqual({ exitCode: 0, result: 'Fixture completed' });
  } finally {
    const state = readSupervisorState(directory);
    if (state && supervisorIsAlive(state)) process.kill(state.supervisorPid, 'SIGTERM');
    db?.close(); rmSync(root, { recursive: true, force: true });
  }
}

test('a parent and child finish through the packaged supervisor without Pi peers', () => runFreshInstall(), 30000);

test('a database initialization failure removes the fresh fixture', async () => {
  const parent = mkdtempSync(resolve('.spider/scratch/tmp/fresh-db-failure-'));
  try {
    await expect(runFreshInstall(() => { throw new Error('fixture database failed'); }, parent)).rejects.toThrow('fixture database failed');
    expect(readdirSync(parent)).toEqual([]);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
