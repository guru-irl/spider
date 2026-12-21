import {migrationShim,type MigrationInstall} from './deploy-migration-install';
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isMachineId } from "./machine-id";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Request, type Site, type Stage } from "./deploy-wire";
import { privateBytes, publishEvidence } from "./fleet-observe";
import { readLocalStageFile } from "./deploy-stage";
import { publicationRecordBytes } from "./deploy-publication-record";
import type { MachineId } from "@spider/db-core/roam/types";
import { createDeployManagerPorts, type Job } from "./maintenance-jobs";
import { supervisorServiceDefinition } from "./relocate/service-install";
import { hubServiceDefinition, hubServiceLabel, legacyHubServiceDefinition } from "./launchd";
import { renderSupervisorUnit } from "./systemd";
import { publishedRecord } from "./deploy-publication-record";
import type { InhibitionJournal, PinnedCoreRoute } from "./deploy-inhibit";
import { assertNotPlantable } from "./preflight-launch";

export type InstallRef = { artifact: Artifact; from: Stage["manifest"]["from"] };
export type InstallInputs = {
  version: 1;
  archiveSha256: string;
  stage: InstallRef;
  node: InstallRef;
  priorTree: InstallRef;
  approval: InstallRef;
  manifest: InstallRef;
  platforms: InstallRef;
  roster: InstallRef;
  inhibition: { prior: InstallRef; journal: InstallRef | null };
  prior?: { journal: InstallRef; observation: InstallRef };
  strictness: "compatible" | "migration";
  route: { socket: string; coreId: string };
  shimSha256: string;
  before: { unit: string | null; shim: string | null; launcher: string | null; link: string | null; pointer: string | null; tree: string };
  peers?: readonly { machine: MachineId; outcome: "installed" | "held" | "unknown"; proof: InstallRef | null; beforeSha256: string }[];
  mac?: { policySha256: string; configSha256: string };
};
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const uuid = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const keys = (x: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) =>
  required.every(key => Object.hasOwn(x, key)) && Object.keys(x).every(key => required.includes(key) || optional.includes(key));
function reference(value: unknown): value is InstallRef {
  if (!object(value) || !keys(value, ["artifact", "from"]) || !object(value.artifact) || !object(value.from)) return false;
  const a = value.artifact, f = value.from;
  return keys(a, ["name", "sha256", "bytes"]) && typeof a.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(a.name) &&
    digest(a.sha256) && Number.isSafeInteger(a.bytes) && (a.bytes as number) >= 0 && (a.bytes as number) <= 4 * 1024 * 1024 &&
    keys(f, ["run", "action", "slot"]) && uuid(f.run) && digest(f.action) && typeof f.slot === "string" &&
    (f.slot === "in" || f.slot === "inputs" || f.slot === "act" || /^observe-[a-f0-9]{32}$/.test(f.slot));
}
function validBefore(value: unknown): boolean {
  if (!object(value) || !keys(value, ["unit", "shim", "launcher", "link", "pointer", "tree"])) return false;
  return [value.unit, value.shim, value.launcher, value.link, value.pointer].every(x => x === null || digest(x)) && digest(value.tree);
}
export function parseInstallInputs(value: unknown): InstallInputs {
  const bad = () => { throw Error("install-input-invalid"); };
  if (!object(value) || !keys(value, ["version", "archiveSha256", "stage", "node", "priorTree", "approval", "manifest", "platforms", "roster", "inhibition", "strictness", "route", "shimSha256", "before"], ["peers", "prior", "mac"]) ||
      value.version !== 1 || !digest(value.archiveSha256) || !digest(value.shimSha256) || !reference(value.stage) || value.stage.artifact.name !== "tree.json" ||
      !reference(value.node) || value.node.artifact.name !== "node.json" || !object(value.inhibition) || !keys(value.inhibition, ["prior", "journal"]) ||
      !reference(value.inhibition.prior) || value.inhibition.prior.artifact.name !== "external.json" ||
      !(value.inhibition.journal === null || reference(value.inhibition.journal) && value.inhibition.journal.artifact.name === "journal.json") ||
      !(value.strictness === "compatible" || value.strictness === "migration") || !validBefore(value.before) || !object(value.route) ||
      !keys(value.route, ["socket", "coreId"]) || typeof value.route.socket !== "string" || !isAbsolute(value.route.socket) ||
      resolve(value.route.socket) !== value.route.socket || /[\x00-\x1f\x7f]/.test(value.route.socket) ||
      typeof value.route.coreId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value.route.coreId)) return bad();
  if (!reference(value.priorTree) || value.priorTree.artifact.name !== "prior-tree.json" ||
      !reference(value.approval) || value.approval.artifact.name !== "approval.json" ||
      !reference(value.manifest) || value.manifest.artifact.name !== "manifest.json" ||
      !reference(value.platforms) || value.platforms.artifact.name !== "platforms.json" ||
      !reference(value.roster) || value.roster.artifact.name !== "roster.json" ||
      !object(value.before) || value.priorTree.artifact.sha256 !== value.before.tree) return bad();
  if (value.prior !== undefined && (!object(value.prior) || !keys(value.prior, ["journal", "observation"]) ||
      !reference(value.prior.journal) || value.prior.journal.artifact.name !== "replacement.json" ||
      !reference(value.prior.observation) || value.prior.observation.artifact.name !== "replacement-observation.json")) return bad();
  if (value.mac !== undefined && (!object(value.mac) || !keys(value.mac, ["policySha256", "configSha256"]) ||
      !digest(value.mac.policySha256) || !digest(value.mac.configSha256))) return bad();
  if (value.peers !== undefined) {
    if (!Array.isArray(value.peers) || value.peers.length > 255) return bad();
    const seen = new Set<string>();
    for (const peer of value.peers) {
      if (!object(peer) || !keys(peer, ["machine", "outcome", "proof", "beforeSha256"]) || !isMachineId(peer.machine) || seen.has(peer.machine) || !digest(peer.beforeSha256) ||
          !(peer.outcome === "installed" || peer.outcome === "held" || peer.outcome === "unknown") ||
          !(peer.proof === null || reference(peer.proof)) || peer.outcome === "installed" && peer.proof === null ||
          peer.outcome === "unknown" && peer.proof !== null) return bad();
      seen.add(peer.machine);
    }
  }
  return value as InstallInputs;
}

