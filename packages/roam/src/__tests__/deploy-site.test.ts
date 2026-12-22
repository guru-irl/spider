import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import {inertNotice} from '../deploy-legacy-shim';
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { actionId, canonicalJson, encodeReceipt, encodeRequest, type Artifact, type Phase, type Request, type Session, type WireReceipt } from "../deploy-wire";
import { workerPins, type FleetRun, type FleetSpec } from "../fleet-record";
import { pinReadback, captureReadback, privateBytes } from "../fleet-observe";
import { bindSitePorts, productionProviders, providers, providerInputs, requireColdBeforeBackup, type ProductionProviderDependencies, type ProviderPorts, deploySite, planSite, readSiteRecord, stageOwner, cleanupStage, type SiteRecord, type SitePorts, type SitePins } from "../deploy-site";
import type { SiteFenceIO } from "../deploy-ledger-site-evidence";
import type { MigrationState } from "../fleet-migration";

const fixedCold = vi.hoisted(() => vi.fn<(site: unknown, at: { slot: string }) => Promise<unknown>>());
vi.mock("../deploy-ledger-site-evidence", async importOriginal => {
  const real = await importOriginal<typeof import("../deploy-ledger-site-evidence")>();
  return { ...real, productionSiteFence: () => ({ cold: fixedCold }) };
});
import { parseInstallActionInputs } from "../deploy-install";
import { nextActions } from "../fleet-order";
import { resumeProvider, finishProvider } from "../deploy-restore";

