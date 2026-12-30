// SPDX-License-Identifier: MIT
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { observeJobIdentity } from './identity.js';
import type { HcClient, JobId, Owner, RunId, TerminalAddress } from '../contracts.js';
import { closeAgentConsoles as closeRunConsoles } from '../remote/console.js';
import { HerdrError } from '../client/parse.js';
import { createJobStore, ensurePrivateDirectory, type JobJournal, type JournalJob } from './store.js';
import { needsFailedCleanup } from './cleanup.js';

export interface ChildJobWriter { id: RunId; pid: number; startIdentity: string }
/** Missing/zombie processes return null; an unreadable live identity fails closed. */
export function processStartIdentity(pid: number): string | null {
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null; throw error; }
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') return null;
      if (fields[19]) return `linux:${fields[19]}`;
    } else if (process.platform !== 'win32') {
      const state = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8', timeout: 1000 }).trim();
      if (state.startsWith('Z')) return null;
      const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim();
      if (start) return `posix:${start}`;
    }
  } catch (error) {
    try { process.kill(pid, 0); } catch (gone) { if ((gone as NodeJS.ErrnoException).code === 'ESRCH') return null; }
    throw error;
  }
  throw new HerdrError('child-identity-unavailable', 'Cannot establish the child job writer identity');
}
const runPs = promisify(execFile);
async function asyncProcessStartIdentity(pid: number): Promise<string | null> {
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null; throw error; }
  try {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') return null;
      if (fields[19]) return `linux:${fields[19]}`;
    } else if (process.platform !== 'win32') {
      const { stdout } = await runPs('/bin/ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
      const line = stdout.trim(), boundary = line.search(/\s/);
      if (line.startsWith('Z')) return null;
      if (boundary >= 0 && line.slice(boundary).trim()) return `posix:${line.slice(boundary).trim()}`;
    }
  } catch (error) {
    try { process.kill(pid, 0); } catch (gone) { if ((gone as NodeJS.ErrnoException).code === 'ESRCH') return null; }
    throw error;
  }
  throw new HerdrError('child-identity-unavailable', 'Cannot establish the child job writer identity');
}
// Settled writers never write again. Keep their completed rows without reopening
// every job file on each handoff tick and feed snapshot. Bound process-local use.
const settledJournals = new Map<string, JobJournal>();
const emptyRuns = new Map<string, { identity: string; checkedAt: number }>();
async function hasNoJournal(directory: string): Promise<boolean> {
  const st = await lstat(directory);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new HerdrError('unsafe-journal-path', 'Journal directories cannot be symlinks');
  const identity = `${st.dev}/${st.ino}/${st.mtimeMs}/${st.ctimeMs}`;
  const cached = emptyRuns.get(directory), now = Date.now();
  if (cached && cached.identity === identity && now - cached.checkedAt < 30000) return true;
  if ((await readdir(directory)).includes('jobs.json')) { emptyRuns.delete(directory); return false; }
  if (emptyRuns.size >= 2048) emptyRuns.delete(emptyRuns.keys().next().value!);
  emptyRuns.set(directory, { identity, checkedAt: now });
  return true;
}
function cacheSettled(path: string, journal: JobJournal): void {
  if (!journal.child?.settled) return;
  if (settledJournals.size >= 256) settledJournals.delete(settledJournals.keys().next().value!);
  settledJournals.set(path, journal);
}
export async function readChildJobJournals(
  root: string, owner: Pick<Owner, 'sessionId'>, reportError?: (error: unknown, runId: RunId) => void,
  { strict = false }: { strict?: boolean } = {},
): Promise<JobJournal[]> {
  const directory = strict ? join(createJobStore(root, owner.sessionId).directory, 'runs') : join(root, 'sessions', owner.sessionId, 'runs');
  if (strict) {
    try { await ensurePrivateDirectory(directory, true); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (!strict && (error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const journals: JobJournal[] = [];
  for (const entry of entries) {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(entry.name) || !strict && !entry.isDirectory()) continue;
    const runId = entry.name as RunId, store = createJobStore(root, owner.sessionId, runId);
    try {
      if (strict) {
        if (!entry.isDirectory()) throw new HerdrError('unsafe-journal-path', 'A child journal needs a real run directory');
        // Stop cannot use a cached settled journal or a cached empty directory.
        if (!(await readdir(store.directory)).includes('jobs.json')) continue;
      }
      const cached = strict ? undefined : settledJournals.get(store.path);
      if (!strict && !cached && await hasNoJournal(store.directory)) continue;
      const journal = cached ?? await store.read();
      if (journal.child?.id !== runId) {
        if (strict) throw new HerdrError('invalid-journal', 'Child journal identity is missing or changed');
        continue;
      }
      if (!strict) cacheSettled(store.path, journal);
      journals.push(journal);
    } catch (error) {
      if (strict && !reportError) throw error;
      if (strict || (error as NodeJS.ErrnoException).code !== 'ENOENT') reportError?.(error, runId);
    }
  }
  return journals;
}
const MISSING_WRITER: unique symbol = Symbol('missing-writer');
type WriterIdentityReader = (pid: number) => Promise<string | null | typeof MISSING_WRITER>;
const readWriterIdentity: WriterIdentityReader = async pid => {
  try { return await asyncProcessStartIdentity(pid) ?? MISSING_WRITER; }
  catch { return null; } // Unreadable is unknown, unlike a confirmed missing/zombie process.
};
const pendingRecovery = new WeakMap<JobJournal, { pid: number; startIdentity: string; jobs: Set<JobId>; readIdentity: WriterIdentityReader }>();
function markCrashJobs(journal: JobJournal, candidates: ReadonlySet<JobId>): void {
  const crashJobs = new Set(journal.writer?.crashJobs ?? []);
  for (const job of journal.jobs) {
    if (!candidates.has(job.id)) continue;
    if (job.callerOwned || job.detached) job.detached = true;
    else if (!job.settledMarked && job.phase.kind !== 'finished' && job.phase.kind !== 'launch-failed') crashJobs.add(job.id);
  }
  if (crashJobs.size) journal.writer!.crashJobs = [...crashJobs];
}
/** A graceful shutdown is evidence, not an inference from a changed generation. */
export async function prepareJobRecovery(journal: JobJournal, adopted: boolean, callerCrashed = false, readIdentity: WriterIdentityReader = readWriterIdentity): Promise<boolean> {
  const previous = journal.writer, candidates = new Set(journal.jobs.map(job => job.id));
  if (!adopted && previous?.shutdown === null) {
    const identity = await readIdentity(previous.pid);
    if (identity === null) {
      callerCrashed = false;
      pendingRecovery.set(journal, { pid: previous.pid, startIdentity: previous.startIdentity, jobs: candidates, readIdentity });
    } else callerCrashed = identity !== previous.startIdentity;
  }
  journal.writer = adopted && previous ? { ...previous } : { pid: process.pid, startIdentity: await asyncProcessStartIdentity(process.pid) ?? processStartIdentity(process.pid)!, shutdown: null, ...(previous?.crashJobs?.length ? { crashJobs: [...previous.crashJobs] } : {}) };
  if (callerCrashed) markCrashJobs(journal, candidates);
  return previous !== undefined && (previous.shutdown !== null || callerCrashed);
}
/** Called before ordinary result reconciliation. Failed kills keep their durable intent. */
export async function reconcileJobRecovery(journal: JobJournal, options: {
  hc: HcClient; discovered: ReadonlyMap<JobId, TerminalAddress>; clock(): number; persist(): Promise<void>; reportError(error: unknown): void;
  deferToOutputProbe?(job: JournalJob): boolean;
}): Promise<void> {
  const pending = pendingRecovery.get(journal);
  if (pending) {
    const identity = await pending.readIdentity(pending.pid);
    if (identity !== null) {
      pendingRecovery.delete(journal);
      if (identity !== pending.startIdentity) { markCrashJobs(journal, pending.jobs); await options.persist(); }
    }
  }
  for (const id of [...journal.writer?.crashJobs ?? []]) {
    try {
      const job = journal.jobs.find(job => job.id === id);
      const forget = () => { journal.writer!.crashJobs = journal.writer!.crashJobs!.filter(value => value !== id); if (!journal.writer!.crashJobs.length) delete journal.writer!.crashJobs; };
      if (!job || job.callerOwned || job.settledMarked || job.phase.kind === 'launch-failed' || job.phase.kind === 'finished') { forget(); await options.persist(); continue; }
      // Keep cancellation intent until the monitor has checked the old end evidence.
      if (options.deferToOutputProbe?.(job)) continue;
      const address = 'address' in job.phase ? job.phase.address : options.discovered.get(id);
      if (!address) continue; // A launch reply may have been lost; the labelled snapshot can still arrive.
      let expired = false;
      try {
        const terminal = await options.hc.get(address);
        if (observeJobIdentity(job, address, terminal).kind !== 'matched')
          throw new HerdrError('job-owner-mismatch', 'Crash recovery refuses a terminal with a different job identity');
        if (terminal.state === 'finished') {
          if (!job.handoffCancelled) { forget(); await options.persist(); continue; }
          job.originalFinish = { exitCode: terminal.exitCode, signal: terminal.signal, reason: terminal.reason ?? 'unknown', finishedAt: terminal.finishedAt ?? options.clock() };
        } else {
          job.handoffCancelled = true; await options.persist();
          // hc cannot bind this identity check atomically to the signal; the terminal may change between them.
          const current = await options.hc.get(address);
          if (observeJobIdentity(job, address, current).kind !== 'matched')
            throw new HerdrError('job-owner-mismatch', 'Crash recovery refuses a terminal with a different job identity');
          if (current.state === 'finished') job.originalFinish = { exitCode: current.exitCode, signal: current.signal, reason: current.reason ?? 'unknown', finishedAt: current.finishedAt ?? options.clock() };
          else await options.hc.kill(address);
        }
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'not_found')) throw error;
        expired = true;
      }
      // This is an owner cancellation, not the payload's exit result. Leave log/receipt collection to the monitor.
      job.handoffCancelled = true; job.notice = 'observed'; job.noticeDelivered = true;
      job.phase = { kind: 'finished', address, result: { exitCode: null, signal: null, reason: 'cancelled', finishedAt: options.clock() } };
      job.terminalExpired = expired; job.updatedAt = options.clock();
      forget(); await options.persist();
    } catch (error) { options.reportError(error); }
  }
}

const conflictFinished = (job: JournalJob) => job.evidenceConflict && job.phase.kind === 'finished' && Boolean(job.exitEvidence) && (job.notice !== 'submitted' || job.noticeDelivered);

/** A signal acknowledgement alone is not evidence that foreground effects have stopped. */
export async function foregroundJobsStopped(journal: JobJournal, hc: HcClient): Promise<boolean> {
  if (journal.writer?.crashJobs?.length) return false;
  for (const job of journal.jobs) {
    if (job.callerOwned || job.settledMarked || job.outputLost || job.phase.kind === 'launch-failed') continue;
    if (!('address' in job.phase)) return false;
    try { if ((await hc.get(job.phase.address)).state !== 'finished') return false; }
    catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'not_found')) throw error; }
  }
  return true;
}

