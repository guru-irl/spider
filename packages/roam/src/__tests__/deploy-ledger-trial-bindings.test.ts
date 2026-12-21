import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { trialHost } from "../../../host/src/roam/deploy-ledger-trial";
import { trialBindings, trialOrdinal, type Cut, type Pin, type TrialPorts } from "../deploy-ledger-trial-bindings";
import { canonicalJson, type Artifact } from "../deploy-wire";
import { workerPins, type FleetRun } from "../fleet-record";
import { deployFakes, fixtureBuild } from "./deploy-fakes";

const machine = deployFakes().site.machine;
const cohort = Array.from({ length: 8 }, (_, i) => `00000000-0000-4000-8000-00000000000${i + 2}`);
const peers = cohort.slice(1).map(uuid => ({ uuid, core: `core-${uuid}` }));
const digest = "a".repeat(64);
const runId = "00000000-0000-4000-8000-000000000003";
const cut: Cut = { id: "ledger-v15", mode: "trial", attempt: runId, scope: digest, approval: digest,
  release: digest, helperManifestSha256:'a'.repeat(64),helper:helperPins(cohort,digest), policy: digest, old: Object.fromEntries(cohort.map(id => [id, digest])), environment: "isolated", window: { start: 1, end: 2000 } };
const verbs = ["db:inventory", "db:settle", "db:backup-a", "db:sync", "db:streams", "db:backup-b", "db:collect", "db:plan"] as const;
const effectsInOrder = ["db:inventory", "db:settle", "db:backup-a", "db:sync", "db:streams", "db:streams", "db:inventory", "db:backup-b", "db:collect", "db:plan"];
const inputs = <T>(_site: unknown, _request: unknown, parse: (v: unknown) => T) => parse({});
function artifact(name: string, data: string): Artifact {
  return { name, sha256: createHash("sha256").update(data).digest("hex"), bytes: Buffer.byteLength(data) };
}
const plan = artifact("plan.json", "first");
const receipt = artifact("trial.json", "restored");
function pin(a: Artifact, machine = cohort[0]!): Pin {
  return { machine, ref: { artifact: a, from: { run: runId, action: digest, slot: "act" } } };
}

const planRef = pin(plan).ref, receiptRef = pin(receipt).ref;

