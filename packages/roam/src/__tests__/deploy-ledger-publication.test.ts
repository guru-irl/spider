import {helperPins} from './deploy-helper-fixture';
import { publishedBoxRecord } from "../deploy-publication-record";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { actionId, canonicalJson, type Artifact, type Check, type Request, type Site } from "../deploy-wire";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { workerPins } from "../fleet-record";
import { createLedgerPublication, type ColdRead, type Cut, type Driver, type LegacyEvidence, type Pin, type PublicationPorts, type Ref } from "../deploy-ledger-publication";

const run = "00000000-0000-4000-8000-000000000001";
const ids = ["00000000-0000-4000-8000-000000000002","00000000-0000-4000-8000-000000000003","00000000-0000-4000-8000-000000000004"];
const hash = (bytes:string|Buffer) => createHash("sha256").update(bytes).digest("hex");
const good:Check = {ok:true};
const bad:Check = {ok:false,reason:"unverified"};
const inert = Buffer.from("inert loader\n");
const active = Buffer.from("new loader\n");
const artifact = (name:string,bytes:string|Buffer):Artifact => ({name,sha256:hash(bytes),bytes:Buffer.byteLength(bytes)});
function replace(path:string,bytes:string|Buffer):void {
  const temporary = `${path}.new`;
  writeFileSync(temporary,bytes,{flag:"wx",mode:0o600});
  renameSync(temporary,path);
}
const ref = (q:Request,name:string,bytes:string|Buffer):Ref => ({artifact:artifact(name,bytes),from:{run,action:q.action,slot:"act"}});