const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const bytes = (v: unknown) => Buffer.from(canonicalJson(v));
const d = hash("release");
const pin = { path: "/bin/pinned", sha256: d };
const ref = (name: string, data: Buffer) => ({ name, bytes: data.length, sha256: hash(data) });
function put(file: string, data: Buffer) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, data, { flag: "wx", mode: 0o600 });
}
function fixture(trial = false, second?: string | string[], mode: "trial" | "apply" = "trial") {
  const fake = deployFakes(), machine = fake.site.machine, id = randomUUID(), session = piSessionId();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "site-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const site = { ...fake.site, root, role: "hub" as const, runDir: join(root, "roam/deploy/runs") }, directory = join(site.runDir, id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const selected = { provider: "local", model: "example", thinking: "low" as const };
  const saved: Session = {
    home: { machine, sessionId: session, epoch: 1, role: "controller", owner: { pid: 1, birth: "old" }, build: "old" },
    ...selected, kind: "managed", launcher: "herdr-pane", uid: 1, createdAt: 1, boot: "boot", core: "core", terminal: "old", cwd: "/cwd", file: "/file"
  };
  const spec: FleetSpec = {
    version: 2, run: id, hub: machine, archiveSha256: d, ...workerPins(id, { [machine]: d }), rosterSha256: hash(bytes({ [machine]: d })), drainBudgetMs: 120000,
    readyAt: 1, releaseSha256: d, schema: 1, runtime: "node", build: fixtureBuild, machines: [machine], homes: [saved.home], scopeSha256: d, authoritySha256: d, settings: { [machine]: d }
  };
  const run: FleetRun = { directory, spec, specSha256: hash(bytes(spec)), revision: 0, lastAt: 1, deadline: 600001, targets: [{ target: machine, history: [], next: "preflight" }], next: ["preflight"], outcome: "active", sleepMs: 0, unknownMs: 0 };
  const origin = (name: string, action = d) => ({ artifact: { name, bytes: 1, sha256: d }, from: { run: id, action, slot: "act" } });
  const pins: SitePins = {
    stage: { archiveSha256: d, workerSha256: d, node: pin, manifest: { ...origin("tree.json"), from: spec.bootstrap[machine] } }, node: origin("node.json"), approval: origin("approval.json"), manifest: origin("manifest.json"), platforms: origin("platforms.json"),
    before: { unit: null, shim: null, launcher: null, link: null, pointer: null, tree: d }, installed: { installedRoot: "/release", pointer: pin, shim: pin, launcher: pin, service: pin, cli: { path: "/cli" }, piVersion: "1.0.0" },
    preflight: { activeCli: "/cli", archivePath: "/archive", activeSha256: d, pi: "1.0.0", loader: "/loader", loaderSha256: d, route: { socket: "/socket", coreId: "core" }, peerCores: {}, policySha256: d, configSha256: d, roster: { [machine]: d }, compatibility: [], successor: false },
    pi: pin, brokerSha256: d, priorGeneration: 4, servicesGeneration: 7, rosterGeneration: 8, normalGeneration: 9
  };
  const record: SiteRecord = {
    roster: origin("roster.json"), external: origin("external.json"), writers: origin("writers-1234567890abcdef.json"), proof: origin("pause-proof.json"), stage: origin("proof.json"),
    priorTree: origin("prior-tree.json"), sessions: [saved], jobs: [], journal: origin("journal.json", actionId(id, machine, "pause", run.specSha256, 0)), census: origin("census-1234567890abcdef.json"), terminals: {}, launches: {}
  };
  const peers = { peers: [], routes: [], policySha256: d };
  const ports: SitePorts = {
    workerFor: () => d, presenceBuild: () => "new", sessionDigest: () => d, restartSelectionSha256: () => d, adoptionSelectionDigest: () => d,
    parseLaunchEvidence: v => v as ReturnType<SitePorts["parseLaunchEvidence"]>, stageProofRef: async (_, __, stage) => stage, pauseProof: async (_, __, stage) => stage, pauseJournal: async () => null, cancelled: async () => false, cleanup: async () => { },
    restoreExpected: async () => ({ generation: 1 }), parseReplacements: (_, run, action) => ({ version: 1, run, action, replacements: [] }), checkPeerBindings: () => true, peerBindings: async () => ({ expected: peers, actual: peers, peers: [] }), eligiblePeers: async () => [], serviceInputs: async () => ({ version: 1 })
  };
  if (trial) {
    const machines = [machine, ...Array.from({ length: 7 }, () => randomUUID())];
    const rows = Object.fromEntries(machines.map(m => [m, d]));
    ports.cut = { id: "ledger-v15", mode, attempt: id, approval: d, scope: d, release: d,
      old: rows, helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,d), policy: d, window: { start: 0, end: 5000 }, environment: "isolated" };
    if (second) spec.homes = [saved.home, ...(Array.isArray(second) ? second : [second]).map((sessionId, index) =>
      ({ ...saved.home, sessionId, role: "ordinary" as const, owner: { pid: index + 2, birth: `live-${index}` } }))];
    run.spec = { ...spec, schema: 15, version: 3, machines, ...workerPins(id, rows), settings: rows, cut: ports.cut,
      cutPin: { attempt: id, sha256: d, bytes: 1 }, generations: Object.fromEntries(machines.map(m => [m, 6])) };
    run.specSha256 = hash(bytes(run.spec));
  }
  const pipeline = deploySite(run, { ctx: { site, stage: pins.stage, verify: async () => ({ ok: true }), local: fake.route }, route: null }, pins, ports);
  const action = (step: Phase, sid?: string) => ({ target: machine, operationId: actionId(id, machine, step, run.specSha256, 0), step, ...(sid ? { session: sid } : {}) });
  function request(step: Phase, sid?: string): Request {
    return { version: 1, run: id, action: action(step).operationId, parent: id, target: machine, ordinal: 0, revision: 1, intentAt: 1, step, verb: step, role: "act", nonce: randomUUID(), specSha256: run.specSha256, workerSha256: d, inputsSha256: null, input: ref("spec.json", bytes(run.spec)), ...(sid ? { session: sid } : {}) };
  }
  async function capture(step: Phase, values: Record<string, unknown>, sid?: string, hold = false, ordinal = 0) {
    const q = { ...request(step, sid), ordinal, revision: ordinal + 1, action: actionId(id, machine, step, run.specSha256, ordinal) }, artifacts: Artifact[] = [];
    for (const [name, value] of Object.entries(values)) {
      const data = bytes(value);
      artifacts.push(ref(name, data));
      put(join(directory, q.action, "act", name), data);
    }
    const receipt: WireReceipt = { version: 1, run: id, action: q.action, role: "act", nonce: q.nonce, machine, boot: "boot", workerSha256: d, outcome: "success", effectSha256: d, artifacts };
    const raw = encodeReceipt(receipt);
    put(join(directory, q.action, "act/receipt.json"), raw);
    put(join(directory, "inbox", `${q.action}.outcome`), bytes({ at: 1, digest: hash(raw) }));
    if (!existsSync(join(directory, "spec.json"))) put(join(directory, "spec.json"), bytes(run.spec));
    const nonce = await pinReadback(directory, q), slot = `observe-${nonce.replaceAll("-", "")}`;
    const observation = bytes({ request: { ...q, role: "observe", nonce }, boot: receipt.boot, facts: { run: id, revision: q.revision, step } });
    await captureReadback(directory, q, nonce, observation);
    const artifact = ref("observation.json", observation);
    const reply = encodeReceipt({ ...receipt, role: "observe", nonce, artifacts: [artifact] });
    put(join(directory, q.action, slot, artifact.name), observation);
    put(join(directory, q.action, slot, "receipt.json"), reply);
    put(join(directory, "inbox", `${nonce}.proof`), bytes({ read: hash(reply), claim: hash(raw), effect: d }));
    const intent = { target: machine, action: q.action, step, ...(sid ? { session: sid } : {}) };
    const result = { ...intent, kind: "success" as const, digest: d };
    const outcome = await pipeline.capture(run, q, result);
    if (hold) { expect(outcome).toBe("hold"); return; }
    expect(outcome).toBeUndefined();
    expect(existsSync(join(directory, `${q.action}.${slot}.results`, artifact.name))).toBe(true);
    run.targets[0].history = [...run.targets[0].history, { intent, intentAt: 1, revision: q.revision, ordinal, nonce: q.nonce, result }];
  }
  return {
    site, id, session, machine, run, record, ports, pipeline, pins, action, request, capture, selected,
    plan: (step: Phase, sid?: string) => planSite(run, action(step, sid), site, pins, record, ports)
  };
}
test("production site bindings reject a stage proof without a settled producer", async () => {
  const f = fixture(), bound = bindSitePorts(f.ports);
  expect(bound.workerFor(f.run, f.machine)).toBe(d);
  await expect(Promise.resolve().then(() => bound.pauseProof(f.run, f.request("pause"), f.record.stage))).rejects.toThrow();
  expect(() => bound.parseReplacements(bytes({}), f.id, d)).toThrow();
});

