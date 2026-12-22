import type { Ref } from "./deploy-site-ref";
export type { Ref } from "./deploy-site-ref";
import {inertNotice} from './deploy-legacy-shim';
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { artifactPath, canonicalJson, encodeReceipt, encodeRequest, parseReceipt, parseRequest, parseSession, strictFleetJson, type Roster } from "./deploy-wire";
import { managedReadback, privateBytes, privateDirectory, publishEvidence, validJob } from "./fleet-observe";
import { pinExpected } from "./fleet-evidence";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Peer } from "./contracts";
import type { PlatformIndex } from "./deploy-stage";
import type { PinnedCoreRoute } from "./deploy-inhibit";
import type { Artifact, Check, Job, Phase, Provider, Request, Session, Site, Stage, WireReceipt } from "./deploy-wire";
import type { FleetRun, Home } from "./fleet-record";
import type { Action } from "./fleet-order";
import type { ExpectedEffect } from "./fleet-evidence";
import { requireMigrationQuiet } from "./deploy-roster";
import { requireMigrationRestarters } from "./deploy-inhibit";
import type { Cold, Cut, MigrationJournal, MigrationPin, SitePipeline } from "./deploy-driver";
import { workerFor, presenceBuild } from "./fleet-record";
import { createProductionPauseBindings, pauseProof, preflightProvider, sessionDigest, verifyPauseStage } from "./deploy-preflight";
import { restartArtifacts, restartProvider, restartSelectionSha256, parseRestartInputs } from "./deploy-supervisor";
import { adoptionProvider, adoptionSelectionDigest, createProductionHealthProvider, parseLaunchEvidence, checkPeerBindings } from "./deploy-health";
import { createProductionInstalledVerifier } from "./deploy-installed";
import { createProductionInstallProvider } from "./deploy-install";
import { readInputs } from "./deploy-action";
import { parsePauseInputs, pauseProvider, stopProvider, withPauseInputs } from "./deploy-pause";
import { assertQuiet } from "./deploy-roster";
import { parseReplacements } from "./deploy-replacements";
import { resumeProvider, finishProvider } from "./deploy-restore";
import { productionSiteFence, type SiteFenceIO } from "./deploy-ledger-site-evidence";
import type { MigrationState } from "./fleet-migration";

/** The installer check supplements, never replaces, the closed-fence check. */
export async function requireColdBeforeBackup(state: MigrationState, site: Site, route: PinnedCoreRoute,
  fence: SiteFenceIO, at: Ref["from"], port: Cold): ReturnType<Cold> {
  const seal = canonicalJson({ site, route, at });
  const fixed = productionSiteFence(state, site, route, fence, state.spec.cut.mode);
  const used = new Set([at.slot]);
  const read = async () => {
    const fresh = await fence.readback(at);
    check(fresh.run === at.run && fresh.action === at.action && /^observe-[a-f0-9]{32}$/.test(fresh.slot) && !used.has(fresh.slot));
    used.add(fresh.slot);
    const proof = await fixed.cold(site, fresh);
    requireMigrationQuiet(proof.census);
    requireMigrationRestarters(proof.restarters);
    check(canonicalJson({ site, route, at }) === seal);
    return proof;
  };
  await read();
  const supplemental = await port(site, at);
  requireMigrationQuiet(supplemental.census);
  requireMigrationRestarters(supplemental.restarters);
  check(canonicalJson({ site, route, at }) === seal);
  return read();
}

