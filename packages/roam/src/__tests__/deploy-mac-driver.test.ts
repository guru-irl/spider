import { piSessionId } from "./deploy-session-fixture";
import {restoreMacPointer} from '../deploy-mac';
import {inspectMacSwitch,checkMacSwitch} from '../deploy-mac-driver';
import {applyFixture} from './deploy-migration-install-fixture';
import { createHash } from "node:crypto";
import { renameSync, lstatSync, readlinkSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createMacDriver, publishVerifiedPeer, readVerifiedPeer, verifyMacStableConfig, type MacDriverPorts } from "../deploy-mac-driver";
import { type InstallInputs, type InstallRef, type PublicationDriver, type ReplacementPorts } from "../deploy-box";
import { legacyMacTree, observeMacReplacements, publishMac, type PriorTree } from "../deploy-mac";
import { localPublicationRecord, publicationMarkerBytes, publicationRecordBytes, publishedMarkerPath, publishedRecord, verifyPublicationRecordAt } from "../deploy-publication-record";
import { hubServiceLabel } from "../launchd";
import { canonicalJson, type Job, type Request, type Site, type Stage } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";

const run = "00000000-0000-4000-8000-000000000001", oldSha = "a".repeat(64), newSha = "b".repeat(64), worker = "c".repeat(64);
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
function shim(bundle: string, revision: string) {
  return Buffer.from(`// spider STABLE shim, generated from scripts/extension-shim.mjs.\n// spider sqlite-addon-guard:v2\n// ${revision}\n  const bundle = ${JSON.stringify(bundle)};\n`);
}
async function fixture(crashOrdinal: number, failPeer?: string, splitPeer?: string, legacy=false, pointed=false) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "mac-publication-")), fake = deployFakes();
  const site: Site = { ...fake.site, role: "hub", root, agentDir: join(root, "agent"), runDir: join(root, "roam/deploy/runs") };
  if(legacy||pointed){vi.stubEnv('HOME',root);onTestFinished(()=>{vi.unstubAllEnvs();});}
  const parent = legacy||pointed?join(root,'.local/share'):join(root, "package"), stable=join(parent,"spider"), current = pointed?join(parent,`.spider-${oldSha}`):stable, previous = join(parent, `.spider-prev-${oldSha}`),
    sibling = join(parent, `.spider-${newSha}`), managerDirectory = join(root, legacy?'Library/LaunchAgents':'manager'), cliLink = join(root, legacy?'.local/bin/spider':'bin/spider');
  for (const dir of [join(current, "dist/roam"), managerDirectory, join(root, legacy?".local/bin":"bin"), join(site.agentDir, "extensions"), join(root, "roam/deploy")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if(pointed)symlinkSync(current,stable);
  const oldPackage = Buffer.from("old package"), oldCli = Buffer.from("old cli");
  writeFileSync(join(current, "package.json"), oldPackage, { mode: 0o600 }); writeFileSync(join(current, "dist/roam/cli.mjs"), oldCli, { mode: 0o600 });
  const oldRecord = approved(oldSha, site.machine), newRecord = approved(newSha, site.machine);
  if(!legacy){
  const recordIO = localPublicationRecord("record", current, oldRecord), oldStep = await recordIO.prepare("record", null, hash(oldRecord));
  try { oldStep.commit(); } finally { oldStep.abort(); }
  }
  onTestFinished(() => {
    for (const path of [join(current, ".spider-deploy"), join(previous, ".spider-deploy"), join(sibling, ".spider-deploy")]) if (existsSync(path)) chmodSync(path, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const priorTree: PriorTree | ReturnType<typeof legacyMacTree> = legacy?legacyMacTree(current):{ version: 1, entries: [
    { path: ".spider-deploy/published.json", kind: "file", sha256: hash(oldRecord), mode: 0o400, exec: false },
    { path: "dist/roam/cli.mjs", kind: "file", sha256: hash(oldCli), mode: 0o600, exec: false },
    { path: "package.json", kind: "file", sha256: hash(oldPackage), mode: 0o600, exec: false },
  ] };
  const treeSha = hash(enc(priorTree)), bundle = join(stable, "dist/extension.js"), oldShim = shim(bundle, "old"), newShim = shim(bundle, "new");
  writeFileSync(join(site.agentDir, "extensions/spider.ts"), oldShim, { mode: 0o600 });
  const marker = publishedMarkerPath(site), oldMarker = publicationMarkerBytes(site, current, oldRecord); if(!legacy)writeFileSync(marker, oldMarker, { mode: 0o600 });
  const linkTarget = join(stable, "dist/roam/cli.mjs"); symlinkSync(linkTarget, cliLink);
  const label = hubServiceLabel(root, "v0"), unitPath = join(managerDirectory, `${label}.plist`), oldNode = "/old/node", newNode = legacy||pointed?oldNode:"/new/node";
  const oldUnit = `<plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${oldNode}</string><string>${linkTarget}</string><string>roam</string><string>hub-v0</string></array><key>SPIDER_GLOBAL_ROOT</key><string>${root}</string></dict></plist>\n`;
  writeFileSync(unitPath, oldUnit, { mode: 0o600 });
  const job: Job = { mode: "hub-v0", label, definitionSha256: hash(Buffer.from(oldUnit)), node: oldNode, path: "/workspace", active: false, pid: null, birth: null };
  const ids = ["00000000-0000-4000-8000-000000000003", "00000000-0000-4000-8000-000000000004"];
  const before = ids.map((machineId, i) => { const peer = { machineId, alias: `box-${i}`, node: "/node", pi: "/pi", cli: `/old/${i}/cli`, core: `/core/${i}`, globalRoot: `/global/${i}` }; return { peer, route: { ...peer } }; });
  const after = before.map((slot, i) => { const peer = { ...slot.peer, cli: `/new/${i}/cli` }; return { peer, route: { ...peer } }; });
  const slots = new Map(ids.map((id, i) => [id, before[i]])), events: string[] = [], begun: string[] = [];
  const stageRef = fileRef("tree.json"), stage: Stage = { archiveSha256: newSha, workerSha256: worker, node: { path: newNode, sha256: "e".repeat(64) }, manifest: stageRef };
  const inputs: InstallInputs = { version: 1, archiveSha256: newSha, stage: stageRef, node: fileRef("node.json"), priorTree: fileRef("prior-tree.json", treeSha),
    approval: fileRef("approval.json"), manifest: fileRef("manifest.json"), platforms: fileRef("platforms.json"), roster: fileRef("roster.json"),
    inhibition: { prior: fileRef("external.json"), journal: fileRef("journal.json") }, strictness: "compatible",
    route: { socket: "/site/core.sock", coreId: "core" }, shimSha256: hash(newShim),
    before: { unit: job.definitionSha256, shim: hash(oldShim), launcher: null, link: hash(Buffer.from(linkTarget)), pointer: legacy?null:hash(oldMarker), tree: treeSha },
    mac: { policySha256: worker, configSha256: worker }, peers: ids.map((machine, i) => ({ machine, outcome: "installed", proof: fileRef(`proof-${i}.json`), beforeSha256: hash(enc(before[i])) })) };
  const request = (action: string, ordinal: number): Request => ({ version: 1, run, action, parent: run, ordinal, revision: ordinal,
    intentAt: 1, step: "install", verb: "install", role: "act", target: site.machine,
    nonce: "00000000-0000-4000-8000-000000000003", specSha256: worker, workerSha256: worker,
    inputsSha256: null,
    input: { name: "spec.json", sha256: worker, bytes: 42 } });
  const first = request("1".repeat(64), 1), second = request("2".repeat(64), 2), observerNonce = "00000000-0000-4000-8000-000000000005";
  for (const dir of [join(site.runDir, run, first.action, "act"), join(site.runDir, run, second.action, "act"),
    join(site.runDir, run, first.action, `observe-${observerNonce.replaceAll("-", "")}`)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let bound = inputs, interrupted = false, split = false, managerLoaded = false, gates = 0, observed: ReplacementPorts | undefined;
  const deps: MacDriverPorts = { managerDirectory, cliLink,
    readInputs(_site, _q, parse) { return parse(bound); }, async beforePublish() { gates++; }, async guard() {},
    async unloaded() { if (managerLoaded) throw Error("manager-loaded"); }, async stableConfig() {},
    async readPeer(_site, machine) { const result = slots.get(machine); if (!result) throw Error("missing-peer"); return structuredClone(result); },
    async verifyPeer(_site, machine) { const index = ids.indexOf(machine); if (index < 0) throw Error("missing-peer"); return structuredClone(after[index]); },
    async beginPeerOperation(_site, id) { begun.push(id); },
    async publishPeer(_site, beforePeer, afterPeer) { const id = beforePeer.peer.machineId; events.push(id); if (id === failPeer) throw Error("peer-failed");
      if (id === splitPeer && !split) { split = true; slots.set(id, { peer: structuredClone(beforePeer.peer), route: structuredClone(afterPeer.route) }); throw Error("peer-split"); }
      slots.set(id, structuredClone(afterPeer)); },
    async step(_q, ordinal, _expected, work) { await work(); if (!interrupted && ordinal === crashOrdinal) { interrupted = true; throw Error("interrupted"); } },
    async readStage() { return stage; }, async materials() { return { record: newRecord, priorTree, jobs: [job] }; }, async verifyStage() { return { ok: true }; },
    async generateShim(_s, _stage, path, expected) { const bytes = shim(path, "new"); if (hash(bytes) !== expected) throw Error("shim-pin"); return bytes; },
    async copyStage(_s, _stage, destination) { mkdirSync(join(destination, "dist/roam"), { recursive: true, mode: 0o700 });
      writeFileSync(join(destination, "package.json"), "new package", { mode: 0o600 }); writeFileSync(join(destination, "dist/roam/cli.mjs"), "new cli", { mode: 0o600 }); },
    async verifyCopy(_s, _stage, destination) { try { return { ok: readFileSync(join(destination, "package.json"), "utf8") === "new package" }; } catch { return { ok: false }; } },
    verifyPublished(_s, _stage, destination, recordSha) { try { verifyPublicationRecordAt(destination, newSha, recordSha);
      return readFileSync(join(destination, "package.json"), "utf8") === "new package"; } catch { return false; } },
  };
  const real = createMacDriver(deps), driver: PublicationDriver = { ...real,
    async prepare(...args) { const result = await real.prepare(...args); observed = result.replacements; return result; } };
  return { deps, stable,unitPath,newShim, site, root, inputs, first, second, observerNonce, current, previous, sibling, marker, cliLink, ids, before, after, slots, events, begun, driver,
    observed: () => observed!, setInputs: (value: InstallInputs) => { bound = value; }, setManagerLoaded: () => { managerLoaded = true; }, gates: () => gates };
}

it("does not reconcile a peer after the manager becomes loaded", async () => {
  const id = "00000000-0000-4000-8000-000000000003", f = await fixture(99, undefined, id);
  await expect(publishMac(f.site, f.first, f.driver)).rejects.toThrow("peer-split");
  const prior = await observeMacReplacements(f.site, { ...f.first, role: "observe", nonce: f.observerNonce }, f.driver);
  f.setInputs({ ...f.inputs, prior }); f.setManagerLoaded();
  await expect(publishMac(f.site, f.second, f.driver)).rejects.toThrow("manager-loaded");
  expect(f.slots.get(id)).toEqual({ peer: f.before[0].peer, route: f.after[0].route });
  expect(f.slots.get(f.ids[1])).toEqual(f.before[1]);
});

it("reconciles an observed route-first interruption before switching the next peer", async () => {
  const id = "00000000-0000-4000-8000-000000000003", f = await fixture(99, undefined, id);
  await expect(publishMac(f.site, f.first, f.driver)).rejects.toThrow("peer-split");
  expect(f.slots.get(id)).toEqual({ peer: f.before[0].peer, route: f.after[0].route });
  expect(f.slots.get(f.ids[1])).toEqual(f.before[1]);
  const prior = await observeMacReplacements(f.site, { ...f.first, role: "observe", nonce: f.observerNonce }, f.driver);
  f.setInputs({ ...f.inputs, prior }); await publishMac(f.site, f.second, f.driver);
  expect(f.slots.get(id)).toEqual(f.after[0]); expect(f.slots.get(f.ids[1])).toEqual(f.after[1]);
  expect(f.events).toEqual([id, id, f.ids[1]]);
  expect(f.begun).toHaveLength(3); expect(f.begun[0]).toBe(f.begun[1]); expect(f.begun[2]).not.toBe(f.begun[0]);
  for (const action of [f.first.action, f.second.action]) {
    const journal = JSON.parse(readFileSync(join(f.site.runDir, run, action, "act/replacement.json"), "utf8"));
    expect(journal.plan.find((row: { name: string }) => row.name === "peer-0").operationId).toBe(f.begun[0]);
  }
});

it("holds for unjournaled configuration or policy changes while allowing a proved peer prefix", async () => {
  const f = await fixture(99), config = { version: 1, role: "hub", machineId: f.site.machine, peers: f.before.map(row => row.peer), unrelated: "stable" };
  const inputs = { ...f.inputs, mac: { policySha256: worker, configSha256: hash(enc(config)) } };
  let current = config, policy = worker;
  const ports = { readConfig() { return current; }, readPolicy() { return policy; } };
  await verifyMacStableConfig(f.site, inputs, null, ports);
  const plan = [{ name: "peer-0", before: enc(f.before[0]).toString("base64"), after: enc(f.after[0]).toString("base64") }];
  current = { ...config, peers: [f.after[0].peer, f.before[1].peer] };
  await verifyMacStableConfig(f.site, inputs, plan, ports);
  current = { ...current, unrelated: "changed" }; await expect(verifyMacStableConfig(f.site, inputs, plan, ports)).rejects.toThrow();
  current = config; policy = "f".repeat(64); await expect(verifyMacStableConfig(f.site, inputs, plan, ports)).rejects.toThrow();
});

it("reads the exact peer and direct route under the config lock", async () => {
  const f = await fixture(99), calls: string[] = [];
  const ports = { async lock<T>(_site: Site, work: () => T) { calls.push("locked"); return work(); },
    config() { return { role: "hub", machineId: f.site.machine, peers: f.before.map(row => row.peer) }; },
    slots(_site: Site, alias: string, machine: string) { expect([alias, machine]).toEqual([f.before[0].peer.alias, f.ids[0]]); return f.before[0]; } };
  expect(await readVerifiedPeer(f.site, f.ids[0], ports)).toEqual(f.before[0]); expect(calls).toEqual(["locked"]);
  expect(await readVerifiedPeer(f.site, f.ids[0], { ...ports, slots() { return { peer: f.before[0].peer, route: f.after[0].route }; } })).toEqual({ peer: f.before[0].peer, route: f.after[0].route });
  await expect(readVerifiedPeer(f.site, f.ids[0], { ...ports, slots() { return { peer: f.before[0].peer, route: { ...f.after[0].route, core: "/wrong" } }; } })).rejects.toThrow();
});

it("publishes a peer only through a prepared managed route and verifies it", async () => {
  const f = await fixture(99), calls: string[] = [], adapter = {
    async plan() { calls.push("prepare-locked"); return { intent: true }; },
    async publish() { calls.push("publish-locked"); }, async verify() { calls.push("verify-locked"); },
  };
  await publishVerifiedPeer(f.site, f.before[0], f.after[0], "operation-1", adapter);
  expect(calls).toEqual(["prepare-locked", "publish-locked", "verify-locked"]);
  calls.length = 0;
  await expect(publishVerifiedPeer(f.site, f.before[0], f.after[0], "operation-2", { ...adapter, async plan() { return null; } })).rejects.toThrow();
  expect(calls).toEqual([]);
});

it.each([3, 4])("continues the real Mac switch after rename ordinal %i and verifies both installed routes", async ordinal => {
  const f = await fixture(ordinal);
  await expect(publishMac(f.site, f.first, f.driver)).rejects.toThrow("interrupted");
  expect(existsSync(f.current)).toBe(ordinal === 4); expect(existsSync(f.previous)).toBe(true);
  await expect(publishedRecord(f.site)).rejects.toThrow();
  const prior = await observeMacReplacements(f.site, { ...f.first, role: "observe", nonce: f.observerNonce }, f.driver);
  f.setInputs({ ...f.inputs, prior });
  expect((await publishMac(f.site, f.second, f.driver)).name).toBe("publication.json");
  expect((await publishedRecord(f.site)).sha).toBe(newSha);
  expect(f.ids.map(id => f.slots.get(id))).toEqual(f.after); expect(f.events).toEqual(f.ids); expect(f.gates()).toBe(ordinal === 3 ? 2 : 1);
});

it("keeps a failed peer's prior binding while preserving a completed sibling update", async () => {
  const f = await fixture(99, "00000000-0000-4000-8000-000000000004");
  await expect(publishMac(f.site, f.first, f.driver)).rejects.toThrow("peer-failed");
  expect(f.slots.get(f.ids[0])).toEqual(f.after[0]); expect(f.slots.get(f.ids[1])).toEqual(f.before[1]);
});

it("holds before the Mac rename when the CLI link has changed", async () => {
  const f = await fixture(99); unlinkSync(f.cliLink); symlinkSync("/wrong/cli", f.cliLink);
  await expect(publishMac(f.site, f.first, f.driver)).rejects.toThrow();
  expect(existsSync(f.current)).toBe(true); expect(existsSync(f.previous)).toBe(false);
});

it('requires a site conversion latch and publishes the migration with the run notice still inert',async()=>{
  const f=await fixture(99),m=applyFixture(f.site,f.first,f.inputs,f.newShim);
  f.setInputs(m.inputs);
  const driver=createMacDriver({...f.deps,migration:m.migration});
  const publish=()=>publishMac(f.site,f.first,driver);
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


async function legacyFixture(crash=99){
  const f=await fixture(crash,undefined,undefined,true),macSwitch=inspectMacSwitch(f.site);
  const backup=`${f.current}.legacy-${newSha.slice(0,12)}`;
  const dirs=['','.git','.spider'];
  for(const name of dirs.slice(1)){
    const dir=join(f.current,name);mkdirSync(dir,{mode:0o700});writeFileSync(join(dir,'sentinel'),'unchanged');
  }
  function identity(root:string){return dirs.map(name=>{
    const dir=join(root,name),{dev,ino}=lstatSync(dir,{bigint:true});
    return {dev,ino,bytes:readFileSync(join(dir,name?'sentinel':'package.json'))};
  });}
  const tree=legacyMacTree(f.current);
  let record!:ReturnType<typeof applyFixture>["migration"]["record"];
  const before=identity(f.current),unit=readFileSync(f.unitPath),cli=lstatSync(f.cliLink).ino;
  function bind(q:Request,inputs:InstallInputs){
    const m=applyFixture(f.site,q,inputs,f.newShim);
    Object.assign(m.migration.record.snapshot,{macSwitch,installed:{packageDir:f.current,treeSha256:f.inputs.before.tree,legacy:{nativeRoot:f.current}}});
    record=m.migration.record;f.setInputs(m.inputs);
    return createMacDriver({...f.deps,migration:m.migration});
  }
  return {...f,backup,identity,before,unit,cli,bind,tree,driver:bind(f.first,f.inputs),record};
}

it.each([2,3,4,99])('publishes the Mac stable path across a crash after step %i',async crash=>{
  const f=await legacyFixture(crash);
  const driver=f.driver;
  if(crash!==99){
    await expect(publishMac(f.site,f.first,driver)).rejects.toThrow('mac-publication-forward-only');
    await expect(restoreMacPointer(f.record,f.tree)).rejects.toThrow('mac-publication-forward-only');
    expect(f.events).toEqual([]);
    expect(f.record.state.progress.ready).toBe(false);
    expect(f.identity(f.backup)).toEqual(f.before);
    if(crash===2)expect(lstatSync(f.current,{throwIfNoEntry:false})).toBeUndefined();
    else expect(readlinkSync(f.current)).toBe(f.sibling);
    if(crash===2)symlinkSync(f.sibling,join(f.current,'..',`.spider-link-${newSha}`));
    const prior=await observeMacReplacements(f.site,{...f.first,role:'observe',nonce:f.observerNonce},driver);
    const next=f.bind(f.second,{...f.inputs,prior});
    expect((await publishMac(f.site,f.second,next)).name).toBe('publication.json');
  }else expect((await publishMac(f.site,f.first,driver)).name).toBe('publication.json');
  expect(f.identity(f.backup)).toEqual(f.before);
  expect(readlinkSync(f.current)).toBe(f.sibling);
  expect(readFileSync(join(f.current,'package.json'),'utf8')).toBe('new package');
  expect(readlinkSync(f.cliLink)).toBe(join(f.current,'dist/roam/cli.mjs'));
  expect(lstatSync(f.cliLink).ino).toBe(f.cli);
  expect(readFileSync(f.unitPath)).toEqual(f.unit);
  expect(JSON.parse(readFileSync(f.marker,'utf8')).packageDir).toBe(f.sibling);
  writeFileSync(join(f.site.agentDir,'extensions/spider.ts'),f.newShim);
  expect((await publishedRecord(f.site)).sha).toBe(newSha);
  unlinkSync(f.current);symlinkSync(f.backup,f.current);
  await expect(publishedRecord(f.site)).rejects.toThrow();
});

it.each([false,true])('pre-latch restore returns the identical checkout, linked=%s',async linked=>{
  const f=await legacyFixture();
  Object.assign(f.record.state,{firstApply:null,applyIntent:undefined,progress:{converted:false,ready:false},children:[],
    roots:[{intent:{step:'restore',target:f.site.machine},result:null}],targets:[{target:f.site.machine,history:[]}]});
  renameSync(f.current,f.backup);
  if(linked)symlinkSync(f.sibling,f.current);
  for(const latch of [{firstApply:{},applyIntent:undefined},{firstApply:null,applyIntent:{}}]){
    Object.assign(f.record.state,latch);
    await expect(restoreMacPointer(f.record,f.tree)).rejects.toThrow('mac-publication-forward-only');
    expect(f.identity(f.backup)).toEqual(f.before);
    expect(!!lstatSync(f.current,{throwIfNoEntry:false})).toBe(linked);
  }
  Object.assign(f.record.state,{firstApply:null,applyIntent:undefined});
  await restoreMacPointer(f.record,f.tree);
  await restoreMacPointer(f.record,f.tree);
  expect(f.identity(f.current)).toEqual(f.before);
  expect(existsSync(f.backup)).toBe(false);
  expect(existsSync(f.marker)).toBe(false);
});

it('later publications swap only the stable symlink, preserving the previous release',async()=>{
  const f=await fixture(99,undefined,undefined,false,true),before=lstatSync(f.current).ino;
  expect((await publishMac(f.site,f.first,f.driver)).name).toBe('publication.json');
  expect(readlinkSync(f.stable)).toBe(f.sibling);
  expect(lstatSync(f.current).ino).toBe(before);
  expect((await publishedRecord(f.site)).sha).toBe(newSha);
});

it.each([
  ['agent/settings.json','{"packages":["ROOT"]}'],
  ['agent/extensions/other.ts','import "ROOT/dist/extension.js"'],
  ['Library/LaunchAgents/com.spider.extra.plist','<string>ROOT/job</string>'],
  ['herdr/config.json','{"command":"ROOT/bin"}'],
  ['herdr/resume.sh','exec ROOT/resume'],
  ['.zshrc','source resume.sh "ROOT/dist/herdr/cli.mjs"'],
  ['.config/herdr-app/mods/test/config.json','{"run":"ROOT/bin"}'],
  ['.config/herdr-app/layouts/.state/Layout.json','{"run":"ROOT/bin"}'],
  ['.local/state/herdr-core/default/terminals.json','{"argv":["ROOT/dist/herdr/cli.mjs"]}'],
  ['.local/bin/other',null],
] as const)('accepts stable paths but refuses a direct legacy reference in %s',async(name,value)=>{
  const f=await fixture(99,undefined,undefined,true),expected=inspectMacSwitch(f.site);
  const file=join(f.root,name);
  mkdirSync(join(file,'..'),{recursive:true,mode:0o700});
  function reference(root:string){
    if(value===null){if(lstatSync(file,{throwIfNoEntry:false}))unlinkSync(file);symlinkSync(join(root,'dist/cli'),file);}
    else writeFileSync(file,value.replace('ROOT',root),{mode:0o600});
  }
  reference(f.current);
  expect(()=>checkMacSwitch(f.site,expected)).not.toThrow();
  const legacy=`${f.current}.legacy-${newSha.slice(0,12)}`;
  reference(legacy);
  expect(()=>checkMacSwitch(f.site,expected)).toThrow(name);
  symlinkSync(legacy,join(f.root,'other-name'));
  reference(join(f.root,'other-name'));
  expect(()=>checkMacSwitch(f.site,expected)).toThrow(name);
});


it('holds if a different inode replaces the saved legacy directory during recovery',async()=>{
  const f=await legacyFixture(2);
  await expect(publishMac(f.site,f.first,f.driver)).rejects.toThrow('mac-publication-forward-only');
  renameSync(f.backup,`${f.backup}-saved`);mkdirSync(f.backup,{mode:0o700});
  await expect(observeMacReplacements(f.site,{...f.first,role:'observe',nonce:f.observerNonce},f.driver)).rejects.toThrow('mac-pointer-conflict');
  expect(lstatSync(f.current,{throwIfNoEntry:false})).toBeUndefined();
  expect(f.identity(`${f.backup}-saved`)).toEqual(f.before);
});