test("production registry refuses unauthenticated install and restart inputs", async () => {
  const f = fixture(), fake = deployFakes().provider;
  const unavailable = async () => { throw Error("unexpected adapter"); };
  const deps: ProductionProviderDependencies = {
    install: {box: {} as ProductionProviderDependencies["install"]["box"], mac: {} as ProductionProviderDependencies["install"]["mac"],
      verification: {verifyLaunchBinding: unavailable, offline: unavailable, native: unavailable}},
    pause() { throw Error("unexpected adapter"); }, restart: {} as ProductionProviderDependencies["restart"],
    health: {inspect: unavailable, sync: unavailable},
    async finalAdoption() { return {ok:false,reason:"unavailable"}; },
  };
  const map = productionProviders(deps);
  expect(map.get("resume")).toBe(resumeProvider);
  expect(map.get("finish")).not.toBe(fake);
  expect(finishProvider.act).toBeTypeOf("function");
  await expect(map.get("install")!.act(f.site, f.request("install"))).rejects.toThrow();
  await expect(map.get("restart")!.act(f.site, f.request("restart", f.session))).rejects.toThrow();
  await expect(map.get("restart")!.act(f.site, f.request("restart"))).rejects.toThrow();
});

test("the production stop binding authenticates the original pause input", async () => {
  const f = fixture();
  const origin = (name:string) => {
    const data=bytes({name}), from={run:f.id,action:d,slot:"act"};
    put(join(f.run.directory,d,"act",name),data);
    return {artifact:ref(name,data),from};
  };
  const pause=f.request("pause"), stop=f.request("stop");
  put(join(f.run.directory,stop.action,"in/spec.json"),bytes(f.run.spec));
  const inputs={roster:origin("roster.json"),external:origin("external.json"),writers:origin("writers.json"),
    proof:origin("pause-proof.json"),stage:origin("proof.json"),pauseAction:pause.action};
  const document=bytes(inputs), inputSha256=hash(document), pauseGrant={...pause,inputsSha256:inputSha256}, stopGrant={...stop,inputsSha256:inputSha256};
  put(join(f.run.directory,pause.action,"inputs/inputs.json"),document);
  put(join(f.run.directory,pause.action,"act/request.json"),encodeRequest(pauseGrant));
  put(join(f.run.directory,stop.action,"inputs/inputs.json"),document);
  const unavailable = async () => { throw Error("unexpected adapter"); }; let reached=0;
  const deps: ProductionProviderDependencies={install:{box:{} as ProductionProviderDependencies["install"]["box"],mac:{} as ProductionProviderDependencies["install"]["mac"],
    verification:{verifyLaunchBinding:unavailable,offline:unavailable,native:unavailable}},
    pause(){reached++;throw Error("authenticated pause");},restart:{} as ProductionProviderDependencies["restart"],health:{inspect:unavailable,sync:unavailable},
    async finalAdoption(){return {ok:false,reason:"unavailable"};}};
  const provider=productionProviders(deps).get("stop")!;
  await expect(Promise.resolve().then(()=>provider.act(f.site,stopGrant))).rejects.toThrow("authenticated pause");
  expect(reached).toBe(1);
  await expect(Promise.resolve().then(()=>provider.act(f.site,{...stopGrant,workerSha256:"f".repeat(64)}))).rejects.toThrow();
  expect(reached).toBe(1);
});

test("production refuses an apply stop instead of using the compatible drain", async () => {
  const f = fixture(true, undefined, "apply"), q = f.request("stop", f.session);
  put(join(f.run.directory, q.action, "in/spec.json"), bytes(f.run.spec));
  let reached = 0;
  const unavailable = async () => { throw Error("unexpected adapter"); };
  const deps: ProductionProviderDependencies = {
    install: {box:{} as ProductionProviderDependencies["install"]["box"],mac:{} as ProductionProviderDependencies["install"]["mac"],
      verification:{verifyLaunchBinding:unavailable,offline:unavailable,native:unavailable}},
    pause(){reached++;throw Error("compatible drain");},restart:{} as ProductionProviderDependencies["restart"],health:{inspect:unavailable,sync:unavailable},
    async finalAdoption(){return {ok:false,reason:"unavailable"};},
  };
  deps.migrationCold = async () => { reached++; throw Error("unexpected cold"); };
  deps.migrationStop = { ...deployFakes().provider, async act() { reached++; throw Error("unexpected migration stop"); } };
  await expect(productionProviders(deps).get("stop")!.act(f.site, q)).rejects.toThrow("migration-stop-unavailable");
  expect(reached).toBe(0);
});