type Pin = Stage["node"];
type Selection = Pick<Session, "provider" | "model" | "thinking">;
type PeerBindings = { peers: readonly Peer[]; routes: readonly Peer[]; policySha256: string | null };
export type PreflightInputs = {
  activeCli: string;
  archivePath: string;
  activeSha256: string;
  pi: string;
  loader: string;
  loaderSha256: string;
  route: PinnedCoreRoute;
  peerCores: Record<MachineId, string>;
  policySha256: string;
  configSha256: string;
  roster: Record<MachineId, string>;
  compatibility: PlatformIndex["compatibility"];
  successor: boolean
};
export type PauseInputs = { roster: Ref; external: Ref; writers: Ref; proof: Ref; stage: Ref; pauseAction: string };
export type InstallInputs = {
  version: 1;
  archiveSha256: string;
  stage: Ref;
  node: Ref;
  priorTree: Ref;
  approval: Ref;
  manifest: Ref;
  platforms: Ref;
  roster: Ref;
  inhibition: { prior: Ref; journal: Ref | null };
  prior?: { journal: Ref; observation: Ref };
  strictness: "compatible" | "migration";
  route: PinnedCoreRoute;
  shimSha256: string;
  before: { unit: string | null; shim: string | null; launcher: string | null; link: string | null; pointer: string | null; tree: string };
  peers?: readonly { machine: MachineId; outcome: "installed" | "held" | "unknown"; proof: Ref | null; beforeSha256: string }[];
  mac?: { policySha256: string; configSha256: string };
};
export type RestartInputs = {
  version: 1;
  generation: number;
  sessions: Session[];
  selection: Selection;
  census: Ref;
  pi: Pin;
  core: PinnedCoreRoute;
  expectedBuild: string;
  settingsSha256: string;
  selectionSha256: string;
  strict: "compatible" | "migration"
};
export type InstalledInputs = {
  version: 1;
  generation: number;
  archiveSha256: string;
  workerSha256: string;
  releaseSha256: string;
  build: string;
  piVersion: string;
  homes: readonly Home[];
  installedRoot: string;
  manifest: Ref;
  releaseManifest: Ref;
  pointer: Pin;
  shim: Pin;
  launcher: Pin;
  service: Pin;
  settings: Pin;
  node: Pin;
  cli: { path: string }
};
export type HealthInputs = { version: 1; generation: number; settings: Pin; jobs: readonly Job[]; eligiblePeers: readonly string[] };
export type AdoptionInputs = {
  version: 1;
  generation: number;
  build: string;
  pi: string;
  roster: Ref;
  writers: Ref;
  launch: Ref | null;
  mode: "session" | "final";
  strictness: "compatible" | "migration";
  settings: Pin;
  brokerSha256: string;
  adopted: readonly { session: string; pid: number; birth: string; launch: Ref }[]
};
type Replacements = {
  version: 1;
  run: string;
  action: string;
  replacements: readonly {
    kind: "launchd" | "systemd-service" | "systemd-timer"; id: string; priorSha256: string; newSha256: string;
  }[]
};
type LaunchEvidence = import("./deploy-health").LaunchEvidence;
export type SitePins = {
  preflight: PreflightInputs;
  stage: Stage;
  node: Ref;
  approval: Ref;
  manifest: Ref;
  platforms: Ref;
  before: InstallInputs["before"];
  installed: Pick<InstalledInputs, "installedRoot" | "pointer" | "shim" | "launcher" | "service" | "cli" | "piVersion">;
  pi: Pin;
  brokerSha256: string;
  priorGeneration: number;
  servicesGeneration: number;
  rosterGeneration: number;
  normalGeneration: number;
};
export type SiteRecord = {
  roster: Ref;
  external: Ref;
  writers: Ref;
  proof: Ref;
  stage: Ref;
  priorTree: Ref;
  sessions: Session[];
  jobs: readonly Job[];
  journal?: Ref;
  census?: Ref;
  replacements?: Ref;
  launches: Record<string, { ref: Ref; owner: { pid: number; birth: string } }>;
  terminals: Record<string, string>;
};
export type SitePorts = {
  cut?: Cut;
  workerFor(run: Pick<FleetRun, "spec">, machine: MachineId): string;
  presenceBuild(build: FleetRun["spec"]["build"] | string): string;
  sessionDigest(sessions: readonly Session[]): string;
  restartSelectionSha256(session: string, selection: Selection): string;
  adoptionSelectionDigest(sessions: readonly Session[], sessionId?: string): string;
  parseLaunchEvidence(value: unknown): LaunchEvidence;
  stageProofRef(run: FleetRun, q: Request, stage: Ref): Promise<Ref>;
  pauseProof(run: FleetRun, q: Request, stage: Ref): Ref | Promise<Ref>;
  pauseJournal(run: FleetRun, q: Request): Promise<Ref | null>;
  cancelled(run: FleetRun, q: Request): Promise<boolean>;
  cleanup(run: FleetRun, site: Site): Promise<void>;
  checkPeerBindings(expected: PeerBindings, actual: PeerBindings): boolean;
  peerBindings(run: FleetRun): Promise<{ expected: PeerBindings; actual: PeerBindings; peers: NonNullable<InstallInputs["peers"]> }>;
  eligiblePeers(run: FleetRun, machine: MachineId): Promise<readonly string[]>;
  parseReplacements(bytes: Buffer, run: string, action: string): Replacements;
  restoreExpected(run: FleetRun, action: Action, record: SiteRecord): Promise<ExpectedEffect>;
  serviceInputs(run: FleetRun, action: Action, record: SiteRecord): Promise<unknown>;
  authorizeAbort?(run: FleetRun, failed: import("./fleet-record").Entry, request: Request | null): Promise<import("./deploy-abort-driver").AbortGuard | null>;
};
export type SitePlan = { inputs: unknown; expected: ExpectedEffect | null };
type CommonSitePorts = Pick<SitePorts, "workerFor" | "presenceBuild" | "sessionDigest" | "restartSelectionSha256" |
  "adoptionSelectionDigest" | "parseLaunchEvidence" | "stageProofRef" | "pauseProof" | "parseReplacements" | "checkPeerBindings">;
// Ledger owns pause settlement and restoration in its root journal. A trial
// has no compatible abort path, publication, activation or service grants.
type LedgerAdapters = {cut?:Cut} & ({ledger:'trial'} | ({ledger:'apply'} & Pick<SitePorts,'peerBindings'|'eligiblePeers'|'serviceInputs'>));
export type SiteAdapters = Omit<SitePorts,keyof CommonSitePorts> | LedgerAdapters;
type BoundPorts = CommonSitePorts & SiteAdapters;
export function bindSitePorts(adapters: SiteAdapters): BoundPorts {
  return { ...adapters, workerFor, presenceBuild, sessionDigest, restartSelectionSha256, adoptionSelectionDigest,
    parseLaunchEvidence, parseReplacements, checkPeerBindings, pauseProof,
    async stageProofRef(run, q, stage) {
      check(q.step === "stage" && q.role === "act" && stage.from.run === run.spec.run && stage.from.action === q.action &&
        stage.from.slot === "act" && stage.artifact.name === "proof.json");
      return structuredClone(stage);
    },
  };
}

const limit = 1048576;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => Buffer.from(canonicalJson(value));
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const digest = /^[a-f0-9]{64}$/;
function check(value: unknown): asserts value { if (!value) throw Error("evidence-conflict"); }
// A descriptor alone is not an origin. Match the whole descriptor in the
// authenticated journal, not a file listing or a digest-to-path cache.
export function migrationPin(run: FleetRun, journal: MigrationJournal, machine: MachineId, ref: Ref): MigrationPin {
  check(ref && ref.artifact && ref.from && run.spec.machines.includes(machine));
  const { artifact, from } = ref;
  check(digest.test(artifact.sha256) && Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0 &&
    /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(artifact.name) && from.run === run.spec.run && digest.test(from.action) &&
    (["act", "in", "inputs"].includes(from.slot) || /^observe-[a-f0-9]{32}$/.test(from.slot)));
  const matches = journal.producers(run).filter(p => p.machine === machine && p.ref.from.action === from.action &&
    p.ref.from.slot === from.slot && p.ref.artifact.name === artifact.name && same(p.ref, ref));
  check(matches.length === 1);
  return structuredClone(matches[0]);
}

export async function readMigrationPin(run: FleetRun, journal: MigrationJournal, machine: MachineId, ref: Ref): Promise<Buffer> {
  const pin = migrationPin(run, journal, machine, ref);
  const bytes = await journal.read(pin);
  check(bytes.length === pin.ref.artifact.bytes && hash(bytes) === pin.ref.artifact.sha256);
  return bytes;
}

