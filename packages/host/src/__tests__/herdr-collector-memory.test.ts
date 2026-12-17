import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { queryObjects } from 'node:v8';
import { createHostHerdrPorts, type HostHerdrPorts } from '../herdr/ports.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { sha256 } from '../../../herdr/src/remote/runtime.js';
import type { HcClient, JobRecord } from '../../../herdr/src/contracts.js';
import { Theme } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { renderJobDone } from '../render-result.js';
import { parseJobJournal } from '../../../herdr/src/jobs/store.js';
import glass from '../../../herdr/assets/themes/dracula-plus-glass.json' with { type: 'json' };

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], 'truecolor');

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

let ports: HostHerdrPorts | undefined, root: string | undefined;
afterEach(async () => { vi.restoreAllMocks(); ports?.dispose(); ports = undefined; if (root) await fs.rm(root, { recursive: true, force: true }); root = undefined; });
async function fixture() {
  const base = resolve('.spider/scratch/collector-memory'); await fs.mkdir(base, { recursive: true });
  root = await fs.mkdtemp(join(base, 'case-'));
  const request = Buffer.from(JSON.stringify({ version: 1, jobId: 'job', nonce: 'nonce' }));
  const files = new Map<string, Buffer>([['request.json', request]]);
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
  const hc: HcClient = { identity: unsupported, caller: unsupported, machines: unsupported, run: unsupported, get: unsupported,
    read: unsupported, kill: unsupported, rm: unsupported, setLabels: unsupported, fileWrite: unsupported,
    events: () => { throw new Error('Unexpected event stream'); }, fileRead: async (_on, path) => {
      const bytes = files.get(path.split('/').pop()!); if (bytes) return bytes;
      throw Object.assign(new Error('Not published'), { code: 'ENOENT' });
    } };
  const config = parseHerdrConfig({ app: { binary: join(root, 'app'), home: root }, core: { binary: join(root, 'hc'), config: join(root, 'core.toml') },
    agentDirectory: root, globalRoot: root, shellRc: join(root, 'shellrc'), spaces: [], machines: [] });
  ports = createHostHerdrPorts({ hc, config, runtimeBytes: Buffer.alloc(0), runtimePath: () => join(root!, 'runtime.mjs') });
  const job: JobRecord = { version: 1, id: 'job' as never, owner: { sessionId: 'session' as never, generation: 'generation' as never,
    terminal: { coreId: 'core' as never, socket: join(root, 'socket'), sessionNamespace: 'fixture', terminalId: 'terminal' as never, address: 'address' as never },
    cwd: root, sessionFile: null, name: null }, machine: 'remote.invalid' as never, kind: 'exec', phase: { kind: 'preparing' },
    viewer: null, localDirectory: join(root, 'logs'), remoteDirectory: '/fixture', detached: false, noticeMode: 'tool', notice: 'pending' };
  return { job, files, request, ports };
}

it('releases the previous result after a job collection settles', async () => {
  const { job, ports } = await fixture();
  await ports.outputCollector.collect(job);
  class CollectedResult {}
  await (async () => {
    const result = await ports.logReader(job.id).collect();
    expect(result.complete).toBe(false);
    Object.setPrototypeOf(result, CollectedResult.prototype);
  })();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(queryObjects(CollectedResult)).toBe(0);
  expect(await ports.logReader(job.id).collect()).toMatchObject({ complete: false, stdout: '', stderr: '' });
});

async function publishCompletedOutput(f: Awaited<ReturnType<typeof fixture>>, stdout: string, stderr: string, startedAt?: number) {
  const { job, files, request } = f;
  await fs.mkdir(job.localDirectory);
  for (const [stream, text] of [['stdout', stdout], ['stderr', stderr]]) {
    await fs.writeFile(join(job.localDirectory, stream + '.log'), text);
    await fs.writeFile(join(job.localDirectory, stream + '.offset'), JSON.stringify({ version: 1, offset: Buffer.byteLength(text) }));
  }
  const index = Buffer.from(JSON.stringify({ version: 1, jobId: 'job', nonce: 'nonce', head: null, chunks: [] }));
  const receipt = Buffer.from(JSON.stringify({ version: 1, jobId: 'job', nonce: 'nonce', requestSha256: sha256(request), indexSha256: sha256(index),
    stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr), startedAt, finishedAt: 1340, outcome: 'exited', exitCode: 0, signal: null }));
  files.set('index.json', index); files.set('receipt.json', receipt); files.set('receipt.json.sha256', Buffer.from(sha256(receipt)));
}

