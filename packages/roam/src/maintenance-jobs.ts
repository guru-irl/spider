import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { launchctlBinary, systemctlBinary } from "./service-manager";
import { hubServiceDefinition, hubServiceFile, hubServiceLabel, legacyHubServiceDefinition } from "./launchd";
import { supervisorServiceDefinition } from "./relocate/service-install";
import { assertNotPlantable } from "./preflight-launch.js";
import { admitDeploy, readAdmission, readServicePermit, withDeployAdmission } from "./deploy-admission";
import { deployEnv } from "./deploy-owner";
import type { Site } from "./deploy-wire";

export type Job = { mode: "hub" | "hub-v0" | "supervisor" | "supervisor-v0"; label: string; definitionSha256: string; node: string; path: string } &
  ({ active: true; pid: number; birth: string } | { active: false; pid: null; birth: null });
export type Check = { ok: true } | { ok: false; reason: string };
export function createDeployManagerPorts(site:Site):ManagerCommandPorts {
  const base = deployEnv(site), env:NodeJS.ProcessEnv = {...base};
  let runtimeVerified = true;
  if (process.platform === "linux" && !base.SPIDER_TEST_FIXTURE_CHECKOUT) {
    try {
      const uid = process.getuid?.();
      if (uid === undefined) throw Error("manager-runtime-unverified");
      const dir = `/run/user/${uid}`, st = lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) throw Error("manager-runtime-unverified");
      env.XDG_RUNTIME_DIR = dir;
    } catch { runtimeVerified = false; }
  }
  const ports = localPorts(env);
  return {...ports,run(argv,input,timeoutMs) {
    if (!runtimeVerified && argv[0] === "/usr/bin/systemctl") return Promise.resolve({code:-1,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)});
    return ports.run(argv,input,timeoutMs);
  }};
}