function fixture(cleanup: (fn: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), "trial-"));
  cleanup(() => rmSync(root, { recursive: true, force: true }));
  const { site, provider, effects, clock } = deployFakes();
  Object.assign(site, { role: "hub", root, runDir: root });
  const run: FleetRun = {
    directory: root, specSha256: digest, revision: 1, deadline: 600000, lastAt: 1000, sleepMs: 0, unknownMs: 0, outcome: "active",
    targets: cohort.map(target => ({ target, history: [], next: "install" })), next: cohort.map(() => "install"),
    spec: { version: 2, run: runId, hub: machine, machines: cohort, homes: [], runtime: "node", schema: 14, build: fixtureBuild,
      readyAt: 0, drainBudgetMs: 120000, ...workerPins(runId, Object.fromEntries(cohort.map(id => [id, digest]))), rosterSha256: digest, releaseSha256: digest,
      archiveSha256: digest, scopeSha256: digest, authoritySha256: digest, settings: cut.old },
  };
  Object.assign(run, { trial: { version: 3, run: runId, cut } });
  const file = join(root, "trial.json");
  function save(value: { plan: Pin | null; restored: Pin[] }) {
    writeFileSync(file, canonicalJson({ cut, firstApply: null, permits: [], ...value }), { mode: 0o600 });
  }
  save({ plan: null, restored: [] });
  const ports: TrialPorts = {
    environment: "isolated", requireBindings() {},
    legacy: { async preflight() { return plan; }, async fence() { return plan; }, async restoreShim() { return plan; } },
    preflightProvider: () => provider,
    stopSet: { async refresh() {}, async revoke() {} },
    allowTrialStop() {},
    migrationPause: () => ({ pause: provider, stop: provider }),
    preparationProviders: () => new Map(verbs.map(v => [v, provider])),
    async cold() { return { census: { strictness: "migration", valid: true, homes: [], writers: plan, turns: [], busy: [], unknown: 0 },
      restarters: { strictness: "migration", ok: true } }; },
    async syncPeers() { return { approved: peers, configured: peers }; },
    async backupIndex() { return planRef; },
    async finalSync(d, a) {
      await d.effect(machine, "db:sync", a, 0);
      await d.effect(machine, "db:streams", a, 0);
      return d.effect(machine, "db:streams", a, 1);
    },
    async read(run) {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      return { run, state: saved, now: clock.now(), rows: [] };
    },
    trialBarrier: s => s.restored.length ? "restored" : s.plan ? "restore" : "prepare",
    async checkStopSet() { effects.push("check-stop"); },
    allowTrialChild() {},
    createDriver: (run, cut, authorize) => ({ run, cut, sites: run.spec.machines, async check() {},
      cold: id => ports.cold({ ...site, machine: id }, pin(plan).ref.from), async transfer(_, __, a) { return a; },
      async read() { return Buffer.from("first"); }, async effect(target, verb, input, ordinal) {
        const mapped = trialOrdinal(verb as typeof verbs[number], ordinal ?? 0);
        await authorize({ parent: digest, step: "prepare", target, verb, inputsSha256: input.artifact.sha256, ordinal:mapped });
        effects.push(verb);
        return planRef;
      } }),
    async prepareRoot(parent, act) {
      const result = await act(parent);
      save({ plan: {machine:cohort[0]!,ref:result}, restored: [] });
    },
    async prepareLedger(d, io) {
      for (const verb of verbs) {
        if (verb === "db:sync") await io.delivery(d, cohort.map(id => pin(plan, id)));
        else if (verb === "db:streams") await d.effect(machine, "db:inventory", planRef, 1);
        else await d.effect(machine, verb, planRef, 0);
      }
      return planRef;
    },
    restorePorts: { async settle() { effects.push("settle"); }, async restore(id) { effects.push(`restore:${id}`); return pin(receipt, id); },
      async restart() { throw Error("unexpected launch"); }, async verify() { return pin(receipt); }, async normal() {} },
    async restoreTrial(d, a, _, p) {
      await p.settle(d);
      const restored = [];
      for (const id of cohort) restored.push(await p.restore(id));
      save({ plan: a && {machine:cohort[0]!,ref:a}, restored });
      return receiptRef;
    },
    async readReceipt() { return receiptRef; },
    async summary() { return "saved"; },
  };
  const open = () => trialHost("isolated", () => ports).operator(site, cut, inputs);
  return { open, site, ports, run, effects, save };
}

test("packed bindings refuse missing real ports", () => {
  const { site } = deployFakes();
  expect(() => trialBindings(site, cut, inputs)).toThrow("trial-bindings-unavailable");
  expect(() => trialHost("live").job(site, { ...cut, environment: "live" }, inputs)).toThrow("trial-bindings-unavailable");
});

test("crash between first plan and restore", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const prepare = f.ports.prepareRoot;
  f.ports.prepareRoot = async (...args) => { await prepare(...args); throw Error("interrupted"); };
  await expect(f.open().phases.before(f.run)).rejects.toThrow("interrupted");
  expect(f.effects).toEqual(effectsInOrder);
  expect(await f.open().phases.before(f.run)).toEqual(new Set());
  expect(await f.open().phases.before(f.run)).toEqual(new Set());
  expect(f.effects).toEqual([...effectsInOrder, "settle", ...cohort.map(id => `restore:${id}`)]);
  expect(await f.open().receipt(f.run)).toEqual(receiptRef);
});