function releaseBuild(build: string | readonly string[]): string { return typeof build === "string" ? build : build.join("\n"); }
function selection({ provider, model, thinking }: Session): Selection { return { provider, model, thinking }; }
function succeeded(run: FleetRun, machine: MachineId, step: Phase, session?: string) {
  return run.targets.find(t => t.target === machine)?.history.some(e => e.intent.step === step && e.intent.session === session && e.result?.kind === "success");
}
function adoptedRows(run: FleetRun, target: MachineId, record: SiteRecord): AdoptionInputs["adopted"] {
  return record.sessions.flatMap(({ home: { sessionId: session } }) => {
    if (!succeeded(run, target, "adoption", session)) return [];
    const proof = record.launches[session];
    check(proof);
    return [{ session, ...proof.owner, launch: proof.ref }];
  });
}
function installedJobs(run: FleetRun, record: SiteRecord, ports: BoundPorts, site: Site, node: Pin) {
  const ref = record.replacements;
  check(ref);
  const { replacements } = ports.parseReplacements(savedBytes(run, ref), run.spec.run, ref.from.action);
  const kind = site.role === "hub" ? "launchd" : "systemd-service";
  check(replacements.every(row => row.kind === kind && record.jobs.some(job => job.label === row.id)));
  return record.jobs.map(job => {
    const change = replacements.find(row => row.id === job.label);
    if (!change) return job;
    check(change.priorSha256 === job.definitionSha256);
    return { ...job, node: node.path, definitionSha256: change.newSha256 };
  });
}

/** Build both sides of a grant from saved pins, never the resulting installation. */
export async function planSite(run: FleetRun, action: Action, site: Site, pins: SitePins, record: SiteRecord | null, ports: BoundPorts): Promise<SitePlan> {
  const { spec } = run, { target, step, session } = action, { stage, preflight } = pins;
  check(site.machine === target && (site.role === "hub") === (target === spec.hub) && stage.archiveSha256 === spec.archiveSha256 &&
    stage.workerSha256 === ports.workerFor(run, target) && stage.manifest.artifact.sha256 === stage.workerSha256 && stage.manifest.from.run === spec.run &&
    hash(json(preflight.roster)) === spec.rosterSha256 && !preflight.successor);
  const bootstrap = (spec as FleetRun["spec"] & { bootstrap?: Record<MachineId, Ref["from"]> }).bootstrap;
  if (bootstrap) check(same(bootstrap[target], stage.manifest.from));
  if (step === "preflight" || step === "stage") return { inputs: preflight, expected: null };
  check(record);
  const sessions = record.sessions.map(parseSession), homes = spec.homes.filter(h => h.machine === target);
  check(ports.sessionDigest(sessions) === preflight.roster[target] && sessions.length === homes.length &&
    new Set(sessions.map(s => s.home.sessionId)).size === homes.length && sessions.every(s => homes.some(h => same(h, s.home))));
  const closed = pins.priorGeneration + 2, settings = { path: join(site.agentDir, "settings.json"), sha256: spec.settings[target] };
  const { roster, external, writers, proof, journal, census, priorTree } = record;
  if (step === "pause" || step === "stop") {
    const pauseAction = step === "pause" ? action.operationId : journal?.from.action;
    check(pauseAction);
    const inputs: PauseInputs = { roster, external, writers, proof, stage: record.stage, pauseAction };
    return { inputs, expected: step === "pause" ? { generation: closed, jobs: record.jobs } : { generation: closed } };
  }
  const strictness = ports.cut ? "migration" : "compatible";
  const abort = run.targets.find(t => t.target === target)?.abort;
  check(!ports.cut || ports.cut.mode === "apply" && !abort);
  if (abort) {
    check(!("ledger" in ports));
    const inputs = await ports.serviceInputs(run, action, record);
    check(inputs);
    return { inputs, expected: await ports.restoreExpected(run, action, record) };
  }
  check(journal && census && "serviceInputs" in ports);
  if (step === "install" || step === "verify") {
    const build = releaseBuild(spec.build);
    const observe: InstalledInputs = {
      ...pins.installed, version: 1, generation: closed, archiveSha256: spec.archiveSha256, workerSha256: stage.workerSha256,
      releaseSha256: spec.releaseSha256, build, homes, manifest: stage.manifest, releaseManifest: pins.manifest, settings, node: stage.node
    };
    if (ports.cut) observe.shim = { ...observe.shim, sha256: hash(inertNotice(spec.run)) };
    const launchSha256 = hash(json({ launcher: observe.launcher.sha256, service: observe.service.sha256, node: stage.node.sha256, cli: join(observe.installedRoot, "dist/roam/cli.mjs") }));
    const expected = { generation: closed, filesSha256: stage.workerSha256, pointerSha256: observe.pointer.sha256, shimSha256: observe.shim.sha256, launchSha256 };
    const act: InstallInputs = {
      version: 1, archiveSha256: spec.archiveSha256, stage: stage.manifest, node: pins.node, priorTree, approval: pins.approval,
      manifest: pins.manifest, platforms: pins.platforms, roster, inhibition: { prior: external, journal }, strictness, route: preflight.route,
      shimSha256: pins.installed.shim.sha256, before: pins.before
    };
    check(priorTree.artifact.sha256 === pins.before.tree);
    if (site.role === "hub") {
      const bindings = await ports.peerBindings(run);
      check(ports.checkPeerBindings(bindings.expected, bindings.actual) && (step === "verify" || bindings.expected.policySha256 === preflight.policySha256));
      const boxes = run.targets.filter(t => t.target !== target);
      check(bindings.peers.length === boxes.length && boxes.every(box => {
        const rows = bindings.peers.filter(p => p.machine === box.target);
        if (ports.cut) return rows.length === 1 && rows[0].outcome === "installed" && !!rows[0].proof && succeeded(run, box.target, "verify");
        return rows.length === 1 && (box.next === "done" ? rows[0].outcome === "installed" && !!rows[0].proof : rows[0].outcome === "held");
      }));
      act.peers = bindings.peers;
      act.mac = { policySha256: preflight.policySha256, configSha256: preflight.configSha256 };
    }
    return { inputs: step === "install" ? { version: 1, publication: act, verification: observe } : observe, expected };
  }
  if (step === "resume" || step === "health") {
    const generation = pins.servicesGeneration, jobs = installedJobs(run, record, ports, site, stage.node);
    if (step === "resume") return { inputs: await ports.serviceInputs(run, action, record), expected: { generation, jobs } };
    const inputs: HealthInputs = { version: 1, generation, jobs, settings, eligiblePeers: await ports.eligiblePeers(run, target) };
    return { inputs, expected: { generation } };
  }
  const generation = pins.rosterGeneration, build = ports.presenceBuild(spec.build);
  if (step === "restart" && session) {
    const saved = sessions.find(row => row.home.sessionId === session);
    check(saved && !record.launches[session]);
    const chosen = selection(saved), selectionSha256 = ports.restartSelectionSha256(session, chosen);
    const inputs: RestartInputs = {
      version: 1, generation, sessions, selection: chosen, census, pi: pins.pi, core: preflight.route, expectedBuild: build,
      settingsSha256: settings.sha256, selectionSha256, strict: strictness
    };
    return { inputs, expected: { generation, selectionSha256 } };
  }
  const adopted = adoptedRows(run, target, record), launch = session ? record.launches[session]?.ref : null;
  check(session ? launch && sessions.some(s => s.home.sessionId === session) : adopted.length === sessions.length);
  const adoption: AdoptionInputs = {
    version: 1, generation, build, pi: pins.pi.path, roster, writers, launch: launch ?? null, mode: session ? "session" : "final",
    strictness, settings, brokerSha256: pins.brokerSha256, adopted
  };
  if (step === "finish") return { inputs: { adoption, finish: await ports.serviceInputs(run, action, record) }, expected: { generation: pins.normalGeneration } };
  // A roster without sessions has a site-wide readback, not a synthetic session.
  check(step === "adoption" || step === "restart" && !sessions.length);
  return { inputs: adoption, expected: { generation, selectionSha256: ports.adoptionSelectionDigest(sessions, session) } };
}

