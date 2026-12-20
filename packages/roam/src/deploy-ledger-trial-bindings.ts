import type { MachineId } from "@spider/db-core/roam/types";
import { requireMigrationRestarters, type InhibitionJournal, type RestarterCheck } from "./deploy-inhibit";
import type { Release } from "./deploy-release";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { canonicalJson, type Artifact, type Provider, type Request, type Session, type Site, type Stage } from "./deploy-wire";
import type { Digest, FleetRun } from "./fleet-record";

// Structural migration ports until the shared wire and journal are joined.
type At = Stage["manifest"]["from"];
export type Pin = { machine: MachineId; ref: InhibitionJournal };
export type Cut = {
  id: "ledger-v15"; mode: "trial" | "apply"; attempt: string; approval: Digest; scope: Digest; release: Digest;
  old: Readonly<Record<MachineId, Digest>>; helper: Digest; policy: Digest; window: { start: number; end: number };
  environment: "isolated" | "live";
};
export type Inputs = <T>(site: Site, q: Request, parse: (value: unknown) => T) => T;
type ColdProof = { census: CensusResult; restarters: RestarterCheck };
type Cold = (site: Site, at: At) => Promise<ColdProof>;
type Peer = { uuid: MachineId; core: string };
const verbs = ["db:inventory", "db:backup-a", "db:sync", "db:streams", "db:backup-b", "db:collect", "db:plan"] as const;
type TrialVerb = typeof verbs[number];
type DbVerb = TrialVerb | "db:distribute" | "db:repeat" | "db:preflight" | "db:apply" | "db:export" | "db:proof" | "db:committed";
type Child = { parent: Digest; step: "prepare" | "convert"; verb: DbVerb; target: MachineId; ordinal: number; inputsSha256: Digest };
// A child ordinal is unique per parent and target, not per verb.
const slots: Record<TrialVerb, readonly number[]> = {
  "db:inventory": [0, 5], "db:backup-a": [1], "db:sync": [2], "db:streams": [3, 4],
  "db:backup-b": [6], "db:collect": [7], "db:plan": [8],
};
export function trialOrdinal(verb: TrialVerb, sample: number): number {
  const ordinal = slots[verb]?.[sample];
  if (!Number.isSafeInteger(sample) || ordinal === undefined) throw Error("trial-child-refused");
  return ordinal;
}

type Driver = {
  run: FleetRun; cut: Cut; sites: readonly MachineId[];
  effect(target: MachineId, verb: DbVerb, input: Artifact, ordinal: number): Promise<Artifact>;
  read(target: MachineId, ref: Artifact): Promise<Buffer>;
  transfer(from: MachineId, to: MachineId, ref: Artifact): Promise<Artifact>;
  check(): Promise<void>;
  cold(target: MachineId): Promise<ColdProof>;
};
type Hook = (site: Site, q: Request) => Promise<Artifact>;
type Legacy = { preflight(site: Site, release: Release, at: At): Promise<Artifact>; fence: Hook; restoreShim: Hook };
type Migration = Legacy & {
  id: "ledger-v15"; prepare(d: Driver): Promise<Artifact>; convert(d: Driver, plan: Artifact): Promise<void>;
  ready(d: Driver): Promise<void>; providers: ReadonlyMap<DbVerb, Provider>;
};
type TrialState = {
  cut: Cut & { mode: "trial" }; firstApply: null; permits: readonly Pin[]; plan: Pin | null; restored: readonly Pin[];
};
type Barrier = "preflight" | "stage" | "pause" | "stop" | "prepare" | "restore" | "restored" | "hold";
type Snapshot = { run: FleetRun; state: TrialState; now: number; rows: readonly Session[] };
type RestorePorts = {
  settle(d: Driver): Promise<void>;
  restore(site: MachineId): Promise<Pin>;
  restart(site: MachineId, row: Session): Promise<Pin>;
  verify(site: MachineId, launches: readonly Pin[]): Promise<Pin>;
  normal(site: MachineId, proof: Pin): Promise<void>;
};
type Restore = (d: Driver, plan: Artifact | null, rows: readonly Session[], p: RestorePorts) => Promise<Artifact>;
type StopSet = { refresh(pin: Pin): Promise<void>; revoke(): Promise<void> };
type Root = "preflight" | "stage" | "pause" | "stop";
type Local = { cold: Cold; readInputs: Inputs };