test("pin the exact document before upload; refuse a missing or changed grant digest", async () => {
  const f = fixture(), q = f.request("stage"), doc = bytes(f.pins.preflight);
  const digest = await f.pipeline.inputsSha256(f.run, f.action("stage"));
  expect(digest).toBe(hash(doc));
  await expect(f.pipeline.upload(f.run, q)).rejects.toThrow();
  await expect(f.pipeline.upload(f.run, { ...q, ...{ inputsSha256: d } })).rejects.toThrow();
  const grant = { ...q, inputsSha256: digest };
  await f.pipeline.upload(f.run, grant);
  const base = join(f.run.directory, q.action);
  expect(privateBytes(join(base, "inputs/inputs.json"), 1048576)).toEqual(doc);
  expect(privateBytes(join(base, "in/spec.json"), 1048576)).toEqual(bytes(f.run.spec));
  await expect(f.pipeline.upload(f.run, grant)).rejects.toThrow();
});
test("the same pause refs and separate switch and readback pins survive through stop", async () => {
  const f = fixture(), { record: r } = f;
  const pause = await f.plan("pause");
  expect(pause.inputs).toEqual({ roster: r.roster, writers: r.writers, external: r.external, proof: r.proof, stage: r.stage, pauseAction: f.action("pause").operationId });
  expect(pause.expected).toEqual({ generation: 6, jobs: [] });
  expect((await f.plan("stop")).inputs).toEqual(pause.inputs);
  const install = await f.plan("install"), verify = await f.plan("verify");
  expect(install.inputs).toMatchObject({ version: 1, publication: { roster: r.roster, inhibition: { prior: r.external, journal: r.journal }, priorTree: r.priorTree, shimSha256: d }, verification: verify.inputs });
  expect(parseInstallActionInputs(install.inputs)).toEqual(install.inputs);
  expect(install.expected).toEqual(verify.expected);
  f.ports.checkPeerBindings = () => false;
  await expect(f.plan("install")).rejects.toThrow();
});
test("restart selects the stopped transcript, adoption selects only its launch", async () => {
  const f = fixture(), r = f.record;
  expect((await f.plan("restart", f.session)).inputs).toMatchObject({ selection: f.selected, census: r.census, expectedBuild: "new", strict: "compatible", generation: 8 });
  await expect(f.plan("adoption", f.session)).rejects.toThrow();
  const launch = { ...r.roster, artifact: { ...r.roster.artifact, name: "launch-0.json" } };
  r.launches[f.session] = { ref: launch, owner: { pid: 9, birth: "new" } };
  expect((await f.plan("adoption", f.session)).inputs).toMatchObject({ mode: "session", launch, adopted: [], writers: r.writers });
  await expect(f.plan("finish")).rejects.toThrow();
});
test("an empty roster schedules and plans a restart without a session", async () => {
  const f = fixture();
  f.run.spec.homes = []; f.run.specSha256 = hash(bytes(f.run.spec)); f.record.sessions = [];
  const phases = ["preflight", "stage", "pause", "stop", "install", "verify", "resume", "health"] as const;
  f.run.targets[0].history = phases.map((step, ordinal) => {
    const intent = {target:f.machine,step,action:actionId(f.id,f.machine,step,f.run.specSha256,ordinal)};
    return {intent,ordinal,nonce:randomUUID(),revision:ordinal+1,intentAt:1,result:{...intent,kind:"success" as const,digest:d}};
  });
  f.run.targets[0].next = "restart";
  const actions = nextActions(f.run, [], 1);
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({target:f.machine,step:"restart"});
  expect(Object.hasOwn(actions[0], "session")).toBe(false);
  const plan = await planSite(f.run,actions[0],f.site,f.pins,f.record,f.ports);
  expect(plan.inputs).toMatchObject({mode:"final",launch:null,adopted:[]});
});

test("reopen a receipt-bound journal, census, launch and replacement terminal", async () => {
  const f = fixture(), r = f.record;
  const writers = { saved: true }, external = { entries: [] };
  const roster = { sessions: r.sessions, jobs: [], external: ref("external.json", bytes(external)), writers: ref(r.writers.artifact.name, bytes(writers)), busy: [] };
  await f.capture("stage", { "roster.json": roster, "external.json": external, [r.writers.artifact.name]: writers, "proof.json": {}, "prior-tree.json": {} });
  await f.capture("pause", { "journal.json": {} });
  const stopped = { version: 1, strictness: "compatible", homes: [{ ...r.sessions[0].home, owner: null }], tiedBrokers: [], final: [{ session: f.session, leaf: "last", bytes: 1, sha256: d }] };
  await f.capture("stop", { "census-0000000000000000.json": { ...stopped, final: [] }, [r.census!.artifact.name]: stopped, "census-ffffffffffffffff.json": stopped });
  const binding = { run: f.id, action: f.action("restart").operationId };
  await f.capture("restart", {
    "terminals.json": { ...binding, version: 1, terminals: { old: "replacement" } }, "launch-0.json": {
      ...binding, session: f.session, argv: [], cwd: "/cwd", selection: f.selected,
      terminal: { prior: "old", new: "replacement" }, bound: { pid: 42, birth: "new", boot: "boot" }
    }
  }, f.session);
  expect(readSiteRecord(f.run, f.machine)).toMatchObject({
    journal: { from: { action: f.action("pause").operationId } }, census: { artifact: { name: r.census!.artifact.name }, from: { action: f.action("stop").operationId } }, terminals: { old: "replacement" },
    launches: { [f.session]: { ref: { artifact: { name: "launch-0.json" }, from: { action: f.action("restart").operationId } }, owner: { pid: 42, birth: "new" } } }
  });
  const proof = join(f.run.directory, `${f.action("restart").operationId}.results`, "launch-0.json");
  put(`${proof}.changed`, bytes({}));
  renameSync(`${proof}.changed`, proof);
  expect(() => readSiteRecord(f.run, f.machine)).toThrow();
});
test("cleanup requires an exact run and inode, not just a prefix", () => {
  const { site, id } = fixture(), base = join(site.root, "roam/deploy/staged");
  const names = [`.tmp-${d}-${"a".repeat(32)}`, ".probe-abcdef", ".probe-fedcba", ".probe-ghijkl"];
  for (const name of names) mkdirSync(join(base, name), { recursive: true, mode: 0o700 });
  for (const name of names.slice(0, 3)) stageOwner(site, id, name);
  const other = randomUUID();
  mkdirSync(join(site.runDir, other), { mode: 0o700 });
  expect(() => stageOwner(site, other, names[0])).toThrow();
  expect(cleanupStage(site, other)).toBe(0);
  renameSync(join(base, names[2]), join(base, "other"));
  mkdirSync(join(base, names[2]), { mode: 0o700 });
  expect(() => stageOwner(site, id, "../other")).toThrow();
  expect(cleanupStage(site, id)).toBe(2);
  expect(cleanupStage(site, id)).toBe(0);
  expect(names.map(n => existsSync(join(base, n)))).toEqual([false, false, true, true]);
});