type FixtureSite = {site:Site;q:Request;pin:Pin;proof:LegacyEvidence|null;unknown:number;manager:Check;shim:string;priorPath:string;release:string;record:string;recordBytes:Buffer;manifestSha256:string;pointer:string;pointerBytes:string};
function fixture() {
  const root = mkdtempSync(join(process.env.TMPDIR!,"ledger-publication-")), sealed:string[] = [];
  onTestFinished(() => {for (const dir of sealed) chmodSync(dir,0o700); rmSync(root,{recursive:true,force:true});});
  const input = artifact("inputs.json","input"), base = deployFakes().site;
  const cut:Cut = {id:"ledger-v15",mode:"apply",attempt:"attempt-1",approval:hash("approval"),scope:hash("scope"),release:hash("release"),old:Object.fromEntries(ids.map(id => [id,hash(`build-${id}`)])),helperManifestSha256:'a'.repeat(64),helper:helperPins(ids,hash("helper")),policy:hash("policy"),window:{start:10,end:100},environment:"isolated"};
  const sites:FixtureSite[] = ids.map((machine,index) => {
    const dir = join(root,String(index)); mkdirSync(dir,{mode:0o700});
    const site:Site = {...base,machine,role:index === ids.length-1 ? "hub" : "box",root:dir,agentDir:join(dir,"agent"),runDir:join(dir,"roam/deploy/runs")};
    const action = actionId(run,machine,"install",input.sha256,0);
    const q:Request = {version:1,run,target:machine,action,parent:run,ordinal:0,revision:0,intentAt:10,step:"install",verb:"install",role:"act",nonce:"00000000-0000-4000-8000-000000000005",specSha256:hash("spec"),workerSha256:hash("worker"),input,inputsSha256:input.sha256};
    const shim = site.role === "hub" ? join(site.agentDir,"extensions/spider.ts") : join(dir,"shim.js"), priorPath = join(dir,"prior-tree");
    if (site.role === "hub") mkdirSync(join(site.agentDir,"extensions"),{recursive:true,mode:0o700});
    const releaseRoot = site.role === "box" ? join(dir,"runtime/spider-releases",cut.release) : join(dir,"spider");
    const release = site.role === "box" ? join(releaseRoot,"node_modules/@guru-irl/spider") : releaseRoot;
    mkdirSync(release,{recursive:true,mode:0o700}); writeFileSync(shim,inert,{mode:0o600}); writeFileSync(priorPath,"old tree",{mode:0o600});
    const meta = join(releaseRoot,".spider-deploy"), record = join(meta,"published.json");
    const manifest = canonicalJson({version:1,archiveSha256:cut.release,entries:[]}), manifestSha256 = hash(manifest);
    const platforms = canonicalJson({version:1,archiveSha256:cut.release,manifestSha256,platforms:[]});
    const recordBytes = Buffer.from(canonicalJson({version:1,run,archiveSha256:cut.release,manifestSha256,manifest,
      platformsSha256:hash(platforms),platforms,approvalSha256:hash("approval")}));
    mkdirSync(meta,{mode:0o700}); writeFileSync(record,recordBytes,{mode:0o400}); chmodSync(meta,0o500); sealed.push(meta);
    const pointer = site.role === "box" ? join(dir,"roam/active-release.json") : join(dir,"roam/deploy",`published-${machine.slice(0,8)}.json`);
    mkdirSync(join(dir,"roam/deploy"),{recursive:true,mode:0o700});
    const pointerBytes = site.role === "box" ? JSON.stringify(release) : canonicalJson({version:1,machine,packageDir:release,archiveSha256:cut.release,manifestSha256,recordSha256:hash(recordBytes)});
    writeFileSync(pointer,pointerBytes,{mode:0o600});
    const node = join(release,"node"); writeFileSync(node,"node",{mode:0o700}); chmodSync(node,0o700);
    writeFileSync(join(release,"native"),"native",{mode:0o600});
    writeFileSync(join(release,"settings"),"settings",{mode:0o600});
    writeFileSync(join(release,"binding"),"binding",{mode:0o600});
    writeFileSync(join(release,"replacements.json"),JSON.stringify({version:1,run,action,replacements:[]}),{mode:0o600});
    const proof:LegacyEvidence = {run,machine,attempt:cut.attempt,schema:14,build:cut.old[machine],prior:{tree:ref(q,"tree.json","old tree"),sha:hash("old tree"),path:priorPath},inert:{bytes:Buffer.from(inert),sha256:hash(inert),successor:ref(q,"successor.json","successor")}};
    return {site,q,pin:{machine,ref:ref(q,"install.json","install")},proof,unknown:0,manager:good,shim,priorPath,release,record,recordBytes,manifestSha256,pointer,pointerBytes};
  });
  const find = (machine:string) => {const found = sites.find(row => row.site.machine === machine); if (!found) throw Error("unknown-site"); return found;};
  const cold = (row:FixtureSite):ColdRead => ({census:{homes:[],writers:artifact("writers.json","writers"),unknown:row.unknown,turns:[],busy:[],strictness:"migration",valid:true},restarters:{...row.manager,strictness:"migration"}});
  const pins = sites.map(row => row.pin), history:{completed:Pin[];unresolved:string[]} = {completed:[...pins],unresolved:[]};
  const authorization = {committed:true,ready:true};
  const spec:Driver["run"]["spec"] = {version:2,run,hub:ids[2],runtime:"/synthetic/node",...workerPins(run,Object.fromEntries(ids.map(id => [id,hash("worker")]))),drainBudgetMs:120000,machines:ids,homes:[],rosterSha256:hash("roster"),scopeSha256:hash("scope"),authoritySha256:hash("authority"),settings:Object.fromEntries(ids.map(id => [id,hash("settings")])),readyAt:1,archiveSha256:hash("archive"),releaseSha256:hash("release"),schema:15,build:fixtureBuild};
  const d:Driver = {run:{directory:root,spec,specSha256:hash("spec"),revision:0,deadline:100,lastAt:10,targets:[],next:[],outcome:"active",sleepMs:0,unknownMs:0},cut,sites:ids,
    async effect() {throw Error("not-used");},async read() {throw Error("not-used");},async transfer() {throw Error("not-used");},async check() {}};
  const p:PublicationPorts = {
    async committed() {return authorization.committed ? good : bad;},
    async installReady() {return authorization.ready ? good : bad; },
    async legacy(site) {return find(site.machine).proof;},
    async verifyPrior(_site,_q,prior) {if (hash(readFileSync(prior.path)) !== prior.sha) throw Error("prior-mismatch");},
    async readShim(site) {return readFileSync(find(site.machine).shim);},
    async switchCold(site) {return cold(find(site.machine));},
    async installHistory() {return history;},
    async siteRole(_d,machine) {return find(machine).site.role;},
    async installContext(_d,pin) {const row = find(pin.machine); return {site:row.site,q:row.q};},
    async installCold(_d,pin) {return cold(find(pin.machine));},
    async publicationBinding(_d,pin) {const row = find(pin.machine);
      return {packageDir:row.release,archiveSha256:cut.release,manifestSha256:row.manifestSha256};},
    async boxRecord(site,q,binding){return publishedBoxRecord(find(site.machine).site,q.run,binding);},
    async installed(_d,pin) {
      const row = find(pin.machine), file = (name:string) => join(row.release,name);
      const matches = (name:string,value:string):Check => {try {return readFileSync(file(name),"utf8") === value ? good : bad;} catch {return bad;}};
      const pointer = readFileSync(row.pointer,"utf8") === row.pointerBytes ? good : bad;
      const record = readFileSync(row.record).equals(row.recordBytes) && (statSync(row.record).mode & 0o777) === 0o400 ? good : bad;
      return {machine:pin.machine,shimSha256:hash(readFileSync(row.shim)),checks:{modes:(statSync(file("node")).mode & 0o777) === 0o700 ? good : bad,node:matches("node","node"),native:matches("native","native"),settings:matches("settings","settings"),pointer,binding:matches("binding","binding"),replacements:matches("replacements.json",JSON.stringify({version:1,run,action:row.q.action,replacements:[]})),publishedRecord:record}};
    },
  };
  return {sites,pins,d,p,cut,authorization,history};
}