/** Bound once per approved site. No caller-supplied CLI options or compatible defaults. */
export type TrialPorts = {
  environment: Cut["environment"];
  requireBindings(site: Site, cut: Cut): void;
  legacy: Legacy;
  cold: Cold;
  backupIndex(d: Driver, backups: readonly Pin[]): Promise<Artifact>;
  finalSync(d: Driver, backupA: Artifact): Promise<Artifact>;
  syncPeers(): Promise<{ approved: readonly Peer[]; configured: readonly Peer[] }>;
  preflightProvider(preflight: Legacy["preflight"]): Provider;
  migrationPause(p: Local & { legacy: Legacy }): { pause: Provider; stop: Provider };
  preparationProviders(p: Local): ReadonlyMap<TrialVerb, Provider>;
  stopSet: StopSet;
  allowTrialStop(state: TrialState, run: FleetRun, now: number, target: MachineId, session: string): void;
  checkStopSet(d: Driver & { stopSet: StopSet }, permits: readonly Pin[]): Promise<void>;
  allowTrialChild(state: TrialState, run: FleetRun, now: number, child: Child): void;
  // Invoke only under the lock that appends a NEW intent, never on settlement or dispatch.
  createDriver(run: FleetRun, cut: Cut, beforeIntent: (child: Child) => Promise<void>): Driver;
  // Reopen the authenticated journal, including producer and observation proofs.
  read(run: FleetRun): Promise<Snapshot>;
  trialBarrier(state: TrialState, run: FleetRun, now: number): Barrier;
  // Settle or resume the single prepare root and persist its plan before returning.
  prepareRoot(run: FleetRun, act: (parent: FleetRun) => Promise<Artifact>): Promise<void>;
  prepareLedger(d: Driver, io: {
    cold(target: MachineId): Promise<ColdProof>;
    delivery(d: Driver, backups: readonly Pin[]): Promise<void>;
  }): Promise<Artifact>;
  restorePorts: RestorePorts;
  restoreTrial: Restore;
  readReceipt(run: FleetRun, cut: Cut, plan: Pin): Promise<Artifact>;
  summary(run: FleetRun): Promise<string>;
};
export type TrialBindings = {
  migration: Migration; pause: Provider; stop: Provider;
  roots: ReadonlyMap<Root, Provider>;
  beforeStop(run: FleetRun, target: MachineId, session: string): Promise<void>;
  phases: { before(run: FleetRun): Promise<ReadonlySet<MachineId>> };
  driver(run: FleetRun, cut: Cut): Driver;
  restore: Restore;
  receipt(run: FleetRun): Promise<Artifact>;
  summary(run: FleetRun): Promise<string>;
};

type FinishPorts = Pick<TrialPorts, "restorePorts" | "restoreTrial"> & Pick<TrialBindings, "receipt">;
export async function finishPreparation(d: Driver, plan: Artifact, rows: readonly Session[], p: FinishPorts): Promise<Artifact> {
  if (d.cut.mode !== "trial") throw Error("trial-only");
  const result = await p.restoreTrial(d, plan, rows, p.restorePorts);
  const verified = await p.receipt(d.run);
  if (canonicalJson(result) !== canonicalJson(verified)) throw Error("trial-receipt-mismatch");
  return verified;
}

function requireProvider(p: Provider | undefined): asserts p is Provider {
  if (typeof p?.act !== "function" || typeof p.observe !== "function") throw Error("trial-provider-unavailable");
}

