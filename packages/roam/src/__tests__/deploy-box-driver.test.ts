import { piSessionId } from "./deploy-session-fixture";
import {supervisorPublication} from '../deploy-box-driver';
import type {ManagerCommandPorts} from '../maintenance-jobs';
import {installedService} from '../deploy-service-replacement';
import {legacyBoxTree} from '../deploy-mac';
import {activateMigrationShim} from '../deploy-migration-adoption';
import {applyFixture} from './deploy-migration-install-fixture';
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createBoxDriver, type BoxDriverPorts } from "../deploy-box-driver";
import { observeBoxReplacements, observeReplacements, publishBox, publishBoxArtifacts, type InstallInputs, type InstallRef, type PublicationDriver, type ReplacementPorts } from "../deploy-box";
import { localPublicationRecord, publicationRecordBytes } from "../deploy-publication-record";
import { renderSupervisorUnit } from "../systemd";
import { canonicalJson, type Job, type Request, type Site, type Stage } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";
import { joinInstallProvider, parseInstallActionInputs } from "../deploy-install";

const run = "00000000-0000-4000-8000-000000000001", oldSha = "a".repeat(64), nextSha = "b".repeat(64), worker = "c".repeat(64);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex"), enc = (value: unknown) => Buffer.from(canonicalJson(value));
function approved(archiveSha256: string, machine: string) {
  const manifest = enc({ version: 1, archiveSha256, entries: [] });
  const platforms = enc({ version: 1, archiveSha256, manifestSha256: hash(manifest), platforms: [] });
  const approval = enc({ version: 1, attempt: run, archiveSha256, manifestSha256: hash(manifest),
    platformsSha256: hash(platforms), hub: machine, peers: [], controller: piSessionId(1) });
  return publicationRecordBytes(run, archiveSha256, approval, manifest, platforms);
}
function fileRef(name: string, sha256 = worker): InstallRef {
  return { artifact: { name, sha256, bytes: 42 }, from: { run, action: "d".repeat(64), slot: "in" } };
}
function shim(bundle: string) {
  return Buffer.from(`// spider STABLE shim, generated from scripts/extension-shim.mjs.\n// spider sqlite-addon-guard:v2\n  const bundle = ${JSON.stringify(bundle)};\n`);
}
async function fixture(crashOrdinal: number,legacy=false) {
  const outer = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "box-publication-")), root = join(outer, "site"), fake = deployFakes();
  mkdirSync(root, { mode: 0o700 });
  const site: Site = { ...fake.site, role: "box", root, agentDir: join(root, "agent"), runDir: join(root, "roam/deploy/runs") };
  const home = join(root, "home"), prefix = join(root, "npm"), releases = join(prefix, "spider-releases"),
    oldRoot = join(releases, oldSha), newRoot = join(releases, nextSha), oldPkg = join(oldRoot, "node_modules/@guru-irl/spider"),
    newPkg = join(newRoot, "node_modules/@guru-irl/spider"), managerDirectory = join(root, "manager");
  for (const dir of [oldPkg, managerDirectory, join(home, "bin"), join(prefix, "bin"), join(site.agentDir, "extensions"), join(root, "roam/deploy")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const oldFile = Buffer.from("old package"), file = join(oldPkg, "package.json"); writeFileSync(file, oldFile, { mode: 0o600 });
  const priorTree = legacy?legacyBoxTree(oldPkg):{ version: 1, entries: [{ path: "package.json", kind: "file", sha256: hash(oldFile), mode: 0o600, exec: false }] };
  const treeSha = hash(enc(priorTree)), oldRecord = approved(oldSha, site.machine), newRecord = approved(nextSha, site.machine);
  if(!legacy){
    const recordIO = localPublicationRecord("record", oldRoot, oldRecord), oldRecordStep = await recordIO.prepare("record", null, hash(oldRecord));
    try { oldRecordStep.commit(); } finally { oldRecordStep.abort(); }
  }
  onTestFinished(() => {
    for (const path of [join(oldRoot, ".spider-deploy"), join(newRoot, ".spider-deploy")]) if (existsSync(path)) chmodSync(path, 0o700);
    rmSync(outer, { recursive: true, force: true });
  });
  const pointer = join(root, "roam/active-release.json"), oldPointer = Buffer.from(JSON.stringify(oldPkg)); writeFileSync(pointer, oldPointer, { mode: 0o600 });
  const shimPath = join(site.agentDir, "extensions/spider.ts"), oldShim = shim(join(oldPkg, "dist/extension.js")); writeFileSync(shimPath, oldShim, { mode: 0o600 });
  const newShim = shim(join(newPkg, "dist/extension.js"));
  const launcher = join(home, "bin/pi"), oldLauncher = Buffer.from("#!/bin/sh\n# Installed by spider roam: `pi` on this box starts the roaming Pi with\nold\n");
  writeFileSync(launcher, oldLauncher, { mode: 0o700 });
  const unitPath = join(managerDirectory, "spider-roam-supervisor-v0.service"), node = "/verified/node";
  const oldUnit = renderSupervisorUnit({ node, supervisor: join(oldPkg, "dist/roam/supervisor.mjs"), coreUnit: "spider-core.service", globalRoot: root, mode: "v0" });
  writeFileSync(unitPath, oldUnit, { mode: 0o600 });
  const job: Job = { mode: "supervisor-v0", label: "spider-roam-supervisor-v0.service", definitionSha256: hash(Buffer.from(oldUnit)),
    node, path: "/workspace", active: false, pid: null, birth: null };
  const stageRef = fileRef("tree.json"), stage: Stage = { archiveSha256: nextSha, workerSha256: worker, node: { path: node, sha256: "e".repeat(64) }, manifest: stageRef };
  const inputs: InstallInputs = { version: 1, archiveSha256: nextSha, stage: stageRef, node: fileRef("node.json"),
    priorTree: fileRef("prior-tree.json", treeSha), approval: fileRef("approval.json"), manifest: fileRef("manifest.json"),
    platforms: fileRef("platforms.json"), roster: fileRef("roster.json"),
    inhibition: { prior: fileRef("external.json"), journal: fileRef("journal.json") }, strictness: "compatible",
    route: { socket: "/site/core.sock", coreId: "core" }, shimSha256: hash(newShim),
    before: { unit: job.definitionSha256, shim: hash(oldShim), launcher: hash(oldLauncher), link: null, pointer: hash(oldPointer), tree: treeSha } };
  const request = (action: string, ordinal: number): Request => ({ version: 1, run, action, parent: run, ordinal, revision: ordinal,
    intentAt: 1, step: "install", verb: "install", role: "act", target: site.machine,
    nonce: "00000000-0000-4000-8000-000000000003", specSha256: worker, workerSha256: worker,
    inputsSha256: null,
    input: { name: "spec.json", sha256: worker, bytes: 42 } });
  const first = request("1".repeat(64), 1), second = request("2".repeat(64), 2), observerNonce = "00000000-0000-4000-8000-000000000004";
  for (const dir of [join(site.runDir, run, first.action, "act"), join(site.runDir, run, second.action, "act"),
    join(site.runDir, run, first.action, `observe-${observerNonce.replaceAll("-", "")}`)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let bound = inputs, interrupted = false, running = false, gates = 0, reloads = 0, starts = 0, observed: ReplacementPorts | undefined;
  const deps: BoxDriverPorts = { managerDirectory, home,
    readInputs(_site, _q, parse) { return parse(bound); }, async beforePublish(_site, _prior, _from, _journal, _route, at) {
      gates++; writeFileSync(join(site.runDir, at.run, at.action, "act/inhibited.json"), enc({ version: 1, ok: true }), { mode: 0o600, flag: "wx" });
    }, async guard() {},
    async inactive() {}, async inactiveRaw() { if (running) throw Error("supervisor-running"); }, async launcherState() { return "ok"; },
    async reloadState() { return reloads ? "clean" : "dirty"; }, reload() { reloads++; },
    async step(_q, ordinal, _expected, work) { await work(); if (!interrupted && ordinal === crashOrdinal) { interrupted = true; throw Error("interrupted"); } },
    async readStage() { return stage; }, async materials() { return { record: newRecord, priorTree, jobs: [job] }; },
    async verifyStage() { return { ok: true }; }, async generateShim(_s, _stage, bundle, expected) {
      const bytes = shim(bundle); if (hash(bytes) !== expected) throw Error("shim-pin"); return bytes;
    },
    async copyStage(_s, _stage, destination) { mkdirSync(destination, { mode: 0o700 }); writeFileSync(join(destination, "package.json"), "new package", { mode: 0o600 }); },
    async verifyCopy(_s, _stage, destination) { try { return { ok: readFileSync(join(destination, "package.json"), "utf8") === "new package" }; } catch { return { ok: false }; } },
  };
  const real = createBoxDriver(deps), driver: PublicationDriver = { ...real,
    async prepare(...args) { const result = await real.prepare(...args); observed = result.replacements; return result; } };
  return { deps, site, root, outer, job, inputs, first, second, observerNonce, oldPkg, newPkg, newRoot, pointer, shimPath, newShim, launcher, unitPath, driver,
    observed: () => observed!, setInputs: (value: InstallInputs) => { bound = value; }, setRunning: () => { running = true; },
    gates: () => gates, reloads: () => reloads, starts: () => starts };
}

it("holds when another account can replace an ancestor of the publication paths", async () => {
  const f = await fixture(99); chmodSync(f.outer, 0o777);
  try { await expect(publishBox(f.site, f.first, f.driver)).rejects.toThrow();
    expect(JSON.parse(readFileSync(f.pointer, "utf8"))).toBe(f.oldPkg); }
  finally { chmodSync(f.outer, 0o700); }
});

it("replaces owner-controlled readable shims without making the launcher non-executable", async () => {
  const f = await fixture(99); chmodSync(f.shimPath, 0o644); chmodSync(f.unitPath, 0o644);
  chmodSync(join(f.site.agentDir, "extensions"), 0o755); chmodSync(join(f.root, "manager"), 0o755);
  await publishBox(f.site, f.first, f.driver);
  expect(statSync(f.shimPath).mode & 0o777).toBe(0o600);
  expect(statSync(f.launcher).mode & 0o777).toBe(0o700);
});

it("returns the durable journal and job replacements for receipt binding", async () => {
  const f = await fixture(99), result = await publishBoxArtifacts(f.site, f.first, f.driver);
  expect(result.claim.name).toBe("publication.json");
  expect(result.artifacts.map(row => row.name).sort()).toEqual(["inhibited.json", "publication.json", "replacement.json", "replacements.json"]);
});

it("binds publication and installed readback to the same approved stage and manifest", async () => {
  const f = await fixture(99), pin = {path:"/pin",sha256:worker};
  const verification = {version:1,generation:1,archiveSha256:nextSha,workerSha256:worker,releaseSha256:worker,build:"build",piVersion:"1.2.3",homes:[],
    installedRoot:"/package",manifest:f.inputs.stage,releaseManifest:f.inputs.manifest,pointer:pin,shim:pin,launcher:pin,service:pin,settings:pin,node:pin,cli:{path:"/cli"}};
  const combined = {version:1,publication:f.inputs,verification};
  expect(parseInstallActionInputs(combined)).toEqual(combined);
  expect(()=>parseInstallActionInputs({...combined,verification:{...verification,archiveSha256:oldSha}})).toThrow();
  expect(()=>parseInstallActionInputs({...combined,verification:{...verification,releaseManifest:{...verification.releaseManifest,artifact:{...verification.releaseManifest.artifact,sha256:oldSha}}}})).toThrow();
});

it("joins the publication artifacts to an independently verified install claim and observation", async () => {
  const f = await fixture(99), proof = {name:"claim.json",bytes:1,sha256:worker};
  let authenticated = 0, verified = 0;
  const provider = joinInstallProvider({driver:()=>f.driver,async authenticate(){authenticated++;},verifier:{
    async act(){verified++; expect(JSON.parse(readFileSync(f.pointer,"utf8"))).toBe(f.newPkg); return proof;},
    async observe(_site,q,nonce){return {action:q.action,target:q.target,at:1,job:nonce,digest:worker,facts:{}};},
  }});
  const result = await provider.act(f.site,f.first);
  expect({name:result.name,bytes:result.bytes,sha256:result.sha256}).toEqual(proof);
  expect(result.artifacts?.map(a=>a.name).sort()).toEqual(["inhibited.json","publication.json","replacement.json","replacements.json"]);
  expect(authenticated).toBe(1); expect(verified).toBe(1);
  const observed = await provider.observe(f.site,{...f.first,role:"observe",nonce:f.observerNonce},f.observerNonce);
  expect(observed.job).toBe(f.observerNonce);
  expect(observed.artifacts?.map(a=>a.name)).toEqual(["replacement-observation.json"]);
});

it("holds before changing the shim when the supervisor is running", async () => {
  const f = await fixture(99), oldShim = readFileSync(f.shimPath); f.setRunning();
  await expect(publishBox(f.site, f.first, f.driver)).rejects.toThrow("supervisor-running");
  expect(readFileSync(f.shimPath)).toEqual(oldShim); expect(JSON.parse(readFileSync(f.pointer, "utf8"))).toBe(f.oldPkg);
});

it("leaves the box pointer unchanged when the fresh publication check refuses", async () => {
  const f = await fixture(99), driver: PublicationDriver = { ...f.driver, async beforePublish() { throw Error("gate-refused"); } };
  await expect(publishBox(f.site, f.first, driver)).rejects.toThrow("gate-refused");
  expect(JSON.parse(readFileSync(f.pointer, "utf8"))).toBe(f.oldPkg); expect(f.starts()).toBe(0);
});

it("holds an interrupted box publication when the release root gains an unmanaged file", async () => {
  const f = await fixture(2);
  await expect(publishBox(f.site, f.first, f.driver)).rejects.toThrow("interrupted");
  const bytes = readFileSync(join(f.site.runDir, run, f.first.action, "act/replacement.json")), journal: InstallRef = {
    artifact: { name: "replacement.json", bytes: bytes.length, sha256: hash(bytes) }, from: { run, action: f.first.action, slot: "act" } };
  const observation = await observeReplacements(f.site, { ...f.first, role: "observe", nonce: f.observerNonce }, journal, f.observed());
  writeFileSync(join(f.newRoot, "unmanaged"), "not approved", { mode: 0o600 });
  f.setInputs({ ...f.inputs, prior: { journal, observation } });
  await expect(publishBox(f.site, f.second, f.driver)).rejects.toThrow();
  expect(JSON.parse(readFileSync(f.pointer, "utf8"))).toBe(f.oldPkg);
});

it.each([2, 4, 5])("continues a real box publication after replacement ordinal %i without starting a service", async ordinal => {
  const f = await fixture(ordinal);
  await expect(publishBox(f.site, f.first, f.driver)).rejects.toThrow("interrupted");
  const observe = { ...f.first, role: "observe" as const, nonce: f.observerNonce };
  const prior = await observeBoxReplacements(f.site, observe, f.driver);
  f.setInputs({ ...f.inputs, prior });
  const claim = await publishBox(f.site, f.second, f.driver);
  expect(claim.name).toBe("publication.json"); expect(JSON.parse(readFileSync(f.pointer, "utf8"))).toBe(f.newPkg);
  expect(readFileSync(f.shimPath)).toEqual(f.newShim); expect(readFileSync(f.unitPath, "utf8")).toContain(join(f.newPkg, "dist/roam/supervisor.mjs"));
  expect(f.gates()).toBe(1); expect(f.reloads()).toBe(1); expect(f.starts()).toBe(0);
});

it('requires a site conversion latch and publishes the migration with the run notice still inert',async()=>{
  const f=await fixture(99),m=applyFixture(f.site,f.first,f.inputs,f.newShim);
  f.setInputs(m.inputs);
  const driver=createBoxDriver({...f.deps,migration:m.migration});
  const publish=()=>publishBox(f.site,f.first,driver);
  const latch=m.state.firstApply;
  m.state.firstApply=null;
  await expect(publish()).rejects.toThrow('migration-install-latch');
  m.state.firstApply=latch;m.state.progress.converted=false;
  await expect(publish()).rejects.toThrow('migration-install-latch');
  m.state.progress.converted=true;
  expect(m.calls()).toBe(0);
  expect((await publish()).name).toBe('publication.json');
  expect(m.calls()).toBe(1);
  expect(readFileSync(m.shim)).toEqual(m.bytes);
});

it.each([false,true])('activates after cohort verification and aborts for a newly appearing Pi: %s',async appeared=>{
  const f=await fixture(99),m=applyFixture(f.site,f.first,f.inputs,f.newShim);
  f.setInputs(m.inputs);
  await publishBox(f.site,f.first,createBoxDriver({...f.deps,migration:m.migration}));
  const request={run,slot:'act' as const,verb:'activate' as const,action:'c'.repeat(64),inputsSha256:worker},root='9'.repeat(64);
  mkdirSync(join(f.site.runDir,run,request.action,'act'),{recursive:true,mode:0o700});
  const history=m.state.targets[0].history;
  history[0].result={kind:'success'};
  history.push({...history[0],intent:{target:f.site.machine,action:'7'.repeat(64),step:'verify'},revision:2,result:{kind:'success'}});
  m.state.revision=2;
  let samples=0;
  const activate=()=>activateMigrationShim(m.migration.record,request,root,async()=>f.newShim,async()=>{
    samples++;
    if(appeared && samples===2)throw Error('loader-exclusion');
    return {admissionGeneration:3,stopReceiptsSha256:worker,censusSha256:worker,restartersSha256:worker};
  });
  await expect(activate()).rejects.toThrow('migration-adoption');
  expect(readFileSync(m.shim)).toEqual(m.bytes);
  m.state.roots.push({intent:{step:'ready',target:f.site.machine,action:root},result:null});
  if(appeared){
    await expect(activate()).rejects.toThrow('loader-exclusion');
    expect(readFileSync(m.shim)).toEqual(m.bytes);return;
  }
  const proof=await activate();expect(proof.name).toBe('loader-exclusion.json');
  expect(readFileSync(m.shim)).toEqual(f.newShim);
  expect(await activate()).toEqual(proof);
  writeFileSync(m.shim,'unexpected');
  await expect(activate()).rejects.toThrow('migration-adoption');
  expect(readFileSync(m.shim,'utf8')).toBe('unexpected');
});


it('a box upgrades an approved legacy tree without requiring a previous publication record',async()=>{
  const f=await fixture(99,true),m=applyFixture(f.site,f.first,f.inputs,f.newShim);
  f.setInputs(m.inputs);
  Object.assign(m.migration.record.snapshot,{installed:{packageDir:f.oldPkg,treeSha256:f.inputs.before.tree,legacy:{nativeRoot:f.oldPkg}}});
  const driver=createBoxDriver({...f.deps,migration:m.migration});
  expect((await publishBox(f.site,f.first,driver)).name).toBe('publication.json');
  expect(JSON.parse(readFileSync(f.pointer,'utf8'))).toBe(f.newPkg);
  expect(readFileSync(join(f.oldPkg,'package.json'),'utf8')).toBe('old package');
  expect(existsSync(join(f.newRoot,'.spider-deploy/published.json'))).toBe(true);
});

it('binds the replacement service to its own converted install and rechecks the journal on replay',async()=>{
  const f=await fixture(99,true),m=applyFixture(f.site,f.first,f.inputs,f.newShim);
  f.setInputs(m.inputs);
  const {record}=m.migration;
  const planned=hash(Buffer.from(renderSupervisorUnit({node:f.job.node,supervisor:join(f.newPkg,'dist/roam/supervisor.mjs'),
    coreUnit:'spider-core.service',globalRoot:f.site.root,mode:'v0'})));
  Object.assign(record.snapshot,{installed:{packageDir:f.oldPkg,treeSha256:f.inputs.before.tree,legacy:{nativeRoot:f.oldPkg}},jobs:[f.job],publication:{serviceSha256:planned}});
  expect(installedService(record)).toBeUndefined();
  await publishBox(f.site,f.first,createBoxDriver({...f.deps,migration:m.migration}));
  expect(hash(readFileSync(f.unitPath))).toBe(planned);
  expect(installedService(record)).toEqual({label:f.job.label,prior:f.job.definitionSha256,successor:planned});
  // Keep the entire receipt chain intact. Only the approved successor differs.
  const changed={...record,snapshot:{...record.snapshot,publication:{...record.snapshot.publication!,serviceSha256:oldSha}}};
  expect(()=>installedService(changed)).toThrow('trial-manager-replacement');
  const latch=m.state.firstApply;m.state.firstApply=null;
  expect(()=>installedService(record)).toThrow();m.state.firstApply=latch;
  const entry=m.state.targets[0].history[0],before=entry.inputsSha256;
  entry.inputsSha256=worker;expect(()=>installedService(record)).toThrow();entry.inputsSha256=before;
  const at=join(f.site.runDir,run,f.first.action,'act');
  const receipt=join(at,'replacements.json'),raw=readFileSync(receipt);
  const stale=JSON.parse(raw.toString());stale.replacements[0].newSha256=oldSha;
  writeFileSync(receipt,enc(stale));expect(()=>installedService(record)).toThrow();writeFileSync(receipt,raw);
  writeFileSync(join(at,'publication.json'),'{}');expect(()=>installedService(record)).toThrow();
});

it('reloads the pinned disabled supervisor only after the new unit is present and waits for its clean readback',async()=>{
  const f=await fixture(99,true),m=applyFixture(f.site,f.first,f.inputs,f.newShim);
  f.setInputs(m.inputs);
  const {record}=m.migration;
  const planned=hash(Buffer.from(renderSupervisorUnit({node:f.job.node,supervisor:join(f.newPkg,'dist/roam/supervisor.mjs'),
    coreUnit:'spider-core.service',globalRoot:f.site.root,mode:'v0'})));
  Object.assign(record.snapshot,{installed:{packageDir:f.oldPkg,treeSha256:f.inputs.before.tree,legacy:{nativeRoot:f.oldPkg}},
    jobs:[f.job],publication:{directory:f.deps.managerDirectory,serviceSha256:planned,home:f.deps.home}});
  const original=readFileSync(f.unitPath);
  const mutations:string[]=[];
  let fault='',reloaded=false,dirtyPrior=false,revertUnit=false;
  const manager:ManagerCommandPorts={platform:'linux',directory:f.deps.managerDirectory,uid:process.getuid!(),async run(argv){
    const reply=(text:string)=>({code:0,stdout:Buffer.from(text),stderr:Buffer.alloc(0)});
    expect(argv.slice(0,2)).toEqual(['/usr/bin/systemctl','--user']);
    const changed=hash(readFileSync(f.unitPath))===planned;
    if(argv[2]==='daemon-reload'){
      expect(argv).toHaveLength(3);expect(changed).toBe(true);expect(fault).toBe('');
      mutations.push('reload');await new Promise<void>(resolve=>setImmediate(resolve));
      if(revertUnit)writeFileSync(f.unitPath,original);
      reloaded=true;return reply('');
    }
    expect(argv.slice(2,4)).toEqual(['show',f.job.label]);
    const fields:Record<string,string>={Id:f.job.label,LoadState:'loaded',ActiveState:'inactive',MainPID:'0',Job:'',UnitFileState:'disabled',
      FragmentPath:f.unitPath,DropInPaths:'',Transient:'no',NeedDaemonReload:dirtyPrior || changed && !reloaded?'yes':'no'};
    if(fault)fields[fault]='unexpected';
    return reply(Object.entries(fields).map(([key,value])=>`${key}=${value}\n`).join(''));
  }};
  const commands=supervisorPublication(record,manager);
  dirtyPrior=true;
  await expect(commands.inactiveRaw(f.site)).rejects.toThrow('publication-manager');
  dirtyPrior=false;
  await expect(commands.reload()).rejects.toThrow('publication-manager');
  for(fault of ['Id','LoadState','MainPID','ActiveState','Job','Transient','DropInPaths','UnitFileState','FragmentPath','NeedDaemonReload']){
    await expect(commands.inactiveRaw(f.site)).rejects.toThrow('publication-manager');
  }
  fault='';expect(mutations).toEqual([]);
  const driver=createBoxDriver({...f.deps,...commands,migration:m.migration});
  expect((await publishBox(f.site,f.first,driver)).name).toBe('publication.json');
  expect(reloaded).toBe(true);expect(mutations).toEqual(['reload']);
  await expect(commands.reload()).rejects.toThrow('publication-manager');
  expect(mutations).toEqual(['reload']);
  // The manager reports clean, but it restored the old, valid unit.
  reloaded=false;revertUnit=true;
  await expect(commands.reload()).rejects.toThrow('publication-manager');
  expect(mutations).toEqual(['reload','reload']);
  expect(readFileSync(f.unitPath)).toEqual(original);
});
