export type Step = 'stage-pi' | 'warm-sync' | 'stop' | 'sync' | 'quiet' | 'backup' | 'install' | 'collect' | 'convert' | 'repos' |
  'services' | 'restart' | 'controller' | 'restore' | 'revert' | 'cleanup';

/** Site calls overlap. Merge their intervals so a step reports wall time, not peer-seconds. */
export function createDeployTimes(startedAt: number, now: () => number = Date.now): {
  start(step: Step | 'stage'): () => void; report(succeeded: boolean): string;
} {
  const steps = new Map<Step | 'stage', { start: number; end: number }[]>();
  const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1) + 's';
  return {
    start(step: Step | 'stage') {
      const ranges = steps.get(step) ?? [];
      steps.set(step, ranges);
      const range = { start: now(), end: 0 }; ranges.push(range);
      return () => { range.end = now(); };
    },
    report(succeeded: boolean) {
      const durations = [...steps].map(([step, ranges]) => {
        let total = 0, end = -Infinity;
        for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
          total += Math.max(0, range.end - Math.max(end, range.start));
          end = Math.max(end, range.end);
        }
        return `${step}=${seconds(total)}`;
      });
      const stops = steps.get('stop'), controller = steps.get('controller'), restarts = steps.get('restart');
      // Dispatch precedes the first signal; the last completed check follows the
      // last ready session. Remote clocks and command replies cannot narrow this bound.
      const pause = succeeded && stops?.length && controller?.length && restarts?.length
        ? `pause<=${seconds(Math.max(...controller.map(row => row.end), ...restarts.map(row => row.end)) - Math.min(...stops.map(row => row.start)))}`
        : 'pause=unconfirmed';
      const elapsed = now() - startedAt;
      return `Deploy timing ${durations.join(' ')} ${pause} total=${seconds(elapsed)} target=${succeeded ? elapsed <= 600_000 ? 'met' : 'missed' : 'incomplete'}`;
    },
  };
}

/** The box tunnels drop for a few seconds at a time. Retry only that. */
const retried = new Set(['unavailable', 'unreachable', 'cli-timeout']);
// Box tunnels can be down for several minutes (a relay outage lasted four).
export async function retryUnavailable<T>(call: () => Promise<T>, tries = 72, pause: (ms: number) => Promise<unknown> = ms => new Promise(r => setTimeout(r, ms))): Promise<T> {
  let timeouts = 0;
  for (let attempt = 1; ; attempt++) {
    try { return await call(); }
    catch (error) {
      // A timed-out call reattaches once to the same step token instead of
      // moving on while the step may still be running. A second timeout means
      // the machine is stuck, so the deploy stops rather than hang for hours.
      const code = (error as { code?: string }).code ?? '';
      if (!retried.has(code) || attempt >= tries || code === 'cli-timeout' && ++timeouts > 1) throw error;
      await pause(5000);
    }
  }
}

/** A step retried after a dropped connection may still be running, or may
 * have finished. One attempt claims the step; a retry waits for it. An
 * attempt that died unfinished fails the step rather than running it twice. */
export async function once(done: string, busy: string, step: () => Promise<void>, io: {
  exists(path: string): boolean; read(path: string): string; write(path: string, text: string): void;
  claim(path: string, text: string): boolean; alive(pid: number): boolean; pause(ms: number): Promise<void>; pid: number }): Promise<void> {
  if (!io.claim(busy, String(io.pid))) {
    for (;;) {
      if (io.exists(done)) return;
      const pid = Number(io.read(busy));
      if (pid > 0 && !io.alive(pid)) {
        if (io.exists(done)) return;
        throw Error('An earlier attempt of this step stopped before finishing');
      }
      await io.pause(1000);
    }
  }
  await step();
  io.write(done, '');
}

export class CommittedRestartError extends AggregateError {
  constructor(errors: unknown[]) {
    super(errors, errors.map(error => `committed; restart incomplete for ${error instanceof Error ? error.message : String(error)}`).join('; '));
  }
}

/** Recover without starting a writer over a failed restore. Once the live
 * run commits, service and restart failures never trigger rollback. */
