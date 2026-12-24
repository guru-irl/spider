import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { invokeCli as appCli } from '@spider/herdr/client/cli-transport';
import { invokeCli as coreCli } from '@spider/herdr/client/hc';
import { expect, it, onTestFinished, vi } from 'vitest';
import { deployFleet } from '../deploy-min';
import { keepHerdrNames } from '../deploy-min-names';

vi.mock('@spider/herdr/client/cli-transport', () => ({ invokeCli: vi.fn() }));
vi.mock('@spider/herdr/client/hc', () => ({ invokeCli: vi.fn() }));

function fixture() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'names-'));
  const app = vi.mocked(appCli), core = vi.mocked(coreCli);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => { app.mockReset(); core.mockReset(); warn.mockRestore(); rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, 'herdr-names.json');
  const hub = [{ id: 'sp-one', name: 'Workbench', tabs: [{ id: 'tb-one', name: '--notes' }, { id: 'tb-two', name: '' }] }];
  const peer = [{ id: 'sp-one', name: 'Remote', tabs: [{ id: 'tb-one', name: 'Review notes' }] }];
  const machines = new Map([[null, hub], ['box.fixture.invalid', peer]]);
  const hidden = new Set<string>();
  const layout = () => ({ spaces: [...machines].flatMap(([machine, spaces]) => spaces.flatMap(space => {
    const prefix = machine ? `${machine}/` : '', id = prefix + space.id;
    if (hidden.has(id)) return [];
    return [{ id, name: space.name || 'folder', machine, tabs: space.tabs.flatMap((tab, i) => hidden.has(prefix + tab.id)
      ? [] : [{ id: prefix + tab.id, name: tab.name || String(i + 1), terminals: [] }]) }];
  })) });
  const renames: [string, string, string][] = [];
  app.mockImplementation(async (binary, [action, command, args]) => {
    expect(binary).toBe('fixture-app');
    if (action === 'ls') return layout();
    expect(action).toBe('do');
    expect(['space.rename', 'tab.rename']).toContain(command);
    const { id, name } = JSON.parse(args);
    renames.push([command, id, name]);
    return {};
  });
  core.mockImplementation(async (binary, argv, _env, _bytes, input) => {
    expect(binary).toBe('fixture-hc');
    expect(argv).toEqual(['connect']);
    const { params, ...request } = JSON.parse(input!.toString());
    expect(request).toEqual({ jsonrpc: '2.0', id: 1, method: 'doc.get' });
    expect(params.name).toBe('herdr-app');
    const spaces = machines.get(params.on ?? null);
    expect(spaces).toBeDefined();
    return { jsonrpc: '2.0', id: 1, result: { version: 1, value: { spaces } } };
  });
  const names = () => keepHerdrNames(dir, () => ({ binary: 'fixture-hc', env: {} }), 'fixture-app');
  return { names, file, hub, peer, hidden, app, core, warn, renames };
}

it('restores explicit names by ID, including qualified remote IDs', async () => {
  const { names, hub, peer, renames } = fixture();
  const keep = names();
  await keep('save');
  hub[0].name = hub[0].tabs[0].name = peer[0].name = peer[0].tabs[0].name = '';
  await keep('restore');
  expect(new Set(renames)).toEqual(new Set([
    ['space.rename', 'sp-one', 'Workbench'], ['tab.rename', 'tb-one', '--notes'],
    ['space.rename', 'box.fixture.invalid/sp-one', 'Remote'], ['tab.rename', 'box.fixture.invalid/tb-one', 'Review notes'],
  ]));
  expect(renames).toHaveLength(4);
});

it('records empty names rather than making folder and tab labels permanent', async () => {
  const { names, file, hub, renames } = fixture();
  hub[0].name = '';
  const keep = names();
  await keep('save');
  expect(readFileSync(file, 'utf8')).not.toMatch(/folder|"2"/);
  await keep('restore');
  expect(renames).toEqual([]);
});

it('does not replace names changed by hand during a deploy', async () => {
  const { names, hub, peer, renames } = fixture();
  const keep = names();
  await keep('save');
  hub[0].name = 'New name';
  hub[0].tabs[0].name = 'New tab name';
  peer[0].name = '';
  await keep('restore');
  expect(renames).toEqual([['space.rename', 'box.fixture.invalid/sp-one', 'Remote']]);
});

it('leaves missing spaces and tabs alone even when their document entry remains', async () => {
  const { names, hub, peer, hidden, renames } = fixture();
  const keep = names();
  await keep('save');
  hub[0].name = hub[0].tabs[0].name = peer[0].name = peer[0].tabs[0].name = '';
  hidden.add('tb-one');
  hidden.add('box.fixture.invalid/sp-one');
  await keep('restore');
  expect(renames).toEqual([['space.rename', 'sp-one', 'Workbench']]);
});

it('keeps the first saved names when run again in the same directory', async () => {
  const { names, file, hub, renames } = fixture();
  await names()('save');
  const first = readFileSync(file, 'utf8');
  hub[0].name = '';
  const resumed = names();
  await resumed('save');
  expect(readFileSync(file, 'utf8')).toBe(first);
  await resumed('restore');
  expect(renames).toEqual([['space.rename', 'sp-one', 'Workbench']]);
});

