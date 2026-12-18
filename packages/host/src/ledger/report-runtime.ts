import { bindReportMilestones } from "@spider/ledger";
import type { LedgerGrant } from "./authority";
import { createReportFlow, type ReportHost } from "./report-flow";
import { createReportModelProvider, type ReportModelProviderOptions } from "./report-model";
import { makeStatusAction } from "./status-action";

export interface ReportRuntimeOptions extends ReportModelProviderOptions,
  Pick<ReportHost, "signal" | "historyDbPath" | "maxTurns" | "timeoutMs"> {}

export interface ReportRuntime {
  status: ReturnType<typeof makeStatusAction>;
  drain(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Bind once to the active parent's writable handle. Abort on move or
 * deactivation and await shutdown before closing either borrowed handle. */
export function createReportRuntime(
  current: () => LedgerGrant | undefined, options: ReportRuntimeOptions,
): ReportRuntime | undefined {
  if (options.signal.aborted) return;
  const grant = current();
  if (!grant) return;
  const lifetime = new AbortController();
  const jobs = new Set<Promise<unknown>>();
  function track(job: Promise<unknown>) {
    jobs.add(job);
    const done = () => jobs.delete(job);
    void job.then(done, done);
  }
  async function drain() {
    while (jobs.size) await Promise.allSettled([...jobs]);
  }

  // Loss observed by either a status read or a write retires the whole
  // activation, including any completion still waiting on the provider.
  const live = () => {
    if (lifetime.signal.aborted) return;
    const next = current();
    if (next?.db === grant.db && next.owner === grant.owner) return next;
    revoke();
  };
  const flow = createReportFlow({
    ...grant,
    assertCanWrite() {
      try { grant.assertCanWrite(); }
      catch (error) { revoke(); throw error; }
    },
  }, {
    ...createReportModelProvider(options), track, signal: lifetime.signal,
    historyDbPath: options.historyDbPath, maxTurns: options.maxTurns, timeoutMs: options.timeoutMs,
  });
  const unbind = bindReportMilestones(grant.db, grant.owner, flow.request);
  function revoke() {
    options.signal.removeEventListener("abort", revoke);
    unbind();
    lifetime.abort();
  }
  options.signal.addEventListener("abort", revoke, { once: true });

  // Resume delivery only. A dormant request needs a new cause, not a restart.
  async function recover() {
    let after = 0;
    while (!lifetime.signal.aborted) {
      const { nextVersion } = await flow.reconcile(after);
      if (nextVersion === undefined) return;
      after = nextVersion;
    }
  }
  track(recover());
  return {
    status: makeStatusAction(grant, live, flow),
    drain,
    shutdown() { revoke(); return drain(); },
  };
}
