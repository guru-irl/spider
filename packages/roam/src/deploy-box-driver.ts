import {installedBytes} from './deploy-site-physical';
import type {ManagerCommandPorts} from './maintenance-jobs';
import {requireConverted,migrationShim,type MigrationInstall} from './deploy-migration-install';
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { expectedJobDefinitions, generatePinnedShim, localReplacementArtifacts, localReplacementFiles, priorReplacementPlan,
  readInstallStage, readPublicationMaterials, type BeforePublish, type InstallInputs, type PublicationDriver,
  type ReadInstallInputs, type Replacement, type ReplacementPorts } from "./deploy-box";
import { legacyBoxTree, verifyInstalledTree, type PriorTree } from "./deploy-mac";
import { copyLocalStage, verifyLocalApprovedCopy, verifyLocalStage } from "./deploy-stage";
import { localPublicationRecord, publishedRecord } from "./deploy-publication-record";
import { supervisorServiceDefinition } from "./relocate/service-install";
import { canonicalJson, type Request, type Site, type Stage } from "./deploy-wire";

export type BoxDriverPorts = {
  migration?: MigrationInstall;
  readInputs: ReadInstallInputs;
  beforePublish: BeforePublish;
  managerDirectory: string;
  home: string;
  guard(): Promise<void>;
  inactive(site: Site): Promise<void>;
  inactiveRaw(site: Site): Promise<void>;
  launcherState(home: string): Promise<"ok" | "missing" | "unsafe" | "path-warning">;
  reloadState(): Promise<"clean" | "dirty" | "unsafe">;
  reload(): void | Promise<void>;
  step: ReplacementPorts["step"];
  readStage?(site: Site, q: Request, inputs: InstallInputs): Promise<Stage>;
  materials?: PublicationDriver["materials"];
  verifyStage?: PublicationDriver["verifyStage"];
  generateShim?(site: Site, stage: Stage, bundle: string, expected: string): Promise<Buffer>;
  copyStage?(site: Site, stage: Stage, packageDir: string): Promise<void>;
  verifyCopy?(site: Site, stage: Stage, packageDir: string): Promise<{ ok: boolean }>;
};
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const b64 = (bytes: Buffer) => bytes.toString("base64");
function decode(value: string | null): Buffer | null {
  if (value === null) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw Error("evidence-conflict");
  return bytes;
}
function path(value: string) {
  if (!isAbsolute(value) || resolve(value) !== value || value === "/" || /[\x00-\x1f\x7f]/.test(value)) throw Error("unsafe-path");
  return value;
}
function text(bytes: Buffer): string { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
function pinned(value: string | null, wanted: string | null): Buffer | null {
  const bytes = decode(value);
  if (bytes === null ? wanted !== null : hash(bytes) !== wanted) throw Error("evidence-conflict");
  return bytes;
}
function assertShim(bytes: Buffer, bundle: string) {
  const lines = text(bytes).split("\n"), decl = lines.filter(line => line.startsWith("  const bundle = "));
  if (lines[0] !== "// spider STABLE shim, generated from scripts/extension-shim.mjs." ||
      !/^\/\/ spider sqlite-addon-guard:v(?:[2-9]|[1-9][0-9]+)$/.test(lines[1]) ||
      decl.length !== 1 || decl[0] !== `  const bundle = ${JSON.stringify(bundle)};`) throw Error("shim-unverified");
}
export function boxLauncher(agent: string, root: string, pi: string, node: string): Buffer {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const values = { PI_CODING_AGENT_DIR: agent, SPIDER_GLOBAL_ROOT: root, SPIDER_ROAM_PI: pi };
  return Buffer.from(["#!/bin/sh", "# Installed by spider roam: `pi` on this box starts the roaming Pi with",
    "# everything spider and roaming need. Explicit settings still win.",
    ...Object.entries(values).map(([name, value]) => '[ "${' + name + '+x}" ] || ' + name + '=' + quote(value)),
    "export " + Object.keys(values).join(" "), 'exec ' + quote(node) + ' ' + quote(pi) + ' "$@"', ""].join("\n"));
}
function directory(dir: string) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) throw Error("unsafe-path");
  return st;
}
function sync(dir: string) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function ensure(dir: string) {
  const parent = dirname(dir); directory(parent);
  if (!lstatSync(dir, { throwIfNoEntry: false })) { mkdirSync(dir, { mode: 0o700 }); sync(parent); }
  directory(dir);
}
function oldValue(name: string, current: string | null, old: readonly Replacement[] | null): string | null {
  if (!old) return current;
  const rows = old.filter(row => row.name === name);
  if (rows.length !== 1) throw Error("evidence-conflict");
  return rows[0].before;
}