export interface ManagerCommandPorts {
  platform: "darwin" | "linux";
  directory: string;
  uid: number;
  run(argv: readonly string[], input?:Buffer, timeoutMs?:number): Promise<{ code: number; stdout: Buffer; stderr: Buffer }>;
}
interface JobPorts {
  platform: "darwin" | "linux";
  directory: string;
  inspect(label: string): Promise<{ active: boolean; loaded?: boolean; pid: number | null; birth: string | null; node: string; path: string; program: string } | null>;
  command(args: readonly string[]): Promise<void>;
  exited(pid: number, birth: string): Promise<boolean>;
  locksClear(root: string): Promise<boolean>;
}
const fail = (reason: string): Check => ({ ok: false, reason });
const ok: Check = { ok: true };
const LEGACY_HUB = "com.spider.roam.hub";
function names(root: string, ports: JobPorts): { mode: Job["mode"]; label: string }[] {
  if (ports.platform === "linux") return [{ mode: "supervisor", label: "spider-roam-supervisor.service" }, { mode: "supervisor-v0", label: "spider-roam-supervisor-v0.service" }];
  const label = hubServiceLabel(root);
  return [{ mode: "hub", label }, { mode: "hub-v0", label: hubServiceLabel(root, "v0") }, ...(label === LEGACY_HUB ? [] : [{ mode: "hub" as const, label: LEGACY_HUB }])];
}
function launchdFile(root: string, directory: string, label: string): string {
  return label === LEGACY_HUB ? join(directory, `${label}.plist`) : hubServiceFile(root, directory, label === hubServiceLabel(root, "v0") ? "v0" : undefined);
}
function launchdDefinition(root: string, directory: string, label: string) {
  return label === LEGACY_HUB && label !== hubServiceLabel(root) ? legacyHubServiceDefinition(root, directory)
    : hubServiceDefinition(root, directory, label === hubServiceLabel(root, "v0") ? "v0" : undefined);
}
function definitionArgs(text: string, platform: JobPorts["platform"]): [string, string] {
  if (platform === "linux") {
    const match = /^ExecStart="((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"(?: --v0)?$/m.exec(text);
    if (!match || match.slice(1).some(value => /\\(?![\\"])/.test(value))) throw new Error("job-unverified");
    const decode = (value: string) => value.replace(/\\([\\"])/g, "$1").replace(/%%/g, "%").replace(/\$\$\$\$/g, "$");
    return [decode(match[1]), decode(match[2])];
  }
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  const strings = [...(args ?? "").matchAll(/<string>([\s\S]*?)<\/string>/g)].map(item => item[1]);
  if (strings.length !== 4 || strings.slice(0, 2).some(value => /&(?!amp;|lt;|gt;|quot;|apos;)/.test(value))) throw new Error("job-unverified");
  const decode = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  return [decode(strings[0]), decode(strings[1])];
}
async function observe(root: string, ports: JobPorts): Promise<Job[]> {
  if (!isAbsolute(root) || resolve(root) !== root || !isAbsolute(ports.directory) || resolve(ports.directory) !== ports.directory || realpathSync(root) !== root) throw new Error("job-unverified");
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || process.getuid && rootStat.uid !== process.getuid() || (rootStat.mode & 0o022) !== 0) throw new Error("job-unverified");
  let directoryExists = true;
  try { if (realpathSync(ports.directory) !== ports.directory) throw new Error("job-unverified"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; directoryExists = false; }
  if (ports.platform === "darwin" && directoryExists) assertNotPlantable([{ path: ports.directory, kind: "node-dir" }]);
  const jobs: Job[] = [];
  for (const entry of names(root, ports)) {
    const v0 = entry.mode.endsWith("-v0");
    const readDefinition = () => {
      const definition = ports.platform === "linux" ? supervisorServiceDefinition(ports.directory, root, v0)
        : launchdDefinition(root, ports.directory, entry.label);
      if (ports.platform === "darwin" && definition) assertNotPlantable([{ path: ports.directory, kind: "node-dir" }]);
      return definition;
    };
    const definition = readDefinition();
    const state = await ports.inspect(entry.label);
    let after;
    try { after = readDefinition(); } catch { throw new Error("job-drift"); }
    const identity = (value: NonNullable<typeof definition>) => "dev" in value ? [value.dev, value.ino] : [value.device, value.inode];
    if (definition === null !== (after === null) || definition && after &&
        (definition.text !== after.text || JSON.stringify(identity(definition)) !== JSON.stringify(identity(after)))) throw new Error("job-drift");
    if (!definition && !state) continue;
    if (!definition || !state || !isAbsolute(state.node) || state.active && !state.path || /[\u0000-\u001f\u007f]/.test(state.path)) throw new Error("job-unverified");
    const [expectedNode, expectedProgram] = definitionArgs(definition.text, ports.platform);
    if (!isAbsolute(expectedNode) || !isAbsolute(expectedProgram) || state.node !== expectedNode || state.active && state.program !== expectedProgram) throw new Error("job-drift");
    const common = { ...entry, definitionSha256: createHash("sha256").update(definition.text).digest("hex"), node: state.node, path: state.path };
    if (state.active) {
      if (!Number.isSafeInteger(state.pid) || (state.pid ?? 0) < 1 || !state.birth) throw new Error("job-unverified");
      jobs.push({ ...common, active: true, pid: state.pid!, birth: state.birth });
    } else {
      if (state.pid !== null || state.birth !== null) throw new Error("job-unverified");
      jobs.push({ ...common, active: false, pid: null, birth: null });
    }
  }
  return jobs.sort((a, b) => a.mode < b.mode ? -1 : a.mode > b.mode ? 1 : a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
}
function sameBinding(a: Job, b: Job): boolean {
  return a.mode === b.mode && a.label === b.label && a.definitionSha256 === b.definitionSha256 && a.node === b.node && (!a.active || a.path === b.path);
}
function compare(jobs: readonly Job[], current: readonly Job[]): boolean {
  return new Set(jobs.map(row => row.label)).size === jobs.length && current.length === jobs.length &&
    jobs.every(job => current.some(row => sameBinding(row, job)));
}
function command(root: string, ports: JobPorts, job: Job, action: "stop" | "start"): string[] {
  if (ports.platform === "linux") return ["/usr/bin/systemctl", "--user", action, job.label];
  const uid = process.getuid?.(); if (uid === undefined) throw new Error("job-unverified");
  return ["/bin/launchctl", action === "stop" ? "bootout" : "bootstrap", `gui/${uid}`,
    launchdFile(root, ports.directory, job.label)];
}
function reason(error: unknown): string { return error instanceof Error && error.message === "job-drift" ? "job-drift" : "job-unverified"; }
function createMaintenanceJobs(ports: JobPorts) {
  return {
    async observeJobs(root: string) { try { return await observe(root, ports); } catch (error) { throw new Error(reason(error)); } },
    async drainJobs(root: string, jobs: readonly Job[]): Promise<Check> {
      try {
        const initial = await observe(root, ports);
        if (!compare(jobs, initial)) return fail("job-drift");
        for (const job of jobs) {
          const before = (await observe(root, ports)).find(row => row.label === job.label);
          if (!before || !sameBinding(before, job) || before.active && (!job.active || before.pid !== job.pid || before.birth !== job.birth)) return fail("job-drift");
          const manager = await ports.inspect(job.label);
          if (!manager || manager.active !== before.active || manager.pid !== before.pid || manager.birth !== before.birth) return fail("job-drift");
          if (before.active || ports.platform === "darwin" && manager.loaded) {
            try { await ports.command(command(root, ports, job, "stop")); }
            catch (error) { return fail(error instanceof Error && error.message === "effect-failed" ? "drain-failed" : "observe"); }
          }
        }
        const after = await observe(root, ports);
        if (!compare(jobs, after) || after.some(row => row.active) || !await ports.locksClear(root)) return fail("drain-failed");
        if (ports.platform === "darwin") for (const job of jobs) {
          const state = await ports.inspect(job.label);
          if (!state || state.active || state.loaded !== false) return fail("drain-failed");
        }
        for (const job of jobs) if (job.active && !await ports.exited(job.pid, job.birth)) return fail("drain-failed");
        return ok;
      } catch (error) { return fail(reason(error)); }
    },
    async verifyDrained(root: string, jobs: readonly Job[]): Promise<Check> {
      try {
        const current = await observe(root, ports);
        if (!compare(jobs, current)) return fail("job-drift");
        if (current.some(job => job.active) || !await ports.locksClear(root)) return fail("observe");
        if (ports.platform === "darwin") for (const job of jobs) {
          const state = await ports.inspect(job.label);
          if (!state || state.active || state.loaded !== false) return fail("observe");
        }
        for (const job of jobs) if (job.active && !await ports.exited(job.pid, job.birth)) return fail("observe");
        return ok;
      } catch (error) { return fail(reason(error)); }
    },
    async restoreJobs(root: string, jobs: readonly Job[]): Promise<Check> {
      try {
        const before = await observe(root, ports);
        if (!compare(jobs, before) || before.some(row => row.active && !jobs.find(job => job.label === row.label)?.active)) return fail("job-drift");
        for (const job of jobs) {
          if (!job.active) continue;
          if (!await ports.exited(job.pid, job.birth)) return fail("restore-failed");
          const current = (await observe(root, ports)).find(row => row.label === job.label);
          if (!current || !sameBinding(current, job)) return fail("job-drift");
          if (!current.active) {
            if (ports.platform === "darwin") assertNotPlantable([{ path: ports.directory, kind: "node-dir" }]);
            try {
              const admitted = await withDeployAdmission(root, async () => {
                const latest = (await observe(root, ports)).find(row => row.label === job.label);
                if (!latest || latest.active || !sameBinding(latest, job) || !admitDeploy(root, "service", job.label)) return false;
                const admission = await readAdmission(root);
                if (admission.state !== "valid") return false;
                if (admission.mode !== "normal") {
                  const permit = readServicePermit(root, job.label);
                  if (!permit || permit.run !== admission.run || permit.generation !== admission.generation || permit.mode !== job.mode || permit.definitionSha256 !== job.definitionSha256) return false;
                }
                await ports.command(command(root, ports, job, "start"));
                return true;
              });
              if (!admitted) return fail("not-authorized");
            } catch (error) { return fail(error instanceof Error && error.message === "effect-failed" ? "restore-failed" : "observe"); }
          }
        }
        const after = await observe(root, ports);
        if (!compare(jobs, after) || jobs.some(job => {
          const row = after.find(item => item.label === job.label);
          return !row || row.active !== job.active || job.active && row.active && (row.pid === job.pid || row.birth === job.birth);
        })) return fail("job-drift");
        return ok;
      } catch (error) { return fail(reason(error)); }
    },
  };
}

const MAX_OUTPUT = 128 * 1024;
async function output(ports: ManagerCommandPorts, argv: readonly string[]): Promise<Buffer> {
  const result = await ports.run(argv);
  if (result.code !== 0 || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > MAX_OUTPUT || result.stderr.length > MAX_OUTPUT) throw new Error("job-unverified");
  return result.stdout;
}
function text(bytes: Buffer): string { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
function nul(bytes: Buffer): string[] {
  if (!bytes.length || bytes[bytes.length - 1] !== 0) throw new Error("job-unverified");
  return text(bytes.subarray(0, -1)).split("\0");
}
function properties(bytes: Buffer): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const line of text(bytes).trimEnd().split("\n")) {
    const at = line.indexOf("=");
    if (at < 1 || Object.hasOwn(result, line.slice(0, at))) throw new Error("job-unverified");
    result[line.slice(0, at)] = line.slice(at + 1);
  }
  return result;
}
function serviceLocksClear(root: string, uid: number): boolean {
  const base = join(root, "roam", "locks");
  for (const target of [root, join(root, "roam"), base, ...["roam-hub", "roam-supervisor"].map(key => join(base, createHash("sha256").update(key).digest("hex")))]) {
    let stat;
    try { stat = lstatSync(target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o022) !== 0) throw new Error("job-unverified");
    if (target !== root && target !== join(root, "roam") && target !== base && readdirSync(target).length !== 0) return false;
  }
  return true;
}
async function linuxBirth(ports: ManagerCommandPorts, pid: number): Promise<string> {
  const value = text(await output(ports, ["/bin/cat", `/proc/${pid}/stat`]));
  const end = value.lastIndexOf(") ");
  if (end < 0 || !value.startsWith(`${pid} (`)) throw new Error("job-unverified");
  const fields = value.slice(end + 2).trim().split(/\s+/);
  if (fields[0] === "Z" || !/^[0-9]+$/.test(fields[19] ?? "")) throw new Error("job-unverified");
  return `linux:${fields[19]}`;
}
async function processExited(ports: ManagerCommandPorts, pid: number, birth: string): Promise<boolean> {
  const lines = text(await output(ports, ["/bin/ps", "-A", "-o", "pid="])).trim().split(/\s+/);
  if (!lines.length || lines.some(line => !/^(0|[1-9][0-9]*)$/.test(line))) throw new Error("job-unverified");
  if (!lines.includes(String(pid))) return true;
  const current = ports.platform === "linux" ? await linuxBirth(ports, pid) : await macBirth(ports, pid);
  return current !== birth;
}
async function linuxProcess(ports: ManagerCommandPorts, pid: number, root: string, node: string, program: string, v0: boolean) {
  const birth = await linuxBirth(ports, pid);
  const uid = text(await output(ports, ["/usr/bin/stat", "-c", "%u", `/proc/${pid}`])).trim();
  const executable = text(await output(ports, ["/usr/bin/readlink", `/proc/${pid}/exe`])).trim();
  const args = nul(await output(ports, ["/bin/cat", `/proc/${pid}/cmdline`]));
  const env = nul(await output(ports, ["/bin/cat", `/proc/${pid}/environ`]));
  const paths = env.filter(item => item.startsWith("PATH=")), roots = env.filter(item => item.startsWith("SPIDER_GLOBAL_ROOT="));
  if (uid !== String(ports.uid) || executable !== realpathSync(node) || args.length !== (v0 ? 3 : 2) || args[0] !== node || args[1] !== program ||
      v0 && args[2] !== "--v0" || paths.length !== 1 || roots.length !== 1 || roots[0] !== `SPIDER_GLOBAL_ROOT=${root}` || !paths[0].slice(5) || await linuxBirth(ports, pid) !== birth) throw new Error("job-drift");
  return { active: true as const, loaded: true, pid, birth, node, program, path: paths[0].slice(5) };
}
async function linuxInspect(root: string, ports: ManagerCommandPorts, label: string) {
  const v0 = label.endsWith("-v0.service"), file = join(ports.directory, label);
  const definition = supervisorServiceDefinition(ports.directory, root, v0);
  const args = ["/usr/bin/systemctl", "--user", "show", label, "--property=Id,LoadState,ActiveState,MainPID,FragmentPath,DropInPaths,NeedDaemonReload,Transient", "--all"];
  const read = async () => properties(await output(ports, args));
  const row = await read();
  if (row.Id !== label || row.DropInPaths !== "" || row.NeedDaemonReload !== "no" || row.Transient !== "no" ||
      !["loaded", "not-found"].includes(row.LoadState) || !["active", "inactive", "failed"].includes(row.ActiveState) || !/^(0|[1-9][0-9]*)$/.test(row.MainPID ?? "")) throw new Error("job-unverified");
  if (!definition) {
    if (row.LoadState !== "not-found" || row.ActiveState !== "inactive" || row.MainPID !== "0" || row.FragmentPath !== "") throw new Error("job-unverified");
    return null;
  }
  if (row.LoadState !== "loaded" || row.FragmentPath !== file) throw new Error("job-drift");
  const [node, program] = definitionArgs(definition.text, "linux"), pid = Number(row.MainPID);
  if (!Number.isSafeInteger(pid) || row.ActiveState === "active" && pid < 1 || row.ActiveState !== "active" && pid !== 0) throw new Error("job-unverified");
  if (!pid) return { active: false as const, loaded: true, pid: null, birth: null, node, program, path: "" };
  const process = await linuxProcess(ports, pid, root, node, program, v0);
  if (JSON.stringify(await read()) !== JSON.stringify(row)) throw new Error("job-drift");
  return process;
}
function managerPorts(root: string, ports: ManagerCommandPorts): JobPorts {
  return { platform: ports.platform, directory: ports.directory,
    inspect: label => ports.platform === "linux" ? linuxInspect(root, ports, label) : macInspect(root, ports, label),
    async command(argv) {
      const result = await ports.run(argv);
      if (!Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > MAX_OUTPUT || result.stderr.length > MAX_OUTPUT || !Number.isSafeInteger(result.code)) throw new Error("observe");
      if (result.code !== 0) throw new Error(result.code > 0 ? "effect-failed" : "observe");
    },
    exited: (pid, birth) => processExited(ports, pid, birth),
    async locksClear() { return serviceLocksClear(root, ports.uid); },
  };
}
export function createManagerJobs(ports: ManagerCommandPorts): { observeJobs(root: string): Promise<Job[]>; drainJobs(root: string, jobs: readonly Job[]): Promise<Check>; verifyDrained(root: string, jobs: readonly Job[]): Promise<Check>; restoreJobs(root: string, jobs: readonly Job[]): Promise<Check> } {
  return {
    observeJobs: (root: string) => createMaintenanceJobs(managerPorts(root, ports)).observeJobs(root),
    drainJobs: (root: string, jobs: readonly Job[]) => createMaintenanceJobs(managerPorts(root, ports)).drainJobs(root, jobs),
    verifyDrained: (root: string, jobs: readonly Job[]) => createMaintenanceJobs(managerPorts(root, ports)).verifyDrained(root, jobs),
    restoreJobs: (root: string, jobs: readonly Job[]) => createMaintenanceJobs(managerPorts(root, ports)).restoreJobs(root, jobs),
  };
}
async function macBirth(ports: ManagerCommandPorts, pid: number): Promise<string> {
  const value = text(await output(ports, ["/bin/ps", "-p", String(pid), "-o", "uid=", "-o", "lstart="])).trim();
  const match = /^(\d+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/.exec(value);
  if (!match || match[1] !== String(ports.uid)) throw new Error("job-unverified");
  return `posix:${match[2]}`;
}
function launchdFields(bytes: Buffer): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const match of text(bytes).matchAll(/^\t(path|program|state|pid) = (.*)$/gm)) {
    if (Object.hasOwn(result, match[1])) throw new Error("job-unverified");
    result[match[1]] = match[2].trim();
  }
  return result;
}
async function macInspect(root: string, ports: ManagerCommandPorts, label: string): Promise<Awaited<ReturnType<typeof linuxInspect>>> {
  const v0 = label === hubServiceLabel(root, "v0"), file = launchdFile(root, ports.directory, label);
  const definition = launchdDefinition(root, ports.directory, label);
  const read = () => ports.run(["/bin/launchctl", "print", `gui/${ports.uid}/${label}`]);
  const result = await read();
  if (!Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > MAX_OUTPUT || result.stderr.length > MAX_OUTPUT) throw new Error("job-unverified");
  if (result.code === 113 && /could not find (?:the |specified )?service\b|\bnot loaded\b|\bno such process\b/i.test(text(result.stderr))) {
    if (!definition) return null;
    const [node, program] = definitionArgs(definition.text, "darwin");
    return { active: false, loaded: false, pid: null, birth: null, node, program, path: "" };
  }
  if (result.code !== 0 || !definition) throw new Error("job-unverified");
  const fields = launchdFields(result.stdout), [node, program] = definitionArgs(definition.text, "darwin");
  if (fields.path !== file || fields.program !== node || !["running", "waiting", "not running"].includes(fields.state)) throw new Error("job-drift");
  if (fields.state !== "running") {
    if (fields.pid !== undefined) throw new Error("job-unverified");
    return { active: false, loaded: true, pid: null, birth: null, node, program, path: "" };
  }
  if (!/^[1-9][0-9]*$/.test(fields.pid ?? "") || !Number.isSafeInteger(Number(fields.pid))) throw new Error("job-unverified");
  const pid = Number(fields.pid), birth = await macBirth(ports, pid);
  const command = text(await output(ports, ["/bin/ps", "-Eww", "-p", String(pid), "-o", "command="])).trim();
  const expected = `${node} ${program} roam ${v0 ? "hub-v0" : "hub"} `;
  if (/\s/.test(node) || /\s/.test(program) || !command.startsWith(expected)) throw new Error("job-drift");
  const rawEnv = command.slice(expected.length);
  const matches = [...rawEnv.matchAll(/(?:^| )([A-Za-z_][A-Za-z0-9_]*)=/g)];
  if (!matches.length || matches[0].index !== 0 || /[\u0000-\u001f\u007f]/.test(rawEnv)) throw new Error("job-unverified");
  const env = matches.map((match, index) => rawEnv.slice(match.index! + (index ? 1 : 0), matches[index + 1]?.index ?? rawEnv.length));
  const paths = env.filter(item => item.startsWith("PATH=")), roots = env.filter(item => item.startsWith("SPIDER_GLOBAL_ROOT="));
  if (paths.length !== 1 || roots.length !== 1 || roots[0] !== `SPIDER_GLOBAL_ROOT=${root}` || !paths[0].slice(5) || await macBirth(ports, pid) !== birth) throw new Error("job-drift");
  const after = await read();
  if (after.code !== 0 || JSON.stringify(launchdFields(after.stdout)) !== JSON.stringify(fields)) throw new Error("job-drift");
  return { active: true, loaded: true, pid, birth, node, program, path: paths[0].slice(5) };
}

function localPorts(cleanEnv?:NodeJS.ProcessEnv):ManagerCommandPorts {
  const platform = process.platform, uid = process.getuid?.();
  if ((platform !== "linux" && platform !== "darwin") || uid === undefined) throw new Error("job-unverified");
  const home = cleanEnv?.HOME ?? homedir(), config = cleanEnv ? cleanEnv.XDG_CONFIG_HOME || join(home,".config") : process.env.XDG_CONFIG_HOME || join(home,".config");
  const directory = platform === "darwin" ? join(home, "Library", "LaunchAgents") : join(config, "systemd", "user");
  const selected = cleanEnv ?? process.env;
  if (!isAbsolute(directory) || selected.SPIDER_TEST_FIXTURE_CHECKOUT && !(platform === "darwin" ? selected.SPIDER_TEST_ROAM_LAUNCHCTL : selected.SPIDER_TEST_ROAM_SYSTEMCTL)) throw new Error("job-unverified");
  const env = cleanEnv ?? { HOME: homedir(), PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS };
  return { platform, directory, uid, run(argv, input, timeoutMs = 15_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1) throw Error("manager-timeout-invalid");
    if (input !== undefined && (!Buffer.isBuffer(input) || input.length > 65536 || argv.length !== 2 || argv[0] !== "/usr/bin/crontab" || argv[1] !== "-")) throw Error("manager-input-invalid");
    const binary = argv[0] === "/bin/launchctl" ? launchctlBinary() : argv[0] === "/usr/bin/systemctl" ? systemctlBinary() : argv[0];
    if (cleanEnv && argv[0] === "/bin/launchctl" && binary !== (cleanEnv.SPIDER_TEST_ROAM_LAUNCHCTL ?? "/bin/launchctl") ||
        cleanEnv && argv[0] === "/usr/bin/systemctl" && binary !== (cleanEnv.SPIDER_TEST_ROAM_SYSTEMCTL ?? "/usr/bin/systemctl")) throw Error("manager-binary-drift");
    return new Promise(done => {
      const args = cleanEnv ? ["-i", ...Object.entries(cleanEnv).map(([k,v]) => `${k}=${v}`), ...(binary === "/bin/ps" ? ["TZ=UTC"] : []), binary, ...argv.slice(1)] : argv.slice(1);
      const child = execFile(cleanEnv ? "/usr/bin/env" : binary, args, { encoding: "buffer", timeout: Math.min(15_000,timeoutMs), maxBuffer: MAX_OUTPUT, env: cleanEnv ? {} : env }, (error, stdout, stderr) => {
        done({ code: error ? typeof error.code === "number" ? error.code : -1 : 0, stdout: stdout ?? Buffer.alloc(0), stderr: stderr ?? Buffer.alloc(0) });
      });
      if (input !== undefined) { child.stdin?.on("error",() => {}); child.stdin?.end(input); }
    });
  }};
}
function localManager(): ReturnType<typeof createManagerJobs> { return createManagerJobs(localPorts()); }
export async function observeJobs(root: string): Promise<Job[]> {
  try { return await localManager().observeJobs(root); } catch (error) { throw new Error(reason(error)); }
}
export async function drainJobs(root: string, jobs: readonly Job[]): Promise<Check> {
  try { return await localManager().drainJobs(root, jobs); } catch { return fail("job-unverified"); }
}
export async function restoreJobs(root: string, jobs: readonly Job[]): Promise<Check> {
  try { return await localManager().restoreJobs(root, jobs); } catch { return fail("job-unverified"); }
}

export async function verifyDrained(root: string, jobs: readonly Job[]): Promise<Check> {
  try { return await localManager().verifyDrained(root, jobs); } catch { return fail("job-unverified"); }
}
