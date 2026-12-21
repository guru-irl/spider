import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { createHash, randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fsPromises from "node:fs/promises";
import nodeFs, { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { settledRestore } from "./restore-test-support";
import type { Cut, DbVerb, Migration, MigrationJournal, MigrationPin, MigrationProgress } from "../deploy-driver";
import type { ChildVerb } from "../fleet-migration";
import { drive, type DriverPorts, type SitePipeline } from "../deploy-driver";
import { actionId, encodeRequest, artifactPath, canonicalJson, deployPhases, encodeReceipt, parseReceipt, type JobState, type Request, type WireReceipt, type Phase } from "../deploy-wire";
import { openRun, workerPins, presenceBuild, type FleetEvent, type FleetRun, type FleetSpec, type Home, type TargetState } from "../fleet-record";
import { privateBytes } from "../fleet-observe";
import { writePrivateJson } from "@spider/herdr/sessions/registry";
import { pinExpected } from "../fleet-evidence";
import { advance, pinnedRequest } from "../fleet-step";
import type { LocalJobs } from "../deploy-action";
import { retireStep } from "../deploy-retirement";

vi.mock("@spider/herdr/sessions/id-lock", async importOriginal => ({
  ...await importOriginal<typeof import("@spider/herdr/sessions/id-lock")>(),
  localBootId: async () => "boot-1",
}));
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const d = sha("release"), ok = { ok: true } as const;
function put(file: string, bytes: Buffer) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
}
// Ordering cases keep every file and rename. Recovery cases retain flushes.
function skipFixtureFlushes(root: string) {
  const under = (file: unknown) => typeof file === "string" && file.startsWith(root + "/");
  const fds = new Set<number>();
  const { openSync, closeSync, fsyncSync } = nodeFs, { open } = fsPromises;
  const acquire = vi.spyOn(nodeFs, "openSync").mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (under(file)) fds.add(fd);
    return fd;
  });
  const release = vi.spyOn(nodeFs, "closeSync").mockImplementation(fd => {
    fds.delete(fd);
    closeSync(fd);
  });
  const flush = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => { if (!fds.has(fd)) fsyncSync(fd); });
  const asyncOpen = vi.spyOn(fsPromises, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (under(file)) handle.sync = async () => { };
    return handle;
  });
  syncBuiltinESMExports();
  onTestFinished(() => {
    asyncOpen.mockRestore();
    flush.mockRestore();
    release.mockRestore();
    acquire.mockRestore();
    syncBuiltinESMExports();
  });
}
async function fleet(count = 1, durable = false) {
  const fake = deployFakes(), root = mkdtempSync(join(realpathSync(tmpdir()), "drive-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (!durable) skipFixtureFlushes(root);
  const id = randomUUID(), machines: FleetSpec["machines"] = Array.from({ length: count }, () => randomUUID()), hub = machines[0];
  const homes: Home[] = [hub, ...machines].map((machine, i) => ({ machine, sessionId: piSessionId(), epoch: 1, role: i ? "ordinary" : "controller", build: "old", owner: { pid: i + 1, birth: "old" } }));
  const spec: FleetSpec = {
    version: 2, run: id, hub, archiveSha256: d, ...workerPins(id, Object.fromEntries(machines.map(m => [m, d]))), rosterSha256: d, drainBudgetMs: 120000,
    readyAt: Date.now() - 700000, releaseSha256: d, schema: 1, runtime: "node", build: fixtureBuild, machines, homes, scopeSha256: d, authoritySha256: d, settings: Object.fromEntries(machines.map(m => [m, d]))
  };
  const directory = join(root, id);
  mkdirSync(directory, { mode: 0o700 });
  const initial = await openRun(directory, spec), census = structuredClone(homes);
  const effects: Request[] = [], receipts = new Map<string, WireReceipt>(), bytes = new Map<string, Buffer>();
  const interrupted = new Set<string>(), lost = new Set<string>();
  const faults = { crash: false, fail: "", step: "install" as Phase, pending: "", dropEach: false };
  const sites = new Map<string, SitePipeline>();
  for (const machine of machines) {
    const local = machine === hub;
    const site = { ...fake.site, root, runDir: root, role: local ? "hub" as const : "box" as const, machine };
    const jobs: LocalJobs = {
      async startJob(_, q) {
        const key = q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-", "")}`;
        if (q.role === "act") {
          const unit = `${q.step}:${q.session ?? ""}`;
          if (faults.dropEach && !lost.has(unit)) {
            lost.add(unit);
            return { state: "absent" };
          }
          effects.push(q);
          await fake.provider.act(site, q);
          for (const h of census.filter(h => h.machine === machine)) {
            if (q.step === "stop") h.owner = null;
            if (q.step === "restart" && q.session === h.sessionId) {
              h.build = presenceBuild(fixtureBuild);
              h.owner = { pid: homes.find(x => x.sessionId === h.sessionId)!.owner!.pid, birth: "new" };
            }
          }
        }
        const rows = census.filter(h => h.machine === machine);
        const facts = {
          run: id, step: q.step, revision: q.revision, settingsSha256: d, rosterSha256: d, compatible: true, archiveSha256: d, workerSha256: d,
          generation: 2, jobs: [], homes: rows, quiet: true, restored: true, selectionSha256: d, releaseSha256: d, filesSha256: d, pointerSha256: d, shimSha256: d, launchSha256: d,
          native: { ok: true, launchSha256: d }, health: { doctor: "ok", status: "ok", sync: "ok" }
        };
        const claim = Buffer.from(canonicalJson({ ...facts, specSha256: q.specSha256 }) + "\n");
        const data = q.role === "act" ? claim : Buffer.from(canonicalJson({ request: q, boot: fake.clock.boot, facts: { ...facts, censusAgeMs: 0 } }));
        const name = q.role === "act" ? "claim.json" : "observation.json";
        const extraNames = q.step === "adoption" ? ["adoption-census.json"] : q.role !== "act" ? [] :
          q.step === "stage" ? ["prior-tree.json"] : q.step === "install" ? ["publication.json", "replacement.json", "replacements.json"] :
          q.step === "restart" && q.session !== undefined ? ["launch-0.json", "terminals.json"] : [];
        const files = [[name, data] as const, ...extraNames.map(extra => [extra, Buffer.from(extra)] as const)];
        for (const [file, contents] of files) {
          if (local) put(artifactPath(site, id, q.action, key, file), contents);
          bytes.set(q.action + key + file, contents);
        }
        const fail = machine === faults.fail && q.step === faults.step;
        const receipt = parseReceipt(encodeReceipt({
          version: 1, run: id, machine, action: q.action, role: q.role, nonce: q.nonce, boot: fake.clock.boot,
          workerSha256: d, ...(fail ? { outcome: "failed" as const } : { outcome: "success" as const, effectSha256: sha(claim) }), artifacts: files.map(([name, value]) => ({ name, bytes: value.length, sha256: sha(value) }))
        }));
        receipts.set(q.action + key, receipt);
        return { state: "unknown", reason: "pending" };
      }, async readReceipt(_, q, key): Promise<JobState> {
        if (machine === faults.pending && q.step === "install") return { state: "in-flight", started: { pid: 1, birth: "wait" } };
        const receipt = receipts.get(q.action + key);
        return receipt ? { state: "receipt", receipt } : { state: "absent" };
      },
    };
    sites.set(machine, {
      ctx: {
        site, local: local ? jobs : null, verify: async () => ok, stage: {
          archiveSha256: d, workerSha256: d, node: { path: "/node", sha256: d },
          manifest: { artifact: { name: "tree.json", sha256: d, bytes: 1 }, from: spec.bootstrap[machine] }
        }
      },
      route: local ? null : { ...fake.route, ...jobs, async transfer(_, __, action, slot, artifact, file) { put(file, bytes.get(action + slot + artifact.name)!); } },
      async inputsSha256() { return null; }, async upload(run, q) { pinExpected(run.directory, q, { generation: 2, jobs: [], selectionSha256: d, filesSha256: d, shimSha256: d, launchSha256: d, pointerSha256: d }); },
      async capture(_, q, event) {
        if (faults.crash && event.kind === "success" && !interrupted.has(q.action)) {
          interrupted.add(q.action);
          throw Error("interrupted");
        }
      },
    });
  }
  const providers = new Map(deployPhases.map(step => [step, fake.provider]));
  const ports: DriverPorts = {
    providers, sites, report: async () => { }, checkIn: async () => "pending",
    async preconditions(_, at) {
      return {
        reservation: ok, authority: ok, compatibility: ok, census: { homes: structuredClone(census) },
        sites: new Map(machines.map(m => [m, { at, inhibition: ok, routerHandoff: ok, reloadDrain: ok }]))
      };
    }
  };
  return { ports, providers, initial, faults, effects, machines, homes, census, run: () => drive(directory, ports) };
}
// Reopen an actual v2 checkpoint at each barrier instead of replaying all earlier
// uploads, jobs and observations in every ordering case. openRun validates every row.
async function checkpoint(f: Awaited<ReturnType<typeof fleet>>, step: Phase | "hub", second = false) {
  const { initial, machines, census } = f, [hub, failed, slow] = machines;
  const file = join(initial.directory, "fleet.json");
  type Clock = { at: number; mono: number; up: number; boot: string };
  const saved = JSON.parse(privateBytes(file, 1048576).toString()) as { start: Clock; journal: (Clock & { event: FleetEvent; nonce?: string })[]; revision: number };
  const prior = step === "hub" ? [...deployPhases] : deployPhases.slice(0, deployPhases.indexOf(step));
  if (second) prior.splice(deployPhases.indexOf("restart"), 0, "restart", "adoption");
  for (const [ordinal, phase] of prior.entries()) {
    for (const target of machines) {
      if (machines.length > 1 && target === hub && ordinal >= deployPhases.indexOf("pause")) continue;
      if (target === failed && ordinal > deployPhases.indexOf("install")) continue;
      if (target === slow && ordinal >= deployPhases.indexOf("install") && step !== "hub") continue;
      const rows = census.filter(h => h.machine === target).reverse();
      const home = rows[ordinal > deployPhases.indexOf("adoption") && rows.length > 1 ? 1 : 0];
      const action = actionId(initial.spec.run, target, phase, initial.specSha256, ordinal);
      const effect = { target, action, step: phase, ...(phase === "restart" || phase === "adoption" ? { session: home.sessionId } : {}) };
      saved.journal.push({ ...saved.start, nonce: randomUUID(), event: { ...effect, kind: "intent" } });
      const failedInstall = phase === "install" && target === failed;
      saved.journal.push({ ...saved.start, event: failedInstall ? { ...effect, kind: "failed", reason: "explicit-failure" } : { ...effect, kind: "success", digest: d } });
      if (phase === "stop") for (const row of census) if (row.machine === target) row.owner = null;
      if (phase === "restart") {
        home.owner = { pid: f.homes.find(h => h.sessionId === home.sessionId)!.owner!.pid, birth: "new" };
        home.build = presenceBuild(fixtureBuild);
      }
    }
  }
  saved.revision = saved.journal.length;
  await writePrivateJson(file, saved);
  const reopened = await openRun(initial.directory);
  expect(reopened.revision).toBe(saved.revision);
  return reopened;
}

// Bound each crash case to one real effect, including both saved sessions.
const itinerary: Phase[] = [...deployPhases.slice(0, -1), "restart", "adoption", "finish"];
const ranges: { first: Phase; next: TargetState["next"]; second: boolean }[] = itinerary.map((first, i) => ({ first, next: itinerary[i + 1] ?? "done", second: i > deployPhases.indexOf("adoption") }));
async function interval(first: Phase, next: TargetState["next"], second = false) {
  const f = await fleet(1, true);
  const start = await checkpoint(f, first, second);
  f.ports.phases = { async before(run) { return new Set(run.next.includes(next) ? [] : f.machines); } };
  return { ...f, start };
}
test.each(ranges)("fresh owner after $first to $next (second: $second)", async ({ first, next, second }) => {
  const f = await interval(first, next, second);
  f.faults.crash = true;
  await expect(f.run()).rejects.toThrow("interrupted");
  f.faults.crash = false;
  const done = await f.run();
  expect(done.next).toEqual([next]);
  expect(await f.run()).toEqual(done);
  expect(f.effects.map(q => q.step)).toEqual([first]);
  if (first === "adoption" || first === "restart") expect(f.effects[0].session).toBe(f.homes[second ? 0 : 1].sessionId);
  if (next === "done") {
    expect(done.outcome).toBe("completed");
    expect(done.targets[0].history.filter(e => e.intent.step === "adoption").map(e => e.intent.session)).toEqual(f.homes.map(h => h.sessionId).reverse());
  }
});

async function atPhase(step: Phase | "hub", pair: number) {
  const f = await fleet(8), [hub, failed, slow, ...healthy] = f.machines;
  await checkpoint(f, step);
  f.faults.fail = failed;
  f.faults.pending = slow;
  const selected = f.machines.slice(pair * 2, pair * 2 + 2);
  f.ports.phases = {
    async before(run) {
      return new Set(run.targets.filter(t => selected.includes(t.target) && (step === "hub" ? t.target === hub && t.next === "pause" :
        t.next === step || deployPhases.indexOf(step) > deployPhases.indexOf("install") && t.target === slow && t.next === "install")).map(t => t.target));
    }
  };
  return { ...f, hub, failed, slow, healthy, selected };
}

// Exercise every target against the full eight-site record, two grants per case.
const slices = deployPhases.flatMap(step => [0, 1, 2, 3].map(pair => ({ step, pair })));
test.each([...slices, { step: "hub" as const, pair: 0 }])("eight sites at $step: eligible pair $pair", async ({ step, pair }) => {
  const f = await atPhase(step, pair), result = await f.run();
  if (step === "hub") {
    expect(f.effects.map(q => [q.target, q.step])).toEqual([[f.hub, "pause"]]);
    expect(result.targets[1].next).toBe("hold");
    return;
  }
  const beforePause = step === "preflight" || step === "stage", switched = deployPhases.indexOf(step) >= deployPhases.indexOf("install");
  const expected = beforePause ? f.machines : switched && step !== "install" ? f.healthy : f.machines.slice(1);
  expect(f.effects.filter(q => q.step === step).map(q => q.target).sort()).toEqual(expected.filter(m => f.selected.includes(m)).sort());
  if (switched) {
    expect(result.targets[0].next).toBe("pause");
    expect(result.targets[1].next).toBe(pair === 0 || step !== "install" ? "hold" : "install");
    expect(result.targets[2].next).toBe(pair === 1 ? "observe" : "install");
    expect(f.effects.filter(q => q.target === f.slow).map(q => q.step)).toEqual(pair === 1 ? ["install"] : []);
  }
  for (const site of result.targets.filter(t => f.selected.includes(t.target) && f.healthy.includes(t.target))) {
    expect(site.history.at(-1)?.result).toMatchObject({ kind: "success", step });
    if (step === "finish") expect(site.next).toBe("done");
  }
});
test("no provider, no intent", async () => {
  const f = await fleet();
  f.providers.delete("finish");
  await expect(f.run()).rejects.toThrow();
  expect(await openRun(f.initial.directory)).toEqual(f.initial);
});
test.each(ranges)("retire interrupted instructions and lost grants from $first to $next (second: $second)", async ({ first, next, second }) => {
  const f = await interval(first, next, second);
  const pending = await advance(f.start, undefined, { preconditions: f.ports.preconditions });
  f.faults.dropEach = true;
  const result = await f.run();
  expect(result.next).toEqual([next]);
  const history = result.targets[0].history.slice(f.start.targets[0].history.length);
  expect(history.slice(0, 3).map(e => e.result?.kind)).toEqual(["unpublished", "unpublished", "success"]);
  expect(f.effects[0].action).not.toBe(pending.targets[0].history.at(-1)?.intent.action);
  expect(history.filter(e => e.result?.kind === "unpublished")).toHaveLength(2);
  expect(f.effects.map(q => q.step)).toEqual([first]);
});

test("a second driver cannot retire the grant while its owner uploads", async () => {
  const f = await fleet();
  let attempted = false, refused = false;
  const site = f.ports.sites.get(f.machines[0])!, upload = site.upload;
  site.upload = async (run, q) => {
    if (!attempted) {
      attempted = true;
      await expect(f.run()).rejects.toMatchObject({ code: "lock-occupied" });
      expect(await openRun(run.directory)).toEqual(run);
      refused = true;
    }
    await upload(run, q);
  };
  f.faults.fail = f.machines[0];
  f.faults.step = "stage";
  expect((await f.run()).outcome).toBe("blocked");
  expect(refused).toBe(true);
  expect(f.effects.map(q => q.step)).toEqual(["preflight", "stage"]);
});
test("a changed proof during upload leaves the site running", async () => {
  const f = await fleet(), site = f.ports.sites.get(f.machines[0])!, upload = site.upload;
  await checkpoint(f, "pause");
  let stale = false;
  const observe = f.ports.preconditions;
  f.ports.preconditions = async (r, at) => {
    const result = await observe(r, at);
    if (stale) result.authority = { ok: false, reason: "not-authorized" };
    return result;
  };
  site.upload = async (r, q) => {
    await upload(r, q);
    if (q.step === "pause") stale = true;
  };
  const result = await f.run();
  expect(f.effects).toEqual([]);
  expect(result.targets[0].history.at(-1)?.result?.kind).toBe("unpublished");
});
test("a verified busy cancellation does not stop an owner or repeat an abort", async () => {
  const f = await fleet();
  await checkpoint(f, "pause");
  f.faults.fail = f.machines[0];
  f.faults.step = "pause";
  const site = f.ports.sites.get(f.machines[0])!;
  site.cancelled = async () => true;
  f.ports.restoreBeforePublication = async (run, entry) => (await settledRestore(run,entry,[])).event;
  const done = await f.run();
  expect(done.outcome).toBe("cancelled");
  expect(await f.run()).toEqual(done);
  expect(f.effects.some(q => q.step === "stop" || q.step === "install" || q.step === "restart")).toBe(false);
});
test("a failed last adoption keeps the hub fenced", async () => {
  const f = await interval("adoption", "done", true);
  const site = f.ports.sites.get(f.machines[0])!, upload = site.upload;
  site.upload = async (r, q) => {
    if (q.session === f.homes[0].sessionId) {
      f.faults.fail = q.target;
      f.faults.step = "adoption";
    }
    await upload(r, q);
  };
  const result = await f.run();
  expect(result.outcome).toBe("blocked");
  expect(f.effects.at(-1)).toMatchObject({ step: "adoption", session: f.homes[0].sessionId });
  expect(await f.run()).toEqual(result);
});

test("a broken site plan does not grant its act or starve a ready sibling", async () => {
  const f = await fleet(3), [hub, bad, good] = f.machines;
  f.ports.sites.get(bad)!.inputsSha256 = async () => { throw Error("missing proof"); };
  const result = await f.run();
  expect(f.effects.map(q => q.target).sort()).toEqual([hub, good].sort());
  expect(result.targets[1].history).toHaveLength(0);
});

test("a durable extra phase can stop at the stage barrier without authorizing a pause", async () => {
  const f = await fleet();
  f.ports.phases = { async before(run) { return new Set(run.next.includes("pause") ? [] : run.spec.machines); } };
  const result = await f.run();
  expect(result.next).toEqual(["pause"]);
  expect(await f.run()).toEqual(result);
  expect(f.effects.map(q => q.step)).toEqual(["preflight", "stage"]);
});
test("permanent uncertainty holds without replay, even when resumed twice", async () => {
  const f = await fleet(2), box = f.machines[1];
  await checkpoint(f, "stage");
  const site = f.ports.sites.get(box)!;
  const read = site.route!.readReceipt;
  site.route!.readReceipt = async (s, q, k) => q.step === "stage" ? { state: "unknown", reason: "unavailable" } : read(s, q, k);
  f.ports.checkIn = async () => "unprovable";
  const result = await f.run();
  expect(result.targets[1].history.at(-1)?.result).toMatchObject({ kind: "hold", reason: "unknown-effect" });
  expect(await f.run()).toEqual(result);
  expect(await f.run()).toEqual(result);
  expect(f.effects.filter(q => q.target === box && q.step === "stage")).toHaveLength(1);
  expect(f.effects.some(q => q.step === "pause")).toBe(false);
});

// The joined record supplies the v3 itinerary. Use real outbox, jobs and
// settlement for the ordinary steps, and an in-memory journal for new rows.
async function migrationFleet(mode: Cut["mode"] = "trial", stopped = 8) {
  const f = await fleet(8, true), [hub, peer] = f.machines;
  const cut: Cut = {
    id: "ledger-v15", mode, attempt: randomUUID(), approval: d, scope: d, release: d, old: f.initial.spec.settings,
    helperManifestSha256:'a'.repeat(64),helper:helperPins(f.machines,d), policy: d, window: { start: 1, end: 2 }, environment: "isolated"
  };
  const trace: string[] = [], fault = { after: "", corrupt: false, latch: false };
  const hit = (step: string) => {
    trace.push(step);
    if (fault.after === step) { fault.after = ""; throw Error("interrupted"); }
  };
  const artifact = { name: "plan.json", sha256: sha("plan"), bytes: 4 };
  const pin = (machine: string, action: string, slot = "act"): MigrationPin => ({
    machine, ref: { artifact, from: { run: f.initial.spec.run, action, slot } }
  });
  const pins = [pin(hub, sha("source"))], children = new Map<string, MigrationPin>();
  const ordinals = new Map<string, number>(), nextOrdinal = new Map<string, number>();
  const progress: MigrationProgress = { cut: structuredClone(cut), plan: null, converted: false, ready: false, restored: false, complete: false };
  const run: FleetRun = structuredClone(f.initial);
  const save = () => { run.revision++; run.next = run.targets.map(t => t.next); return structuredClone(run); };
  for (const t of run.targets) {
    const done = f.machines.indexOf(t.target) < stopped;
    for (const step of deployPhases.slice(0, done ? 4 : 3)) {
      const ordinal = t.history.length;
      const intent = { step, target: t.target, action: actionId(run.spec.run, t.target, step, run.specSha256, ordinal) };
      t.history = [...t.history, { intent, intentAt: run.lastAt, ordinal, revision: ++run.revision, nonce: randomUUID(), result: { ...intent, kind: "success", digest: d } }];
    }
    t.next = done ? "install" : "stop";
    if (done) for (const row of f.census) if (row.machine === t.target) row.owner = null;
  }
  save();
  const pending = new Map<string, { verb: ChildVerb; pin: MigrationPin }>();
  const journal: MigrationJournal = {
    fleet: {
      async openRun() { return structuredClone(run); },
      nextActions(state) {
        return state.targets.flatMap(({ target, next, history }) => {
          if (next === "done" || next === "hold" || next === "observe" || next === "cancelled" || next === "restored") return [];
          const session = state.spec.homes.find(h => h.machine === target)?.sessionId;
          return [{ target, step: next, operationId: actionId(state.spec.run, target, next, state.specSha256, history.length),
            ...(next === "restart" || next === "adoption" ? { session } : {}) }];
        });
      },
      async transition(_, revision, event) {
        if (revision !== run.revision || event.kind === "abort" || event.kind === "restore-intent") throw Error("invalid transition");
        const t = run.targets.find(t => t.target === event.target)!;
        if (event.kind === "intent") {
          const { kind: _, ...intent } = event;
          t.history = [...t.history, { intent, ordinal: t.history.length, nonce: randomUUID(), revision: revision + 1, intentAt: Date.now(), result: null }];
          t.next = "observe";
        } else {
          t.history.at(-1)!.result = event;
          t.next = event.kind === "success" ? deployPhases[deployPhases.indexOf(event.step) + 1] ?? "done" : "hold";
          if (t.next === "hold") run.outcome = "blocked";
        }
        const result = save();
        if (event.kind === "success") hit(event.step);
        return result;
      },
    },
    progress: () => structuredClone(progress),
    trial() { throw Error('unused trial projection'); },
    stopped: state => state.targets.every(t => t.history.some(e => e.intent.step === "stop" && e.result?.kind === "success")),
    async begin(_, phase) { return sha(phase); },
    async finish(_, phase, plan) {
      if (phase === "prepare") progress.plan = plan!;
      if (phase === "convert") progress.converted = true;
      if (phase === "ready") progress.ready = true;
      if (phase === "restore") progress.restored = true;
      save(); hit(phase + "-saved");
    },
    async close(_, outcome) {
      progress.complete = true;
      if (outcome === "completed") run.outcome = outcome;
      save(); hit(outcome);
    },
    async restore(_, plan) {
      expect(plan).toEqual(pins[0]);
      const results = pins.filter(p => p.ref.artifact.name === "restored.json");
      if (results.length) return results;
      for (const machine of f.machines) {
        const result = pin(machine, sha(machine));
        result.ref.artifact = { ...artifact, name: "restored.json" };
        pins.push(result); results.push(result);
      }
      hit("v14");
      return results;
    },
    async firstApply() { return fault.latch ? pins[0] : null; },
    async check() {},
    producers: () => pins,
    async read(source) { expect(source).toEqual(pins[0]); return Buffer.from(fault.corrupt ? "swap" : "plan"); },
    async copy(source, to) {
      expect(source).toEqual(pins[0]);
      const dest = pin(to, sha("copy"), "in");
      if (!pins.some(p => p.machine === to)) { pins.push(dest); hit("copy"); }
      return dest;
    },
    async inputs(_, target, verb, bytes) {
      const bound = pin(target, sha(bytes), "inputs");
      bound.ref.artifact = { name: "inputs.json", sha256: sha(bytes), bytes: bytes.length };
      if (!pins.some(p => p.ref.from.action === bound.ref.from.action && p.machine === target)) pins.push(bound);
      pending.set(target, { verb, pin: bound });
      return bound;
    },
    pending: (_, target) => pending.get(target) ?? null,
    async cold(_, site, nonce) {
      const census = pin(site.ctx.site.machine, sha("cold"), `observe-${nonce.replaceAll("-", "")}`);
      census.ref.artifact = { name: "census.json", sha256: sha(nonce), bytes: 4 };
      pins.push(census); hit("cold");
      return { census: { homes: f.census.filter(h => h.machine === site.ctx.site.machine), unknown: 0, valid: true,
        turns: [], busy: [], writers: census.ref.artifact, strictness: "migration" }, restarters: { ok: true, strictness: "migration" }, writers: census.ref };
    },
    async observe(_, source, nonce) {
      const proof = pin(source.machine, source.ref.from.action, `observe-${nonce.replaceAll("-", "")}`);
      proof.ref.artifact = { ...artifact, name: "proof.json", sha256: sha(nonce) };
      pins.push(proof); hit("observe"); return proof;
    },
    async intent(intent) {
      pending.delete(intent.target);
      const key = canonicalJson(intent), scope = `${intent.parent}:${intent.target}`;
      let ordinal = ordinals.get(key);
      if (ordinal === undefined) {
        ordinal = nextOrdinal.get(scope) ?? 0;
        nextOrdinal.set(scope, ordinal + 1);
        ordinals.set(key, ordinal);
      }
      const child = { ...intent, ordinal }, action = sha(canonicalJson(child));
      if (child.verb === "db:apply") fault.latch = true;
      return { action, ordinal, fresh: !children.has(action) };
    },
    async dispatch(child, action) {
      const result = pin(child.target, action);
      result.ref.artifact = { ...artifact, name: "result.json", sha256: sha(child.verb) };
      children.set(action, result); pins.push(result); hit(child.verb);
    },
    async settle(_, action) {
      if (fault.after === "settle") hit("settle");
      return children.get(action)!;
    }
  };
  const fake = deployFakes();
  const migration: Migration = {
    id: cut.id, providers: new Map<DbVerb, typeof fake.provider>([["db:apply", fake.provider], ["db:inventory", fake.provider], ["db:sync", fake.provider]]),
    async preflight() { throw Error(); }, fence: fake.provider.act, restoreShim: fake.provider.act,
    async prepare(driver) {
      hit("prepare");
      expect(driver.sites).toEqual(f.machines);
      expect(await driver.read(hub, pins[0].ref)).toEqual(Buffer.from("plan"));
      return pins[0].ref;
    },
    async convert(driver, plan) {
      hit("convert");
      const copy = await driver.transfer(hub, peer, plan);
      await driver.effect(peer, "db:apply", copy);
    },
    async ready() { hit("ready"); }
  };
  for (const site of f.ports.sites.values()) site.cut = structuredClone(cut);
  const ports: DriverPorts = { ...f.ports, cut, migration, journal };
  function publishedThrough(step: "install" | "verify" | "health", count = 8, start = 0) {
    fault.latch = true;
    progress.plan = pins[0];
    progress.converted = true;
    progress.ready = step === "health";
    for (const t of run.targets.slice(start, start+count)) {
      for (const phase of deployPhases.slice(t.history.length, deployPhases.indexOf(step) + 1)) {
        const ordinal = t.history.length;
        const intent = { step: phase, target: t.target, action: actionId(run.spec.run, t.target, phase, run.specSha256, ordinal) };
        t.history = [...t.history, { intent, intentAt: run.lastAt, ordinal, revision: ++run.revision, nonce: randomUUID(), result: { ...intent, kind: "success", digest: d } }];
      }
      t.next = deployPhases[t.history.length];
    }
    save();
  }
  function interruptPause(machine:string){
    const t=run.targets.find(row=>row.target===machine)!,entry=t.history.at(-1)!;
    expect(entry.intent.step).toBe('pause');
    entry.result=null;t.next='observe';save();
    const q=pinnedRequest(run,{target:machine,step:'pause',operationId:entry.intent.action});
    put(join(run.directory,'outbox',`${q.action}.json`),encodeRequest(q));
    return q;
  }
  return { ...f, interruptPause, pins, progress, journal, migration, ports, fault, trace, artifact, publishedThrough, run: () => drive(run.directory, ports) };
}

test('pending trial children are queried through journal recovery before preparation',async()=>{
  const f=await migrationFleet(),calls:string[]=[];
  f.ports.cut!.window.end=Date.now()+120000;
  f.progress.cut=structuredClone(f.ports.cut!);
  for(const site of f.ports.sites.values()) site.cut=structuredClone(f.ports.cut!);
  f.journal.trial=()=>({children:[{result:null}],trial:{events:[]}} as unknown as ReturnType<typeof f.journal.trial>);
  f.journal.recoverTrial=async ()=>{calls.push('recover');return 'trial-restored';};
  f.migration.prepare=async ()=>{calls.push('prepare');throw Error('must-not-prepare');};
  f.journal.dispatch=async ()=>{calls.push('dispatch');throw Error('must-not-dispatch');};
  expect((await f.run()).outcome).toBe('trial-restored');
  expect(calls).toEqual(['recover']);
});

test.each([0,1])('settles a missing pause receipt on site %i without replaying the actor',async index=>{
  const f=await migrationFleet('trial',0),target=f.machines[index],q=f.interruptPause(target);
  const member=f.ports.sites.get(target)!;
  (member.route??member.ctx.local!).readReceipt=async()=>({state:'unknown',reason:'unavailable'});
  f.ports.checkIn=async()=> 'unprovable';
  const calls:Request[]=[];
  f.ports.settlePause=async(_,request)=>{calls.push(request);};
  f.journal.recoverTrial=async()=> 'trial-restored';
  const result=await f.run();
  expect(calls).toEqual([q]);
  expect(result.targets[index].history.at(-1)?.result).toMatchObject({kind:'failed',reason:'explicit-failure'});
  expect(f.effects).toEqual([]);
});

test("a v3 migration cannot prepare without the retirement protocol and authority",async()=>{
  const f=await migrationFleet(),open=f.journal.fleet.openRun;
  f.journal.fleet.openRun=async (...args)=>{
    const state=await open(...args);
    state.spec={...state.spec,version:3,cut:f.ports.cut!,cutPin:{attempt:f.ports.cut!.attempt,sha256:d,bytes:1},
      generations:Object.fromEntries(f.machines.map(id=>[id,1]))};
    return state;
  };
  await expect(f.run()).rejects.toThrow("not-authorized");
  expect(f.trace).toEqual([]);
});

test("a trial dispatches its first grant before requesting another stop",async()=>{
  const f=await migrationFleet("trial",6),transition=f.journal.fleet.transition;
  f.journal.fleet.transition=async(dir,revision,event)=>{
    if(event.kind==="intent" && (await f.journal.fleet.openRun(dir)).next.includes("observe")) throw Error("trial-held");
    return transition(dir,revision,event);
  };
  expect((await f.run()).outcome).toBe("trial-complete");
});

test("migration waits for the eighth verified stop and restores v14 without publication", async () => {
  const f = await migrationFleet("trial", 7);
  f.providers.delete("install");
  f.providers.delete("restart");
  const allowed = new Set(f.machines.slice(0, 7));
  f.ports.phases = { async before() { return allowed; } };
  await f.run();
  expect(f.trace).toEqual([]);
  allowed.add(f.machines[7]);
  const done = await f.run();
  expect(done.outcome).toBe("trial-complete");
  expect(done.next).toEqual(Array(8).fill("restored"));
  expect(await f.run()).toEqual(done);
  expect(f.trace).toEqual(["stop", "prepare", "prepare-saved", "v14", "restore-saved", "trial-complete"]);
  expect(f.effects.map(q => q.step)).toEqual(["stop"]);
});

test("migration refuses every trial write and post-plan verb before an intent", async () => {
  const f = await migrationFleet();
  const intent = vi.spyOn(f.journal, "intent");
  f.migration.prepare = async driver => {
    for (const verb of ["db:apply", "db:export", "db:proof", "db:committed", "db:distribute", "db:repeat", "db:preflight"] as const) {
      await expect(driver.effect(f.machines[0], verb, f.pins[0].ref)).rejects.toThrow("not-authorized");
    }
    return f.pins[0].ref;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(intent).not.toHaveBeenCalled();
});

test.each(["prepare-saved", "v14", "restore-saved", "trial-complete"])("migration trial resumes after %s", async after => {
  const f = await migrationFleet();
  f.fault.after = after;
  await expect(f.run()).rejects.toThrow("interrupted");
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(f.trace.filter(s => ["prepare", "v14", "trial-complete"].includes(s))).toEqual(["prepare", "v14", "trial-complete"]);
});

test("migration apply settles a lost reply, resumes conversion and publishes once", async () => {
  const f = await migrationFleet("apply"), peer = f.machines[1];
  f.ports.phases = { async before(state) { return new Set(state.next.includes("verify") ? [] : [peer]); } };
  f.ports.restoreBeforePublication = async () => { throw Error("rollback"); };
  for (const after of ["prepare-saved", "copy", "settle", "convert-saved", "install"]) {
    f.fault.after = after;
    await expect(f.run()).rejects.toThrow("interrupted");
  }
  await f.run();
  expect(f.trace.filter(s => s !== "convert")).toEqual([
    "prepare", "prepare-saved", "copy", "db:apply", "settle", "convert-saved", "install"
  ]);
  expect(f.effects.map(q => q.step)).toEqual(["install"]);
});

test("migration apply waits for the final publication readback before ready and service resume", async () => {
  const f = await migrationFleet("apply"), last = f.machines[7];
  f.publishedThrough("install");
  f.publishedThrough("verify", 7);
  f.ports.phases = { async before(state) { return new Set(state.next.includes("health") ? [] : [last]); } };
  for (const after of ["verify", "ready-saved"]) {
    f.fault.after = after;
    await expect(f.run()).rejects.toThrow("interrupted");
  }
  await f.run();
  expect(f.trace).toEqual(["verify", "ready", "ready-saved", "resume"]);
});

test("migration resumes a successor only after ready", async () => {
  const f = await migrationFleet("apply");
  f.publishedThrough("health");
  f.ports.phases = { async before(state) { return new Set(state.next.includes("adoption") ? [] : [f.machines[1]]); } };
  await f.run();
  expect(f.trace).toEqual(["restart"]);
});

test.each([0,1])("migration holds without restarting when publication fails after the latch on site %i", async index => {
  const f = await migrationFleet("apply");
  if(index===0)f.publishedThrough("verify",7,1);
  f.ports.phases = { async before() { return new Set([f.machines[index]]); } };
  f.ports.restoreBeforePublication = async () => { throw Error("rollback"); };
  f.faults.fail = f.machines[index];
  f.fault.after = "db:apply";
  expect((await f.run()).outcome).toBe("blocked");
  expect((await f.run()).outcome).toBe("blocked");
  expect(f.trace).toEqual(index===0?[]:["prepare", "prepare-saved", "convert", "copy", "db:apply", "convert-saved"]);
  expect(f.effects.map(q => q.step)).toEqual(["install"]);
});

test.each(["machine", "slot", "ambiguity", "bytes", "cut", "latch"])("migration holds on conflicting %s", async conflict => {
  const f = await migrationFleet();
  if (conflict === "machine") f.pins[0].machine = f.machines[1];
  if (conflict === "slot") f.pins[0].ref.from.slot = "observe-invalid";
  if (conflict === "ambiguity") f.pins.push(structuredClone(f.pins[0]));
  if (conflict === "bytes") f.fault.corrupt = true;
  if (conflict === "cut") f.progress.cut.mode = "apply";
  if (conflict === "latch") f.fault.latch = true;
  await expect(f.run()).rejects.toThrow(/evidence-conflict|not-authorized/);
  expect(f.trace).not.toContain("v14");
  expect(f.effects.every(q => q.step === "stop")).toBe(true);
});

test("the driver grants only an authenticated retirement skip",async()=>{
  const f=await migrationFleet(),hub=f.machines[0],root=f.ports.cut!;
  const machines=[...f.machines].sort(),scope={cohort:machines.map(id=>({id,core:`core-${id}`})),limits:Object.fromEntries(machines.map(id=>[id,{partBytes:1,planBytes:1}])),
    release:d,old:root.old,helperManifestSha256:'a'.repeat(64),helper:helperPins(Object.keys(root.old),d),policy:d,window:root.window};
  root.scope=sha(canonicalJson(scope));f.progress.cut.scope=root.scope;
  for(const site of f.ports.sites.values()) site.cut=structuredClone(root);
  const docs=new Map<string,Buffer>(),input=f.journal.inputs;
  f.journal.inputs=async (parent,target,verb,bytes)=>{const pin=await input(parent,target,verb,bytes);docs.set(canonicalJson(pin.ref),Buffer.from(bytes));return pin;};
  f.migration.providers=new Map([...f.migration.providers,["catalog:retire",deployFakes().provider]]);
  const skip={version:1,verb:"catalog:retire",mode:"skip"};
  f.migration.prepare=async driver=>{
    await expect(driver.inputs(hub,"catalog:retire",skip)).rejects.toThrow("not-authorized");
    f.journal.retirement={scope:()=>scope,read:(_spec,_target,ref)=>{const b=docs.get(canonicalJson(ref));if(!b)throw Error("missing");return b;}};
    await expect(driver.inputs(hub,"catalog:retire",{...skip,mode:"retire"})).rejects.toThrow();
    const result=await retireStep(hub,driver,null);
    expect(result.artifact.name).toBe("result.json");
    return f.pins[0].ref;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(f.trace.filter(s=>s==="catalog:retire")).toHaveLength(1);
});

test("migration binds canonical inputs once and observes the hub pin independently", async () => {
  const f = await migrationFleet(), [hub] = f.machines;
  const intent = vi.spyOn(f.journal, "intent");
  f.migration.prepare = async driver => {
    const input = await driver.inputs(hub, "db:inventory", { z: 2, a: 1 });
    expect(input.artifact).toEqual({ name: "inputs.json", bytes: 13, sha256: sha('{"a":1,"z":2}') });
    await expect(driver.effect(hub, "db:sync", input)).rejects.toThrow("evidence-conflict");
    const result = await driver.effect(hub, "db:inventory", input);
    const pin = await driver.hubAct("pin:backup-a", result);
    expect(intent.mock.calls.map(([c]) => [c.target, c.verb, c.inputsSha256])).toEqual([
      [hub, "db:inventory", input.artifact.sha256], [hub, "pin:backup-a", null]
    ]);
    expect(await driver.observe(hub, pin)).not.toEqual(pin);
    expect(await driver.observe(hub, pin)).not.toEqual(pin);
    await driver.cold(hub);
    await driver.cold(hub);
    return f.pins[0].ref;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(f.trace.slice(0, 6)).toEqual(["db:inventory", "pin:backup-a", "observe", "observe", "cold", "cold"]);
});

test("input documents cannot bind an unrecorded identical-byte producer", async () => {
  const f=await migrationFleet(), [hub]=f.machines;
  f.migration.prepare=async driver=>{
    const source=f.pins[0].ref, foreign={...source,from:{...source.from,action:d}};
    await expect(driver.inputs(hub,"db:inventory",{source:foreign})).rejects.toThrow("evidence-conflict");
    const input=await driver.inputs(hub,"db:inventory",{source});
    expect(input.artifact.name).toBe("inputs.json");
    await driver.effect(hub,"db:inventory",input);
    return source;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
});

test("the migration driver accepts the journal's verified empty-site stop barrier", async () => {
  const f = await migrationFleet("trial", 7);
  f.journal.stopped = () => true;
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(f.trace).toContain("prepare");
  expect(f.trace).not.toContain("stop");
});

test("identical inventory results retain the producer of each journaled pass", async () => {
  const f = await migrationFleet(), [hub] = f.machines;
  const intent = vi.spyOn(f.journal, "intent"), dispatch = f.journal.dispatch;
  const reads:string[] = [];
  f.journal.dispatch = async (child, action, site) => {
    await dispatch(child, action, site);
    const result = f.pins.find(pin => pin.ref.from.action === action)!;
    result.ref.artifact = {name:"inventory.json",bytes:9,sha256:sha("inventory")};
  };
  f.journal.read = async pin => { reads.push(pin.ref.from.action); return Buffer.from("inventory"); };
  f.migration.prepare = async driver => {
    const first = await driver.effect(hub, "db:inventory", f.pins[0].ref, 0);
    const second = await driver.effect(hub, "db:inventory", f.pins[0].ref, 1);
    expect(first.artifact).toEqual(second.artifact);
    expect(first.from.action).not.toBe(second.from.action);
    expect(await driver.read(hub, first)).toEqual(Buffer.from("inventory"));
    expect(await driver.read(hub, second)).toEqual(Buffer.from("inventory"));
    expect(reads).toEqual([first.from.action, second.from.action]);
    await expect(driver.read(hub, {...first,from:{...first.from,action:d}})).rejects.toThrow("evidence-conflict");
    f.pins.push({machine:hub,ref:structuredClone(first)});
    await expect(driver.read(hub, first)).rejects.toThrow("evidence-conflict");
    f.pins.pop();
    return f.pins[0].ref;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(intent.mock.calls.map(([child]) => child.sample)).toEqual([0, 1]);
});

test("trial settle and hub pin use distinct journal ordinals on the same target", async () => {
  const f = await migrationFleet(), [hub] = f.machines;
  f.migration.providers = new Map([...f.migration.providers, ["db:settle", deployFakes().provider]]);
  const dispatch = vi.spyOn(f.journal, "dispatch"), intents = vi.spyOn(f.journal, "intent");
  f.migration.prepare = async driver => {
    const settled = await driver.effect(hub, "db:settle", f.pins[0].ref);
    await driver.hubAct("pin:backup-a", settled);
    return f.pins[0].ref;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
  const children = dispatch.mock.calls.map(([child]) => child);
  expect(children.map(child => child.verb)).toEqual(["db:settle", "pin:backup-a"]);
  const grants=await Promise.all(intents.mock.results.map(result=>result.value));
  expect(new Set(grants.map(grant => grant.ordinal)).size).toBe(2);
});

test("migration rejects compatible census, unsafe restarters and an act returned as observation", async () => {
  const f = await migrationFleet(), [hub] = f.machines;
  const cold = f.journal.cold;
  f.migration.prepare = async driver => {
    f.journal.cold = async (...args) => {
      const result = await cold(...args);
      result.census.strictness = "compatible";
      return result;
    };
    await expect(driver.cold(hub)).rejects.toThrow("migration-quiet-required");
    f.journal.cold = async (...args) => ({ ...await cold(...args), restarters: { strictness: "migration", ok: false, reason: "unknown" } });
    await expect(driver.cold(hub)).rejects.toThrow("migration-restarters-required");
    f.journal.observe = async (_, pin) => pin;
    await expect(driver.observe(hub, f.pins[0].ref)).rejects.toThrow("evidence-conflict");
    return f.pins[0].ref;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
});

test("migration cannot replace pending inputs or publish a different digest for the next grant", async () => {
  const f = await migrationFleet(), [hub] = f.machines;
  f.migration.prepare = async driver => {
    const input = await driver.inputs(hub, "db:inventory", { key: 1 });
    await expect(driver.inputs(hub, "db:inventory", { key: 2 })).rejects.toThrow("evidence-conflict");
    await driver.effect(hub, "db:inventory", input);
    await expect(driver.effect(hub, "db:inventory", input)).rejects.toThrow("evidence-conflict");
    return f.pins[0].ref;
  };
  expect((await f.run()).outcome).toBe("trial-complete");
});

test("migration trial requires a verified restore for every site and reports its terminal result", async () => {
  const f = await migrationFleet(), restore = f.journal.restore;
  const reports: string[] = [];
  f.ports.report = async run => { reports.push(run.outcome); };
  f.journal.restore = async () => [];
  await expect(f.run()).rejects.toThrow("evidence-conflict");
  expect(reports).not.toContain("trial-complete");
  f.journal.restore = restore;
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(reports.at(-1)).toBe("trial-complete");
});

test("migration checks the exact eight-site cut, not the number of registered routes", async () => {
  const f = await migrationFleet();
  f.progress.cut.old = Object.fromEntries(f.machines.slice(0, 7).map(m => [m, d]));
  await expect(f.run()).rejects.toThrow("evidence-conflict");
  expect(f.trace).toEqual([]);
});

test("migration cannot schedule publication when first apply intent lacks a latch", async () => {
  const f = await migrationFleet("apply");
  f.journal.firstApply = async () => null;
  await expect(f.run()).rejects.toThrow("not-authorized");
  expect(f.trace).not.toContain("db:apply");
  expect(f.effects).toEqual([]);
});

test("migration prepare reopens a published input and settles the original hub pin after interruption", async () => {
  const f = await migrationFleet(), [hub] = f.machines;
  f.migration.prepare = async driver => {
    const input = await driver.inputs(hub, "db:inventory", { generation: 3 });
    const result = await driver.effect(hub, "db:inventory", input);
    const pin = await driver.hubAct("pin:backup-b", result);
    await driver.observe(hub, pin);
    return f.pins[0].ref;
  };
  const settle = f.journal.settle;
  let lost = true;
  f.journal.settle = async (...args) => {
    const pin = await settle(...args);
    if (lost && args[0].verb === "pin:backup-b") { lost = false; throw Error("interrupted"); }
    return pin;
  };
  await expect(f.run()).rejects.toThrow("interrupted");
  expect((await f.run()).outcome).toBe("trial-complete");
  expect(f.trace).toEqual(["db:inventory", "pin:backup-b", "observe", "prepare-saved", "v14", "restore-saved", "trial-complete"]);
});

test("migration never prepares a seven-site success set when the last stop fails", async () => {
  const f = await migrationFleet("trial", 7);
  f.faults.fail = f.machines[7];
  f.faults.step = "stop";
  f.ports.restoreBeforePublication = async () => { throw Error("compatible rollback"); };
  expect((await f.run()).outcome).toBe("blocked");
  expect(f.trace).toEqual([]);
  expect(f.effects.map(q => q.step)).toEqual(["stop"]);
});

test("migration refuses preparation if a latched apply loses its saved plan", async () => {
  const f = await migrationFleet("apply");
  f.fault.latch = true;
  f.ports.phases = { async before() { return new Set(); } };
  await expect(f.run()).rejects.toThrow("evidence-conflict");
  expect(f.trace).toEqual([]);
});

test('migration health does not sample the hub until every box has verified its own health',async()=>{
  const f=await migrationFleet('apply'),[hub,...boxes]=f.machines;
  f.publishedThrough('verify');
  f.ports.phases={async before(run){return new Set(run.next.includes('restart') && run.targets.every(t=>t.next==='restart')?[]:f.machines);}};
  await f.run();
  const checked=f.effects.filter(q=>q.step==='health').map(q=>q.target);
  expect(checked.at(-1)).toBe(hub);
  expect(checked.slice(0,-1).sort()).toEqual([...boxes].sort());
});