/** A22 supplies only the authenticated-input, manager-read and journal boundaries. */
export function createBoxDriver(deps: BoxDriverPorts): PublicationDriver {
  path(deps.home); path(deps.managerDirectory);
  const readStage = deps.readStage ?? readInstallStage, materials = deps.materials ?? readPublicationMaterials;
  const verifyStage = deps.verifyStage ?? verifyLocalStage;
  return { readInputs: deps.readInputs, beforePublish: deps.beforePublish, readStage, materials, verifyStage,
    async prepare(site, q, inputs, stage, material, currentPlan) {
      const migration=await migrationShim(site,q,inputs,deps.migration);
      if (site.role !== "box" || inputs.peers !== undefined || inputs.mac !== undefined || (!migration && inputs.strictness !== "compatible") || !inputs.inhibition.journal) throw Error("install-input-invalid");
      const artifacts = localReplacementArtifacts(site), prior = currentPlan ?? await priorReplacementPlan(site, q, inputs, artifacts);
      const pointerPath = join(site.root, "roam/active-release.json"), pointerIO = localReplacementFiles({ pointer: { path: pointerPath, kind: "file", mode: 0o600 } });
      const pointerNow = await pointerIO.read("pointer"), pointerBefore = oldValue("pointer", pointerNow, prior);
      const pointerBytes = pinned(pointerBefore, inputs.before.pointer);
      if (!pointerBytes) throw Error("published-record-unverified");
      const oldPackage: unknown = JSON.parse(text(pointerBytes));
      if (typeof oldPackage !== "string") throw Error("published-record-unverified");
      const match = /^(\/.*)\/spider-releases\/([a-f0-9]{64})\/node_modules\/@guru-irl\/spider$/.exec(oldPackage);
      if (!match || match[2] === stage.archiveSha256) throw Error("published-record-unverified");
      const prefix = path(match[1]), releases = join(prefix, "spider-releases"), release = join(releases, stage.archiveSha256);
      const nextPackage = join(release, "node_modules/@guru-irl/spider");
      const installed=migration && deps.migration?.record.snapshot.installed;
      const verifyLegacy=()=>{
        if(!installed?.legacy || installed.packageDir!==oldPackage || installed.treeSha256!==inputs.before.tree ||
          hash(Buffer.from(canonicalJson(material.priorTree)))!==inputs.before.tree ||
          canonicalJson(legacyBoxTree(oldPackage))!==canonicalJson(material.priorTree))throw Error('installed-tree-unverified');
      };
      if(installed?.legacy)verifyLegacy();
      else verifyInstalledTree(oldPackage, material.priorTree as PriorTree, inputs.before.tree);
      if(!installed?.legacy || pointerNow!==pointerBefore){
        const active=await publishedRecord(site,migration ? {mode:"inert",run:q.run} : undefined);
        if (active.sha !== match[2] && (!prior || active.sha !== stage.archiveSha256)) throw Error("published-record-unverified");
      }
      if (material.jobs.length !== 1 || material.jobs[0].mode !== "supervisor-v0" ||
          material.jobs[0].label !== "spider-roam-supervisor-v0.service" || material.jobs[0].definitionSha256 !== inputs.before.unit) throw Error("job-unverified");
      const unitPath = join(deps.managerDirectory, material.jobs[0].label), shimPath = join(site.agentDir, "extensions/spider.ts"),
        launcherPath = join(deps.home, "bin/pi"), linkPath = join(prefix, "bin/spider");
      const files = localReplacementFiles({
        pointer: { path: pointerPath, kind: "file", mode: 0o600 }, shim: { path: shimPath, kind: "file", mode: 0o600, priorModes: [0o600, 0o644] },
        launcher: { path: launcherPath, kind: "file", mode: 0o700, priorModes: [0o700, 0o755] },
        unit: { path: unitPath, kind: "file", mode: 0o600, priorModes: [0o600, 0o644] },
        link: { path: linkPath, kind: "symlink" },
      });
      const [shimNow, launcherNow, unitNow, linkNow] = await Promise.all([files.read("shim"), files.read("launcher"), files.read("unit"), files.read("link")]);
      const shimBefore = oldValue("shim", shimNow, prior), launcherBefore = oldValue("launcher", launcherNow, prior), unitBefore = oldValue("unit", unitNow, prior);
      const oldShim = pinned(shimBefore, migration ? hash(migration.inert) : inputs.before.shim), oldLauncher = pinned(launcherBefore, inputs.before.launcher), oldUnit = pinned(unitBefore, inputs.before.unit);
      pinned(linkNow, inputs.before.link);
      if (!oldShim || !oldUnit) throw Error("evidence-conflict");
      if (!migration) assertShim(oldShim, join(oldPackage, "dist/extension.js"));
      if (oldLauncher && text(oldLauncher).split("\n")[1] !== "# Installed by spider roam: `pi` on this box starts the roaming Pi with") throw Error("launcher-unmanaged");
      const launcherState = await deps.launcherState(deps.home);
      if (!(launcherState === "ok" || launcherState === "missing" && oldLauncher === null)) throw Error("launcher-unverified");
      const managed = supervisorServiceDefinition(deps.managerDirectory, site.root, true);
      if (!managed || ![unitBefore, unitNow].includes(b64(Buffer.from(managed.text)))) throw Error("job-unverified");
      const newBundle = join(nextPackage, "dist/extension.js"), observedShim = currentPlan && decode(currentPlan.find(row => row.name === "shim")?.after ?? null);
      const newShim = migration ? migration.successor : currentPlan ? observedShim : await (deps.generateShim ?? generatePinnedShim)(site, stage, newBundle, inputs.shimSha256);
      if (!newShim || hash(newShim) !== inputs.shimSha256) throw Error("evidence-conflict"); assertShim(newShim, newBundle);
      const newLauncher = boxLauncher(site.agentDir, site.root, join(prefix, "bin/pi"), stage.node.path);
      const jobPorts = { async definition() { return text(oldUnit); }, async program() { return join(nextPackage, "dist/roam/supervisor.mjs"); } };
      const definitions = await expectedJobDefinitions(site, material.jobs, stage, jobPorts), newUnit = Buffer.from(definitions[0].definition);
      const record = localPublicationRecord("record", release, material.record), recordHash = hash(material.record), newPointer = Buffer.from(JSON.stringify(nextPackage));
      const unitAfter = b64(newUnit), plan: Replacement[] = [
        { name: "copy", before: null, after: stage.workerSha256 }, { name: "record", before: null, after: recordHash },
        { name: "shim", before: shimBefore, after: b64(migration?.inert ?? newShim) }, { name: "launcher", before: launcherBefore, after: b64(newLauncher) },
        { name: "pointer", before: pointerBefore, after: b64(newPointer), publication: true },
        { name: "unit", before: unitBefore, after: unitAfter }, { name: "reload", before: "pending", after: "done" },
      ];
      function scaffold() {
        if (!lstatSync(release, { throwIfNoEntry: false })) return;
        directory(release);
        if (readdirSync(release).some(name => name !== "node_modules" && name !== ".spider-deploy")) throw Error("stage-unverified");
        const modules = join(release, "node_modules");
        if (!lstatSync(modules, { throwIfNoEntry: false })) return;
        directory(modules);
        if (readdirSync(modules).some(name => name !== "@guru-irl")) throw Error("stage-unverified");
        const scope = join(modules, "@guru-irl");
        if (!lstatSync(scope, { throwIfNoEntry: false })) return;
        directory(scope);
        if (readdirSync(scope).some(name => name !== "spider")) throw Error("stage-unverified");
      }
      async function copyState() {
        scaffold();
        if (!lstatSync(nextPackage, { throwIfNoEntry: false })) return null;
        const check = deps.verifyCopy ? await deps.verifyCopy(site, stage, nextPackage) : await verifyLocalApprovedCopy(site, stage, nextPackage, material.record);
        if (!check.ok) throw Error("stage-unverified");
        return stage.workerSha256;
      }
      async function reloadState() {
        if (await files.read("unit") !== unitAfter) return "pending";
        const state = await deps.reloadState(); if (state === "unsafe") throw Error("job-unverified");
        return state === "clean" ? "done" : "pending";
      }
      const replacements: ReplacementPorts = { migration: deps.migration, ...artifacts, step: deps.step, async gate() { await deps.guard(); await deps.inactiveRaw(site); },
        async read(name) {
          if (name === "copy") return copyState();
          if (name === "record") return record.read(name);
          if (name === "reload") return reloadState();
          return files.read(name);
        },
        async prepare(name, before, after) {
          if (name === "copy") {
            if (before !== null || after !== stage.workerSha256 || await copyState() !== null) throw Error("evidence-conflict");
            directory(releases); ensure(release); ensure(join(release, "node_modules")); ensure(join(release, "node_modules/@guru-irl"));
            if (deps.copyStage) await deps.copyStage(site, stage, nextPackage);
            else await copyLocalStage(site, stage, nextPackage, { scratchParent: releases });
            if (await copyState() !== after) throw Error("stage-unverified");
            return { commit() {}, abort() {} };
          }
          if (name === "record") return record.prepare(name, before, after);
          if (name === "reload") {
            if (before !== "pending" || after !== "done" || await reloadState() !== "pending" || await files.read("unit") !== unitAfter) throw Error("job-unverified");
            await deps.inactiveRaw(site);
            let settled:Promise<void>|undefined;
            return { commit(){settled=Promise.resolve(deps.reload());}, abort(){},async wait(){
              if(!settled)throw Error('job-unverified');await settled;
            } };
          }
          if (name === "unit") await deps.inactive(site);
          return files.prepare(name, before, after);
        },
      };
      return { plan, replacements, jobPorts,
        async verifyTarget() {
          if(installed?.legacy)verifyLegacy();
          if (await copyState() !== stage.workerSha256 || await record.read("record") !== recordHash) throw Error("stage-unverified");
        },
        async verifyFinal() {
          const installed = await publishedRecord(site,migration ? {mode:"inert",run:q.run} : undefined);
          if (installed.sha !== stage.archiveSha256 || await copyState() !== stage.workerSha256 || await record.read("record") !== recordHash ||
              await files.read("link") !== linkNow || await reloadState() !== "done" || await deps.launcherState(deps.home) !== "ok") throw Error("evidence-conflict");
          await deps.inactiveRaw(site);
        },
        async readJob(job) {
          if (job.label !== material.jobs[0].label) throw Error("job-unverified");
          const bytes = decode(await files.read("unit")); if (!bytes) throw Error("job-unverified"); return hash(bytes);
        },
      };
    },
  };
}