test("a pending child holds by name if the journal recovery owner is bypassed", async ({ onTestFinished }) => {
  const f=fixture(onTestFinished);
  f.ports.trialBarrier=()=>"recover";
  let prepares=0;
  f.ports.prepareRoot=async ()=>{prepares++;};
  const bindings=f.open(), d=bindings.driver(f.run,cut);
  await expect(d.effect(machine,"db:inventory",planRef,0)).rejects.toThrow("trial-child-refused");
  await expect(bindings.phases.before(f.run)).rejects.toThrow("trial-child-recovery-unavailable");
  expect(prepares).toBe(0);expect(f.effects).toEqual([]);
});

test("unverified restoration is not a trial receipt", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.ports.restoreTrial = async () => receiptRef;
  await expect(f.open().phases.before(f.run)).rejects.toThrow("trial-restoration-unverified");
  await expect(f.open().receipt(f.run)).rejects.toThrow("trial-restoration-unverified");
});

test("operator and job accept only the same eight trial providers", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const host = trialHost("isolated", () => f.ports);
  for (const bind of [host.operator, host.job]) {
    expect(() => bind(f.site, { ...cut, mode: "apply" }, inputs)).toThrow("trial-only");
    expect(() => bind(f.site, { ...cut, environment: "live" }, inputs)).toThrow("trial-environment-mismatch");
    const { migration, driver, roots } = bind(f.site, cut, inputs);
    expect([...roots.keys()]).toEqual(["preflight", "stage", "pause", "stop"]);
    expect([...migration.providers.keys()]).toEqual(verbs);
    const d = driver(f.run, cut);
    await expect(migration.ready(d)).rejects.toThrow("trial-only");
    await expect(migration.convert(d, planRef)).rejects.toThrow("trial-only");
    await expect(d.effect(machine, "db:apply", planRef, 1)).rejects.toThrow("trial-child-refused");
  }
  f.ports.preparationProviders = () => new Map();
  expect(f.open).toThrow("trial-provider-set");
  expect(f.effects).toEqual([]);
});

test("only matching early phases release sites, and stop requires a fresh permit check", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  for (const step of ["preflight", "stage", "pause", "stop"] as const) {
    f.ports.trialBarrier = () => step;
    f.run.targets[0]!.next = step;
    expect(await f.open().phases.before(f.run)).toEqual(new Set([machine]));
  }
  expect(f.effects).toEqual(["check-stop"]);
  f.ports.checkStopSet = async () => { throw Error("busy"); };
  await expect(f.open().phases.before(f.run)).rejects.toThrow("busy");
  f.ports.trialBarrier = () => "hold";
  expect(await f.open().phases.before(f.run)).toEqual(new Set());
});

test("a missing, compatible or busy cold proof blocks every backup", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const cold = f.ports.cold;
  f.ports.cold = async () => { throw Error("no observation"); };
  await expect(f.open().phases.before(f.run)).rejects.toThrow("no observation");
  f.ports.cold = async (...args) => {
    const proof = await cold(...args);
    if (args[0].machine === cohort.at(-1)) proof.census.unknown = 1;
    return proof;
  };
  await expect(f.open().phases.before(f.run)).rejects.toThrow("migration-quiet-required");
  f.ports.cold = async (...args) => ({ ...await cold(...args), restarters: { strictness: "compatible", ok: true } });
  await expect(f.open().phases.before(f.run)).rejects.toThrow("migration-restarters-required");
  expect(f.effects).toEqual([]);
});

test("a configured core outside the approved cohort cannot start v14 sync", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.ports.syncPeers = async () => ({ approved: peers, configured: [...peers.slice(1), { ...peers[0]!, core: "changed" }] });
  await expect(f.open().phases.before(f.run)).rejects.toThrow("trial-sync-cohort");
  expect(f.effects).toEqual(["db:inventory", "db:settle", "db:backup-a"]);
});

