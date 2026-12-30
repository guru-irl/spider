import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Load project source in the child without starting another test runner.
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.') || !specifier.endsWith('.js')) throw error;
    return next(`${specifier.slice(0, -3)}.ts`, context);
  }
}, load(url, context, next) {
  if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, context);
  const source = readFileSync(fileURLToPath(url), 'utf8');
  return { format: 'module', shortCircuit: true, source: ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText };
} });

const { createJobMonitor } = await import('../../../../herdr/src/jobs/monitor.ts');
process.once('message', async owner => {
  const terminals = new Map(), listeners = new Set();
  const finish = { exitCode: 23, reason: 'exited', signal: null, finishedAt: 1000 };
  const emit = event => { for (const listener of listeners) listener(event); };
  const hc = {
    identity: async () => owner.terminal, caller: async () => owner.terminal,
    machines: async () => [{ id: 'remote-core', name: 'remote.invalid', aliases: [], state: 'connected', sessionNamespace: 'fixture', runtime: null }],
    setLabels: async () => {},
    events: () => {
      const subscriptions = new Set();
      return { ready: Promise.resolve(), lookup: async address => terminals.get(address) ?? null,
        subscribe: listener => { listeners.add(listener); subscriptions.add(listener); return () => { listeners.delete(listener); subscriptions.delete(listener); }; },
        dispose: () => { for (const listener of subscriptions) listeners.delete(listener); } };
    },
    run: async request => {
      const address = 'remote.invalid/t1';
      const terminal = { address, parent: owner.terminal.address, labels: request.labels, state: 'live', status: null, exitCode: null, reason: null, signal: null, finishedAt: null };
      terminals.set(address, terminal); emit({ type: 'created', terminal: address, data: terminal, seq: 1 });
      return { address, coreId: 'remote-core' };
    },
    get: async address => { const terminal = terminals.get(address); if (!terminal) throw Object.assign(new Error('missing'), { code: 'not_found' }); return terminal; },
    read: async () => '', kill: async () => {}, rm: async () => {}, fileRead: async () => Buffer.alloc(0), fileWrite: async () => {},
  };
  const monitor = createJobMonitor({ hc, journalRoot: owner.cwd, clock: () => 1000, observedJobMessages: async () => [],
    notifier: notice => { process.send({ notice, terminal: terminals.get(notice.details.address) }); },
    reportError: error => { process.send({ error: String(error) }); },
    outputCollector: {
      prepare: async program => ({ program, nonce: 'nonce' }),
      collect: async job => ({ complete: true, summary: 'job output', receipt: { jobId: job.id, nonce: 'nonce', finish } }),
    },
  });
  const job = await monitor.start(async () => ({ directory: '/fixture/runtime/job', argv: ['node', 'runtime.mjs'], files: [], cwd: null, env: {} }), owner, 'remote.invalid', { background: true });
  await monitor.detach(job.id);
  const terminal = terminals.get(job.address);
  Object.assign(terminal, { state: 'finished', ...finish });
  emit({ type: 'finished', terminal: job.address, data: finish, seq: 2 });
});