test("refuses a missing boxRecord port before consuming publication evidence", () => {
  const f=fixture();
  let consumed=false;
  f.p.installReady=async()=>{consumed=true;return good;};
  delete f.p.boxRecord;
  expect(()=>createLedgerPublication(f.p)).toThrow("boxRecord-missing");
  expect(consumed).toBe(false);
});

test("an injected installed success cannot hide a bad hub publication record",async () => {
  const f = fixture();
  f.p.installed = async (_driver,pin) => ({machine:pin.machine,shimSha256:hash(inert),checks:{modes:good,node:good,native:good,
    settings:good,pointer:good,binding:good,replacements:good,publishedRecord:good}});
  chmodSync(f.sites[2].record,0o600);
  await expect(createLedgerPublication(f.p).verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("an injected installed success cannot hide a bad box publication record",async () => {
  const f = fixture();
  f.p.installed = async (_driver,pin) => ({machine:pin.machine,shimSha256:hash(inert),checks:{modes:good,node:good,native:good,
    settings:good,pointer:good,binding:good,replacements:good,publishedRecord:good}});
  chmodSync(f.sites[0].record,0o600);
  await expect(createLedgerPublication(f.p).verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("box publication verification runs at the owning site",async()=>{
  const f=fixture();
  const context=f.p.installContext;
  f.p.installContext=async(d,pin)=>{
    const v=await context(d,pin);
    return v.site.role==="box" ? {...v,site:{...v.site,root:"/remote-only"}} : v;
  };
  await expect(createLedgerPublication(f.p).verifyCohortInstall(f.d,f.pins)).resolves.toBeUndefined();
});

test("one unknown box keeps every restart closed",async () => {
  const f = fixture(), publication = createLedgerPublication(f.p);
  f.sites[1].unknown = 1;
  let resumes = 0;
  const resume = async () => {await publication.verifyCohortInstall(f.d,f.pins); resumes++;};
  await expect(resume()).rejects.toThrow();
  expect(resumes).toBe(0);
  f.sites[1].unknown = 0;
  await resume();
  expect(resumes).toBe(1);
});

test("no install is scheduled before conversion is complete everywhere",async () => {
  const f = fixture(), publication = createLedgerPublication(f.p);
  f.history.completed = []; f.authorization.ready = false;
  await expect(publication.requireNextInstall(f.d,f.sites[0].site.machine)).rejects.toThrow();
  f.history.completed = [...f.pins];
  await expect(publication.verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
  f.history.completed = [];
  f.authorization.ready = true;
  await expect(publication.requireNextInstall(f.d,f.sites[0].site.machine)).resolves.toBeUndefined();
});

test("the hub waits for both reconciled box installs",async () => {
  const f = fixture(), publication = createLedgerPublication(f.p);
  const hub = f.sites[2].site.machine;
  f.history.completed = [f.pins[0]];
  await expect(publication.requireNextInstall(f.d,hub)).rejects.toThrow();
  f.history.completed = [f.pins[0],f.pins[1]];
  f.history.unresolved = [f.sites[1].site.machine];
  await expect(publication.requireNextInstall(f.d,hub)).rejects.toThrow();
  f.history.unresolved = [];
  await expect(publication.requireNextInstall(f.d,hub)).resolves.toBeUndefined();
});

test("an unresolved install blocks whole-cohort verification",async () => {
  const f = fixture();
  f.history.unresolved = [f.sites[0].site.machine];
  await expect(createLedgerPublication(f.p).verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("installed roles must agree with the authenticated cohort",async () => {
  const f = fixture(), original = f.p.siteRole;
  f.p.siteRole = async (driver,machine) => machine === f.sites[2].site.machine ? "box" : original(driver,machine);
  await expect(createLedgerPublication(f.p).verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("a mismatched install verb cannot acquire the legacy exception",async () => {
  const f = fixture(), row = f.sites[0];
  const request:Request = {...row.q,verb:"stage"};
  await expect(createLedgerPublication(f.p).ledgerPublication(row.site,request,f.cut)).rejects.toThrow();
});

test("trial mode cannot install or release",async () => {
  const f = fixture(), row = f.sites[0], publication = createLedgerPublication(f.p);
  f.cut.mode = "trial";
  await expect(publication.ledgerPublication(row.site,row.q,f.cut)).rejects.toThrow();
  await expect(publication.requireNextInstall(f.d,row.site.machine)).rejects.toThrow();
  await expect(publication.verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("missing, duplicate, or out-of-order installs keep the cohort fenced",async () => {
  const f = fixture(), publication = createLedgerPublication(f.p);
  await expect(publication.verifyCohortInstall(f.d,f.pins.slice(0,2))).rejects.toThrow();
  await expect(publication.verifyCohortInstall(f.d,[f.pins[0],f.pins[0],f.pins[2]])).rejects.toThrow();
  f.history.completed = [f.pins[2],f.pins[0],f.pins[1]];
  await expect(publication.verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("a drifted prior tree refuses the switch",async () => {
  const f = fixture(), row = f.sites[0], publication = createLedgerPublication(f.p);
  const legacy = await publication.ledgerPublication(row.site,row.q,f.cut);
  const at = {run,action:row.q.action,slot:"act"};
  replace(row.priorPath,"changed tree");
  await expect(legacy.beforePublish(row.site,row.q.input,at,ref(row.q,"journal.json","journal"),{socket:"/synthetic/core.sock",coreId:"core"},at)).rejects.toThrow();
  expect(readFileSync(row.shim)).toEqual(inert);
});

test("old publication record absent without legacy proof",async () => {
  const f = fixture(), row = f.sites[0], publication = createLedgerPublication(f.p);
  const proof = row.proof; row.proof = null;
  await expect(publication.ledgerPublication(row.site,row.q,f.cut)).rejects.toThrow();
  row.proof = proof;
  const result = await publication.ledgerPublication(row.site,row.q,f.cut);
  expect(await result.prior(row.site,row.q)).toEqual(proof!.prior);
});

test.each([
  ["a different old build",(row:FixtureSite) => {row.proof!.build = hash("other build");}],
  ["a different machine",(row:FixtureSite) => {row.proof!.machine = ids[1];}],
  ["a different schema",(row:FixtureSite) => {Object.assign(row.proof!,{schema:15});}],
  ["a foreign artifact origin",(row:FixtureSite) => {row.proof!.prior.tree.from.run = "00000000-0000-4000-8000-000000000099";}],
  ["altered inert bytes",(row:FixtureSite) => {row.proof!.inert.bytes = Buffer.from("altered");}],
] as const)("legacy bootstrap rejects %s",async (_name,damage) => {
  const f = fixture(), row = f.sites[0];
  damage(row);
  await expect(createLedgerPublication(f.p).ledgerPublication(row.site,row.q,f.cut)).rejects.toThrow();
});

test.each([
  ["mode",(row:FixtureSite) => chmodSync(join(row.release,"node"),0o600)],
  ["Node",(row:FixtureSite) => {const node = join(row.release,"node"); replace(node,"wrong"); chmodSync(node,0o700);}],
  ["native module",(row:FixtureSite) => replace(join(row.release,"native"),"wrong")],
  ["settings",(row:FixtureSite) => replace(join(row.release,"settings"),"wrong")],
  ["pointer",(row:FixtureSite) => replace(row.pointer,"wrong")],
  ["binding",(row:FixtureSite) => replace(join(row.release,"binding"),"wrong")],
  ["replacements",(row:FixtureSite) => replace(join(row.release,"replacements.json"),"wrong")],
  ["published record",(row:FixtureSite) => chmodSync(row.record,0o600)],
] as const)("independent installed %s readback is required",async (_name,damage) => {
  const f = fixture();
  damage(f.sites[0]);
  await expect(createLedgerPublication(f.p).verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("successor pin retains its authenticated inputs origin",async () => {
  const f = fixture(), row = f.sites[0];
  row.proof!.inert.successor.from.slot = "inputs";
  const publication = createLedgerPublication(f.p);
  const legacy = await publication.ledgerPublication(row.site,row.q,f.cut);
  expect((await legacy.inert(row.site,row.q)).successor.from.slot).toBe("inputs");
  row.proof!.inert.successor.from.run = "00000000-0000-4000-8000-000000000099";
  await expect(publication.ledgerPublication(row.site,row.q,f.cut)).rejects.toThrow();
});

test("the successor pin cannot be the prior-tree artifact",async () => {
  const f = fixture(), row = f.sites[0];
  row.proof!.inert.successor = structuredClone(row.proof!.prior.tree);
  await expect(createLedgerPublication(f.p).ledgerPublication(row.site,row.q,f.cut)).rejects.toThrow();
});

test("returned shim and successor pins cannot change the saved evidence",async () => {
  const f = fixture(), row = f.sites[0], legacy = await createLedgerPublication(f.p).ledgerPublication(row.site,row.q,f.cut);
  const first = await legacy.inert(row.site,row.q);
  first.bytes.fill(0);
  first.successor.artifact.sha256 = hash("different");
  const second = await legacy.inert(row.site,row.q);
  expect(second.bytes).toEqual(inert);
  expect(second.successor.artifact.sha256).toBe(hash("successor"));
});

test("publication requires a committed apply and rechecks it at the switch",async () => {
  const f = fixture(), row = f.sites[0], publication = createLedgerPublication(f.p);
  f.authorization.committed = false;
  await expect(publication.ledgerPublication(row.site,row.q,f.cut)).rejects.toThrow();
  f.authorization.committed = true;
  const legacy = await publication.ledgerPublication(row.site,row.q,f.cut);
  f.authorization.committed = false;
  const at = {run,action:row.q.action,slot:"act"};
  await expect(legacy.beforePublish(row.site,row.q.input,at,ref(row.q,"journal.json","journal"),{socket:"/synthetic/core.sock",coreId:"core"},at)).rejects.toThrow();
});

test("published-record drift on an already inspected site prevents cohort release",async () => {
  const f = fixture(), original = f.p.installed;
  f.p.installed = async (driver,pin,sha) => {
    const result = await original(driver,pin,sha);
    if (pin.machine === f.sites[1].site.machine) chmodSync(f.sites[0].record,0o600);
    return result;
  };
  await expect(createLedgerPublication(f.p).verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("shim drift on an already inspected site prevents cohort release",async () => {
  const f = fixture(), original = f.p.installed;
  f.p.installed = async (driver,pin,sha) => {
    const result = await original(driver,pin,sha);
    if (pin.machine === f.sites[1].site.machine) replace(f.sites[0].shim,active);
    return result;
  };
  const publication = createLedgerPublication(f.p);
  await expect(publication.verifyCohortInstall(f.d,f.pins)).rejects.toThrow();
});

test("an interrupted switch is fenced until observation and a new action",async () => {
  const f = fixture(), row = f.sites[0], publication = createLedgerPublication(f.p);
  const route = {socket:"/synthetic/core.sock",coreId:"core"};
  const original = await publication.ledgerPublication(row.site,row.q,f.cut);
  const oldAt = {run,action:row.q.action,slot:"act"}, journal = ref(row.q,"journal.json","journal");
  row.manager = bad;
  await expect(original.beforePublish(row.site,row.q.input,oldAt,journal,route,oldAt)).rejects.toThrow();
  f.history.completed = []; f.history.unresolved = [row.site.machine];
  await expect(publication.requireNextInstall(f.d,row.site.machine)).rejects.toThrow();
  f.history.unresolved = []; row.manager = good;
  const retry:Request = {...row.q,ordinal:1,action:actionId(run,row.site.machine,"install",row.q.input.sha256,1)};
  const next = await publication.ledgerPublication(row.site,retry,f.cut), at = {run,action:retry.action,slot:"act"};
  await expect(publication.requireNextInstall(f.d,row.site.machine)).resolves.toBeUndefined();
  await expect(next.beforePublish(row.site,retry.input,oldAt,journal,route,at)).resolves.toBeUndefined();
  expect(readFileSync(row.shim)).toEqual(inert);
});

test("active shim appears early",async () => {
  const f = fixture(), row = f.sites[0], publication = createLedgerPublication(f.p);
  const legacy = await publication.ledgerPublication(row.site,row.q,f.cut);
  const from = {run,action:row.q.action,slot:"act"}, journal = ref(row.q,"journal.json","journal"), route = {socket:"/synthetic/core.sock",coreId:"core"};
  replace(row.shim,active);
  await expect(legacy.beforePublish(row.site,row.q.input,from,journal,route,from)).rejects.toThrow();
  replace(row.shim,inert);
  await expect(legacy.beforePublish(row.site,row.q.input,from,journal,route,from)).resolves.toBeUndefined();
});