const shimGenerator = `
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
const size = Number(process.argv[4]);
const fd = openSync(join(process.argv[1], "scripts/extension-shim.mjs"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
let source;
try {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.size !== size) throw Error("stage-unverified");
  const buffer = Buffer.alloc(size + 1);
  let used = 0;
  while (used < buffer.length) {
    const count = readSync(fd, buffer, used, buffer.length - used, null);
    if (!count) break;
    used += count;
  }
  source = buffer.subarray(0, used);
} finally { closeSync(fd); }
if (source.length !== size || createHash("sha256").update(source).digest("hex") !== process.argv[3]) throw Error("stage-unverified");
const module = await import("data:text/javascript;base64," + source.toString("base64"));
if (typeof module.extensionShim !== "function") throw Error("stage-unverified");
const value = module.extensionShim(process.argv[2]);
if (typeof value !== "string") throw Error("stage-unverified");
process.stdout.write(value);
`;

export async function generatePinnedShim(site: Site, stage: Stage, bundle: string, expectedSha256: string): Promise<Buffer> {
  if (!isAbsolute(bundle) || resolve(bundle) !== bundle || !bundle.endsWith("/dist/extension.js") ||
      /[\x00-\x1f\x7f]/.test(bundle) || !digest(expectedSha256)) throw Error("install-input-invalid");
  const pinnedSite = structuredClone(site), worker = structuredClone(stage);
  const source = await readLocalStageFile(pinnedSite, worker, "scripts/extension-shim.mjs");
  const pkg = join(pinnedSite.root, "roam/deploy/staged", worker.archiveSha256, "package");
  let bytes: Buffer;
  try {
    assertNotPlantable([{ path: worker.node.path, kind: "node-file" }]);
    // The child rechecks and imports a bounded snapshot, not a mutable staged path.
    bytes = execFileSync("/usr/bin/env", ["-i", worker.node.path, "--input-type=module", "--eval", shimGenerator, pkg, bundle, sha(source), String(source.length)], {
      env: { NODE_V8_COVERAGE: undefined }, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    throw Error((error as NodeJS.ErrnoException).code === "ENOBUFS" ? "evidence-conflict" : "stage-unverified");
  }
  if (bytes.length > 1024 * 1024 || sha(bytes) !== expectedSha256) throw Error("evidence-conflict");
  return bytes;
}

export async function readPublicationMaterials(site: Site, q: Request, raw: InstallInputs): Promise<{ record: Buffer; priorTree: unknown; jobs: Job[] }> {
  installRequest(site, q, q.role);
  const inputs = parseInstallInputs(structuredClone(raw)); checkOrigins(inputs, q.run);
  const read = (ref: InstallRef, max: number) => {
    const { artifact, from } = ref;
    const bytes = privateBytes(artifactPath(site, from.run, from.action, from.slot, artifact.name), max);
    if (bytes.length !== artifact.bytes || sha(bytes) !== artifact.sha256) throw Error("evidence-conflict");
    return bytes;
  };
  const priorBytes = read(inputs.priorTree, 4 * 1024 * 1024), priorTree = strictFleetJson(priorBytes);
  if (!object(priorTree) || !Array.isArray(priorTree.entries) || !priorBytes.equals(bytesOf(priorTree)) ||
      !(priorTree.version === 1 && keys(priorTree, ["version", "entries"]) ||
        priorTree.version === 14 && inputs.strictness==='migration' && site.role==='hub' && inputs.before.pointer===null &&
        keys(priorTree,['version','entries','packageDir']) && typeof priorTree.packageDir==='string' && absolutePath(priorTree.packageDir))) throw Error("evidence-conflict");
  const rosterBytes = read(inputs.roster, 1024 * 1024), roster = strictFleetJson(rosterBytes);
  if (!object(roster) || !Array.isArray(roster.jobs) || roster.jobs.length > 64 || !rosterBytes.equals(bytesOf(roster))) throw Error("evidence-conflict");
  const labels = new Set<string>();
  for (const job of roster.jobs) {
    if (!object(job) || !keys(job, ["mode", "label", "definitionSha256", "node", "path", "active", "pid", "birth"]) ||
        !(job.mode === "hub" || job.mode === "hub-v0" || job.mode === "supervisor" || job.mode === "supervisor-v0") ||
        typeof job.label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(job.label) || labels.has(job.label) ||
        !digest(job.definitionSha256) || typeof job.node !== "string" || !absolutePath(job.node) || typeof job.path !== "string" ||
        /[\x00-\x1f\x7f]/.test(job.path) || !(job.active === false && job.pid === null && job.birth === null ||
        job.active === true && Number.isSafeInteger(job.pid) && (job.pid as number) > 0 && typeof job.birth === "string" && !!job.birth && !!job.path)) throw Error("evidence-conflict");
    labels.add(job.label);
  }
  const record = publicationRecordBytes(q.run, inputs.archiveSha256, read(inputs.approval, 1024 * 1024),
    read(inputs.manifest, 4 * 1024 * 1024), read(inputs.platforms, 4 * 1024 * 1024));
  return { record, priorTree, jobs: roster.jobs as Job[] };
}

export async function readInstallStage(site: Site, q: Request, raw: InstallInputs): Promise<Stage> {
  installRequest(site, q, q.role);
  const inputs = parseInstallInputs(structuredClone(raw)); checkOrigins(inputs, q.run);
  if (inputs.stage.from.slot !== "in" || inputs.stage.artifact.sha256 !== q.workerSha256) throw Error("evidence-conflict");
  const read = (ref: InstallRef, limit: number) => {
    const { from, artifact } = ref;
    const bytes = privateBytes(artifactPath(site, from.run, from.action, from.slot, artifact.name), limit);
    if (bytes.length !== artifact.bytes || sha(bytes) !== artifact.sha256) throw Error("evidence-conflict");
    return bytes;
  };
  read(inputs.stage, 4 * 1024 * 1024);
  const bytes = read(inputs.node, 8192), node = strictFleetJson(bytes);
  if (!object(node) || !keys(node, ["path", "sha256"]) || typeof node.path !== "string" || !isAbsolute(node.path) ||
      resolve(node.path) !== node.path || node.path.includes("=") || /[\x00-\x1f\x7f]/.test(node.path) || !digest(node.sha256) ||
      !bytes.equals(bytesOf(node))) throw Error("evidence-conflict");
  return { archiveSha256: inputs.archiveSha256, workerSha256: q.workerSha256, node: { path: node.path, sha256: node.sha256 }, manifest: inputs.stage };
}

export type ExpectedJobPorts = { definition(site: Site, job: Job): Promise<string>; program(site: Site, job: Job, stage: Stage): Promise<string> };
function absolutePath(value: string) { return isAbsolute(value) && resolve(value) === value && !/[\x00-\x1f\x7f]/.test(value); }
function systemdWord(value: string) { return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`; }
function xml(value: string) { return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;"); }
function defaultJobPorts(): ExpectedJobPorts {
  return {
    async definition(site, job) {
      const directory = createDeployManagerPorts(site).directory;
      if (site.role === "box") {
        if (!(job.mode === "supervisor" || job.mode === "supervisor-v0") || job.label !== `spider-roam-supervisor${job.mode === "supervisor-v0" ? "-v0" : ""}.service`) throw Error("job-unverified");
        const def = supervisorServiceDefinition(directory, site.root, job.mode === "supervisor-v0");
        if (!def) throw Error("job-unverified"); return def.text;
      }
      if (!(job.mode === "hub" || job.mode === "hub-v0")) throw Error("job-unverified");
      const mode = job.mode === "hub-v0" ? "v0" : undefined;
      const def = job.label === hubServiceLabel(site.root, mode) ? hubServiceDefinition(site.root, directory, mode) :
        job.mode === "hub" && job.label === "com.spider.roam.hub" ? legacyHubServiceDefinition(site.root, directory) : null;
      if (!def) throw Error("job-unverified"); return def.text;
    },
    async program(site, _job, stage) {
      if (site.role === "hub") {
        const prior = await publishedRecord(site);
        return join(dirname(dirname(prior.path)), "dist/roam/cli.mjs");
      }
      const active = strictFleetJson(privateBytes(join(site.root, "roam/active-release.json"), 16384));
      if (typeof active !== "string") throw Error("job-unverified");
      const match = /^(\/.*\/spider-releases)\/[a-f0-9]{64}\/node_modules\/@guru-irl\/spider$/.exec(active);
      if (!match) throw Error("job-unverified");
      return join(match[1], stage.archiveSha256, "node_modules/@guru-irl/spider/dist/roam/supervisor.mjs");
    },
  };
}
export async function expectedJobDefinitions(site: Site, prior: readonly Job[], stage: Stage, ports: ExpectedJobPorts = defaultJobPorts()): Promise<{ job: Job; definition: string }[]> {
  if (!Array.isArray(prior) || prior.length > 64 || new Set(prior.map(job => job.label)).size !== prior.length ||
      !absolutePath(stage.node.path) || !digest(stage.archiveSha256)) throw Error("job-unverified");
  const result: { job: Job; definition: string }[] = [];
  for (const job of prior) {
    const old = await ports.definition(site, job), program = await ports.program(site, job, stage);
    if (typeof old !== "string" || Buffer.byteLength(old) > 131072 || sha(Buffer.from(old)) !== job.definitionSha256 ||
        !absolutePath(job.node) || !absolutePath(program)) throw Error("job-unverified");
    let next: string;
    if (site.role === "box") {
      if (!(job.mode === "supervisor" || job.mode === "supervisor-v0")) throw Error("job-unverified");
      const lines = old.split("\n"), positions = lines.flatMap((line, i) => line.startsWith("ExecStart=") ? [i] : []);
      if (positions.length !== 1 || !lines[positions[0]].startsWith(`ExecStart=${systemdWord(job.node)} `) ||
          !/^ExecStart="(?:[^"\\]|\\.)*" "(?:[^"\\]|\\.)*supervisor\.mjs"(?: --v0)?$/.test(lines[positions[0]])) throw Error("job-unverified");
      const rendered = renderSupervisorUnit({ node: stage.node.path, supervisor: program, coreUnit: "spider-core.service",
        globalRoot: site.root, ...(job.mode === "supervisor-v0" ? { mode: "v0" as const } : {}) });
      const line = rendered.split("\n").find(value => value.startsWith("ExecStart="));
      if (!line) throw Error("job-unverified"); lines[positions[0]] = line; next = lines.join("\n");
    } else {
      if (!(job.mode === "hub" || job.mode === "hub-v0")) throw Error("job-unverified");
      const matches = [...old.matchAll(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/g)];
      if (matches.length !== 1) throw Error("job-unverified");
      const body = matches[0][1], args = [...body.matchAll(/<string>([^<]*)<\/string>/g)];
      if (args.length !== 4 || args[0][1] !== xml(job.node) || args[2][1] !== "roam" ||
          args[3][1] !== (job.mode === "hub-v0" ? "hub-v0" : "hub")) throw Error("job-unverified");
      let i = 0; const updated = body.replace(/<string>[^<]*<\/string>/g, value => {
        const index = i++; return index === 0 ? `<string>${xml(stage.node.path)}</string>` : index === 1 ? `<string>${xml(program)}</string>` : value;
      });
      const whole = matches[0][0], replaced = whole.replace(body, updated);
      next = old.replace(whole, replaced);
    }
    result.push({ job: { ...job, node: stage.node.path, definitionSha256: sha(Buffer.from(next)) }, definition: next });
  }
  return result;
}
export async function expectedJobs(site: Site, prior: readonly Job[], stage: Stage, ports?: ExpectedJobPorts): Promise<Job[]> {
  return (await expectedJobDefinitions(site, prior, stage, ports)).map(row => row.job);
}

export type ReadInstallInputs = <T>(site: Site, q: Request, parse: (value: unknown) => T) => T;
export type PublicationPlan = { restoreUnpublished?():Promise<void>; plan: readonly Replacement[]; replacements: ReplacementPorts; jobPorts: ExpectedJobPorts;
  verifyTarget(): Promise<void>; verifyFinal(): Promise<void>; readJob(job: Job): Promise<string> };
export type PublicationDriver = { readInputs: ReadInstallInputs; beforePublish: BeforePublish;
  readStage(site: Site, q: Request, inputs: InstallInputs): Promise<Stage>;
  materials(site: Site, q: Request, inputs: InstallInputs): ReturnType<typeof readPublicationMaterials>;
  verifyStage(site: Site, stage: Stage): Promise<{ ok: boolean }>;
  prepare(site: Site, q: Request, inputs: InstallInputs, stage: Stage, materials: Awaited<ReturnType<typeof readPublicationMaterials>>,
    currentPlan?: readonly Replacement[]): Promise<PublicationPlan> };
export async function executePublicationArtifacts(site: Site, q: Request, driver: PublicationDriver): Promise<PublicationResult> {
  installRequest(site, q, "act");
  const inputs = parseInstallInputs(structuredClone(driver.readInputs(site, q, parseInstallInputs))); checkOrigins(inputs, q.run);
  const stage = await driver.readStage(site, q, inputs);
  if (stage.archiveSha256 !== inputs.archiveSha256 || stage.workerSha256 !== q.workerSha256 ||
      canonicalJson(stage.manifest) !== canonicalJson(inputs.stage)) throw Error("evidence-conflict");
  const materials = await driver.materials(site, q, inputs);
  if (!Buffer.isBuffer(materials.record) || !Array.isArray(materials.jobs) || !(await driver.verifyStage(site, stage)).ok) throw Error("stage-unverified");
  const prepared = await driver.prepare(site, q, inputs, stage, materials), plan = structuredClone(prepared.plan);
  planCheck(plan);
  if (!plan.some(row => row.publication)) throw Error("install-input-invalid");
  const expected = await expectedJobs(site, materials.jobs, stage, prepared.jobPorts), source = prepared.replacements;
  const ports: ReplacementPorts = { ...source,
    async gate() {
      await source.gate();
      if (!(await driver.verifyStage(site, stage)).ok) throw Error("stage-unverified");
    },
    async beforePublish(...args) {
      if (!(await driver.verifyStage(site, stage)).ok) throw Error("stage-unverified");
      await prepared.verifyTarget();
      if(inputs.strictness==='migration') {
        if(!source.migration)throw Error('migration-install-latch');
        await source.migration.publication.beforePublish(...args);
      }else await driver.beforePublish(...args);
    },
  };
  const journal = await publishReplacements(site, q, inputs, plan, ports).catch(async error=>{
    await prepared.restoreUnpublished?.();
    throw error;
  });
  await prepared.verifyFinal();
  const replacements = await writeJobReplacements(site, q, materials.jobs, expected, prepared.readJob, ports.save);
  const claim = await saved(q, "publication.json", { version: 1, run: q.run, action: q.action, target: q.target,
    archiveSha256: inputs.archiveSha256, workerSha256: q.workerSha256, recordSha256: sha(materials.record),
    priorTreeSha256: inputs.before.tree, journal, replacements }, ports);
  const artifacts: Artifact[] = [claim.artifact, journal.artifact, replacements.artifact];
  const inhibitedPath = artifactPath(site, q.run, q.action, "act", "inhibited.json");
  if (lstatSync(inhibitedPath, { throwIfNoEntry: false })) {
    const bytes = privateBytes(inhibitedPath, 1024 * 1024), value = strictFleetJson(bytes);
    if (!bytes.equals(bytesOf(value))) throw Error("evidence-conflict");
    artifacts.push({ name: "inhibited.json", bytes: bytes.length, sha256: sha(bytes) });
  }
  return { claim: claim.artifact, artifacts };
}
export type PublicationResult = { claim: Artifact; artifacts: readonly Artifact[] };
export async function observePublicationReplacements(site: Site, q: Request, driver: PublicationDriver): Promise<{ journal: InstallRef; observation: InstallRef }> {
  installRequest(site, q, "observe");
  const inputs = parseInstallInputs(structuredClone(driver.readInputs(site, q, parseInstallInputs))); checkOrigins(inputs, q.run);
  const bytes = privateBytes(artifactPath(site, q.run, q.action, "act", "replacement.json"), 1024 * 1024);
  const journal: InstallRef = { artifact: { name: "replacement.json", bytes: bytes.length, sha256: sha(bytes) },
    from: { run: q.run, action: q.action, slot: "act" } };
  const old = strictFleetJson(bytes);
  if (!bytes.equals(bytesOf(old)) || !validJournal(old) || old.run !== q.run || old.action !== q.action || old.target !== q.target ||
      old.ordinal !== q.ordinal || old.specSha256 !== q.specSha256 || old.workerSha256 !== q.workerSha256 ||
      canonicalJson(old.binding) !== canonicalJson(bindingOf(inputs))) throw Error("evidence-conflict");
  const stage = await driver.readStage(site, q, inputs), material = await driver.materials(site, q, inputs);
  if (stage.archiveSha256 !== inputs.archiveSha256 || stage.workerSha256 !== q.workerSha256 ||
      canonicalJson(stage.manifest) !== canonicalJson(inputs.stage) || !(await driver.verifyStage(site, stage)).ok) throw Error("stage-unverified");
  const prepared = await driver.prepare(site, { ...q, role: "act" }, inputs, stage, material, old.plan);
  if (canonicalJson(prepared.plan) !== canonicalJson(old.plan)) throw Error("evidence-conflict");
  const observation = await observeReplacements(site, q, journal, prepared.replacements);
  return { journal, observation };
}
export async function observeBoxReplacements(site: Site, q: Request, driver: PublicationDriver): Promise<{ journal: InstallRef; observation: InstallRef }> {
  if (site.role !== "box") throw Error("install-input-invalid");
  return observePublicationReplacements(site, q, driver);
}
export async function executePublication(site: Site, q: Request, driver: PublicationDriver): Promise<Artifact> {
  return (await executePublicationArtifacts(site, q, driver)).claim;
}
export async function publishBoxArtifacts(site: Site, q: Request, driver: PublicationDriver): Promise<PublicationResult> {
  if (site.role !== "box") throw Error("install-input-invalid");
  return executePublicationArtifacts(site, q, driver);
}
export async function publishBox(site: Site, q: Request, driver: PublicationDriver): Promise<Artifact> {
  return (await publishBoxArtifacts(site, q, driver)).claim;
}

export type JobReplacement = { kind: "launchd" | "systemd-service"; id: string; priorSha256: string; newSha256: string };
export async function writeJobReplacements(site: Site, q: Request, prior: readonly Job[], expected: readonly Job[],
    read: (job: Job) => Promise<string>, save: ReplacementPorts["save"]): Promise<InstallRef> {
  installRequest(site, q, "act");
  if (!Array.isArray(prior) || !Array.isArray(expected) || prior.length !== expected.length || prior.length > 64 ||
      new Set(prior.map(job => job.label)).size !== prior.length || new Set(expected.map(job => job.label)).size !== expected.length) throw Error("evidence-conflict");
  const replacements: JobReplacement[] = [];
  for (const before of prior) {
    const after = expected.find(job => job.label === before.label);
    if (!after || after.mode !== before.mode || after.active !== before.active || after.pid !== before.pid || after.birth !== before.birth ||
        !digest(before.definitionSha256) || !digest(after.definitionSha256) || await read(after) !== after.definitionSha256) throw Error("evidence-conflict");
    if (after.definitionSha256 === before.definitionSha256) continue;
    if (site.role === "box" && (before.mode !== "supervisor-v0" || before.label !== "spider-roam-supervisor-v0.service") ||
        site.role === "hub" && (before.mode !== "hub-v0" || before.label !== hubServiceLabel(site.root, "v0"))) throw Error("evidence-conflict");
    replacements.push({ kind: site.role === "hub" ? "launchd" : "systemd-service", id: before.label,
      priorSha256: before.definitionSha256, newSha256: after.definitionSha256 });
  }
  replacements.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return saved(q, "replacements.json", { version: 1, run: q.run, action: q.action, replacements }, { save });
}

export type Replacement = { name: string; before: string | null; after: string | null; between?: string; operationId?: string; publication?: boolean };
export type PreparedReplacement = { commit(): void; abort(): void; wait?(): Promise<void> };
export type BeforePublish = (site: Site, prior: Artifact, from: Stage["manifest"]["from"], journal: InhibitionJournal,
  route: PinnedCoreRoute, at: Stage["manifest"]["from"]) => Promise<void>;
export type ReplacementFile = { path: string; kind: "file" | "symlink"; mode?: 0o600 | 0o700; priorModes?: readonly number[] };
export function localReplacementFiles(files: Readonly<Record<string, ReplacementFile>>): Pick<ReplacementPorts, "read" | "prepare"> {
  files = structuredClone(files);
  function get(name: string): ReplacementFile {
    const item = files[name];
    if (!Object.hasOwn(files, name) || !item || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(name) || !isAbsolute(item.path) ||
        resolve(item.path) !== item.path || /[\x00-\x1f\x7f]/.test(item.path) ||
        !(item.kind === "symlink" && item.mode === undefined && item.priorModes === undefined ||
          item.kind === "file" && (item.mode === 0o600 || item.mode === 0o700) &&
          (item.priorModes === undefined || Array.isArray(item.priorModes) && item.priorModes.length > 0 &&
           item.priorModes.every(mode => item.mode === 0o600 ? mode === 0o600 || mode === 0o644 : mode === 0o700 || mode === 0o755)))) throw Error("install-input-invalid");
    return item;
  }
  function parent(path: string) {
    const dir = dirname(path), st = lstatSync(dir, { bigint: true });
    if (!st.isDirectory() || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o022n) !== 0n || realpathSync(dir) !== dir) throw Error("unsafe-path");
    try { assertNotPlantable([{ path: dir, kind: "node-dir" }]); } catch { throw Error("unsafe-path"); }
    return st;
  }
  function same(a: BigIntStats, b: BigIntStats) {
    return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size &&
      a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  }
  function readNow(name: string): string | null {
    const item = get(name), beforeParent = parent(item.path), entry = lstatSync(item.path, { bigint: true, throwIfNoEntry: false });
    if (!entry) return null;
    if (entry.uid !== BigInt(process.getuid!()) || entry.nlink !== 1n || entry.size > 1024n * 1024n) throw Error("unsafe-path");
    let bytes: Buffer;
    if (item.kind === "symlink") {
      if (!entry.isSymbolicLink()) throw Error("unsafe-path");
      bytes = Buffer.from(readlinkSync(item.path));
      if (bytes.includes(0)) throw Error("unsafe-path");
    } else {
      if (!entry.isFile() || ![item.mode!, ...(item.priorModes ?? [])].some(mode => (entry.mode & 0o7777n) === BigInt(mode))) throw Error("unsafe-path");
      const fd = openSync(item.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!same(entry, opened)) throw Error("evidence-conflict");
        bytes = readFileSync(fd);
        if (!same(opened, fstatSync(fd, { bigint: true })) || BigInt(bytes.length) !== opened.size) throw Error("evidence-conflict");
      } finally { closeSync(fd); }
    }
    const after = lstatSync(item.path, { bigint: true }), afterParent = parent(item.path);
    if (!same(entry, after) || beforeParent.dev !== afterParent.dev || beforeParent.ino !== afterParent.ino) throw Error("evidence-conflict");
    return bytes.toString("base64");
  }
  return {
    async read(name) { return readNow(name); },
    async prepare(name, before, after) {
      const item = get(name), dir = dirname(item.path), beforeParent = parent(item.path);
      if (after === null || typeof after !== "string") throw Error("install-input-invalid");
      const next = Buffer.from(after, "base64");
      if (next.length > 1024 * 1024 || next.toString("base64") !== after || readNow(name) !== before) throw Error("evidence-conflict");
      const original = lstatSync(item.path, { bigint: true, throwIfNoEntry: false }), temporary = join(dir, `.spider-${randomUUID()}.new`);
      let made = false;
      try {
        if (item.kind === "file") {
          const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); made = true;
          try { writeFileSync(fd, next); fchmodSync(fd, item.mode!); fsyncSync(fd); } finally { closeSync(fd); }
        } else {
          const target = new TextDecoder("utf-8", { fatal: true }).decode(next);
          if (!target || /[\x00-\x1f\x7f]/.test(target)) throw Error("unsafe-path");
          symlinkSync(target, temporary); made = true;
        }
      } catch (error) { if (made) unlinkSync(temporary); throw error; }
      return {
        commit() {
          if (!made) throw Error("evidence-conflict");
          const now = lstatSync(item.path, { bigint: true, throwIfNoEntry: false }), afterParent = parent(item.path);
          if (beforeParent.dev !== afterParent.dev || beforeParent.ino !== afterParent.ino || readNow(name) !== before ||
              (original === undefined) !== (now === undefined) || original && now && !same(original, now)) throw Error("evidence-conflict");
          if (original) renameSync(temporary, item.path);
          else { linkSync(temporary, item.path); unlinkSync(temporary); }
          made = false;
          const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try { fsyncSync(fd); } finally { closeSync(fd); }
          if (readNow(name) !== after || item.kind === "file" && (lstatSync(item.path).mode & 0o7777) !== item.mode) throw Error("evidence-conflict");
        },
        abort() { if (made) { unlinkSync(temporary); made = false; } },
      };
    },
  };
}
export function localReplacementArtifacts(site: Site): Pick<ReplacementPorts, "save" | "load"> {
  site = { ...site };
  return {
    async save(q, name, bytes) {
      installRequest(site, q, q.role);
      if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) throw Error("install-input-invalid");
      const slot = q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-", "")}`;
      const file = artifactPath(site, q.run, q.action, slot, name);
      publishEvidence(file, bytes);
      return { artifact: { name, bytes: bytes.length, sha256: sha(bytes) }, from: { run: q.run, action: q.action, slot } };
    },
    async load(ref) {
      if (!reference(ref)) throw Error("evidence-conflict");
      const { from, artifact } = ref;
      const bytes = privateBytes(artifactPath(site, from.run, from.action, from.slot, artifact.name), 1024 * 1024);
      if (bytes.length !== artifact.bytes || sha(bytes) !== artifact.sha256) throw Error("evidence-conflict");
      return bytes;
    },
  };
}
export type ReplacementPorts = {
  migration?: MigrationInstall;
  read(name: string): Promise<string | null>;
  prepare(name: string, before: string | null, after: string | null): Promise<PreparedReplacement>;
  beforePublish?: BeforePublish;
  gate(): Promise<void>;
  step(q: Request, ordinal: number, expected: string, work: () => Promise<void>): Promise<void>;
  save(q: Request, name: string, bytes: Buffer): Promise<InstallRef>;
  load(ref: InstallRef): Promise<Buffer>;
};
type ReplacementJournal = {
  version: 1; run: string; target: MachineId; action: string; ordinal: number; workerSha256: string; specSha256: string;
  binding: Omit<InstallInputs, "prior">; plan: readonly Replacement[];
};
type ReplacementObservation = {
  version: 1; run: string; target: MachineId; action: string; nonce: string; journalSha256: string; states: readonly (string | null)[];
};
const bytesOf = (value: unknown) => Buffer.from(canonicalJson(value));
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function installRequest(site: Site, q: Request, role: "act" | "observe"): void {
  if (!(role === "act" || role === "observe") || site.machine !== q.target || q.step !== "install" || q.verb !== "install" || q.role !== role || !uuid(q.run) ||
      !uuid(q.nonce) || !digest(q.action) || !digest(q.workerSha256) || !digest(q.specSha256) ||
      !Number.isSafeInteger(q.ordinal) || q.ordinal < 0) throw Error("install-input-invalid");
}
function planCheck(plan: readonly Replacement[]): void {
  if (!Array.isArray(plan) || !plan.length || plan.length > 256) throw Error("install-input-invalid");
  const seen = new Set<string>(); let size = 0;
  for (const change of plan) {
    if (!object(change) || !keys(change, ["name", "before", "after"], ["between", "operationId", "publication"]) || typeof change.name !== "string" ||
        !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(change.name) || seen.has(change.name) ||
        !(change.before === null || typeof change.before === "string") || !(change.after === null || typeof change.after === "string") ||
        !(change.between === undefined || typeof change.between === "string" && change.between !== change.before && change.between !== change.after) ||
        !(change.operationId === undefined || typeof change.operationId === "string" && /^deploy-[A-Za-z0-9._-]{1,93}$/.test(change.operationId)) ||
        !(change.publication === undefined || change.publication === true)) throw Error("install-input-invalid");
    seen.add(change.name); size += Buffer.byteLength(change.before ?? "") + Buffer.byteLength(change.after ?? "") +
      Buffer.byteLength(change.between ?? "") + Buffer.byteLength(change.operationId ?? "");
  }
  if (size > 768 * 1024) throw Error("install-input-invalid");
}
function checkOrigins(inputs: InstallInputs, run: string): void {
  const refs = [inputs.stage, inputs.node, inputs.priorTree, inputs.approval, inputs.manifest, inputs.platforms, inputs.roster, inputs.inhibition.prior, inputs.inhibition.journal,
    inputs.prior?.journal, inputs.prior?.observation, ...(inputs.peers ?? []).map(peer => peer.proof)].filter((x): x is InstallRef => !!x);
  if (refs.some(ref => ref.from.run !== run)) throw Error("evidence-conflict");
}
function bindingOf(inputs: InstallInputs): Omit<InstallInputs, "prior"> {
  const { prior: _prior, ...binding } = inputs;
  return binding;
}
async function loaded<T>(ref: InstallRef, ports: Pick<ReplacementPorts, "load">): Promise<T> {
  if (!reference(ref)) throw Error("evidence-conflict");
  const bytes = await ports.load(ref);
  if (bytes.length !== ref.artifact.bytes || sha(bytes) !== ref.artifact.sha256 || bytes.length > 1024 * 1024) throw Error("evidence-conflict");
  const value = strictFleetJson(bytes);
  if (!bytes.equals(bytesOf(value))) throw Error("evidence-conflict");
  return value as T;
}
function validJournal(value: unknown): value is ReplacementJournal {
  if (!object(value) || !keys(value, ["version", "run", "target", "action", "ordinal", "workerSha256", "specSha256", "binding", "plan"]) ||
      value.version !== 1 || !uuid(value.run) || !isMachineId(value.target) || !digest(value.action) ||
      !Number.isSafeInteger(value.ordinal) || (value.ordinal as number) < 0 || !digest(value.workerSha256) || !digest(value.specSha256)) return false;
  try { const binding = parseInstallInputs(value.binding); if (binding.prior) return false; planCheck(value.plan as Replacement[]); }
  catch { return false; }
  return true;
}
export async function priorReplacementPlan(site: Site, q: Request, raw: InstallInputs,
    ports: Pick<ReplacementPorts, "load">): Promise<readonly Replacement[] | null> {
  installRequest(site, q, "act");
  const inputs = parseInstallInputs(structuredClone(raw)); checkOrigins(inputs, q.run);
  if (!inputs.prior) return null;
  const old = await loaded<unknown>(inputs.prior.journal, ports);
  if (!validJournal(old) || inputs.prior.journal.from.slot !== "act" || old.action !== inputs.prior.journal.from.action ||
      old.action === q.action || old.run !== q.run || old.target !== q.target || old.ordinal >= q.ordinal ||
      old.workerSha256 !== q.workerSha256 || old.specSha256 !== q.specSha256 ||
      canonicalJson(old.binding) !== canonicalJson(bindingOf(inputs))) throw Error("evidence-conflict");
  return structuredClone(old.plan);
}
function prefix(plan: readonly Replacement[], states: readonly (string | null)[], initial = false): void {
  if (states.length !== plan.length) throw Error("evidence-conflict");
  let pending = false;
  for (let i = 0; i < plan.length; i++) {
    const { before, after, between } = plan[i], current = states[i];
    if (before === after) { if (current !== before) throw Error("evidence-conflict"); continue; }
    if (current === before) pending = true;
    else if (between !== undefined && current === between) {
      if (pending || initial) throw Error("evidence-conflict");
      pending = true;
    } else if (current !== after || pending || initial) throw Error("evidence-conflict");
  }
}
async function statesOf(plan: readonly Replacement[], ports: ReplacementPorts): Promise<(string | null)[]> {
  const states: (string | null)[] = [];
  for (const row of plan) states.push(await ports.read(row.name));
  return states;
}
async function saved(q: Request, name: string, value: unknown, ports: Pick<ReplacementPorts, "save">): Promise<InstallRef> {
  const bytes = bytesOf(value); if (bytes.length > 1024 * 1024) throw Error("install-input-invalid");
  const ref = await ports.save(q, name, bytes), slot = q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-", "")}`;
  if (!reference(ref) || ref.from.run !== q.run || ref.from.action !== q.action || ref.from.slot !== slot ||
      ref.artifact.name !== name || ref.artifact.bytes !== bytes.length || ref.artifact.sha256 !== sha(bytes)) throw Error("evidence-conflict");
  return ref;
}
export async function publishReplacements(site: Site, q: Request, raw: InstallInputs, plan: readonly Replacement[], ports: ReplacementPorts): Promise<InstallRef> {
  installRequest(site, q, "act");
  const inputs = parseInstallInputs(structuredClone(raw)); checkOrigins(inputs, q.run); plan = structuredClone(plan); planCheck(plan);
  const migration=await migrationShim(site,q,inputs,ports.migration);
  if(migration){
    const shim=plan.find(row=>row.name==='shim');
    if(!shim || shim.before!==migration.inert.toString('base64') || shim.after!==shim.before || shim.between!==undefined || !plan.some(row=>row.publication))
      throw Error('migration-install-shim');
  }
  const binding = bindingOf(inputs);
  await ports.gate();
  let states = await statesOf(plan, ports);
  if (inputs.prior) {
    const old = await loaded<unknown>(inputs.prior.journal, ports);
    if (!validJournal(old) || inputs.prior.journal.from.slot !== "act" || old.action !== inputs.prior.journal.from.action ||
        old.action === q.action || old.run !== q.run || old.target !== q.target || old.ordinal >= q.ordinal ||
        old.workerSha256 !== q.workerSha256 || old.specSha256 !== q.specSha256 ||
        canonicalJson(old.binding) !== canonicalJson(binding) || canonicalJson(old.plan) !== canonicalJson(plan)) throw Error("evidence-conflict");
    const observation = await loaded<unknown>(inputs.prior.observation, ports);
    if (!object(observation) || !keys(observation, ["version", "run", "target", "action", "nonce", "journalSha256", "states"]) ||
        observation.version !== 1 || observation.run !== q.run || observation.target !== q.target || observation.action !== old.action ||
        !uuid(observation.nonce) || inputs.prior.observation.from.action !== old.action ||
        inputs.prior.observation.from.slot !== `observe-${observation.nonce.replaceAll("-", "")}` ||
        observation.journalSha256 !== inputs.prior.journal.artifact.sha256 || !Array.isArray(observation.states) ||
        canonicalJson(observation.states) !== canonicalJson(states)) throw Error("evidence-conflict");
    prefix(plan, states);
  } else prefix(plan, states, true);
  const journal: ReplacementJournal = { version: 1, run: q.run, target: q.target, action: q.action, ordinal: q.ordinal,
    workerSha256: q.workerSha256, specSha256: q.specSha256, binding, plan };
  const written = await saved(q, "replacement.json", journal, ports);
  let ordinal = 0, publicationChecked = false;
  for (let i = 0; i < plan.length; i++) {
    const row = plan[i];
    if (states[i] === row.after) continue;
    const expected = sha(bytesOf(row));
    await ports.step(q, ordinal++, expected, async () => {
      await ports.gate();
      const current = await statesOf(plan, ports); prefix(plan, current);
      if (canonicalJson(current) !== canonicalJson(states) || current[i] !== row.before && current[i] !== row.between) throw Error("evidence-conflict");
      const prepared = await ports.prepare(row.name, row.before, row.after);
      try {
        if (row.publication && prepared.wait) throw Error("install-input-invalid");
        if (row.publication && !publicationChecked) {
          if (!inputs.inhibition.journal || !ports.beforePublish) throw Error("inhibition-unverified");
          if (migration) await migrationShim(site,q,inputs,ports.migration);
          await ports.beforePublish(site, inputs.inhibition.prior.artifact, inputs.inhibition.prior.from, inputs.inhibition.journal,
            inputs.route, { run: q.run, action: q.action, slot: "act" });
          publicationChecked = true;
        }
        prepared.commit();
        if (prepared.wait) await prepared.wait();
      } finally { prepared.abort(); }
      if (await ports.read(row.name) !== row.after) throw Error("evidence-conflict");
    });
    states = await statesOf(plan, ports); prefix(plan, states);
  }
  if (plan.some((row, i) => states[i] !== row.after)) throw Error("evidence-conflict");
  return written;
}
export async function observeReplacements(site: Site, q: Request, journal: InstallRef, ports: ReplacementPorts): Promise<InstallRef> {
  installRequest(site, q, "observe");
  if (journal.from.run !== q.run || journal.from.action !== q.action || journal.from.slot !== "act" || journal.artifact.name !== "replacement.json") throw Error("evidence-conflict");
  const prior = await loaded<unknown>(journal, ports);
  if (!validJournal(prior) || prior.run !== q.run || prior.target !== q.target || prior.action !== q.action ||
      prior.ordinal !== q.ordinal || prior.specSha256 !== q.specSha256 || prior.workerSha256 !== q.workerSha256) throw Error("evidence-conflict");
  const states = await statesOf(prior.plan, ports); prefix(prior.plan, states);
  const observation: ReplacementObservation = { version: 1, run: q.run, target: q.target, action: q.action,
    nonce: q.nonce, journalSha256: journal.artifact.sha256, states };
  return saved(q, "replacement-observation.json", observation, ports);
}