function boundProviders(f: ReturnType<typeof fixture>) {
  const { provider } = deployFakes();
  const called: string[] = [];
  const ports: ProviderPorts<null, null> = {
    withPauseInputs: (_, work) => work(), pauseBindings: () => null, restartPorts: null,
    preflightProvider: provider, pauseProvider: provider, stopProvider: provider,
    installProvider: {
      ...provider, async act(_, q) {
        called.push("install");
        const data = bytes({ verified: true });
        put(join(f.run.directory, q.action, "act/claim.json"), data);
        return { ...ref("claim.json", data), artifacts: [ref("publication.json", data), ref("replacement.json", data), ref("replacements.json", data)] };
      },
      async observe(site, q, nonce) {
        called.push("inspect");
        return { ...await provider.observe(site, q, nonce), artifacts: [f.record.proof.artifact] };
      }
    },
    verifyProvider: provider, resumeProvider: provider, healthProvider: provider, restartProvider: () => ({ ...provider, async act(site, q) {
      return { ...await provider.act(site, q), artifacts: [ref("launch-0.json", bytes({})), ref("terminals.json", bytes({}))] };
    } }), emptyRestart: provider, adoptionProvider: {
      ...provider, async act(site, q) {
        return { ...await provider.act(site, q), artifacts: [ref("adoption-census.json", bytes({}))] };
      }
    },
    finishProvider: {
      ...provider, async act(site, q) {
        called.push("finish");
        return provider.act(site, q);
      }
    }, async finalAdoption() { return { ok: false, reason: "missing" }; },
    readInputs(_, q, parse) { return parse(q.step === "stop" ? f.record : { sessions: f.record.sessions }); },
    parsePauseInputs: () => ({ ...f.record, pauseAction: f.action("pause").operationId }),
    assertQuiet: async () => ({ strictness: "compatible", writers: f.record.census!.artifact }),
    parseRestartInputs(v) { return v as ReturnType<typeof ports.parseRestartInputs>; },
    restartArtifacts() { return [ref("launch-0.json", bytes({})), ref("terminals.json", bytes({}))]; },
  };
  return { called, ports, map: providers(ports) };
}
test("one authenticated envelope feeds different strict readers", () => {
  const f = fixture(), q = f.request("finish"), document = { adoption: { verify: 1 }, finish: { restore: 2 } };
  for (const part of ["adoption", "finish"] as const) {
    const read = providerInputs((_, __, parse) => parse(document), part);
    expect(read(f.site, q, v => v)).toEqual(document[part]);
    const invalid = providerInputs((_, __, parse) => parse({ ...document, extra: 1 }), part);
    expect(() => invalid(f.site, q, v => v)).toThrow();
  }
});
test("the site registry retains every joined installation result", async () => {
  const f = fixture(), { called, map } = boundProviders(f), q = f.request("install"), provider = map.get("install")!;
  const claim = await provider.act(f.site, q);
  expect(claim).toMatchObject({ ...ref("claim.json", bytes({ verified: true })), artifacts: [{ name: "publication.json" }, { name: "replacement.json" }, { name: "replacements.json" }] });
  const read = { ...q, role: "observe" as const, nonce: randomUUID() };
  expect(await provider.observe(f.site, read, read.nonce)).toMatchObject({ artifacts: [f.record.proof.artifact] });
  expect(called).toEqual(["install", "inspect"]);
});
test("refuse normal admission on a failed final census", async () => {
  const f = fixture(), { called, map } = boundProviders(f);
  await expect(map.get("finish")!.act(f.site, f.request("finish"))).rejects.toThrow();
  expect(called).toEqual([]);
});

test("box uploads both canonical files into distinct slots before any act", async () => {
  const f = fixture(), fake = deployFakes(), target = f.site.machine;
  f.run.spec.hub = randomUUID();
  f.run.specSha256 = hash(bytes(f.run.spec));
  const q = f.request("stage");
  const spec = bytes(f.run.spec);
  put(join(f.run.directory, "spec.json"), spec);
  const uploaded: string[] = [];
  const channel = {
    ctx: { ...f.pipeline.ctx, site: { ...f.site, role: "box" as const }, local: null }, route: {
      ...fake.route,
      async transfer(direction: "put" | "get", run: string, action: string, slot: string, a: Artifact, file: string, limit: number) {
        expect([direction, run, action]).toEqual(["put", q.run, q.action]);
        expect(ref(a.name, privateBytes(file, limit))).toEqual(a);
        uploaded.push(slot + "/" + a.name);
      }
    }
  };
  const p = deploySite(f.run, channel, f.pins, f.ports);
  const inputsSha256 = await p.inputsSha256(f.run, f.action("stage"));
  const grant = { ...q, target, specSha256: f.run.specSha256, input: ref("spec.json", spec), inputsSha256 };
  await p.upload(f.run, grant);
  expect(uploaded).toEqual(["in/spec.json", "inputs/inputs.json"]);
  expect(fake.effects).toEqual([]);
});