function syncDirectory(dir: string) {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function immutable(file: string, bytes: Buffer) {
  if (!lstatSync(file, { throwIfNoEntry: false })) publishEvidence(file, bytes);
  check(privateBytes(file, bytes.length).equals(bytes));
}
function evidenceDir(run: FleetRun, action: string, slot: string) {
  check(digest.test(action) && (slot === "act" || /^observe-[0-9a-f]{32}$/.test(slot)));
  return join(run.directory, slot === "act" ? `${action}.results` : `${action}.${slot}.results`);
}
function savedBytes(run: FleetRun, ref: Ref) {
  check(ref.from.run === run.spec.run && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(ref.artifact.name));
  const data = privateBytes(join(evidenceDir(run, ref.from.action, ref.from.slot), ref.artifact.name), 4 * limit);
  check(data.length === ref.artifact.bytes && hash(data) === ref.artifact.sha256);
  return data;
}
function checkPin(run: FleetRun, action: string, raw: Buffer) {
  const outcome = strictFleetJson(privateBytes(join(run.directory, "inbox", `${action}.outcome`), 1024)) as { digest: string };
  check(outcome.digest === hash(raw));
}
async function captureResults(run: FleetRun, q: Request, channel: Pick<SitePipeline, "ctx" | "route">, effect: string) {
  const { route, ctx: { site } } = channel;
  const slot = q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-", "")}`;
  const result = route ? await route.readReceipt(site, q, slot) : null;
  check(!route || result?.state === "receipt");
  const raw = result?.state === "receipt" ? encodeReceipt(result.receipt) : privateBytes(artifactPath(site, q.run, q.action, slot, "receipt.json"), 65536);
  if (q.role === "act") checkPin(run, q.action, raw);
  else {
    const proof = strictFleetJson(privateBytes(join(run.directory, "inbox", `${q.nonce}.proof`), 1024)) as { read: string; effect: string };
    check(proof.read === hash(raw) && proof.effect === effect);
  }
  const receipt = parseReceipt(raw);
  check(receipt.action === q.action && receipt.machine === q.target && receipt.run === q.run && receipt.nonce === q.nonce &&
    receipt.workerSha256 === q.workerSha256 && receipt.role === q.role && receipt.outcome === "success" && receipt.effectSha256 === effect);
  const dir = evidenceDir(run, q.action, slot);
  privateDirectory(dir);
  let remaining = 64 * limit;
  for (const artifact of receipt.artifacts) {
    check(artifact.bytes <= remaining && artifact.bytes <= 4 * limit);
    remaining -= artifact.bytes;
    const file = join(dir, artifact.name);
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      if (route) {
        const tmp = join(dir, `${randomUUID()}.download`);
        await route.transfer("get", q.run, q.action, slot, artifact, tmp, 4 * limit);
        const data = privateBytes(tmp, artifact.bytes);
        check(data.length === artifact.bytes && hash(data) === artifact.sha256);
        renameSync(tmp, file);
      } else {
        const data = privateBytes(artifactPath(site, q.run, q.action, slot, artifact.name), artifact.bytes);
        check(data.length === artifact.bytes && hash(data) === artifact.sha256);
        immutable(file, data);
      }
    }
    savedBytes(run, { artifact, from: { run: q.run, action: q.action, slot } });
  }
  if (route) syncDirectory(dir);
  immutable(join(run.directory, q.role === "act" ? `${q.action}.receipt` : `${q.action}.${slot}.receipt`), raw);
  return receipt.artifacts.map(artifact => ({ artifact, from: { run: q.run, action: q.action, slot } }));
}

type Delta = Partial<SiteRecord>;
const recorded:ReadonlySet<string> = new Set(["stage", "pause", "stop", "install", "restart"]);
function deltaFile(run: FleetRun, action: string) {
  check(digest.test(action));
  return join(run.directory, `${action}.site`);
}
function storeDelta(run: FleetRun, q: Request, delta: Delta) {
  const data = json({ run: q.run, target: q.target, specSha256: run.specSha256, action: q.action, delta });
  check(data.length <= 4 * limit);
  immutable(deltaFile(run, q.action), data);
}
function authenticateDelta(run: FleetRun, delta: Delta, receipt: WireReceipt) {
  const refs = [delta.stage, delta.proof, delta.roster, delta.writers, delta.external, delta.priorTree, delta.journal, delta.census, delta.replacements];
  for (const ref of refs) if (ref) {
    check(ref.from.run === receipt.run && ref.from.action === receipt.action && ref.from.slot === "act" && receipt.artifacts.some(a => same(a, ref.artifact)));
  }
  if (delta.roster) {
    const roster = strictFleetJson(savedBytes(run, delta.roster)) as Roster;
    check(same(roster.sessions, delta.sessions) && same(roster.jobs, delta.jobs) && same(roster.external, delta.external?.artifact) && same(roster.writers, delta.writers?.artifact));
  }
  if (delta.terminals || delta.launches) {
    const mapping = receipt.artifacts.find(a => a.name === "terminals.json");
    const launches = Object.entries(delta.launches ?? {});
    check(mapping && launches.length === 1);
    const [[session, { ref, owner }]] = launches;
    check(receipt.artifacts.some(a => same(a, ref.artifact)) && ref.from.action === receipt.action);
    const raw = strictFleetJson(savedBytes(run, ref)) as LaunchEvidence;
    check(raw.run === receipt.run && raw.action === receipt.action && raw.session === session && raw.bound.pid === owner.pid && raw.bound.birth === owner.birth &&
      same(delta.terminals, { [raw.terminal.prior]: raw.terminal.new }));
    const map = strictFleetJson(savedBytes(run, { artifact: mapping, from: ref.from }));
    check(same(map, { version: 1, run: raw.run, action: raw.action, terminals: delta.terminals }));
  }
}

