import { expect, it, onTestFinished } from 'vitest';
import { existsSync, watch } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { openDbAt } from '@spider/db-core';
import { registerLinkedFolder } from '../../../db-core/src/__tests__/fixtures/store-links';
import { createHerdrHarness } from '../../../herdr/src/__tests__/isolated';
import { buildViteFixture } from '../../../../scripts/test-fixture-build';
import { piLaunchArgv } from '../relocate/launch-environment';

const runRealCore = process.platform === 'linux' && process.env.SPIDER_HERDR_E2E === '1';

it.skipIf(!runRealCore).each(['omits', 'sets a different'] as const)(
  'a real hc run pane opens both linked stores when the server %s root', async (server) => {
    const h = await createHerdrHarness('hc');
    onTestFinished(async () => {
      await h.close();
      expect(await h.remainingOwnedResources()).toEqual([]);
    });
    const root = h.directories.global, agent = h.directories.agent;
    const arrival = join(h.root, 'arrival'), home = join(h.root, 'home'), wrongRoot = join(h.root, 'other');
    const file = join(agent, 'sessions', 'arrival.jsonl'), receipt = join(h.root, 'resolved.json');
    const extension = resolve('dist/extension.js');
    await Promise.all([arrival, home, wrongRoot, dirname(file)].map(path => mkdir(path, { mode: 0o700 })));
    const catalog = openDbAt(join(root, 'spider.db'), 'global');
    const { worktree, repo } = (() => {
      try { return registerLinkedFolder(catalog, arrival); } finally { catalog.close(); }
    })();
    await writeFile(file, JSON.stringify({ type: 'session', version: 3, id: 'linked', timestamp: new Date().toISOString(), cwd: arrival }) + '\n', { mode: 0o600 });

    // Ask the real Pi process to open both exact handles, not just echo cwd or
    // its environment. Also load Spider so its actual startup writers run.
    const entry = join(h.root, 'read-store-handles.ts');
    await writeFile(entry, `
      import { renameSync, writeFileSync } from 'node:fs';
      import { resolveProject, openProjectReadOnly, openRepoReadOnly } from ${JSON.stringify(resolve('packages/db-core/src/index.ts'))};
      export default function (pi) {
        pi.on('session_start', (_event, ctx) => {
          const project = resolveProject(ctx.cwd, { sessionId: ctx.sessionManager.getSessionId(), mode: 'read-only' });
          const wt = openProjectReadOnly(project);
          const repo = openRepoReadOnly(project);
          try {
            const receipt = ${JSON.stringify(receipt)};
            writeFileSync(receipt + ".part", JSON.stringify({
              project: wt?.raw.name, repo: repo?.raw.name, cwd: ctx.cwd,
              agent: process.env.PI_CODING_AGENT_DIR,
            }));
            renameSync(receipt + ".part", receipt);
          } finally { wt?.close(); repo?.close(); }
        });
      }
    `);
    await buildViteFixture({ configFile: false, logLevel: 'error', build: {
      ssr: entry, outDir: h.root, emptyOutDir: false,
      rolldownOptions: { external: ['better-sqlite3'], output: { entryFileNames: 'read-store-handles.mjs' } },
    } });
    for (const env of [h.localEnv, h.remoteEnv]) {
      Object.assign(env, { HOME: home, PI_CODING_AGENT_DIR: wrongRoot, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' });
      delete env.PI_CODING_AGENT_SESSION_DIR;
      if (server === 'omits') delete env.SPIDER_GLOBAL_ROOT;
      else env.SPIDER_GLOBAL_ROOT = wrongRoot;
    }
    await h.start();
    // Deliberately change the client's environment only after the server is
    // running. The launch must work through explicit argv, not inheritance.
    h.localEnv.SPIDER_GLOBAL_ROOT = root;
    h.localEnv.PI_CODING_AGENT_DIR = agent;
    const argv = piLaunchArgv(resolve('node_modules/.bin/pi'), file, {
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: agent, PI_SUBAGENT_CHILD: '0',
    });
    const ready = new Promise<void>((resolveReady, rejectReady) => {
      const checkReceipt = () => { if (existsSync(receipt)) resolveReady(); };
      const watcher = watch(h.root, checkReceipt);
      watcher.on('error', rejectReady);
      onTestFinished(() => watcher.close());
      checkReceipt();
    });
    await Promise.all([ready, h.hc.run({ argv: [...argv, '--mode', 'rpc', '--offline', '--no-extensions', '--no-skills',
      '-e', extension, '-e', join(h.root, 'read-store-handles.mjs')], cwd: arrival, labels: {},
      parent: null, outliveParent: true, background: true, noNotify: true })]);
    expect(JSON.parse(await readFile(receipt, 'utf8'))).toEqual({ project: worktree.file, repo: repo.file, cwd: arrival, agent });
    expect(await readdir(arrival)).toEqual([]);
  }, 45_000,
);
