import type { Job } from "./maintenance-jobs";
export type { Job } from "./maintenance-jobs";
import { createHash } from "node:crypto";
import { publishEvidence } from "./fleet-observe";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import { parseConfig } from "./config";
import type { Peer } from "./contracts";
import { isMachineId } from "./machine-id";
import type { LaunchCheck, LaunchInput } from "./preflight-launch";
import type { ProbeFileRoute, ProbeSlot, TransferProbeResult } from "./preflight-transfer";
import { readPrivateProvisionJson } from "./provision-input";

export type Binding = { version: 1; run: string; machine: MachineId; releaseSha256: string; rosterSha256: string; observedAt: number; expiresAt: number };
export type PreflightProof = Binding & { mode: "compatible"; stageSha256: string; jobs: readonly Job[]; launchSha256: string; transferSha256: string; result: "pass" };
export type PreflightPorts = {
  root: string;
  now(): number;
  window(run: string, archiveSha256: string): Promise<{ observedAt: number; expiresAt: number; releaseSha256: string }>;
  launchInputs(stagePath: string, archiveSha256: string, role: "hub" | "box"): Promise<{ service: LaunchInput; detached: LaunchInput }>;
  observeJobs(root: string): Promise<Job[]>;
  launch(input: LaunchInput): Promise<LaunchCheck>;
  /** Reserve a fresh exclusive, symlink-free remote slot on the pinned enrolled route. */
  reserve(peer: Peer, slot: ProbeSlot): Promise<{ route: ProbeFileRoute; scratchRoot: string; settle(): Promise<void> }>;
  transfer(route: ProbeFileRoute, peer: Peer, slot: ProbeSlot, root: string): Promise<TransferProbeResult>;
  confirmAbsent(route: ProbeFileRoute, path: string): Promise<{ ok: true } | { ok: false; reason: string }>;
};
type IO = { out(text: string): void; err(text: string): void };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const launchDigest = (binding: Binding, stage: string, jobs: unknown, evidence: unknown) => hash(JSON.stringify({
  binding: [binding.version, binding.run, binding.machine, binding.releaseSha256, binding.rosterSha256, binding.observedAt, binding.expiresAt], stage, jobs, evidence,
}));
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string) => Object.keys(v).sort().join(",") === keys;
const refuse = (reason: string): never => { throw new Error(reason); };
const reasons = new Set(["request-invalid", "expired", "binding-mismatch", "job-drift", "job-unverified", "peer-missing", "cleanup-unproved", "migration-unavailable", "service-path", "stage-digest", "deps-digest", "runtime", "cli", "native", "vector", "transfer-slot", "transfer-nonce", "transfer-route", "transfer-write", "transfer-read", "transfer-size", "transfer-mismatch"]);

function privateDir(dir: string, mode = 0o700): void {
  const info = lstatSync(dir);
  if (!isAbsolute(dir) || realpathSync(dir) !== dir || !info.isDirectory() || info.isSymbolicLink() ||
      typeof process.getuid === "function" && info.uid !== process.getuid() ||
      process.platform !== "win32" && (mode === 0o700 ? (info.mode & 0o7777) !== 0o700 : (info.mode & 0o022) !== 0)) throw new Error();
}
function jobsChecked(input: Job[], role: "hub" | "box"): Job[] {
  if (!Array.isArray(input) || !input.length || input.length > 64) return refuse("job-unverified");
  const jobs = [...input].sort((a, b) => a.mode.localeCompare(b.mode) || a.label.localeCompare(b.label));
  const ids = new Set<string>();
  for (const j of jobs) {
    if (!j || !(role === "hub" ? ["hub", "hub-v0"] : ["supervisor", "supervisor-v0"]).includes(j.mode) ||
        typeof j.label !== "string" || !j.label || j.label.length > 255 || !digest.test(j.definitionSha256) ||
        !isAbsolute(j.node) || typeof j.path !== "string" || j.active && !j.path || ids.has(`${j.mode}\0${j.label}`) ||
        (j.active ? !Number.isSafeInteger(j.pid) || j.pid <= 0 || typeof j.birth !== "string" || !j.birth : j.active !== false || j.pid !== null || j.birth !== null)) return refuse("job-unverified");
    ids.add(`${j.mode}\0${j.label}`);
  }
  return jobs;
}
function sameStage(a: LaunchInput, b: LaunchInput, path: string, sha: string, role: "hub" | "box"): boolean {
  return [a, b].every(x => x.role === role && x.archivePath === path && x.archiveSha256 === sha) &&
    a.stageDir === b.stageDir && a.depsRoot === b.depsRoot;
}
function publish(dir: string, name: string, value: unknown): void {
  privateDir(dir);
  publishEvidence(join(dir,name),Buffer.from(JSON.stringify(value)));
}