test("health uses the new service definition and node but retains old owner identity", async () => {
  const f = fixture(), record = f.record, content = bytes({ version: 1 }), action = hash("install");
  const replacement = ref("replacements.json", content);
  record.replacements = { artifact: replacement, from: { run: f.id, action, slot: "act" } };
  put(join(f.run.directory, `${action}.results`, replacement.name), content);
  record.jobs = [{ label: "service", mode: "hub-v0", active: true, pid: 33, birth: "original", definitionSha256: d, node: "/old", path: "/bin/service" }];
  f.ports.parseReplacements = () => ({ version: 1, run: f.id, action, replacements: [{ kind: "launchd", id: "service", priorSha256: d, newSha256: hash("new") }] });
  const plan = await f.plan("health");
  expect(plan.inputs).toMatchObject({ jobs: [{ node: pin.path, definitionSha256: hash("new"), pid: 33, birth: "original" }] });
});

test("only explicit provider artifacts enter the receipt", async () => {
  const f = fixture(), { map } = boundProviders(f), pause = f.request("pause");
  const journal = bytes({ mode: "closed" });
  put(join(f.run.directory, pause.action, "act/journal.json"), journal);
  put(join(f.run.directory, pause.action, "act/other.json"), bytes({}));
  expect(await map.get("pause")!.act(f.site, pause)).toMatchObject({ artifacts: [ref("journal.json", journal)] });
  const roster = bytes({ sessions: f.record.sessions, jobs: [], external: f.record.external.artifact, writers: f.record.writers.artifact, busy: [] });
  f.record.roster.artifact = ref("roster.json", roster);
  put(join(f.run.directory, f.record.roster.from.action, "act/roster.json"), roster);
  expect(await map.get("stop")!.act(f.site, f.request("stop"))).toMatchObject({ artifacts: [f.record.census!.artifact] });
  expect(await map.get("restart")!.act(f.site, f.request("restart", f.session))).toMatchObject({ artifacts: [{ name: "launch-0.json" }, { name: "terminals.json" }] });
  expect(await map.get("adoption")!.act(f.site, f.request("adoption", f.session))).toMatchObject({ artifacts: [{ name: "adoption-census.json" }] });
});

test("validate the settled stage proof against the actual pause grant before any upload", async () => {
  const f = fixture(), r = f.record, writers = { sessions: [] }, external = { entries: [] };
  const roster = { sessions: r.sessions, jobs: [], external: ref("external.json", bytes(external)), writers: ref(r.writers.artifact.name, bytes(writers)), busy: [] };
  const checked: Request[] = [];
  f.ports.pauseProof = async (_, q, stage) => {
    checked.push(q);
    return { ...stage, artifact: { ...stage.artifact, sha256: d } };
  };
  await f.capture("stage", { "roster.json": roster, "external.json": external, [r.writers.artifact.name]: writers, "proof.json": {}, "prior-tree.json": {} });
  const inputsSha256 = await f.pipeline.inputsSha256(f.run, f.action("pause"));
  const q = { ...f.request("pause"), inputsSha256 };
  await expect(f.pipeline.upload(f.run, q)).rejects.toThrow();
  expect(checked).toEqual([q]);
  expect(existsSync(join(f.run.directory, q.action, "inputs"))).toBe(false);
});

test("migration plans never downgrade installation or successor evidence to compatible", async () => {
  const f = fixture();
  f.ports.cut = {
    id: "ledger-v15", mode: "apply", attempt: randomUUID(), approval: d, scope: d, release: d, old: { [f.machine]: d },
    helperManifestSha256:'a'.repeat(64),helper:helperPins([f.machine],d), policy: d, window: { start: 1, end: 2 }, environment: "isolated"
  };
  const inert=createHash('sha256').update(inertNotice(f.run.spec.run)).digest('hex');
  expect((await f.plan("install")).inputs).toMatchObject({ publication: { strictness: "migration",shimSha256:d },verification:{shim:{sha256:inert}} });
  expect((await f.plan("restart", f.session)).inputs).toMatchObject({ strict: "migration" });
  f.record.launches[f.session] = { ref: f.record.roster, owner: { pid: 2, birth: "new" } };
  expect((await f.plan("adoption", f.session)).inputs).toMatchObject({ strictness: "migration" });
  f.ports.cut.mode = "trial";
  await expect(f.plan("install")).rejects.toThrow();
});

test.each([true, false])("a migration stop needs fresh strict evidence, restarters safe: %s", async safe => {
  const f = fixture(), { ports } = boundProviders(f), q = f.request("stop", f.session);
  const roster = bytes({ sessions: f.record.sessions, jobs: [], external: f.record.external.artifact, writers: f.record.writers.artifact, busy: [] });
  f.record.roster.artifact = ref("roster.json", roster);
  put(join(f.run.directory, f.record.roster.from.action, "act/roster.json"), roster);
  ports.assertQuiet = async () => { throw Error("compatible"); };
  ports.migrationStop = { ...ports.stopProvider, async act(site, request) {
    return { ...await ports.stopProvider.act(site, request), artifacts: [ref("ledger-cold.json", bytes({kind:"cold"}))] };
  } };
  ports.migrationCold = async (site, at) => {
    expect(site).toEqual(f.site);
    expect(at).toEqual({ run: f.id, action: q.action, slot: "act" });
    return {
      census: { strictness: "migration", homes: [{ ...f.record.sessions[0].home, owner: null }], writers: f.record.census!.artifact,
        unknown: 0, valid: true, busy: [], turns: [] },
      restarters: safe ? { strictness: "migration", ok: true } : { strictness: "migration", ok: false, reason: "unavailable" }
    };
  };
  const result = providers(ports).get("stop")!.act(f.site, q);
  if (safe) await expect(result).resolves.toMatchObject({ artifacts: [{ name: "ledger-cold.json" }, f.record.census!.artifact] });
  else await expect(result).rejects.toThrow("migration-restarters-required");
});