/** Rebuild only from this site's folded producers. A partially closed fence also retains its journal. */
export function readSiteRecord(run: FleetRun, machine: MachineId): SiteRecord | null {
  let record: SiteRecord | null = null;
  const site = run.targets.find(t => t.target === machine);
  check(site);
  for (const { intent, result, nonce } of site.history) {
    if (!recorded.has(intent.step) || result?.kind === "unpublished") continue;
    const file = deltaFile(run, intent.action);
    if (result?.kind !== "success" && (intent.step !== "pause" || !lstatSync(file, { throwIfNoEntry: false }))) continue;
    const saved = strictFleetJson(privateBytes(file, 4 * limit)) as { run: string; target: string; specSha256: string; action: string; delta: Delta };
    check(saved.run === run.spec.run && saved.target === machine && saved.specSha256 === run.specSha256 && saved.action === intent.action);
    const { delta } = saved;
    if (result?.kind === "success") {
      const raw = privateBytes(join(run.directory, `${intent.action}.receipt`), 65536);
      checkPin(run, intent.action, raw);
      const receipt = parseReceipt(raw);
      authenticateDelta(run, delta, receipt);
      check(receipt.action === intent.action && receipt.machine === machine && receipt.run === saved.run && receipt.nonce === nonce && receipt.effectSha256 === result.digest);
    }
    if (intent.step === "stage") {
      check(!record && delta.roster && delta.external && delta.writers && delta.proof && delta.stage && delta.priorTree && delta.sessions && delta.jobs);
      if (run.spec.version === 3) check(delta.proof.artifact.name === "legacy-capability.json" &&
        delta.stage.artifact.name === "proof.json" && same(delta.proof.from, delta.stage.from));
      record = {
        roster: delta.roster, external: delta.external, writers: delta.writers, proof: delta.proof, stage: delta.stage, priorTree: delta.priorTree,
        sessions: delta.sessions.map(parseSession), jobs: delta.jobs, launches: {}, terminals: {}
      };
    } else {
      check(record);
      if (delta.journal) record.journal = delta.journal;
      if (delta.census) record.census = delta.census;
      if (delta.replacements) record.replacements = delta.replacements;
      for (const [session, launch] of Object.entries(delta.launches ?? {})) {
        check(session === intent.session && launch.ref.from.action === intent.action && !record.launches[session]);
        record.launches[session] = launch;
      }
      for (const [prior, current] of Object.entries(delta.terminals ?? {})) {
        check(!Object.hasOwn(record.terminals, prior) && !Object.values(record.terminals).includes(current));
        record.terminals = { ...record.terminals, [prior]: current };
      }
    }
  }
  return record;
}
// Stop samples before each signal and twice after drain. Only complete, agreeing
// transcript pins can be passed on. Random basenames encode no chronology.
function stoppedCensus(run: FleetRun, q: Request, refs: Ref[], cut?: Cut): Ref {
  const homes = run.spec.homes.filter(h => h.machine === q.target);
  let selected: Ref | undefined, pins: unknown;
  for (const ref of refs.filter(r => /^census-[a-f0-9]{16}\.json$/.test(r.artifact.name)).sort((a, b) => a.artifact.name.localeCompare(b.artifact.name))) {
    const data = strictFleetJson(savedBytes(run, ref)) as { version: number; strictness: string; unknown: number; busy: unknown[]; homes: Home[]; tiedBrokers: unknown[]; final: { session: string }[] };
    if (data.version !== 1 || data.strictness !== (cut ? "migration" : "compatible") ||
      cut && (data.unknown !== 0 || data.busy.length) || data.tiedBrokers.length || data.final.length !== homes.length ||
      data.homes.length !== homes.length || !homes.every(h => data.final.some(p => p.session === h.sessionId) && data.homes.some(row => same(row, { ...h, owner: null })))) continue;
    check(!selected || same(pins, data.final));
    selected ??= ref;
    pins = data.final;
  }
  check(selected);
  return selected;
}
async function project(run: FleetRun, q: Request, refs: Ref[], ports: BoundPorts): Promise<Delta> {
  function find(name: string): Ref {
    const ref = refs.find(r => r.artifact.name === name);
    check(ref);
    return ref;
  }
  switch (q.step) {
    case "stage": {
      const stage = find("proof.json"), roster = find("roster.json"), priorTree = find("prior-tree.json");
      const value = strictFleetJson(savedBytes(run, roster)) as Roster;
      const external = find(value.external.name), writers = find(value.writers.name);
      check(same(external.artifact, value.external) && same(writers.artifact, value.writers) && value.jobs.every(validJob));
      const launch = await ports.stageProofRef(run, q, stage);
      check(same(launch, stage));
      const proof = ports.cut ? find("legacy-capability.json") : launch;
      check(same(proof.from, stage.from));
      return { stage, proof, roster, priorTree, external, writers, jobs: value.jobs, sessions: value.sessions.map(parseSession) };
    }
    case "pause": return { journal: find("journal.json") };
    case "stop": {
      if (ports.cut) {
        const previous = run.targets.find(t => t.target === q.target)!.history.filter(e => e.revision < q.revision &&
          e.intent.step === "stop" && e.result?.kind === "success").map(e => e.intent.session);
        const saved = run.spec.homes.filter(h => h.machine === q.target);
        check(q.session && saved.some(h => h.sessionId === q.session) && !previous.includes(q.session));
        const remaining = saved.filter(h => h.sessionId !== q.session && !previous.includes(h.sessionId));
        if (remaining.length) {
          const live = strictFleetJson(savedBytes(run, find("ledger-live.json"))) as {
            kind:string; reading:{owners:{session:string}[]};
          };
          check(live.kind === "live" && live.reading.owners.length === remaining.length &&
            remaining.every(h => live.reading.owners.some(o => o.session === h.sessionId)) &&
            !refs.some(r => r.artifact.name === "ledger-cold.json"));
          return {};
        }
      }
      return { census: stoppedCensus(run, q, refs, ports.cut) };
    }
    case "install": return { replacements: find("replacements.json") };
    case "restart": {
      const record = readSiteRecord(run, q.target);
      check(record);
      if (!q.session && !record.sessions.length) return {};
      const index = record.sessions.findIndex(s => s.home.sessionId === q.session), saved = record.sessions[index];
      check(saved && q.session);
      const ref = find(`launch-${index}.json`), evidence = ports.parseLaunchEvidence(strictFleetJson(savedBytes(run, ref)));
      const { prior, new: current } = evidence.terminal;
      check(evidence.run === q.run && evidence.action === q.action && evidence.session === q.session && prior === saved.terminal &&
        evidence.cwd === saved.cwd && same(evidence.selection, selection(saved)) && !Object.hasOwn(record.terminals, prior) && !Object.values(record.terminals).includes(current));
      const terminals = { [prior]: current };
      check(same(strictFleetJson(savedBytes(run, find("terminals.json"))), { version: 1, run: q.run, action: q.action, terminals }));
      return { terminals, launches: { [q.session]: { ref, owner: { pid: evidence.bound.pid, birth: evidence.bound.birth } } } };
    }
    default: return {};
  }
}

