import type { MachineId } from "@spider/db-core/roam/types";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { privateBytes } from "./fleet-observe";
import { settle, recoverOutcome, type SettleContext } from "./deploy-action";
import type { DeployRoute } from "./deploy-route";
import { deployPhases, parseRequest, encodeRequest, type Phase, type Provider, type Request } from "./deploy-wire";
import { nextActions, type Action } from "./fleet-order";
import { advance, foldReceipt, pinnedRequest, type Preconditions, type PreconditionSource } from "./fleet-step";
import { openRun, transition, closeRun, type Entry, type FleetRun, type FleetEvent } from "./fleet-record";

export type SitePipeline = {
  ctx: SettleContext;
  route: DeployRoute | null;
  inputsSha256(run: FleetRun, action: Action): Promise<string | null>;
  upload(run: FleetRun, q: Request): Promise<void>;
  capture(run: FleetRun, q: Request, event: FleetEvent): Promise<void | "hold">;
  cancelled?(run: FleetRun, q: Request): Promise<boolean>;
};
export type DriverPorts = {
  providers: ReadonlyMap<Phase, Provider>;
  sites: ReadonlyMap<MachineId, SitePipeline>;
  preconditions: PreconditionSource;
  checkIn(run: FleetRun, q: Request): Promise<"changed" | "pending" | "unprovable">;
  report(run: FleetRun, unavailable?: readonly MachineId[]): Promise<void>;
  // Additional durable barriers can narrow the schedule, never authorize a skipped step.
  phases?: { before(run: FleetRun): Promise<ReadonlySet<MachineId>> };
  restoreBeforePublication?(run: FleetRun, entry: Entry): Promise<Extract<FleetEvent, { kind: "abort" }> | null>;
};

function request(run: FleetRun, entry: Entry, fresh: boolean): Request {
  const { target, action, step, session } = entry.intent;
  const file = join(run.directory, "outbox", `${action}.json`);
  if (entry.result) {
    const q = parseRequest(privateBytes(file, 65536));
    if (q.action !== action || q.run !== run.spec.run || q.target !== target || q.step !== step || q.session !== session || q.role !== "act" ||
      q.nonce !== entry.nonce || q.revision !== entry.revision || q.intentAt !== entry.intentAt || q.specSha256 !== run.specSha256) throw Error("receipt-invalid");
    return q;
  }
  const q = pinnedRequest(run, { target, step, session, operationId: action });
  if ((fresh || lstatSync(file, { throwIfNoEntry: false })) && !privateBytes(file, 65536).equals(encodeRequest(q))) throw Error("receipt-invalid");
  return q;
}

// Upload can outlive the proof that authorized the outbox entry.
function current(proof: Preconditions, target: MachineId, at: number): boolean {
  const local = proof.sites.get(target);
  const fresh = (value: object) => !("expiresAt" in value) || typeof value.expiresAt === "number" && value.expiresAt > at;
  return !!local && local.at <= at && at - local.at <= 120000 && fresh(proof) && fresh(local) &&
    [proof.reservation, proof.authority, proof.compatibility, local.inhibition, local.routerHandoff, local.reloadDrain].every(c => c.ok === true);
}

async function reconcile(run: FleetRun, entry: Entry, fresh: boolean, ports: DriverPorts): Promise<FleetEvent> {
  const site = ports.sites.get(entry.intent.target)!;
  const { ctx, route } = site;
  const hold = { ...entry.intent, kind: "hold", reason: "evidence-conflict" } as const;
  let q: Request;
  try { q = request(run, entry, fresh); } catch { return hold; }
  const revoked = () => lstatSync(join(run.directory, `${entry.intent.action}.revoked`), { throwIfNoEntry: false });
  if (fresh && !revoked()) {
    try {
      await site.upload(run, q);
      const proof = await ports.preconditions(run, Date.now());
      if (current(proof, q.target, Date.now()) && !revoked()) await (route ?? ctx.local!).startJob(ctx.site, q, ctx.stage, ctx.verify);
    } catch { /* Only the target can prove non-publication. */ }
  }
  for (; ;) {
    const orphan = !fresh && !route && (await ctx.local!.readReceipt(ctx.site, q, "act")).state === "unknown";
    let event = orphan ? await recoverOutcome(run, q, ctx) : await settle(run, q, route, ctx);
    if (event.kind === "observe") {
      const state = await ports.checkIn(run, q).catch(() => "pending");
      if (state === "changed") continue;
      if (state === "unprovable") event = route ? { ...entry.intent, kind: "hold", reason: "unknown-effect" } : await recoverOutcome(run, q, ctx);
    }
    if (event.kind === "failed" && q.step === "pause" && await site.cancelled?.(run, q)) event = { ...event, reason: "busy" };
    if (event.kind !== "unpublished" && await site.capture(run, q, event) === "hold") return hold;
    return event;
  }
}