/** Only a joined caller with independent observation, route and cleanup ports can pass. */
export async function runPreflight(args: readonly string[], io: IO, ports?: PreflightPorts): Promise<number> {
  if (args.length !== 2 || args[0] !== "--request" || !isAbsolute(args[1])) return 2;
  let phase = "request", run = "", machine = "";
  try {
    if (!ports) return refuse("unavailable");
    const root = ports.root || process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
    privateDir(root, 0); const roam = join(root, "roam"); privateDir(roam);
    const configPath = join(roam, "config.json"), configData = readPrivateProvisionJson(configPath, 512 * 1024);
    if (!configData) return refuse("request-invalid");
    const config = parseConfig(configData);
    if (!config.enabled) return refuse("request-invalid");
    machine = config.machineId;
    let request: unknown; try { request = readPrivateProvisionJson(args[1], 16 * 1024); } catch { return refuse("request-invalid"); }
    if (!object(request) || !exact(request, "release,run,version") || request.version !== 1 || typeof request.run !== "string" || !uuid.test(request.run) ||
        !object(request.release) || !exact(request.release, "path,sha256") || typeof request.release.path !== "string" || !isAbsolute(request.release.path) ||
        typeof request.release.sha256 !== "string" || !digest.test(request.release.sha256)) return refuse("request-invalid");
    run = request.run;
    const runRoot = join(roam, "preflight"), runDir = join(runRoot, run), dir = join(runDir, machine);
    for (const d of [runRoot, runDir, dir]) privateDir(d);
    if (args[1] !== join(dir, "request.json") || ["probe.json","proof.json"].some(name=>lstatSync(join(dir,name),{throwIfNoEntry:false}))) return refuse("request-invalid");
    const stage = request.release.path, stageSha = request.release.sha256;
    const window = await ports.window(run, stageSha), now = ports.now();
    if (!Number.isSafeInteger(window.observedAt) || !Number.isSafeInteger(window.expiresAt) || !Number.isSafeInteger(now) ||
        window.observedAt > now || now >= window.expiresAt || window.expiresAt - window.observedAt > 600_000) return refuse("expired");
    if (!digest.test(window.releaseSha256)) return refuse("binding-mismatch");
    const roster = [...config.peers].sort((a, b) => a.machineId.localeCompare(b.machineId));
    const binding: Binding = { version: 1, run, machine: config.machineId, releaseSha256: window.releaseSha256,
      rosterSha256: hash(JSON.stringify([machine, ...roster.map(p => p.machineId)])), observedAt: window.observedAt, expiresAt: window.expiresAt };
    phase = "launch";
    const jobs = jobsChecked(await ports.observeJobs(root), config.role), inputs = await ports.launchInputs(stage, stageSha, config.role);
    if (!sameStage(inputs.service, inputs.detached, stage, stageSha, config.role)) return refuse("binding-mismatch");
    const evidence: LaunchCheck[] = [];
    for (const input of [...jobs.filter(j => j.active || inputs.service.deployPin).map(j => ({ ...inputs.service, node: j.node, path: j.active ? j.path : inputs.service.path })), inputs.detached]) {
      const check = await ports.launch(input); if (!check.ok) return refuse(reasons.has(check.reason) ? check.reason : "unavailable");
      if (evidence.length && JSON.stringify(check) !== JSON.stringify(evidence[0])) return refuse("stage-digest");
      evidence.push(check);
    }
    phase = "transfer";
    const transfer = async (peer:Peer) => {
      const scratchRoot = posix.join(peer.globalRoot, "roam", "preflight");
      const slot = { run, machine: peer.machineId, directory: posix.join(scratchRoot, run, peer.machineId) };
      const reservation = await ports.reserve(peer, slot);
      let result: TransferProbeResult;
      try {
        if (reservation.scratchRoot !== scratchRoot) return refuse("transfer-slot");
        result = await ports.transfer(reservation.route, peer, slot, scratchRoot);
      }
      finally { await reservation.settle(); }
      if (!result.cleanup) return refuse(result.ok ? "cleanup-unproved" : result.reason);
      const c = result.cleanup;
      if (c.removed !== true) return refuse("cleanup-unproved");
      if (c.run !== run || c.machine !== peer.machineId || c.path !== posix.join(slot.directory, "nonce") || !digest.test(c.token)) return refuse("binding-mismatch");
      if (await reservation.route.resolve() !== peer.machineId) return refuse("transfer-route");
      const absent = await ports.confirmAbsent(reservation.route, c.path);
      if (await reservation.route.resolve() !== peer.machineId) return refuse("transfer-route");
      if (!absent.ok) return refuse("cleanup-unproved");
      if (!result.ok) return refuse(result.reason);
      return { run, machine: peer.machineId, slot, token: c.token, settled: true, absent: true, checkedAt: ports.now() };
    };
    const finishes = [];
    const width = config.limits.peerConcurrency;
    if (!Number.isSafeInteger(width) || width < 1) return refuse("request-invalid");
    for (let start=0;start<roster.length;start+=width) {
      const results = await Promise.allSettled(roster.slice(start,start+width).map(transfer));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        finishes.push(result.value);
      }
    }
    phase = "aggregate";
    if (JSON.stringify(jobs) !== JSON.stringify(jobsChecked(await ports.observeJobs(root), config.role))) return refuse("job-drift");
    if (JSON.stringify(readPrivateProvisionJson(configPath, 512 * 1024)) !== JSON.stringify(configData)) return refuse("binding-mismatch");
    const end = ports.now(); if (!Number.isSafeInteger(end) || end < now || end >= window.expiresAt) return refuse("expired");
    const proof: PreflightProof = { ...binding, mode: "compatible", stageSha256: stageSha, jobs,
      launchSha256: launchDigest(binding, stageSha, jobs, evidence), transferSha256: hash(JSON.stringify(finishes)), result: "pass" };
    publish(dir, "probe.json", { binding, evidence, finishes });
    const probe = readPrivateProvisionJson(join(dir, "probe.json"), 256 * 1024);
    if (!object(probe) || JSON.stringify(probe.binding) !== JSON.stringify(binding) ||
        launchDigest(binding, stageSha, jobs, probe.evidence) !== proof.launchSha256 || hash(JSON.stringify(probe.finishes)) !== proof.transferSha256) return refuse("binding-mismatch");
    publish(dir, "proof.json", proof);
    io.out(`${JSON.stringify({ version: 1, run, machine, phase, outcome: "pass", count: roster.length })}\n`);
    return 0;
  } catch (error) {
    const reason = error instanceof Error && reasons.has(error.message) ? error.message : "unavailable";
    io.err(`${JSON.stringify({ version: 1, ...(run ? { run } : {}), ...(machine ? { machine } : {}), phase, outcome: "hold", reason })}\n`);
    return 1;
  }
}