/** The join supplies the request codec that includes inputsSha256. Older grants fail closed. */
export function deploySite(initial: FleetRun, channel: Pick<SitePipeline, "ctx" | "route">, approved: SitePins, ports: BoundPorts): SitePipeline {
  const { ctx, route } = channel, { site } = ctx, pins = structuredClone(approved);
  const machine = site.machine, spec = json(initial.spec), cut = structuredClone(ports.cut);
  check(initial.spec.machines.includes(machine) && initial.specSha256 === hash(spec) && same(pins.stage, ctx.stage));
  if ("ledger" in ports) check(ports.ledger === cut?.mode && initial.spec.version === 3 && same(initial.spec.cut,cut));
  function bound(run: FleetRun, target: MachineId) {
    check(same(cut ?? null, ports.cut ?? null) && target === machine && run.directory === initial.directory && run.specSha256 === initial.specSha256 && same(pins.stage, ctx.stage));
    immutable(join(run.directory, `${machine}.pins`), json({ specSha256: run.specSha256, machine, pins }));
  }
  function paths(run: FleetRun, action: string) {
    check(digest.test(action));
    return { document: join(run.directory, `${action}.inputs`), expected: join(run.directory, `${action}.plan`) };
  }
  return {
    ...channel, cut,
    ...("ledger" in ports ? {} : {cancelled: ports.cancelled}),
    async authorizeAbort(run, failed, request) {
      bound(run, machine);
      if ("ledger" in ports || !ports.authorizeAbort || ports.cut || failed.intent.target!==machine ||
          !run.targets.find(target=>target.target===machine)?.history.some(entry=>same(entry,failed))) return null;
      return ports.authorizeAbort(run,failed,request);
    },
    async restoreInputs(run, failed, action) {
      bound(run, action.target);
      const target=run.targets.find(row=>row.target===machine), record=readSiteRecord(run,machine);
      check(!("ledger" in ports) && !ports.cut && record && target && failed.intent.target===machine && target.history.some(entry=>same(entry,failed)) &&
        failed.result?.kind==="failed" && ["pause","stop"].includes(failed.intent.step) && action.step==="resume");
      const input=await ports.serviceInputs(run,action,record), effect=await ports.restoreExpected(run,action,record);
      check(input && effect);
      const data=json(input), {document,expected}=paths(run,action.operationId);
      check(data.length<=limit);
      immutable(document,data); immutable(expected,json(effect));
      return hash(data);
    },
    async inputsSha256(run, action) {
      bound(run, action.target);
      const { document, expected } = paths(run, action.operationId);
      const plan = await planSite(run, action, site, pins, readSiteRecord(run, machine), ports);
      check(plan.inputs);
      const bytes = json(plan.inputs);
      check(bytes.length <= limit);
      immutable(document, bytes);
      immutable(expected, json(plan.expected));
      return hash(bytes);
    },
    async upload(run, q) {
      bound(run, q.target);
      const { document, expected } = paths(run, q.action);
      const data = privateBytes(document, limit), inputsSha256 = hash(data);
      check(q.run === run.spec.run && q.role === "act" && q.workerSha256 === pins.stage.workerSha256 && q.specSha256 === run.specSha256 &&
        q.input.name === "spec.json" && q.input.sha256 === q.specSha256 && q.input.bytes === spec.length &&
        (q as Request & { inputsSha256?: string | null }).inputsSha256 === inputsSha256);
      if (q.step === "pause") {
        const inputs = strictFleetJson(data) as PauseInputs;
        check(inputs.pauseAction === q.action && same(inputs.proof, await ports.pauseProof(run, q, inputs.stage)));
      }
      const effect = strictFleetJson(privateBytes(expected, limit)) as ExpectedEffect | null;
      if (effect) pinExpected(run.directory, q, effect);
      const inputs = { name: "inputs.json", sha256: inputsSha256, bytes: data.length };
      if (route) {
        await route.transfer("put", q.run, q.action, "in", q.input, join(run.directory, "spec.json"), limit);
        await route.transfer("put", q.run, q.action, "inputs", inputs, document, limit);
      } else {
        check(join(site.runDir, q.run) === run.directory);
        const dir = join(run.directory, q.action);
        privateDirectory(dir);
        for (const [slot, name, bytes] of [["in", q.input.name, spec], ["inputs", inputs.name, data]] as const) {
          const parent = join(dir, slot);
          privateDirectory(parent, true);
          publishEvidence(join(parent, name), bytes);
        }
      }
    },
    async capture(run, q, event) {
      bound(run, q.target);
      check(q.action === event.action && event.target === machine && q.run === run.spec.run);
      if (event.kind !== "success") {
        if (!("ledger" in ports) && q.step === "pause" && event.kind !== "unpublished") {
          const journal = await ports.pauseJournal(run, q);
          if (journal) {
            check(journal.from.action === q.action && journal.from.run === q.run && journal.from.slot === "act" && journal.artifact.name === "journal.json");
            storeDelta(run, q, { journal });
          }
        }
        return;
      }
      try {
        const { job } = await managedReadback(run.directory).read(q.target, q.action, q.intentAt);
        await captureResults(run, { ...q, role: "observe", nonce: job }, channel, event.digest);
        const refs = await captureResults(run, q, channel, event.digest);
        if (recorded.has(q.step)) storeDelta(run, q, await project(run, q, refs, ports));
        if (!("ledger" in ports) && q.step === "stage") {
          if (route) await ports.cleanup(run, ctx.site);
          else cleanupStage(ctx.site, q.run);
        }
      } catch { return "hold"; }
    },
  };
}

