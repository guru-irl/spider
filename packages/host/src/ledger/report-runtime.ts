import { randomUUID } from "node:crypto";
import { bindReportMilestones } from "@spider/ledger";
import type { LedgerGrant } from "./authority";
import { createReportFlow, type ReportFlow, type ReportHost } from "./report-flow";
import { createReportModelProvider, type ReportModelProviderOptions } from "./report-model";
import { makeStatusAction } from "./status-action";
import type { ReportPreferenceStore } from "./report-preferences";
import type { StatusFile } from "../reports";
import { statusFile } from "./status-file";

export interface ReportRuntimeOptions extends ReportModelProviderOptions,
  Pick<ReportHost, "signal" | "historyDbPath" | "noticeAuthor" | "maxTurns" | "timeoutMs" | "warnInstructionsOmitted"> {
  preferences?: ReportPreferenceStore;
  share?(file: StatusFile): Promise<void>;
  warnShareFailed?(): void;
}

export type RefreshReceipt = { kind: "current" } | { kind: "failed"; reason: string };
export interface StatusRefresh extends Pick<ReportFlow, "progress" | "subscribe"> {
  request(): RefreshReceipt | undefined;
}

export interface ReportRuntime {
  status: ReturnType<typeof makeStatusAction>;
  refreshFor(selection: Pick<LedgerGrant, "owner" | "db">): StatusRefresh | undefined;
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
  async function share(version: number) {
    if (!options.share) return;
    try {
      const active = live();
      if (active) await options.share(statusFile(active, version));
    } catch {
      // A file delivery failure never rolls back the publication or its notice.
      if (!lifetime.signal.aborted) options.warnShareFailed?.();
    }
  }
  let omissionPending = false;
  const flow = createReportFlow({
    ...grant,
    assertCanWrite() {
      try { grant.assertCanWrite(); }
      catch (error) { revoke(); throw error; }
    },
  }, {
    ...createReportModelProvider(options), signal: lifetime.signal,
    track(job) {
      track(job.then(result => result.status === "published" ? share(result.publication.version) : undefined));
    },
    writingInstructions: () => options.preferences?.read().instructions ?? "",
    warnInstructionsOmitted() {
      omissionPending = true;
      options.warnInstructionsOmitted?.();
    },
    historyDbPath: options.historyDbPath, noticeAuthor: options.noticeAuthor, maxTurns: options.maxTurns, timeoutMs: options.timeoutMs,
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
  const handleStatus = makeStatusAction(grant, live, flow, options.preferences);
  const status: ReportRuntime["status"] = (args, ctx) => {
    const reply = handleStatus(args, ctx);
    if (reply.details.currentVersion) track(share(reply.details.currentVersion));
    if (!omissionPending || args.op !== "view" || reply.isError) return reply;
    omissionPending = false;
    return { ...reply, text: `Part of a recent draft had no room for your writing instructions.\n${reply.text}` };
  };
  const refresh: StatusRefresh = {
    progress: flow.progress,
    subscribe: flow.subscribe,
    request() {
      const { kind } = flow.progress();
      if (kind === "requested" || kind === "writing") return;
      const reply = status({ action: "status", op: "refresh" }, { sessionId: grant.owner.sessionId, toolCallId: randomUUID() });
      if (reply.details.currentVersion !== undefined) return { kind: "current" };
      if (!reply.details.requested) return { kind: "failed", reason: reply.isError ? reply.text.split(/(?<=\.)\s/u, 1)[0] : "The request was not accepted." };
    },
  };
  return {
    status, drain,
    refreshFor(selection) {
      if (!lifetime.signal.aborted && selection.db === grant.db && selection.owner === grant.owner) return refresh;
    },
    shutdown() { revoke(); return drain(); },
  };
}