export async function readPreflight(file: string, expected: Binding, verify?: (file: string, expected: Binding, probe: unknown) => Promise<boolean>): Promise<PreflightProof> {
  try {
    const dir = dirname(file), runDir = dirname(dir), preflightDir = dirname(runDir), roam = dirname(preflightDir);
    for (const d of [dir, runDir, preflightDir, roam]) privateDir(d);
    privateDir(dirname(roam), 0);
    if (file !== join(preflightDir, expected.run, expected.machine, "proof.json") || preflightDir !== join(roam, "preflight")) return refuse("binding-mismatch");
    const value = readPrivateProvisionJson(file, 256 * 1024);
    if (!object(value) || !exact(value, "expiresAt,jobs,launchSha256,machine,mode,observedAt,releaseSha256,result,rosterSha256,run,stageSha256,transferSha256,version") ||
        value.version !== 1 || value.mode !== "compatible" || value.result !== "pass" ||
        Object.entries(expected).some(([k, v]) => value[k] !== v) || !isMachineId(value.machine) ||
        ![value.releaseSha256, value.rosterSha256, value.stageSha256, value.launchSha256, value.transferSha256].every(x => typeof x === "string" && digest.test(x)) ||
        typeof value.run !== "string" || !uuid.test(value.run) || !Number.isSafeInteger(value.observedAt) || !Number.isSafeInteger(value.expiresAt) ||
        !Array.isArray(value.jobs) || !object(value.jobs[0])) return refuse("binding-mismatch");
    const observed = value.observedAt as number, expires = value.expiresAt as number;
    if (observed > Date.now() || Date.now() >= expires || expires - observed > 600_000) return refuse("expired");
    const role = value.jobs[0].mode === "hub" || value.jobs[0].mode === "hub-v0" ? "hub" : "box";
    jobsChecked(value.jobs as Job[], role);
    const probe = readPrivateProvisionJson(join(dir, "probe.json"), 256 * 1024);
    if (!object(probe) || !object(probe.binding) || Object.entries(expected).some(([k, v]) => (probe.binding as Record<string, unknown>)[k] !== v) ||
        !Array.isArray(probe.evidence) || !Array.isArray(probe.finishes) ||
        launchDigest(expected, value.stageSha256 as string, value.jobs, probe.evidence) !== value.launchSha256 || hash(JSON.stringify(probe.finishes)) !== value.transferSha256) return refuse("binding-mismatch");
    const config = parseConfig(readPrivateProvisionJson(join(roam, "config.json"), 512 * 1024)), peers = [...config.peers].sort((a, b) => a.machineId.localeCompare(b.machineId));
    if (!config.enabled || config.machineId !== expected.machine || config.role !== role || hash(JSON.stringify([config.machineId, ...peers.map(p => p.machineId)])) !== expected.rosterSha256 || probe.finishes.length !== peers.length) return refuse("binding-mismatch");
    for (const [i, peer] of peers.entries()) { const f = probe.finishes[i];
      if (!object(f) || !object(f.slot) || f.run !== expected.run || f.machine !== peer.machineId || f.slot.run !== expected.run || f.slot.machine !== peer.machineId || f.slot.directory !== posix.join(peer.globalRoot, "roam/preflight", expected.run, peer.machineId) || typeof f.token !== "string" || !digest.test(f.token) || f.settled !== true || f.absent !== true || !Number.isSafeInteger(f.checkedAt) || (f.checkedAt as number) < observed || (f.checkedAt as number) >= expires) return refuse("cleanup-unproved"); }
    if (!verify || !(await verify(file, expected, probe))) return refuse("binding-mismatch");
    return value as PreflightProof;
  } catch { throw new Error("binding-mismatch"); }
}