const ownedName = /^(?:\.tmp-[0-9a-f]{64}-[0-9a-f]{32}|\.probe-[A-Za-z0-9]{6})$/;
function ownerDir(site: Site, run: string) {
  check(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(run) && site.runDir === join(site.root, "roam/deploy/runs"));
  return join(site.runDir, run, "stage-owners");
}
function identity(path: string) {
  const st = lstatSync(path, { bigint: true });
  check(st.isDirectory() && realpathSync(path) === path && Number(st.uid) === process.getuid?.() && (Number(st.mode) & 0o7777) === 0o700);
  return { dev: String(st.dev), ino: String(st.ino), birth: String(st.birthtimeNs) };
}
/** Called only by the exclusive creator, before it populates a temporary tree. */
export function stageOwner(site: Site, run: string, name: string): void {
  check(ownedName.test(name));
  const dir = ownerDir(site, run), base = join(site.root, "roam/deploy/staged"), path = join(base, name);
  const parent = identity(base), tree = identity(path);
  check(parent.dev === tree.dev && !readdirSync(path).length);
  const owners = join(site.root, "roam/deploy/stage-owners");
  const marker = json({ run, machine: site.machine, name, parent, tree });
  privateDirectory(owners);
  immutable(join(owners, hash(json({ parent, tree }))), marker);
  privateDirectory(dir);
  immutable(join(dir, name), marker);
}
/** Call on the owning site after producer exit. Never infer ownership from a glob or age. */
export function cleanupStage(site: Site, run: string): number {
  const dir = ownerDir(site, run), base = join(site.root, "roam/deploy/staged");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return 0;
  identity(dir);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!ownedName.test(name)) continue;
    const path = join(base, name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    const marker = privateBytes(join(dir, name), 4096);
    const parent = identity(base), tree = identity(path);
    if (tree.dev !== parent.dev || !marker.equals(json({ run, machine: site.machine, name, parent, tree }))) continue;
    const owner = join(site.root, "roam/deploy/stage-owners", hash(json({ parent, tree })));
    if (!privateBytes(owner, 4096).equals(marker)) continue;
    check(same(identity(base), parent) && same(identity(path), tree));
    rmSync(path, { recursive: true });
    removed++;
  }
  if (removed) syncDirectory(base);
  return removed;
}

export type ProductionProviderDependencies = {
  install: import("./deploy-install").ProductionInstallDependencies;
  pause(site: Site, q: Request): import("./deploy-preflight").PauseBindingDependencies;
  restart: Omit<import("./deploy-supervisor").RestartPorts, "readInputs">;
  health: import("./deploy-health").HealthDependencies;
  finalAdoption(site: Site, q: Request): Promise<Check>;
  migrationCold?: Cold;
  /** Journal-bound per-session migration stop; never substitute the compatible drain. */
  migrationStop?: Provider;
};
export function productionProviders(deps: ProductionProviderDependencies): ReadonlyMap<Phase, Provider> {
  const migration=deps.install.migration;
  const verifier = createProductionInstalledVerifier(deps.install.verification,migration?.record.run).verifyProvider;
  const registry = new Map(providers({
    preflightProvider, pauseProvider, stopProvider, withPauseInputs,
    pauseBindings(site, q) {
      let pause = q;
      if (q.step !== "pause" || q.role !== "act") {
        const inputs = readInputs(site, q, parsePauseInputs);
        pause = parseRequest(privateBytes(artifactPath(site, q.run, inputs.pauseAction, "act", "request.json"), 65536));
        check(pause.step === "pause" && pause.role === "act" && pause.run === q.run && pause.target === q.target &&
          pause.specSha256 === q.specSha256 && pause.workerSha256 === q.workerSha256 && same(inputs, readInputs(site, pause, parsePauseInputs)));
        if (q.step === "pause") check(encodeRequest({ ...pause, role: q.role, nonce: q.nonce }).equals(encodeRequest(q)));
        else check(q.step === "stop");
      }
      const binding = createProductionPauseBindings(site, pause, deps.pause(site, q));
      return { ...binding, verifyStage: (target: Site) => verifyPauseStage(target, pause) };
    },
    installProvider: createProductionInstallProvider(deps.install), verifyProvider: verifier,
    restartProvider, restartPorts: { ...deps.restart, readInputs },
    healthProvider: createProductionHealthProvider(deps.health), adoptionProvider, emptyRestart: adoptionProvider,
    resumeProvider, finishProvider, finalAdoption: deps.finalAdoption,
    readInputs, parsePauseInputs, assertQuiet, parseRestartInputs, restartArtifacts, migrationCold: deps.migrationCold, migrationStop: deps.migrationStop,
  }));
  const stop = registry.get("stop")!;
  const compatible = (site: Site, q: Request) => {
    check(q.target === site.machine && q.input.name === "spec.json" && q.input.sha256 === q.specSha256);
    const data = privateBytes(artifactPath(site, q.run, q.action, "in", q.input.name), limit);
    check(data.length === q.input.bytes && hash(data) === q.specSha256);
    const spec = strictFleetJson(data) as { version?: unknown };
    check(data.equals(json(spec)));
    if (spec.version === 3) throw Error("migration-stop-unavailable");
    check(spec.version === 2);
  };
  registry.set("stop", {
    async act(site, q) { compatible(site, q); return stop.act(site, q); },
    async observe(site, q, nonce) { compatible(site, q); return stop.observe(site, q, nonce); },
  });
  return registry;
}

export type ReadInputs = <T>(site: Site, q: Request, parse: (value: unknown) => T) => T;
export type ProviderPorts<P, R> = {
  migrationCold?: Cold;
  migrationStop?: Provider;
  withPauseInputs<T>(ports: P, work: () => Promise<T>): Promise<T>;
  pauseBindings(site: Site, q: Request): P;
  restartProvider(ports: R): Provider;
  restartPorts: R;
  preflightProvider: Provider;
  pauseProvider: Provider;
  stopProvider: Provider;
  installProvider: Provider;
  verifyProvider: Provider;
  resumeProvider: Provider;
  healthProvider: Provider;
  emptyRestart: Provider;
  adoptionProvider: Provider;
  finishProvider: Provider;
  finalAdoption(site: Site, q: Request): Promise<Check>;
  readInputs: ReadInputs;
  parsePauseInputs(value: unknown): PauseInputs;
  assertQuiet: typeof import("./deploy-roster").assertQuiet;
  parseRestartInputs(value: unknown): RestartInputs;
  restartArtifacts(site: Site, q: Request, saved: readonly Session[]): Artifact[];
};
/** Authenticate the entire document first. Project only the side requested by a bound provider. */
export function providerInputs(read: ReadInputs, part: "finish" | "adoption"): ReadInputs {
  return (site, q, parse) => read(site, q, value => {
    if (q.step !== "finish") return parse(value);
    check(value && typeof value === "object" && Object.keys(value).sort().join() === "adoption,finish");
    return parse((value as Record<string, unknown>)[part]);
  });
}

