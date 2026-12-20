import { createHash, randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fsPromises from "node:fs/promises";
import nodeFs, { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { drive, type DriverPorts, type SitePipeline } from "../deploy-driver";
import { actionId, artifactPath, canonicalJson, deployPhases, encodeReceipt, parseReceipt, type JobState, type Request, type WireReceipt, type Phase } from "../deploy-wire";
import { openRun, type FleetEvent, type FleetSpec, type Home, type TargetState } from "../fleet-record";
import { privateBytes } from "../fleet-observe";
import { writePrivateJson } from "@spider/herdr/sessions/registry";
import { pinExpected } from "../fleet-evidence";
import { advance } from "../fleet-step";
import type { LocalJobs } from "../deploy-action";

vi.mock("@spider/herdr/sessions/id-lock", () => ({ localBootId: async () => "boot-1" }));
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const d = sha("release"), ok = { ok: true } as const;
function put(file: string, bytes: Buffer) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
}
// The eight-site ordering case does not test power loss. Keep every file and rename.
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
async function fleet(count = 1) {
  const fake = deployFakes(), root = mkdtempSync(join(realpathSync(tmpdir()), "drive-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (count === 8) skipFixtureFlushes(root);
  const id = randomUUID(), machines: FleetSpec["machines"] = Array.from({ length: count }, () => randomUUID()), hub = machines[0];
  const homes: Home[] = [hub, ...machines].map((machine, i) => ({ machine, sessionId: randomUUID(), epoch: 1, role: i ? "ordinary" : "controller", build: "old", owner: { pid: i + 1, birth: "old" } }));
  const spec: FleetSpec = {
    version: 2, run: id, hub, archiveSha256: d, runtimeSha256: d, rosterSha256: d, drainBudgetMs: 120000,
    readyAt: Date.now() - 700000, releaseSha256: d, schema: 1, runtime: "node", build: "new", machines, homes, scopeSha256: d, authoritySha256: d, settings: Object.fromEntries(machines.map(m => [m, d]))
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
              h.build = "new";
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
        if (local) put(artifactPath(site, id, q.action, key, name), data);
        bytes.set(q.action + key, data);
        const fail = machine === faults.fail && q.step === faults.step;
        const receipt = parseReceipt(encodeReceipt({
          version: 1, run: id, machine, action: q.action, role: q.role, nonce: q.nonce, boot: fake.clock.boot,
          workerSha256: d, ...(fail ? { outcome: "failed" as const } : { outcome: "success" as const, effectSha256: sha(claim) }), artifacts: [{ name, bytes: data.length, sha256: sha(data) }]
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
          manifest: { artifact: { name: "tree.json", sha256: d, bytes: 1 }, from: { run: id, action: d, slot: "in" } }
        }
      },
      route: local ? null : { ...fake.route, ...jobs, async transfer(_, __, action, slot, ___, file) { put(file, bytes.get(action + slot)!); } },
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
async function checkpoint(f: Awaited<ReturnType<typeof fleet>>, step: Phase | "hub") {
  const { initial, machines, census } = f, [hub, failed, slow] = machines;
  const file = join(initial.directory, "fleet.json");
  type Clock = { at: number; mono: number; up: number; boot: string };
  const saved = JSON.parse(privateBytes(file, 1048576).toString()) as { start: Clock; journal: (Clock & { event: FleetEvent; nonce?: string })[]; revision: number };
  const prior = step === "hub" ? deployPhases : deployPhases.slice(0, deployPhases.indexOf(step));
  for (const [ordinal, phase] of prior.entries()) {
    for (const target of machines) {
      if (machines.length > 1 && target === hub && ordinal >= deployPhases.indexOf("pause")) continue;
      if (target === failed && ordinal > deployPhases.indexOf("install")) continue;
      if (target === slow && ordinal >= deployPhases.indexOf("install") && step !== "hub") continue;
      const home = census.find(h => h.machine === target)!;
      const action = actionId(initial.spec.run, target, phase, initial.specSha256, ordinal);
      const effect = { target, action, step: phase, ...(phase === "restart" || phase === "adoption" ? { session: home.sessionId } : {}) };
      saved.journal.push({ ...saved.start, nonce: randomUUID(), event: { ...effect, kind: "intent" } });
      const failedInstall = phase === "install" && target === failed;
      saved.journal.push({ ...saved.start, event: failedInstall ? { ...effect, kind: "failed", reason: "explicit-failure" } : { ...effect, kind: "success", digest: d } });
      if (phase === "stop") for (const row of census) if (row.machine === target) row.owner = null;
      if (phase === "restart") {
        home.owner = { pid: machines.indexOf(target) + 2, birth: "new" };
        home.build = "new";
      }
    }
  }
  saved.revision = saved.journal.length;
  await writePrivateJson(file, saved);
  const reopened = await openRun(initial.directory);
  expect(reopened.revision).toBe(saved.revision);
  return reopened;
}

const ranges: { first: Phase; expected: Phase[]; next: TargetState["next"] }[] = [
  { first: "preflight", expected: ["preflight", "stage", "pause", "stop"], next: "install" },
  { first: "install", expected: ["install", "verify", "resume", "health"], next: "restart" },
  { first: "restart", expected: ["restart", "adoption", "restart", "adoption", "finish"], next: "done" },
];
async function interval(first: Phase, next: TargetState["next"]) {
  const f = await fleet();
  const start = await checkpoint(f, first);
  f.ports.phases = { async before(run) { return new Set(run.next.includes(next) ? [] : f.machines); } };
  return { ...f, start };
}
test.each(ranges)("fresh owner after every effect from $first to $next", async ({ first, expected, next }) => {
  const f = await interval(first, next);
  f.faults.crash = true;
  for (const step of expected) {
    await expect(f.run()).rejects.toThrow("interrupted");
    expect(f.effects.at(-1)?.step).toBe(step);
  }
  f.faults.crash = false;
  const done = await f.run();
  expect(done.next).toEqual([next]);
  expect(await f.run()).toEqual(done);
  expect(f.effects.map(q => q.step)).toEqual(expected);
  if (next === "done") {
    expect(done.outcome).toBe("completed");
    expect(f.effects.filter(q => q.step === "adoption").map(q => q.session)).toEqual(f.homes.map(h => h.sessionId).reverse());
  }
});

async function atPhase(step: Phase | "hub") {
  const f = await fleet(8), [hub, failed, slow, ...healthy] = f.machines;
  await checkpoint(f, step);
  f.faults.fail = failed;
  f.faults.pending = slow;
  f.ports.phases = {
    async before(run) {
      return new Set(run.targets.filter(t => step === "hub" ? t.target === hub && t.next === "pause" :
        t.next === step || deployPhases.indexOf(step) > deployPhases.indexOf("install") && t.target === slow && t.next === "install").map(t => t.target));
    }
  };
  return { ...f, hub, failed, slow, healthy };
}

test.each([...deployPhases, "hub"] as const)("eight sites at %s: advance only eligible peers", async step => {
  const f = await atPhase(step), result = await f.run();
  if (step === "hub") {
    expect(f.effects.map(q => [q.target, q.step])).toEqual([[f.hub, "pause"]]);
    expect(result.targets[1].next).toBe("hold");
    return;
  }
  const beforePause = step === "preflight" || step === "stage", switched = deployPhases.indexOf(step) >= deployPhases.indexOf("install");
  const expected = beforePause ? f.machines : switched && step !== "install" ? f.healthy : f.machines.slice(1);
  expect(f.effects.filter(q => q.step === step).map(q => q.target).sort()).toEqual([...expected].sort());
  if (switched) {
    expect(result.targets.slice(0, 3).map(t => t.next)).toEqual(["pause", "hold", "observe"]);
    expect(f.effects.filter(q => q.target === f.slow).map(q => q.step)).toEqual(["install"]);
  }
  for (const site of result.targets.filter(t => f.healthy.includes(t.target))) {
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
test.each(ranges)("retire interrupted instructions and lost grants from $first to $next", async ({ first, expected, next }) => {
  const f = await interval(first, next);
  const pending = await advance(f.start, undefined, { preconditions: f.ports.preconditions });
  f.faults.dropEach = true;
  const result = await f.run();
  expect(result.next).toEqual([next]);
  const history = result.targets[0].history.slice(f.start.targets[0].history.length);
  expect(history.slice(0, 3).map(e => e.result?.kind)).toEqual(["unpublished", "unpublished", "success"]);
  expect(f.effects[0].action).not.toBe(pending.targets[0].history.at(-1)?.intent.action);
  expect(history.filter(e => e.result?.kind === "unpublished")).toHaveLength(expected.length + 1);
  expect(f.effects.map(q => q.step)).toEqual(expected);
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
  expect(f.effects.map(q => q.step)).toEqual(["preflight", "stage"]);
  expect(result.targets[0].history.at(-1)?.result?.kind).toBe("unpublished");
});
test("a verified busy cancellation does not stop an owner or repeat an abort", async () => {
  const f = await fleet();
  f.faults.fail = f.machines[0];
  f.faults.step = "pause";
  const site = f.ports.sites.get(f.machines[0])!;
  site.cancelled = async () => true;
  f.ports.restoreBeforePublication = async (_, entry) => ({ ...entry.intent, kind: "abort", reason: "busy", affected: [], digest: d });
  const done = await f.run();
  expect(done.outcome).toBe("cancelled");
  expect(await f.run()).toEqual(done);
  expect(f.effects.some(q => q.step === "stop" || q.step === "install" || q.step === "restart")).toBe(false);
});
test("a failed last adoption keeps the hub fenced", async () => {
  const f = await interval("restart", "done");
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
