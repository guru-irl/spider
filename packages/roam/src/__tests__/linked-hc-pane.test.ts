import { expect, it, onTestFinished, vi } from 'vitest';
import { existsSync, watch } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { openDbAt } from '@spider/db-core';
import { registerLinkedFolder } from '../../../db-core/src/__tests__/fixtures/store-links';
import { createHerdrHarness, type HerdrHarness } from '../../../herdr/src/__tests__/isolated';
import type { TerminalAddress, TerminalHandle } from '../../../herdr/src/contracts';
import { openProjectPane, type HerdrClient } from '../../../intercom/src/project-agent';
import { buildViteFixture } from '../../../../scripts/test-fixture-build';
import { piLaunchArgv } from '../relocate/launch-environment';

const runRealCore = process.platform === 'linux' && process.env.SPIDER_HERDR_E2E === '1';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function waitForReceipt(h: HerdrHarness, receipt: string, launch: () => Promise<TerminalHandle>): Promise<TerminalHandle> {
  const events = h.hc.events();
  let address: TerminalAddress | undefined;
  let rejectExit!: (error: Error) => void;
  const exited = new Promise<never>((_, reject) => { rejectExit = reject; });
  // The pane can exit before the launch reply is observed.
  void exited.catch(() => {});
  const checkTerminal = (terminal: { address: TerminalAddress; state: string; exitCode: number | null }) => {
    if (terminal.address === address && terminal.state === 'finished') rejectExit(new Error(`Pane exited before its receipt: ${JSON.stringify(terminal)}`));
  };
  const unsubscribe = events.subscribe(event => {
    if (event.type === 'snapshot' || event.type === 'missed') event.terminals.forEach(checkTerminal);
    else if ((event.type === 'finished' || event.type === 'lost' || event.type === 'removed') && event.terminal === address)
      rejectExit(new Error(`Pane exited before its receipt: ${JSON.stringify(event)}`));
  });
  let resolveReceipt!: () => void, rejectReceipt!: (error: Error) => void;
  const ready = new Promise<void>((resolveReady, rejectReady) => { resolveReceipt = resolveReady; rejectReceipt = rejectReady; });
  const checkReceipt = () => { if (existsSync(receipt)) resolveReceipt(); };
  const watcher = watch(dirname(receipt), checkReceipt);
  watcher.on('error', rejectReceipt);
  try {
    await events.ready;
    checkReceipt();
    const handle = await launch();
    address = handle.address;
    checkTerminal(await h.hc.get(address));
    checkReceipt();
    await Promise.race([ready, exited]);
    return handle;
  } finally { watcher.close(); unsubscribe(); events.dispose(); }
}

it.skipIf(!runRealCore).each(['omits', 'sets a different', 'project pane'] as const)(
  'a real hc pane opens both linked stores when the server %s root', async (server) => {
    const h = await createHerdrHarness('hc');
    // The harness removes its own root in close(), so keep the arrival beside
    // it until after every pane and startup writer has stopped.
    const arrival = `${h.root}-arrival`;
    onTestFinished(async () => {
      try {
        await h.close();
        expect(await h.remainingOwnedResources()).toEqual([]);
        if (existsSync(arrival)) expect(await readdir(arrival)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await rm(arrival, { recursive: true, force: true });
      }
    });
    const home = join(h.root, 'home'), wrongRoot = join(h.root, 'other'), wrongAgent = join(h.root, 'other-agent');
    const agent = server === 'project pane' ? join(home, '.pi', 'agent') : h.directories.agent;
    const root = server === 'project pane' ? join(agent, 'spider') : h.directories.global;
    const file = join(agent, 'sessions', 'arrival.jsonl'), receipt = join(h.root, 'resolved.json');
    const extension = resolve('dist/extension.js');
    await Promise.all([arrival, home, wrongRoot, wrongAgent, root, dirname(file)].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    await writeFile(join(root, 'config.json'), JSON.stringify({ organism: { enabled: false } }));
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
              agent: process.env.PI_CODING_AGENT_DIR, root: process.env.SPIDER_GLOBAL_ROOT,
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
      Object.assign(env, { HOME: home, PI_CODING_AGENT_DIR: wrongAgent, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' });
      delete env.PI_CODING_AGENT_SESSION_DIR;
      if (server === 'omits') delete env.SPIDER_GLOBAL_ROOT;
      else env.SPIDER_GLOBAL_ROOT = wrongRoot;
    }
    await h.start();
    // Deliberately change the client's environment only after the server is
    // running. The launch must work through explicit argv, not inheritance.
    h.localEnv.SPIDER_GLOBAL_ROOT = root;
    h.localEnv.PI_CODING_AGENT_DIR = agent;
    const pi = resolve('node_modules/.bin/pi');
    const flags = ['--session', file, '--mode', 'rpc', '--offline', '--no-extensions', '--no-skills',
      '-e', extension, '-e', join(h.root, 'read-store-handles.mjs')];
    if (server === 'project pane') {
      const launchReceipt = join(h.root, 'launch-env.txt'), piProbe = join(h.root, 'pi-probe');
      // Record the inherited environment before exec replaces the shell with Pi.
      await writeFile(piProbe, `#!/bin/sh\nprintf '%s\\n%s\\n' "$SPIDER_GLOBAL_ROOT" "$PI_CODING_AGENT_DIR" > ${quote(launchReceipt + '.part')}\nmv ${quote(launchReceipt + '.part')} ${quote(launchReceipt)}\nexec ${quote(pi)} "$@"\n`, { mode: 0o700 });
      vi.stubEnv('HOME', home);
      vi.stubEnv('SPIDER_GLOBAL_ROOT', undefined);
      vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
      vi.stubEnv('PI_INTERCOM_PI_BIN', piProbe);
      vi.stubEnv('PI_BIN', undefined);
      let pane: TerminalHandle | undefined;
      // The pane adapter receives the same pane run command as Herdr. The real
      // core executes that command string under its own server environment.
      const client: HerdrClient = { async run<T>(args: string[]) {
        if (args[0] === '--version') return { ok: true, data: 'herdr 0.7.5' as T };
        if (args[0] === 'pane' && args[1] === 'split') return { ok: true, data: { pane: { id: 'pane-1' } } as T };
        if (args[0] !== 'pane' || args[1] !== 'run' || args[2] !== 'pane-1') throw new Error(`Unexpected pane request: ${args.join(' ')}`);
        pane = await h.hc.run({ argv: ['/bin/sh', '-c', `${args[3]} ${flags.map(quote).join(' ')}`], cwd: arrival,
          labels: {}, parent: null, outliveParent: true, background: true, noNotify: true });
        return { ok: true, data: {} as T };
      } };
      const handle = await waitForReceipt(h, launchReceipt, async () => {
        await openProjectPane({ cwd: arrival, client });
        if (!pane) throw new Error('Project pane did not start');
        return pane;
      });
      expect((await readFile(launchReceipt, 'utf8')).trimEnd().split('\n')).toEqual([root, agent]);
      await waitForReceipt(h, receipt, async () => handle);
    } else {
      const argv = piLaunchArgv(pi, file, {
        PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
        SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: agent, PI_SUBAGENT_CHILD: '0',
      });
      await waitForReceipt(h, receipt, () => h.hc.run({ argv: [...argv, ...flags.slice(2)], cwd: arrival, labels: {},
        parent: null, outliveParent: true, background: true, noNotify: true }));
    }
    expect(JSON.parse(await readFile(receipt, 'utf8'))).toEqual({ project: worktree.file, repo: repo.file, cwd: arrival, agent, root });
    expect(await readdir(arrival)).toEqual([]);
  },
);