function checkRegistry(run: FleetRun, ports: DriverPorts) {
  for (const phase of deployPhases) {
    const provider = ports.providers.get(phase);
    if (typeof provider?.act !== "function" || typeof provider.observe !== "function") throw Error("unavailable");
  }
  for (const machine of run.spec.machines) {
    const site = ports.sites.get(machine), hub = machine === run.spec.hub;
    if (!site || site.ctx.site.machine !== machine || (site.ctx.site.role === "hub") !== hub ||
      (site.route === null) !== hub || !!site.ctx.local !== hub || site.ctx.stage.archiveSha256 !== run.spec.archiveSha256 ||
      site.ctx.stage.manifest.from.run !== run.spec.run) throw Error("unavailable");
  }
}

type Completion = { target: MachineId; event: FleetEvent } | { target: MachineId; error: unknown };

/** One writer, independent bounded jobs. Only a new outbox entry may launch an act. */
export async function drive(directory: string, ports: DriverPorts): Promise<FleetRun> {
  const initial = await openRun(directory);
  if (initial.outcome !== "active" && initial.outcome !== "blocked") return initial;
  return withProcessLock(initial.directory, "deploy-driver", async () => {
    let run = await openRun(initial.directory);
    if (run.specSha256 !== initial.specSha256) throw Error("spec-changed");
    if (run.outcome !== "active" && run.outcome !== "blocked") return run;
    checkRegistry(run, ports);
    await ports.report(run);
    // Repair a half-published outbox link before reading any old instructions.
    if (run.next.includes("observe")) await advance(run);
    const active = new Map<MachineId, Promise<Completion>>(), checked = new Set<string>();
    function dispatch(since?: number) {
      for (const { target, history } of run.targets) {
        const entry = history.at(-1);
        if (!entry || entry.result && entry.result.kind !== "observe" || checked.has(entry.intent.action)) continue;
        checked.add(entry.intent.action);
        const fresh = since !== undefined && entry.revision > since && !entry.result;
        active.set(target, reconcile(run, entry, fresh, ports).then(event => ({ target, event }), error => ({ target, error })));
      }
    }
    const abortChecked = new Set<string>(), unavailable = new Set<MachineId>();
    try {
      dispatch();
      for (; ;) {
        if (ports.restoreBeforePublication) for (const site of run.targets) {
          const last = site.history.at(-1);
          if (site.abort || last?.result?.kind !== "failed" || !["pause", "stop"].includes(last.intent.step) || abortChecked.has(last.intent.action)) continue;
          abortChecked.add(last.intent.action);
          const abort = await ports.restoreBeforePublication(run, last);
          if (abort) run = await transition(directory, run.revision, abort);
        }
        const allowed = await ports.phases?.before(run);
        const before = run.revision;
        // Prepare independently before the intent. Never substitute null for a failed plan.
        const plans = new Map<string, string | null>();
        const deps = {
          async preconditions(state: FleetRun, now: number) {
            const proof = await ports.preconditions(state, now);
            if (state.revision === before) {
              const at = Date.now(), actions = nextActions(state, proof.census.homes, at);
              await Promise.all(actions.map(async action => {
                const { target, operationId } = action;
                if (unavailable.has(target) || allowed && !allowed.has(target) || !current(proof, target, at)) return;
                try { plans.set(operationId, await ports.sites.get(target)!.inputsSha256(state, action)); }
                catch { unavailable.add(target); }
              }));
            }
            return proof;
          },
          nextActions: (state: FleetRun, homes: FleetRun["spec"]["homes"], now: number) => nextActions(state, homes, now).filter(a => plans.has(a.operationId)),
          async inputsSha256(_state: FleetRun, action: Action) {
            if (!plans.has(action.operationId)) throw Error("unavailable");
            return plans.get(action.operationId)!;
          },
        };
        run = await advance(run, undefined, deps);
        dispatch(before);
        if (!active.size) break;
        const result = await Promise.race(active.values());
        active.delete(result.target);
        if ("error" in result) throw result.error;
        const { event } = result;
        const entry = run.targets.find(s => s.target === result.target)!.history.at(-1)!;
        if (event.kind === "observe" && entry.result?.kind === "observe") continue;
        run = event.kind === "unpublished" ? await transition(directory, run.revision, event) : await foldReceipt(run, event);
      }
      if (run.targets.every(t => ["done", "cancelled", "restored"].includes(t.next))) {
        run = await closeRun(run, run.next.includes("cancelled") ? "cancelled" : run.next.includes("restored") ? "restored" : "completed");
      }
      await ports.report(run, [...unavailable]);
      return run;
    } finally {
      // Do not release the driver lock while another publication is still possible.
      await Promise.allSettled(active.values());
    }
  }, { timeoutMs: 0, reclaimReusedOwner: true });
}