/** A normal service observation refuses NeedDaemonReload. During publication
 * the staged unit is deliberately different from the loaded one. Accept that
 * interval only for this exact saved definition, with no job, drop-in or PID. */
export function supervisorPublication(record:MigrationInstall['record'],manager:ManagerCommandPorts):
    Pick<BoxDriverPorts,'inactiveRaw'|'reloadState'|'reload'>{
  const {site,snapshot}=record,job=snapshot.jobs[0],planned=snapshot.publication;
  const label='spider-roam-supervisor-v0.service',file=join(manager.directory,label);
  const keys=['Id','LoadState','ActiveState','MainPID','Job','UnitFileState','FragmentPath','DropInPaths','Transient','NeedDaemonReload'];
  function check(ok:unknown):asserts ok {if(!ok)throw Error('publication-manager');}
  check(site.role==='box' && manager.platform==='linux' && manager.uid===process.getuid?.() && planned &&
    manager.directory===planned.directory && snapshot.jobs.length===1 && job.label===label && job.mode==='supervisor-v0');
  const successor=planned.serviceSha256;
  const ctl=['/usr/bin/systemctl','--user'];
  async function inspect(){
    const before=hash(installedBytes(file,131072));
    check(before===job.definitionSha256 || before===successor);
    const result=await manager.run([...ctl,'show',label,`--property=${keys.join(',')}`,'--all']);
    check(result.code===0 && !result.stderr.length && result.stdout.length<65536 && hash(installedBytes(file,131072))===before);
    const lines=text(result.stdout).replace(/\n$/,'').split('\n');
    const fields=new Map<string,string>();
    for(const line of lines){
      const i=line.indexOf('='),key=line.slice(0,i);
      check(i>0 && keys.includes(key) && !fields.has(key));fields.set(key,line.slice(i+1));
    }
    check(fields.size===keys.length && fields.get('Id')===label && fields.get('LoadState')==='loaded' &&
      ['inactive','failed'].includes(fields.get('ActiveState')!) && fields.get('MainPID')==='0' && fields.get('Job')==='' &&
      fields.get('UnitFileState')==='disabled' && fields.get('FragmentPath')===file && fields.get('DropInPaths')==='' && fields.get('Transient')==='no');
    const dirty=fields.get('NeedDaemonReload');
    check(dirty==='no' || dirty==='yes' && before===successor && before!==job.definitionSha256);
    return {dirty:dirty==='yes',sha:before};
  }
  return {
    async inactiveRaw(actual){check(canonicalJson(site)===canonicalJson(actual));await inspect();},
    async reloadState(){return (await inspect()).dirty?'dirty':'clean';},
    async reload(){
      const head=await record.current();requireConverted(head,site.machine);
      check(head.revision===record.state.revision && head.specSha256===record.state.specSha256 &&
        !head.events.some(e=>e.kind==='revoke-permits') && (await inspect()).dirty);
      const result=await manager.run([...ctl,'daemon-reload']);
      check(result.code===0 && !result.stderr.length && !result.stdout.length);
      const after=await inspect();check(!after.dirty && after.sha===successor);
    },
  };
}