test("apply stops three sessions independently and checks cold only on the last", async () => {
  const f = fixture(true, undefined, "apply"), { ports } = boundProviders(f);
  const sessions = [f.record.sessions[0], ...[2, 3].map(pid => ({ ...f.record.sessions[0],
    home: { ...f.record.sessions[0].home, sessionId: piSessionId(), role: "ordinary" as const, owner: { pid, birth: `b${pid}` } } }))];
  f.record.sessions = sessions;
  const roster = bytes({ sessions, jobs: [], external: f.record.external.artifact, writers: f.record.writers.artifact, busy: [] });
  f.record.roster.artifact = ref("roster.json", roster);
  put(join(f.run.directory, f.record.roster.from.action, "act/roster.json"), roster);
  const stopped = new Set<string>(); let coldCalls = 0;
  const migrationStop = { ...ports.stopProvider, async act(_site: typeof f.site, q: Request) {
    stopped.add(q.session!);
    const live = sessions.filter(s => !stopped.has(s.home.sessionId));
    const name = live.length ? "ledger-live.json" : "ledger-cold.json";
    const data = bytes(live.length ? { kind: "live", reading: { owners: live.map(s => ({ session: s.home.sessionId })) } } : { kind: "cold" });
    put(join(f.run.directory, q.action, "act", name), data);
    return { ...ref("claim.json", bytes({})), artifacts: [ref(name, data)] };
  } };
  Object.assign(ports, { migrationStop });
  ports.migrationCold = async () => {
    coldCalls++;
    return { census: { strictness: "migration", homes: sessions.map(s => ({ ...s.home, owner: null })), writers: f.record.census!.artifact,
      unknown: 0, valid: true, busy: [], turns: [] }, restarters: { strictness: "migration", ok: true } };
  };
  const stop = providers(ports).get("stop")!;
  for (const [index, session] of sessions.entries()) {
    const q = { ...f.request("stop", session.home.sessionId), action: hash(`stop-${index}`) };
    const result = await stop.act(f.site, q);
    expect(result.artifacts?.map(a => a.name)).toContain(index < 2 ? "ledger-live.json" : f.record.census!.artifact.name);
    expect(coldCalls).toBe(index < 2 ? 0 : 1);
  }
  expect([...stopped]).toEqual(sessions.map(s => s.home.sessionId));
});

test("migration stop refuses a missing bound provider and an incorrect live-owner list", async () => {
  const f = fixture(), { ports } = boundProviders(f), q = f.request("stop", f.session);
  let compatibleStops = 0, coldCalls = 0;
  ports.stopProvider = { ...ports.stopProvider, async act() { compatibleStops++; throw Error("compatible stop used"); } };
  ports.migrationCold = async () => { coldCalls++; throw Error("cold used"); };
  await expect(providers(ports).get("stop")!.act(f.site, q)).rejects.toThrow();
  expect(compatibleStops).toBe(0);
  const roster = bytes({ sessions: f.record.sessions, jobs: [], external: f.record.external.artifact, writers: f.record.writers.artifact, busy: [] });
  f.record.roster.artifact = ref("roster.json", roster);
  put(join(f.run.directory, f.record.roster.from.action, "act/roster.json"), roster);
  ports.migrationStop = { ...ports.stopProvider, async act() {
    const data = bytes({kind:"live",reading:{owners:[{session:f.session}]}});
    put(join(f.run.directory, q.action, "act/ledger-live.json"), data);
    return { ...ref("claim.json", bytes({})), artifacts: [ref("ledger-live.json",data)] };
  } };
  await expect(providers(ports).get("stop")!.act(f.site, q)).rejects.toThrow();
  expect([compatibleStops,coldCalls]).toEqual([0,0]);
});

test("apply projects each partial stop and the final full census", async () => {
  const second = piSessionId(), third = piSessionId(), f = fixture(true, [second, third], "apply");
  const [first, next, last] = f.run.spec.homes;
  await f.capture("stop", {"ledger-live.json":{kind:"live",reading:{owners:[{session:next.sessionId},{session:last.sessionId}]}}},first.sessionId);
  await f.capture("stop", {"ledger-live.json":{kind:"live",reading:{owners:[{session:last.sessionId}]}}},next.sessionId,false,1);
  const final = {version:1,strictness:"migration",unknown:0,busy:[],tiedBrokers:[],homes:f.run.spec.homes.map(home=>({...home,owner:null})),
    final:f.run.spec.homes.map(home=>({session:home.sessionId}))};
  await f.capture("stop", {"census-1234567890abcdef.json":final},last.sessionId,false,2);
  expect(f.run.targets[0].history.map(entry=>entry.result?.kind)).toEqual(["success","success","success"]);
});