export function trialBindings(site: Site, cut: Cut, inputs: Inputs, ports?: TrialPorts): TrialBindings {
  if (cut.id !== "ledger-v15" || cut.mode !== "trial") throw Error("trial-only");
  if (!ports || ports.environment !== cut.environment || !Object.hasOwn(cut.old, site.machine) ||
      (cut.environment === "live" && Object.keys(cut.old).length !== 8) ||
      ![inputs, ports.requireBindings, ports.legacy?.preflight, ports.legacy?.fence, ports.legacy?.restoreShim,
        ports.cold, ports.backupIndex, ports.finalSync, ports.syncPeers, ports.preflightProvider, ports.migrationPause,
        ports.stopSet?.refresh, ports.stopSet?.revoke, ports.allowTrialStop, ports.allowTrialChild,
        ports.preparationProviders, ports.checkStopSet, ports.createDriver,
        ports.read, ports.trialBarrier, ports.prepareRoot, ports.prepareLedger, ports.restoreTrial, ports.readReceipt,
        ports.summary, ports.restorePorts?.settle, ports.restorePorts?.restore, ports.restorePorts?.restart,
        ports.restorePorts?.verify, ports.restorePorts?.normal].every(fn => typeof fn === "function")) {
    throw Error("trial-bindings-unavailable");
  }
  const p = ports;
  const bound = canonicalJson(cut);
  p.requireBindings(site, cut);
  function requireCold(evidence: ColdProof) {
    requireMigrationQuiet(evidence.census);
    requireMigrationRestarters(evidence.restarters);
  }
  const cold: Cold = async (local, at) => {
    const evidence = await p.cold(local, at);
    requireCold(evidence);
    return evidence;
  };
  async function checkPeers() {
    const { approved, configured } = await p.syncPeers();
    const expected = new Map(approved.map(peer => [peer.uuid, peer.core]));
    const peers = Object.keys(cut.old).filter(id => id !== site.machine);
    if (site.role !== "hub" || !peers.length || expected.size !== peers.length || approved.length !== peers.length ||
        configured.length !== peers.length || new Set(configured.map(peer => peer.uuid)).size !== peers.length ||
        peers.some(id => !expected.get(id)) || configured.some(peer => expected.get(peer.uuid) !== peer.core)) {
      throw Error("trial-sync-cohort");
    }
  }
  const { pause, stop } = p.migrationPause({ legacy: p.legacy, readInputs: inputs, cold });
  requireProvider(pause);
  requireProvider(stop);
  const supplied = p.preparationProviders({ readInputs: inputs, cold });
  if (supplied.size !== verbs.length) throw Error("trial-provider-set");
  const providers = new Map<DbVerb, Provider>();
  for (const verb of verbs) {
    const provider = supplied.get(verb);
    requireProvider(provider);
    providers.set(verb, verb === "db:sync" ? {
      async act(s, q) {
        if (s.machine !== site.machine || q.target !== site.machine) throw Error("trial-sync-cohort");
        await checkPeers();
        return provider.act(s, q);
      },
      observe: (s, q, nonce) => provider.observe(s, q, nonce),
    } : provider);
  }

  async function snapshot(run: FleetRun) {
    if (!("trial" in run) || !run.trial || typeof run.trial !== "object" || !("version" in run.trial) || run.trial.version !== 3 ||
        !("cut" in run.trial) || canonicalJson(run.trial.cut) !== bound || run.spec.releaseSha256 !== cut.release ||
        canonicalJson([...run.spec.machines].sort()) !== canonicalJson(Object.keys(cut.old).sort())) {
      throw Error("trial-record-mismatch");
    }
    const current = await p.read(run);
    const { state, now } = current;
    if (canonicalJson(state.cut) !== bound || state.firstApply !== null || current.run.specSha256 !== run.specSha256 ||
        current.run.spec.run !== run.spec.run || current.run.revision < run.revision) throw Error("trial-record-mismatch");
    const plan = state.plan;
    if (plan && (plan.machine !== run.spec.hub || plan.ref.from.run !== run.spec.run || plan.ref.from.slot !== "act")) {
      throw Error("trial-plan-unverified");
    }
    return { ...current, phase: p.trialBarrier(state, current.run, now) };
  }

  function driver(run: FleetRun, requested: Cut): Driver {
    if (canonicalJson(requested) !== bound || site.role !== "hub" || site.machine !== run.spec.hub) throw Error("trial-driver-mismatch");
    const d = p.createDriver(run, requested, async child => {
      const { state, run: fresh, now } = await snapshot(run);
      p.allowTrialChild(state, fresh, now, child);
    });
    if (canonicalJson(d.cut) !== bound || d.run.specSha256 !== run.specSha256 || d.run.spec.run !== run.spec.run ||
        d.run.revision !== run.revision || typeof d.cold !== "function" ||
        canonicalJson([...d.sites].sort()) !== canonicalJson(Object.keys(requested.old).sort())) throw Error("trial-driver-mismatch");
    return { ...d, check: () => d.check(), read: (m, a) => d.read(m, a),
      async cold(target) {
        const proof = await d.cold(target);
        requireCold(proof);
        return proof;
      },
      transfer: (from, to, a) => d.transfer(from, to, a),
      async effect(target, verb, input, sample) {
        const trialVerb = verbs.find(v => v === verb);
        if (!trialVerb || !d.sites.includes(target) || (await snapshot(d.run)).phase !== "prepare") {
          throw Error("trial-child-refused");
        }
        if (verb === "db:sync") {
          if (target !== run.spec.hub) throw Error("trial-sync-cohort");
          await checkPeers();
        }
        return d.effect(target, trialVerb, input, trialOrdinal(trialVerb, sample));
      } };
  }

  async function receipt(run: FleetRun): Promise<Artifact> {
    const { state, phase, run: fresh } = await snapshot(run);
    if (phase !== "restored" || !state.plan || state.permits.length ||
        state.restored.length !== fresh.spec.machines.length || !fresh.spec.machines.every(m => state.restored.some(r => r.machine === m))) {
      throw Error("trial-restoration-unverified");
    }
    return p.readReceipt(fresh, state.cut, state.plan);
  }

  const restore: Restore = async (d, plan, rows, io) => {
    const { state, phase, rows: saved } = await snapshot(d.run);
    if (phase !== "restore" || canonicalJson(d.cut) !== bound || canonicalJson(saved) !== canonicalJson(rows) ||
        canonicalJson(state.plan?.ref.artifact ?? null) !== canonicalJson(plan)) throw Error("trial-restore-refused");
    if (io !== p.restorePorts) throw Error("trial-restore-refused");
    return p.restoreTrial(d, plan, rows, p.restorePorts);
  };
  const refuse = async () => { throw Error("trial-only"); };
  const migration: Migration = {
    id: "ledger-v15", providers, convert: refuse, ready: refuse,
    preflight: (s, release, at) => p.legacy.preflight(s, release, at),
    fence: (s, q) => p.legacy.fence(s, q), restoreShim: (s, q) => p.legacy.restoreShim(s, q),
    async prepare(d) {
      const { phase, state } = await snapshot(d.run);
      if (canonicalJson(d.cut) !== bound || phase !== "prepare" || state.plan) throw Error("trial-prepare-refused");
      const cohort = Object.keys(state.cut.old);
      for (const id of cohort) requireCold(await d.cold(id));
      return p.prepareLedger(d, {
        cold: target => d.cold(target),
        async delivery(active, backups) {
          if (active !== d || backups.length !== cohort.length || !cohort.every(id => backups.some(b => b.machine === id)) ||
              backups.some(b => b.ref.from.run !== d.run.spec.run || b.ref.from.slot !== "act")) throw Error("trial-backup-set");
          const index = await p.backupIndex(d, backups);
          await checkPeers();
          await p.finalSync(d, index);
        },
      });
    },
  };

  const preflight = p.preflightProvider(migration.preflight);
  requireProvider(preflight);
  const roots = new Map<Root, Provider>([["preflight", preflight], ["stage", preflight], ["pause", pause], ["stop", stop]]);

  // Repeat under the intent lock: the earlier phase check cannot authorize a signal.
  async function beforeStop(run: FleetRun, target: MachineId, session: string) {
    const prior = await snapshot(run);
    if (prior.phase !== "stop" || prior.run.revision !== run.revision) throw Error("trial-stop-refused");
    await p.checkStopSet({ ...driver(run, prior.state.cut), stopSet: p.stopSet }, prior.state.permits);
    const { state, run: fresh, now } = await snapshot(run);
    if (fresh.revision !== run.revision) throw Error("trial-stale-run");
    p.allowTrialStop(state, fresh, now, target, session);
  }

  // A22 owns scheduling and its run lock. Never release an ordinary grant past stop.
  async function before(run: FleetRun): Promise<ReadonlySet<MachineId>> {
    let current = await snapshot(run);
    if (current.run.revision !== run.revision) throw Error("trial-stale-run");
    const allowed = new Set<MachineId>();
    if (current.phase === "hold") return allowed;
    if (current.phase === "stop") await p.checkStopSet({ ...driver(run, current.state.cut), stopSet: p.stopSet }, current.state.permits);
    if (["preflight", "stage", "pause", "stop"].includes(current.phase)) {
      for (const t of run.targets) if (t.next === current.phase) allowed.add(t.target);
      return allowed;
    }
    if (current.phase === "prepare") {
      const approved = current.state.cut;
      await p.prepareRoot(run, parent => migration.prepare(driver(parent, approved)));
      current = await snapshot(run);
      if (current.phase !== "restore" || !current.state.plan) throw Error("trial-plan-unverified");
    }
    if (current.phase === "restore") {
      const fresh = driver(current.run, current.state.cut);
      if (!current.state.plan) await restore(fresh, null, current.rows, p.restorePorts);
      else await finishPreparation(fresh, current.state.plan.ref.artifact, current.rows,
        { restorePorts: p.restorePorts, restoreTrial: restore, receipt });
    } else if (current.phase === "restored" && current.state.plan) await receipt(current.run);
    return allowed;
  }
  return { migration, pause, stop, roots, beforeStop, phases: { before }, driver, restore, receipt,
    async summary(run) { return p.summary((await snapshot(run)).run); } };
}