it('collects scrubbed card output, a count from whole logs, and the verified receipt start', async () => {
  const f = await fixture();
  const token = 'ghp_' + 'A'.repeat(36);
  await publishCompletedOutput(f, `ready\n${token}\n`, 'warning\n', 1000);
  const output = await f.ports.outputCollector.collect(f.job);
  expect(output).toMatchObject({ complete: true, card: { stdout: 'ready\n[REDACTED:github_personal_token]', stderr: 'warning', lineCount: 2 },
    receipt: { startedAt: 1000, finish: { finishedAt: 1340 } } });
  expect(output.summary).toBe('stdout:\nready\n[REDACTED:github_personal_token]\nstderr:\nwarning');
  expect(JSON.stringify(output)).not.toContain(token);
});

it('discloses that expanded output is an excerpt of the collected logs', async () => {
  const f = await fixture();
  await publishCompletedOutput(f, 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n', 'warn1\nwarn2\nwarn3\nwarn4\nwarn5\nwarn6\nwarn7\n');
  const output = await f.ports.outputCollector.collect(f.job);
  expect(output.card?.stdout).toBe('three\nfour\nfive\nsix\nseven');
  expect(output.card?.stderr).toBe('warn3\nwarn4\nwarn5\nwarn6\nwarn7');
  expect(output.card?.lineCount).toBe(7);
  const card = renderJobDone({ details: { jobId: f.job.id, machine: f.job.machine, exitCode: 0, reason: 'exited', complete: true, card: output.card, localDirectory: f.job.localDirectory } }, { expanded: true }, theme, 'text');
  const rows = card.render(100).map(stripTerminalSequences).join('\n');
  expect(rows).toContain('Output excerpt');
  expect(rows).toContain(`logs: ${f.job.localDirectory}`);
  expect(rows).toContain('seven');
  expect(rows).toContain('warn7');
  expect(rows).not.toContain('▌    one');
  expect(rows).not.toContain('▌    warn1');
});

it('keeps a multibyte log excerpt inside the journal byte limit', async () => {
  const f = await fixture();
  await publishCompletedOutput(f, '😀'.repeat(250) + 'xy', '');
  const output = await f.ports.outputCollector.collect(f.job);
  expect(Buffer.byteLength(output.card!.stdout!)).toBeLessThanOrEqual(700);
  expect(output.card!.stdout).not.toContain('�');
  const job = { ...f.job, nonce: 'nonce', releaseDeadlineAt: 0, originalFinish: null,
    output: { complete: true, summary: output.summary, card: output.card }, callerOwned: true, uncertain: false,
    evidenceConflict: false, noticeDelivered: false, settledMarked: false, terminalExpired: false, updatedAt: 0 };
  const journal = parseJobJournal({ version: 1, sessionId: job.owner.sessionId, revision: 0, updatedAt: 0, jobs: [job] }, job.owner.sessionId);
  expect(journal.jobs[0].output?.card?.stdout).toBe(output.card!.stdout);
});

it('checks completion with bounded log reads even when full capture is unavailable', async () => {
  const { job, files, request, ports } = await fixture();
  const text = 'Saved output.\n'.repeat(8192);
  await publishCompletedOutput({ job, files, request, ports }, text, '');
  const { open } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const limited = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const file = await open(...args);
    return new Proxy(file, { get(target, key) {
      const value = Reflect.get(target, key);
      if (key === 'read') return (...values: unknown[]) => {
        if (Buffer.isBuffer(values[0]) && values[0].length > 16 * 1024) throw new Error('Full capture unavailable');
        return Reflect.apply(value, target, values);
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  });
  const output = await ports.outputCollector.collect(job);
  expect(output).toMatchObject({ complete: true, card: { stdout: 'Saved output.\n'.repeat(4) + 'Saved output.', stderr: '' }, receipt: { finish: { exitCode: 0 } } });
  expect(output.card).not.toHaveProperty('lineCount');
  // A temporary directory suffix can look like a byte count.
  const localDirectory = '/fixture/case-SWSc6B/logs';
  const card = renderJobDone({ details: { exitCode: 0, reason: 'exited', complete: true, card: output.card, localDirectory } }, { expanded: true }, theme, 'text');
  const rows = card.render(100).map(stripTerminalSequences).join('\n');
  expect(rows).toContain('Output excerpt');
  expect(rows).toContain(`logs: ${localDirectory}`);
  expect(rows.replace(localDirectory, '')).not.toMatch(/\d+ lines?|\d+ earlier output lines? hidden|\d+(?:\.\d+)?(?:KB|MB|B)/u);
  await expect(ports.logReader(job.id).collect()).rejects.toThrow('Full capture unavailable');
  limited.mockRestore();
  expect(await ports.logReader(job.id).collect()).toMatchObject({ complete: true, stdout: text, stderr: '' });
});