/** Construct this registry in each authenticated job, with site-specific bindings. */
export function providers<P, R>(ports: ProviderPorts<P, R>): ReadonlyMap<Phase, Provider> {
  for (const method of [ports.parsePauseInputs, ports.assertQuiet, ports.withPauseInputs, ports.pauseBindings, ports.restartProvider,
  ports.finalAdoption, ports.readInputs, ports.parseRestartInputs, ports.restartArtifacts]) check(typeof method === "function");
  const launcher = ports.restartProvider(ports.restartPorts);
  for (const provider of [ports.preflightProvider, ports.pauseProvider, ports.stopProvider, ports.installProvider, ports.verifyProvider, ports.resumeProvider,
  ports.healthProvider, launcher, ports.emptyRestart, ports.adoptionProvider, ports.finishProvider]) {
    check(typeof provider?.act === "function" && typeof provider.observe === "function");
  }
  const fenced = (provider: Provider): Provider => ({
    act: async (site, q) => {
      const migration = q.step === "stop" && !!ports.migrationCold;
      const chosen = migration ? ports.migrationStop : provider;
      check(chosen);
      const act = async () => {
        const claim = await chosen.act(site, q);
        if (q.step === "pause") {
          const name = "journal.json", data = privateBytes(artifactPath(site, q.run, q.action, "act", name), limit);
          return { ...claim, artifacts: [...(claim.artifacts ?? []), { name, bytes: data.length, sha256: hash(data) }] };
        }
        // Stop can produce intermediate samples. Return one explicit post-stop census.
        const { roster, writers, external } = ports.readInputs(site, q, ports.parsePauseInputs);
        const { from, artifact } = roster;
        check(from.run === q.run && artifact.name === "roster.json");
        const data = privateBytes(artifactPath(site, q.run, from.action, from.slot, artifact.name), limit);
        check(data.length === artifact.bytes && hash(data) === artifact.sha256);
        const saved = strictFleetJson(data) as Roster;
        check(same(saved.external, external.artifact) && same(saved.writers, writers.artifact));
        const at = { run: q.run, action: q.action, slot: "act" };
        if (ports.migrationCold) {
          check(new Set(saved.sessions.map(row => row.home.sessionId)).size === saved.sessions.length &&
            (saved.sessions.length ? !!q.session && saved.sessions.some(row => row.home.sessionId === q.session) : !q.session));
          const live = (claim.artifacts ?? []).filter(a => a.name === "ledger-live.json");
          const cold = (claim.artifacts ?? []).filter(a => a.name === "ledger-cold.json");
          check(live.length <= 1 && cold.length <= 1 && !(live.length && cold.length));
          if (live.length) {
            check(q.session && !cold.length);
            const bytes = privateBytes(artifactPath(site, q.run, q.action, "act", live[0].name), limit);
            check(bytes.length === live[0].bytes && hash(bytes) === live[0].sha256);
            const evidence = strictFleetJson(bytes) as { kind: string; reading: { owners: { session: string }[] } };
            check(evidence.kind === "live" && Array.isArray(evidence.reading?.owners));
            const ids = evidence.reading.owners.map(owner => owner.session);
            check(ids.length > 0 && ids.length < saved.sessions.length && new Set(ids).size === ids.length &&
              !ids.includes(q.session) && ids.every(id => saved.sessions.some(row => row.home.sessionId === id)));
            return claim;
          }
          if (q.session) check(cold.length === 1);
          const { census, restarters } = await ports.migrationCold(site, at);
          requireMigrationQuiet(census);
          requireMigrationRestarters(restarters);
          check(census.homes.length === saved.sessions.length && saved.sessions.every(s => census.homes.some(h => same(h, { ...s.home, owner: null }))));
          return { ...claim, artifacts: [...(claim.artifacts ?? []), census.writers] };
        }
        const quiet = await ports.assertQuiet(site, saved, { external: external.from, writers: writers.from }, at, "compatible");
        check(quiet.strictness === "compatible");
        return { ...claim, artifacts: [...(claim.artifacts ?? []), quiet.writers] };
      };
      return migration ? act() : ports.withPauseInputs(ports.pauseBindings(site, q), act);
    },
    observe: async (site, q, nonce) => {
      const migration = q.step === "stop" && !!ports.migrationCold;
      const chosen = migration ? ports.migrationStop : provider;
      check(chosen);
      return migration ? chosen.observe(site, q, nonce) : ports.withPauseInputs(ports.pauseBindings(site, q), () => chosen.observe(site, q, nonce));
    },
  });
  const restart: Provider = {
    async act(site, q) {
      if (!q.session) return ports.emptyRestart.act(site, q);
      const { sessions } = ports.readInputs(site, q, ports.parseRestartInputs);
      const claim = await launcher.act(site, q);
      const artifacts = ports.restartArtifacts(site, q, sessions);
      check(artifacts.length === 2 && same(claim.artifacts, artifacts));
      return claim;
    },
    observe: (site, q, nonce) => (q.session ? launcher : ports.emptyRestart).observe(site, q, nonce),
  };
  const finish: Provider = {
    async act(site, q) {
      check((await ports.finalAdoption(site, q)).ok);
      return ports.finishProvider.act(site, q);
    },
    observe: (site, q, nonce) => ports.finishProvider.observe(site, q, nonce),
  };
  return new Map<Phase, Provider>([
    ["preflight", ports.preflightProvider], ["stage", ports.preflightProvider], ["pause", fenced(ports.pauseProvider)], ["stop", fenced(ports.stopProvider)],
    ["install", ports.installProvider], ["verify", ports.verifyProvider], ["resume", ports.resumeProvider], ["health", ports.healthProvider],
    ["restart", restart], ["adoption", ports.adoptionProvider], ["finish", finish],
  ]);
}