export async function deployFleet<Site>(sites: Site[], trial: boolean,
  run: (site: Site, step: Step, committed: boolean, hubSyncSuppressed?: boolean) => Promise<void>,
  siteName: (site: Site) => string = String, keepNames?: (phase: 'save' | 'restore') => Promise<void>, revertBroken = false): Promise<void> {
  let migrating = false, committed = false, hubSyncSuppressed = false;
  async function all(step: Step) {
    const results = await Promise.allSettled(sites.map(site => run(site, step, committed)));
    for (const [index, result] of results.entries()) if (result.status === 'rejected') {
      if (step !== 'stop') throw result.reason;
      const error = result.reason, stderr = (error as { details?: { stderr?: unknown } } | null)?.details?.stderr;
      // Remote CLI errors carry the process's bounded stderr separately from their generic message.
      const identity = typeof stderr === 'string'
        ? /(?:^|\n)(?:Error: )?(?:Step failed: Error: )?(Cannot (?:identify|verify) Pi [^\x00-\x1f\x7f]{1,256} \(PID \d+\))/.exec(stderr)?.[1] : undefined;
      throw new Error(`${siteName(sites[index])}: ${identity ?? (error instanceof Error ? error.message : String(error))}`, { cause: error });
    }
  }
  const broken = new Set<Site>(), errors: unknown[] = [];
  async function each(step: Step, keep = false, skip: Site[] = [], includeBroken = false) {
    const results = await Promise.allSettled(sites.filter(site => (includeBroken || !broken.has(site)) && !skip.includes(site)).map(async site => {
      try { await run(site, step, committed, hubSyncSuppressed && site === sites[0]); } catch (error) {
        if (keep) broken.add(site);
        throw error;
      }
    }));
    for (const result of results) if (result.status === 'rejected') {
      if (committed && result.reason instanceof AggregateError) errors.push(...result.reason.errors);
      else errors.push(result.reason);
    }
  }
  try { await run(sites[0], 'warm-sync', false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'hub-not-running') throw error;
    console.log('sync round=early status=unavailable; continuing');
  }
  try {
    await keepNames?.('save');
    // Box supervisors relaunch homed sessions, so they stop before the Pis.
    // The hub keeps its service for the final sync.
    const early = await Promise.allSettled(sites.slice(1).map(site => run(site, 'quiet', false)));
    for (const result of early) if (result.status === 'rejected') throw result.reason;
    await all('stop');
    await run(sites[0], 'sync', false);
    await all('quiet');
    await all('backup');
    await all('install');
    migrating = !trial; // collection checkpoints WAL into the target database
    await all('collect');
    await all('convert');
    await all('repos');
    if (trial) await all('revert');
    else committed = true;
  } catch (failure) {
    errors.push(failure);
    // No Pi has restarted yet, so no store has newer writes than its backup.
    if (migrating) await each('restore', true);
    await each('revert', true, [], revertBroken);
    // Hub sync runs each box's command, so keep it off if recovery left a site stopped.
    hubSyncSuppressed = broken.size > 0;
    if (hubSyncSuppressed && !broken.has(sites[0])) errors.push(Error('Hub sync left stopped while a site is stopped'));
  }
  try {
    // Box supervisors can launch homes as soon as they start. Start the hub first.
    if (!hubSyncSuppressed) await each('services', true, sites.slice(1));
    await each('services', true, [sites[0]]);
    await each('restart');
  } finally {
    // A lost reply from a detached box restart doesn't block the hub controller.
    if (committed || !broken.has(sites[0])) {
      try { await run(sites[0], 'controller', committed, hubSyncSuppressed); } catch (error) {
        if (committed && error instanceof AggregateError) errors.push(...error.errors); else errors.push(error);
      }
    } else errors.push(Error('controller: not restarted because hub recovery or service failed'));
    await keepNames?.('restore');
    // Trial copies are never used for restore. Try cleanup even at a site
    // whose recovery failed; the site refuses if an earlier step is still running.
    if (trial) {
      const results = await Promise.allSettled(sites.map(site => run(site, 'cleanup', committed)));
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
    }
  }
  if (committed && errors.length) throw new CommittedRestartError(errors);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `Deploy failed: ${errors.join('; ')}`);
}