test.each([[0,1],[1,0]])("a no-plan restore selects affected site %s, not busy site %s", async (affected,busy) => {
  const f=fixture(onTestFinished);
  Object.assign(f.run.spec,{version:3}); Object.assign(f.run,{children:[]});
  f.run.targets[affected]!.history=[{intent:{step:"pause"},result:{kind:"success"}} as never];
  f.run.targets[busy]!.history=[{intent:{step:"pause"},result:{kind:"hold",reason:"busy"}} as never];
  const rows=cohort.slice(0,2).map(machine=>({home:{machine}})) as never;
  const read=f.ports.read;
  f.ports.read=async run=>({...await read(run),rows});
  f.ports.trialBarrier=()=>"restore";
  let selected:{sites:readonly string[];rows:unknown}|undefined;
  f.ports.restoreTrial=async (d,_plan,roster)=>{selected={sites:d.sites,rows:roster};return receiptRef;};
  await f.open().phases.before(f.run);
  expect(selected).toEqual({sites:[cohort[affected]],rows:[{home:{machine:cohort[affected]}}]});
});

test("a restored abort cannot produce a receipt or start another plan", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.ports.trialBarrier = s => s.restored.length ? "restored" : "restore";
  const bindings = f.open();
  await bindings.phases.before(f.run);
  await expect(bindings.receipt(f.run)).rejects.toThrow("trial-restoration-unverified");
  await expect(bindings.migration.prepare(bindings.driver(f.run, cut))).rejects.toThrow("trial-prepare-refused");
  expect(f.effects).toEqual(["settle", ...cohort.map(id => `restore:${id}`)]);
});

test("a substituted persisted receipt cannot certify a restored run", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.ports.readReceipt = async () => pin(artifact("trial.json", "foreign")).ref;
  await expect(f.open().phases.before(f.run)).rejects.toThrow("trial-receipt-mismatch");
});

test("recheck the permit at intent even after the phase released this site", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.run.targets[0]!.next = "stop";
  f.ports.trialBarrier = () => "stop";
  const bindings = f.open();
  expect(await bindings.phases.before(f.run)).toEqual(new Set([machine]));
  f.ports.allowTrialStop = () => { throw Error("revoked"); };
  await expect(bindings.beforeStop(f.run, machine, runId)).rejects.toThrow("revoked");
  expect(f.effects).toEqual(["check-stop", "check-stop"]);
});

test("the verified journal cannot change mode or replace the original plan", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.save({ plan: { ...pin(plan), machine: cohort[1]! }, restored: [] });
  await expect(f.open().phases.before(f.run)).rejects.toThrow("trial-plan-unverified");
  const read = f.ports.read;
  f.ports.read = async run => {
    const snap = await read(run);
    Object.assign(snap.state, { cut: { ...cut, mode: "apply" } });
    return snap;
  };
  await expect(f.open().phases.before(f.run)).rejects.toThrow("trial-record-mismatch");
  expect(f.effects).toEqual([]);
});

test("a compatible record has no migration entry", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  Reflect.deleteProperty(f.run, "trial");
  await expect(f.open().phases.before(f.run)).rejects.toThrow("trial-record-mismatch");
  expect(f.effects).toEqual([]);
});

test("an incomplete backup index never reaches delivery", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.ports.prepareLedger = async (d, io) => { await io.delivery(d, [pin(plan)]); return planRef; };
  await expect(f.open().phases.before(f.run)).rejects.toThrow("trial-backup-set");
  expect(f.effects).toEqual([]);
});

test("trial providers pass samples unchanged to the journal allocator", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const create = f.ports.createDriver;
  const ordinals: number[] = [];
  f.ports.createDriver = (...args) => {
    const base = create(...args);
    return { ...base, async effect(...effect) { ordinals.push(effect[3] ?? 0); return base.effect(...effect); } };
  };
  await f.open().phases.before(f.run);
  expect(ordinals).toEqual([0, 0, 0, 0, 0, 1, 1, 0, 0, 0]);
});

test("the durable child policy can veto an otherwise allowed verb", async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.ports.allowTrialChild = (_, __, ___, child) => {
    if (child.verb === "db:sync") throw Error("wrong parent");
  };
  await expect(f.open().phases.before(f.run)).rejects.toThrow("wrong parent");
  expect(f.effects).toEqual(["db:inventory", "db:settle", "db:backup-a"]);
});