test.each(["trial", "apply"] as const)("%s backup checks the fixed fence as well as the installer port", async mode => {
  const f = fixture(), at = { run: f.id, action: hash("backup"), slot: "act" };
  const cold = { census: { strictness: "migration" as const, homes: [], writers: f.record.census!.artifact,
    unknown: 0, valid: true, busy: [], turns: [] }, restarters: { strictness: "migration" as const, ok: true as const } };
  let serial = 0;
  const fence = { readback: async () => ({ ...at, slot: `observe-${String(++serial).padStart(32, "0")}` }) } as unknown as SiteFenceIO;
  const state = {spec:{cut:{mode}}} as MigrationState, route = { socket: "/socket", coreId: "core" };
  let extra = 0;
  const port = async () => { extra++; return cold; };
  fixedCold.mockReset().mockResolvedValue(cold);
  await expect(requireColdBeforeBackup(state, f.site, route, fence, at, port)).resolves.toEqual(cold);
  expect(extra).toBe(1);
  expect(fixedCold).toHaveBeenCalledTimes(2);
  expect(fixedCold.mock.calls.map(call => call[1].slot)).toEqual([`observe-${"1".padStart(32, "0")}`, `observe-${"2".padStart(32, "0")}`]);
  fixedCold.mockReset().mockResolvedValue({ ...cold, census: { ...cold.census, unknown: 1 } });
  await expect(requireColdBeforeBackup(state, f.site, route, fence, at, port)).rejects.toThrow();
  expect(extra).toBe(1);
  fixedCold.mockReset().mockResolvedValue(cold);
  await expect(requireColdBeforeBackup(state, f.site, route, fence, at, async () => ({ ...cold, restarters: { strictness: "migration", ok: false, reason: "unsafe" } }))).rejects.toThrow();
  fixedCold.mockReset().mockResolvedValueOnce(cold).mockResolvedValueOnce({ ...cold, census: { ...cold.census, unknown: 1 } });
  await expect(requireColdBeforeBackup(state, f.site, route, fence, at, port)).rejects.toThrow();
});

test("migration publication recognizes a verified peer before any restart", async () => {
  const f = fixture(), machine = randomUUID(), action = hash("verify");
  f.ports.cut = {
    id: "ledger-v15", mode: "apply", attempt: randomUUID(), approval: d, scope: d, release: d, old: { [f.machine]: d, [machine]: d },
    helperManifestSha256:'a'.repeat(64),helper:helperPins([f.machine,machine],d), policy: d, window: { start: 1, end: 2 }, environment: "isolated"
  };
  const intent = { target: machine, step: "verify" as const, action };
  const peer = { target: machine, next: "resume" as const, history: [{ intent, revision: 1, nonce: randomUUID(), ordinal: 0, intentAt: 1,
    result: { ...intent, kind: "success" as const, digest: d } }] };
  f.run.targets = [...f.run.targets, peer];
  const bindings = await f.ports.peerBindings(f.run);
  const proof = { ...f.record.proof, from: { ...f.record.proof.from, action } };
  f.ports.peerBindings = async () => ({ ...bindings, peers: [{ machine, outcome: "installed", proof, beforeSha256: d }] });
  await expect(f.plan("install")).resolves.toMatchObject({ inputs: { publication: { peers: [{ machine, outcome: "installed", proof }] } } });
  peer.history = [];
  await expect(f.plan("install")).rejects.toThrow();
});


test("only a partial trial stop may report the exact remaining live owners instead of a cold census", async () => {
  const other = piSessionId();
  const partial = fixture(true, other);
  await partial.capture("stop", { "ledger-live.json": { kind: "live", reading: { owners: [{ session: partial.session }] } } }, other);
  const drift = fixture(true, other);
  await drift.capture("stop", { "ledger-live.json": { kind: "live", reading: { owners: [{ session: other }] } } }, other, true);
  const final = fixture(true);
  await final.capture("stop", { "ledger-live.json": { kind: "live", reading: { owners: [] } } }, final.session, true);
  const cold = fixture(true);
  await cold.capture("stop", { "census-1234567890abcdef.json": { version: 1, strictness: "migration", unknown: 0, busy: [],
    tiedBrokers: [], homes: [{ ...cold.run.spec.homes[0], owner: null }], final: [{ session: cold.session }] } }, cold.session);
});

test.each(['trial','apply'] as const)('keeps the %s launch proof separate from the capability sent to pause',async mode=>{
  const f=fixture(true,undefined,mode),r=f.record,writers={sessions:[]},external={entries:[]};
  const roster={sessions:r.sessions,jobs:[],external:ref('external.json',bytes(external)),writers:ref(r.writers.artifact.name,bytes(writers)),busy:[]};
  const launch={run:f.id},capability={stage:ref('proof.json',bytes(launch))};
  await f.capture('stage',{'roster.json':roster,'external.json':external,[r.writers.artifact.name]:writers,
    'proof.json':launch,'legacy-capability.json':capability,'prior-tree.json':{}});
  const record=readSiteRecord(f.run,f.machine)!;
  const plan=await planSite(f.run,f.action('pause'),f.site,f.pins,record,f.ports);
  expect(plan.inputs).toMatchObject({stage:{artifact:capability.stage},proof:{from:record.stage.from,artifact:ref('legacy-capability.json',bytes(capability))}});
});