it.each(['missing', 'closed', 'failing', 'hanging'])('continues deploy when the app is %s', async failure => {
  const { names, file, app, warn } = fixture();
  if (failure === 'hanging') {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    app.mockImplementation(async (_binary, _argv, _env, _bytes, _input, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener('abort', () => reject(Error('Fixture timeout')), { once: true });
    }));
  } else if (failure === 'closed') app.mockResolvedValue({ error: 'No open window' });
  else app.mockRejectedValue(Object.assign(Error('Fixture CLI failed\nextra line'), { code: failure === 'missing' ? 'ENOENT' : 'cli-exit' }));
  const steps: string[] = [];
  const done = deployFleet(['hub.fixture.invalid'], false, async (_site, step) => { steps.push(step); }, String, names());
  if (failure === 'hanging') await vi.advanceTimersByTimeAsync(4_500);
  await done;
  expect(steps).toContain('stop');
  expect(steps.at(-1)).toBe('controller');
  expect(existsSync(file)).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0].join(' ')).not.toContain('\n');
});

it('bounds the whole restore phase when a rename hangs', async () => {
  const { names, hub, app, warn, renames } = fixture();
  const keep = names();
  await keep('save');
  hub[0].name = hub[0].tabs[0].name = '';
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const call = app.getMockImplementation()!;
  let timedOut = false;
  app.mockImplementation(async (...args) => {
    if (args[1][0] === 'ls') await new Promise(resolve => setTimeout(resolve, 3000));
    else return new Promise((_resolve, reject) => {
      args[5]!.signal!.addEventListener('abort', () => { timedOut = true; reject(Error('Fixture timeout')); }, { once: true });
    });
    return call(...args);
  });
  const done = keep('restore');
  await vi.advanceTimersByTimeAsync(4500);
  expect(timedOut).toBe(true);
  await done;
  expect(app.mock.calls.filter(([, [action]]) => action === 'do')).toHaveLength(1);
  expect(renames).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('keeps healthy peers usable after a document failure and warns only once per run', async () => {
  const { names, core, hub, warn, renames } = fixture();
  const read = core.getMockImplementation()!;
  core.mockImplementation(async (...args) => {
    if (JSON.parse(args[4]!.toString()).params.on) throw Error('Fixture peer disconnected');
    return read(...args);
  });
  const keep = names();
  await keep('save');
  hub[0].name = '';
  await keep('restore');
  expect(renames).toEqual([['space.rename', 'sp-one', 'Workbench']]);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('gives the other names back when one rename fails', async () => {
  const { names, file, hub, app, warn, renames } = fixture();
  const keep = names();
  await keep('save');
  hub[0].name = hub[0].tabs[0].name = '';
  const call = app.getMockImplementation()!;
  app.mockImplementation(async (...args) => {
    if (args[1][1] === 'space.rename') throw Error('Fixture rename refused');
    return call(...args);
  });
  await keep('restore');
  expect(renames).toEqual([['tab.rename', 'tb-one', '--notes']]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0].join(' ')).toContain(file);
});

it('gives names back on healthy machines while a peer hangs', async () => {
  const { names, core, hub, warn, renames } = fixture();
  const keep = names();
  await keep('save');
  hub[0].name = '';
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const read = core.getMockImplementation()!;
  core.mockImplementation(async (...args) => {
    if (!JSON.parse(args[4]!.toString()).params.on) return read(...args);
    return new Promise((_resolve, reject) => {
      args[5]!.signal!.addEventListener('abort', () => reject(Error('Fixture timeout')), { once: true });
    });
  });
  const done = keep('restore');
  await vi.advanceTimersByTimeAsync(4500);
  await done;
  expect(renames).toEqual([['space.rename', 'sp-one', 'Workbench']]);
  expect(warn).toHaveBeenCalledTimes(1);
});

it.each(['services', 'restart', 'controller'])('gives names back when the %s step fails', async failing => {
  const phases: string[] = [];
  await expect(deployFleet(['hub.fixture.invalid', 'box.fixture.invalid'], false, async (_site, step) => {
    if (step === failing) throw Error('fixture restart failed');
  }, String, async phase => { phases.push(phase); })).rejects.toThrow('restart incomplete');
  expect(phases).toEqual(['save', 'restore']);
});

it.each(['apply', 'trial', 'rollback'] as const)('keeps names around agent downtime on %s', async mode => {
  const events: string[] = [];
  const run = deployFleet(['hub.fixture.invalid', 'box.fixture.invalid'], mode === 'trial', async (site, step) => {
    if (mode === 'rollback' && step === 'convert') throw Error('fixture conversion failed');
    if (step === 'quiet' || step === 'stop') expect(events).toContain('save');
    if (step === 'quiet' || step === 'stop' || step === 'restart' || step === 'controller') {
      await Promise.resolve();
      events.push(`${site}:${step}`);
    }
  }, String, async phase => { await Promise.resolve(); events.push(phase); });
  if (mode === 'rollback') await expect(run).rejects.toThrow('fixture conversion failed');
  else await run;
  expect(events).toEqual([
    'save', 'box.fixture.invalid:quiet', 'hub.fixture.invalid:stop', 'box.fixture.invalid:stop',
    'hub.fixture.invalid:quiet', 'box.fixture.invalid:quiet', 'hub.fixture.invalid:restart', 'box.fixture.invalid:restart',
    'hub.fixture.invalid:controller', 'restore',
  ]);
});