export interface AdoptedJobMonitor { reconcile(): Promise<void>; finishCleanup?(): Promise<void>; shutdown(reason: 'reload' | 'quit'): Promise<void> }
export type AgentConsoleOwner = Owner & { runId: RunId };
export type CloseAgentConsoles = (owner: AgentConsoleOwner) => Promise<void>;
export interface JobHandoff {
  /** Wait for this scan's run work by default; maintenance waits only for the scan. */
  reconcile(options?: { wait?: boolean; runId?: RunId }): Promise<void>;
  shutdown(reason: 'reload' | 'quit'): Promise<void>;
}
/** The parent never writes a live child's journal. Only one monitor owns each abandoned run. */
export function createJobHandoff(options: {
  root: string; owner: Owner; hc: HcClient;
  adopt(runId: RunId, signal?: AbortSignal, callerCrashed?: boolean): Promise<AdoptedJobMonitor>;
  releaseSettled?(journal: JobJournal): Promise<void>;
  processIdentity?(pid: number): string | null | Promise<string | null>;
  closeAgentConsoles?: CloseAgentConsoles;
  reportError?(error: unknown): void;
}): JobHandoff {
  const adopted = new Map<RunId, AdoptedJobMonitor>();
  const closedConsoles = new Set<RunId>();
  const closeConsoles = async (id: RunId) => {
    if (closedConsoles.has(id)) return;
    const consoleOwner = { ...options.owner, runId: id };
    if (options.closeAgentConsoles) await options.closeAgentConsoles(consoleOwner);
    else await closeRunConsoles(consoleOwner, options.hc);
    closedConsoles.add(id);
  };
  // Launch failures are returned by the tool call, so no result remains unread.
  const settled = (journal: JobJournal) => journal.jobs.every(job => (job.settledMarked || job.outputLost || conflictFinished(job)) && job.notice !== 'pending' || job.phase.kind === 'launch-failed' && !needsFailedCleanup(job));
  const markSettled = async (journal: JobJournal) => {
    journal.child = { ...journal.child!, ended: true, settled: true };
    journal.revision++;
    const store = createJobStore(options.root, options.owner.sessionId, journal.child.id);
    await store.write(journal); cacheSettled(store.path, journal);
  };
  const lifetime = new AbortController();
  const running = new Map<RunId, Promise<void>>();
  const pending = new Map<RunId, { journal: JobJournal; done: Promise<void>; complete(): void }>();
  let scanning: Promise<Map<RunId, Promise<void>>> | undefined;
  const reportedRuns = new Set<RunId>();
  const reportRun = (error: unknown, id: RunId) => { if (!lifetime.signal.aborted && !reportedRuns.has(id)) { reportedRuns.add(id); options.reportError?.(error); } };
  const reconcileRun = async (journal: JobJournal) => {
    const child = journal.child!;
    if (lifetime.signal.aborted) return;
    if (child.settled) { await options.releaseSettled?.(journal); return; }
    let monitor = adopted.get(child.id);
    if (!monitor) {
      if (!child.ended && await (options.processIdentity ?? asyncProcessStartIdentity)(child.pid) === child.startIdentity) return;
      if (child.ended || settled(journal)) await closeConsoles(child.id);
      if (lifetime.signal.aborted) return;
      if (settled(journal)) { await options.releaseSettled?.(journal); await markSettled(journal); closedConsoles.delete(child.id); return; }
      monitor = await options.adopt(child.id, lifetime.signal, !child.ended);
      if (lifetime.signal.aborted) { await monitor.shutdown('reload'); return; }
      adopted.set(child.id, monitor);
    }
    await monitor.reconcile();
    const latest = await createJobStore(options.root, options.owner.sessionId, child.id).read();
    if (!closedConsoles.has(child.id)) {
      if (!await foregroundJobsStopped(latest, options.hc) || lifetime.signal.aborted) return;
      await closeConsoles(child.id);
    }
    // A loss notice is submitted at most once and needs no acknowledgement for release.
    if (!settled(latest) || latest.jobs.some(job => job.notice === 'submitted' && !job.outputLost && !conflictFinished(job))) return;
    await monitor.finishCleanup?.();
    await monitor.shutdown('reload');
    const completed = await createJobStore(options.root, options.owner.sessionId, child.id).read();
    await options.releaseSettled?.(completed);
    await markSettled(completed);
    adopted.delete(child.id);
    closedConsoles.delete(child.id);
    reportedRuns.delete(child.id);
  };
  const pump = () => {
    while (!lifetime.signal.aborted && running.size < 4 && pending.size) {
      const [id, work] = pending.entries().next().value!;
      pending.delete(id);
      const task = reconcileRun(work.journal).catch(error => reportRun(error, id)).finally(() => { running.delete(id); work.complete(); pump(); });
      running.set(id, task);
    }
  };
  const scan = async (): Promise<Map<RunId, Promise<void>>> => {
    const occupied = new Map<RunId, Promise<void>>([...running, ...[...pending].map(([id, work]) => [id, work.done] as const)]);
    const journals = await readChildJobJournals(options.root, options.owner, reportRun);
    if (lifetime.signal.aborted) return new Map();
    const found = new Set(journals.map(journal => journal.child!.id));
    for (const [id, work] of pending) if (!found.has(id)) { pending.delete(id); work.complete(); }
    const tasks = new Map<RunId, Promise<void>>();
    for (const journal of journals) {
      const id = journal.child!.id, queued = pending.get(id);
      if (queued) queued.journal = journal;
      let task = running.get(id) ?? queued?.done ?? occupied.get(id);
      if (!task) {
        let complete!: () => void;
        task = new Promise<void>(resolve => { complete = resolve; });
        pending.set(id, { journal, done: task, complete });
      }
      tasks.set(id, task);
    }
    pump();
    return tasks;
  };
  return {
    async reconcile(settings) {
      if (lifetime.signal.aborted) return;
      const tasks = await (scanning ??= scan().finally(() => { scanning = undefined; }));
      if (settings?.wait !== false) {
        if (settings?.runId) await tasks.get(settings.runId);
        else await Promise.all(tasks.values());
      }
    },
    async shutdown(reason) {
      lifetime.abort(); for (const work of pending.values()) work.complete(); pending.clear();
      const existing = new Set(adopted.values()), stopping = [...existing].map(monitor => monitor.shutdown(reason));
      await Promise.allSettled(scanning ? [scanning] : []);
      await Promise.allSettled([...running.values()]);
      const results = await Promise.allSettled([...stopping, ...[...adopted.values()].filter(monitor => !existing.has(monitor)).map(monitor => monitor.shutdown(reason))]);
      for (const result of results) if (result.status === 'rejected') options.reportError?.(result.reason);
      adopted.clear(); closedConsoles.clear();
    },
  };
}
