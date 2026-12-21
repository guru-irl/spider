import { piSessionId } from "./deploy-session-fixture";
import { createHash } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { canonicalScopedJson, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { putPlan, readUpgrade, saveBinding } from "@spider/db-core/roam/upgrade-state";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import type { Plan, Release, Sha, StoreAck } from "@spider/db-core/roam/upgrade-contracts";
import type { CensusResult, TurnObservation } from "../deploy-roster";
import type { Session } from "../deploy-wire";
import { bindReadyPublication, createLedgerMigration, ledgerReady, ledgerReaders, migrationProviders, requireFinalAdoption, requireRestartReadiness, verifyLedgerReleases, type DbVerb, type Driver, type LedgerBindings, type LedgerExpectations, type LedgerReaders, type ReadyPorts, type SiteReadback } from "../deploy-ledger";
import type { PublicationPorts } from "../deploy-ledger-publication";
import { proveStore } from "../ledger-upgrade-sync";
import { selectLedgerMigration } from "../../../host/src/roam/deploy-ledger";
import { deployFakes } from "./deploy-fakes";

const machines = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"];
const gen = "1".repeat(64) as Sha, manifest = "2".repeat(64) as Sha, result = "3".repeat(64) as Sha;
const pin = (machine:MachineId,key:StoreKey) => ({machine,key,stream:"00000000-0000-4000-8000-000000000004",instance:"4".repeat(64) as Sha});
const artifact = {name:"census.json",sha256:"5".repeat(64),bytes:1};

function quiet():CensusResult {
  return {homes:[],writers:artifact,unknown:0,turns:[],busy:[],strictness:"migration",valid:true};
}
function fixture() {
  const plan:Plan = {digest:"6".repeat(64) as Sha,hub:machines[0],holders:[...machines.map(machine=>pin(machine,"global")),...machines.map(machine=>pin(machine,"repo:empty"))]};
  const expected:LedgerExpectations = {plan,generation:gen,manifest,stores:[{key:"global",roots:[{root:"root-1",result}]},{key:"repo:empty",roots:[]}],sites:machines.map((machine,i)=>({machine,files:[String(i+7).repeat(64)]}))};
  const acks = new Map<string,StoreAck>();
  for (const holder of plan.holders) {
    const entries = holder.key === "global" ? [{kind:"verified" as const,root:"root-1",result,rows:"a".repeat(64) as Sha}] : [];
    acks.set(`${holder.key}/${holder.machine}`,{receiver:{kind:"present",instance:holder.instance,store:{machineId:holder.machine,storeKey:holder.key,stream:holder.stream}},manifest,generation:gen,cuts:[],entries});
  }
  const release:Release = {root:"root-1",result,generation:gen,receipts:"b".repeat(64) as Sha,tip:{count:0,sha256:"c".repeat(64) as Sha}};
  const readers:LedgerReaders = {snapshot:read=>read(),upgradePlan:()=>plan,generation:()=>gen,readAck:(key,machine)=>acks.get(`${key}/${machine}`),assertReleased:()=>release};
  const sites:SiteReadback[] = expected.sites.map(({machine,files})=>({machine,generation:gen,files:files.map(id=>({id,schema:15,generation:gen})),reader:{minSchema:15,maxSchema:15},localUpgradeHolds:0,doctor:[]}));
  const events:string[] = [];
  const installed = machines.map(machine=>({machine,ref:{artifact,from:{run:"00000000-0000-4000-8000-000000000005",action:"f".repeat(64),slot:"act"}}}));
  const driver = {cut:{id:"ledger-v15",mode:"apply"},run:{spec:{hub:machines[0],machines,homes:[]}},sites:machines,async check(){events.push("check");}} as unknown as Driver;
  const ports:ReadyPorts = {
    async confirmed(){return expected;},
    async requireCommitted(){events.push("committed");},
    async installed(){return installed;},
    async verifyCohortInstall(){events.push("install");},
    async cold(_d,machine){events.push(`cold:${machine}`);return {census:quiet(),restarters:{strictness:"migration",ok:true}};},
    async activateLoaders(){events.push("activate");},
    async resumeServices(){events.push("services");},
    async verifyRestrictedServices(){events.push("parked");},
    async health(){events.push("health");},
    async awaitSync(){events.push("sync");},
    async readSite(_d,machine){const site=sites.find(s=>s.machine===machine);if (!site) throw Error("missing site");return site;},
    async withHub(_d,_expected,verify){verify(readers);},
    async verifyDelivery(_d,store){events.push(`delivery:${store.key}`);},
  };
  let launches = 0;
  async function tryLaunch() {await ledgerReady(driver,ports);launches++;}
  return {expected,acks,release,readers,sites,events,installed,driver,ports,tryLaunch,launches:()=>launches};
}

test("an unbound installed cohort cannot reach service restoration", async () => {
  const f=fixture();
  const publication:PublicationPorts = {
    async committed(){throw Error("unused");},async installReady(){throw Error("publication-unbound");},async legacy(){throw Error("unused");},
    async verifyPrior(){throw Error("unused");},async readShim(){throw Error("unused");},async switchCold(){throw Error("unused");},
    async installHistory(){throw Error("unused");},async siteRole(){throw Error("unused");},async installContext(){throw Error("unused");},
    async installCold(){throw Error("unused");},async publicationBinding(){throw Error("unused");},async installed(){throw Error("unused");},
    async boxRecord(){throw Error("unused");},
  };
  const ready=bindReadyPublication(f.ports,publication);
  await expect(ledgerReady(f.driver,ready)).rejects.toThrow("publication-unbound");
  expect(f.events).not.toContain("services");
});

test("commit is not release", async () => {
  const f=fixture();
  f.acks.delete(`global/${machines[1]}`);
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
  f.acks.set(`global/${machines[1]}`,{receiver:{kind:"present",instance:pin(machines[1],"global").instance,store:{machineId:machines[1],storeKey:"global",stream:pin(machines[1],"global").stream}},manifest,generation:gen,cuts:[],entries:[{kind:"held",root:"root-1",result,reason:"conflict"}]});
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
  const good=fixture();
  good.sites[1].reader.maxSchema=14;
  await expect(good.tryLaunch()).rejects.toThrow();
  expect(good.launches()).toBe(0);
  const success=fixture();
  await success.tryLaunch();
  expect(success.launches()).toBe(1);
  expect(success.sites.map(site=>site.files[0].schema)).toEqual([15,15,15]);
  expect(success.events.filter(event=>event!=="check")).toEqual([
    "committed","install",...machines.map(machine=>`cold:${machine}`),"activate","services","parked","health","sync","delivery:global","delivery:repo:empty",
  ]);
});

test("an unparked restricted service stops sync and admission", async () => {
  const f=fixture();
  f.ports.verifyRestrictedServices=async()=>{throw Error("scan not parked");};
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.events).not.toContain("sync");
  expect(f.launches()).toBe(0);
});

test("installation, unknown activity, mixed schemas, doctor and delivery holds block admission", async () => {
  const cases:((f:ReturnType<typeof fixture>)=>void)[] = [
    f=>{f.ports.verifyCohortInstall=async()=>{throw Error("install unknown");};},
    f=>{f.ports.cold=async()=>({census:{...quiet(),unknown:1},restarters:{strictness:"migration",ok:true}});},
    f=>{f.sites[1].files[0].schema=14;},
    f=>{f.sites[1].doctor=[{severity:"block"}];},
    f=>{f.sites[1].localUpgradeHolds=1;},
    f=>{f.readers.generation=()=>"d".repeat(64) as Sha;},
    f=>{f.ports.health=async()=>{throw Error("health hold");};},
    f=>{f.ports.awaitSync=async()=>{throw Error("sync hold");};},
    f=>{f.ports.verifyDelivery=async()=>{throw Error("delivery hold");};},
  ];
  for (const change of cases) {
    const f=fixture();
    change(f);
    await expect(f.tryLaunch()).rejects.toThrow();
    expect(f.launches()).toBe(0);
  }
});

test("release verification rejects an empty store set and a skipped snapshot", () => {
  const f=fixture();
  expect(()=>verifyLedgerReleases({...f.expected,stores:[]},f.readers)).toThrow();
  f.readers.snapshot=()=>{};
  expect(()=>verifyLedgerReleases(f.expected,f.readers)).toThrow();
});

test("hub verification runs within the readback lifetime and cannot be skipped", async () => {
  const f=fixture();
  f.ports.withHub=async()=>{};
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
  const missing=fixture();
  missing.acks.delete(`global/${machines[1]}`);
  let closed=0;
  missing.ports.withHub=async(_d,_expected,verify)=>{try {verify(missing.readers);} finally {closed++;}};
  await expect(missing.tryLaunch()).rejects.toThrow();
  expect(closed).toBe(1);
});

test("empty holder missing receipt", async () => {
  const f=fixture();
  f.acks.delete(`repo:empty/${machines[2]}`);
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
});

test("a real empty store needs its persisted proof-round receipt", async () => {
  const replica=createReplica("global",machines[0]);
  onTestFinished(()=>replica.close());
  const db=replica.db, identity=readScopedStoreIdentity(db);
  const local={machine:identity.store.machineId,key:identity.store.storeKey,stream:identity.store.stream,instance:identity.instance};
  const sha=(text:string)=>createHash("sha256").update(text).digest("hex") as Sha;
  const generation=sha("generation"), manifestDigest=sha("manifest"), cut={...local,through:0,digest:sha(local.stream)};
  const plan:Plan={hub:machines[0],digest:generation,holders:[local]};
  db.prepare("INSERT OR REPLACE INTO roam_ledger_upgrade VALUES (?,?)").run(canonicalScopedJson(["store"]),canonicalScopedJson({...readUpgrade(db),...local,kind:"upgrade",manifest:manifestDigest,release:sha("release"),inventory:sha("inventory"),backup:sha("backup"),dispositions:[],roots:sha("[]"),cut}));
  db.raw.transaction(()=>{saveBinding(db,{generation,hub:machines[0]});putPlan(db,plan);}).immediate();
  const expected:LedgerExpectations={plan,generation,manifest:manifestDigest,stores:[{key:"global",roots:[]}],sites:[{machine:machines[0],files:["7".repeat(64)]}]};
  const cuts=new Map([[local.key,{hub:cut,homes:[]}]]);
  expect(()=>verifyLedgerReleases(expected,ledgerReaders(db,cuts))).toThrow();
  await proveStore({globalDb:db,open:()=>db,async exchange(){throw Error("unexpected exchange");},async transfer(){throw Error("unexpected transfer");}},plan,"global");
  expect(()=>verifyLedgerReleases(expected,ledgerReaders(db,cuts))).not.toThrow();
  db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(canonicalScopedJson(["ack","global",machines[0]]));
  expect(()=>verifyLedgerReleases(expected,ledgerReaders(db,cuts))).toThrow();
});

test("trial cannot enter conversion or release readiness", async () => {
  const f=fixture(), {provider}=deployFakes();
  const planRef={artifact,from:{run:'00000000-0000-4000-8000-000000000005',action:'f'.repeat(64),slot:'act'}};
  const map=(verbs:DbVerb[])=>new Map(verbs.map(verb=>[verb,provider]));
  let writes=0,reads=0;
  const ports:ReadyPorts={...f.ports,async confirmed(d){reads++;return f.ports.confirmed(d);}};
  const bindings:LedgerBindings={async preflight(){return artifact;},async fence(){return artifact;},async restoreShim(){return artifact;},async prepare(){return planRef;},async convert(){writes++;},ready:ports,
    preparation:map(["db:settle","db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan"]),
    repeat:map(["db:distribute","db:repeat","db:preflight"]),apply:map(["db:apply","db:export","db:proof","db:committed"])};
  const migration=createLedgerMigration(bindings);
  const trial={...f.driver,cut:{...f.driver.cut,mode:"trial" as const}};
  await expect(migration.convert(trial,planRef)).rejects.toThrow();
  await expect(migration.ready(trial)).rejects.toThrow();
  expect(writes).toBe(0);
  expect(reads).toBe(0);
  await migration.convert(f.driver,planRef);
  expect(writes).toBe(1);
});

test("migration selection requires exactly the three disjoint provider sets", () => {
  const f=fixture(), {provider}=deployFakes();
  const planRef={artifact,from:{run:'00000000-0000-4000-8000-000000000005',action:'f'.repeat(64),slot:'act'}};
  const makeMap = (verbs:DbVerb[]) => new Map(verbs.map(verb=>[verb,provider]));
  const bindings:LedgerBindings = {
    async preflight(){return artifact;},async fence(){return artifact;},async restoreShim(){return artifact;},
    async prepare(){return planRef;},async convert(){},ready:f.ports,
    preparation:makeMap(["db:settle","db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan"]),
    repeat:makeMap(["db:distribute","db:repeat","db:preflight"]),
    apply:makeMap(["db:apply","db:export","db:proof","db:committed"]),
  };
  expect(selectLedgerMigration(undefined,bindings)).toBeUndefined();
  expect(()=>selectLedgerMigration("other",bindings)).toThrow();
  const migration=selectLedgerMigration("ledger-v15",bindings)!;
  expect(migration.id).toBe("ledger-v15");
  expect(migrationProviders(migration).size).toBe(15);
  expect(()=>createLedgerMigration({...bindings,repeat:makeMap(["db:distribute","db:repeat","db:plan"])})).toThrow();
  expect(()=>createLedgerMigration({...bindings,apply:makeMap(["db:apply","db:export","db:proof"])})).toThrow();
});

const firstId = piSessionId(1), secondId = piSessionId(2);
function session(id:string, role:"ordinary"|"controller"="ordinary"):Session {
  return {home:{sessionId:id,machine:machines[0],epoch:1,owner:{pid:id===firstId?11:12,birth:`old-${id}`},role,build:"old"},kind:"managed",launcher:"herdr-pane",uid:501,createdAt:1,boot:"boot",core:"core",terminal:id,cwd:"/synthetic",file:`/synthetic/${id}`,provider:"test",model:"test",thinking:"low"};
}
function rosterRun(sessions:readonly Session[]) {
  const run=fixture().driver.run;
  run.spec.homes=sessions.map(row=>row.home);
  return run;
}
function turn(id:string,state:Exclude<TurnObservation["state"],"unproven">,owner:{pid:number;birth:string}):TurnObservation {
  return {session:id,state,owner,boot:"boot",ageMs:null,seq:null,since:null,renewedAt:null,observedAt:1};
}

test("second restart sees first live successor", async () => {
  const one=session(firstId),two=session(secondId),successor={session:firstId,owner:{pid:21,birth:"new-one"},boot:"boot"};
  const census:CensusResult={...quiet(),homes:[{...one.home,owner:successor.owner},{...two.home,owner:null}],turns:[turn(firstId,"idle",successor.owner),turn(secondId,"stopped",two.home.owner!)]};
  const verified:string[]=[];
  const input={run:rosterRun([one,two]),machine:machines[0],target:secondId,sessions:[one,two],census,restarters:{strictness:"migration" as const,ok:true as const},successors:[successor],async verifySuccessor(row:Session){verified.push(row.home.sessionId);},async verifyControllerLast(){}};
  await requireRestartReadiness(input);
  expect(verified).toEqual([firstId]);
  await expect(requireRestartReadiness({...input,census:{...census,unknown:1}})).rejects.toThrow();
  await expect(requireRestartReadiness({...input,successors:[]})).rejects.toThrow();
  await expect(requireRestartReadiness({...input,successors:[{...successor,owner:{pid:21,birth:"wrong"}}]})).rejects.toThrow();
});

test("final adoption requires every exact successor and the final site observation", async () => {
  const one=session(firstId),two=session(secondId),a={session:firstId,owner:{pid:21,birth:"new-one"},boot:"boot"},b={session:secondId,owner:{pid:22,birth:"new-two"},boot:"boot"};
  const census:CensusResult={...quiet(),homes:[{...one.home,owner:a.owner},{...two.home,owner:b.owner}],turns:[turn(firstId,"idle",a.owner),turn(secondId,"idle",b.owner)]};
  const verified:string[]=[];
  const input={run:rosterRun([one,two]),machine:machines[0],sessions:[one,two],census,restarters:{strictness:"migration" as const,ok:true as const},successors:[a,b],async verifySuccessor(row:Session){verified.push(row.home.sessionId);},async verifyFinalSite(){verified.push("site");}};
  await requireFinalAdoption(input);
  expect(verified).toEqual([firstId,secondId,"site"]);
  await expect(requireFinalAdoption({...input,successors:[a]})).rejects.toThrow();
  await expect(requireFinalAdoption({...input,census:{...census,unknown:1}})).rejects.toThrow();
  await expect(requireFinalAdoption({...input,async verifyFinalSite(){throw Error("missing adoption");}})).rejects.toThrow();
});

test("adoption cannot omit an owner from the approved run", async () => {
  const one=session(firstId),two=session(secondId),live={session:firstId,owner:{pid:21,birth:"new-one"},boot:"boot"};
  const fullRun=rosterRun([one,two]);
  const partial:CensusResult={...quiet(),homes:[{...one.home,owner:live.owner}],turns:[turn(firstId,"idle",live.owner)]};
  await expect(requireFinalAdoption({run:fullRun,machine:machines[0],sessions:[one],census:partial,restarters:{strictness:"migration",ok:true},successors:[live],async verifySuccessor(){},async verifyFinalSite(){}})).rejects.toThrow();
  const stopped:CensusResult={...quiet(),homes:[{...two.home,owner:null}],turns:[turn(secondId,"stopped",two.home.owner!)]};
  await expect(requireRestartReadiness({run:fullRun,machine:machines[0],target:secondId,sessions:[two],census:stopped,restarters:{strictness:"migration",ok:true},successors:[],async verifySuccessor(){},async verifyControllerLast(){}})).rejects.toThrow();
});

test("an uncommitted file blocks installation checks and services", async () => {
  const f=fixture();
  f.ports.requireCommitted=async()=>{throw Error("uncommitted file");};
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
  expect(f.events).not.toContain("install");
  expect(f.events).not.toContain("services");
});

test("one missing install readback prevents restricted service startup", async () => {
  const f=fixture();
  f.installed.pop();
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
  expect(f.events).not.toContain("services");
});

test("a site without saved sessions still needs a final adoption observation", async () => {
  let observed=0;
  await requireFinalAdoption({run:rosterRun([]),machine:machines[0],sessions:[],census:quiet(),restarters:{strictness:"migration",ok:true},successors:[],async verifySuccessor(){throw Error("unexpected successor");},async verifyFinalSite(){observed++;}});
  expect(observed).toBe(1);
  await expect(requireFinalAdoption({run:rosterRun([]),machine:machines[0],sessions:[],census:{...quiet(),unknown:1},restarters:{strictness:"migration",ok:true},successors:[],async verifySuccessor(){},async verifyFinalSite(){}})).rejects.toThrow();
});

test("a cold census cannot omit an enrolled owner", async () => {
  const f=fixture(), row=session(firstId);
  f.driver.run.spec.homes=[row.home];
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
  expect(f.events).not.toContain("services");
});

test("an unexpected writer or old owner blocks the next restart", async () => {
  const one=session(firstId),two=session(secondId),successor={session:firstId,owner:{pid:21,birth:"new-one"},boot:"boot"};
  const census:CensusResult={...quiet(),homes:[{...one.home,owner:successor.owner},{...two.home,owner:null}],turns:[turn(firstId,"idle",successor.owner),turn(secondId,"stopped",two.home.owner!)]};
  const input={run:rosterRun([one,two]),machine:machines[0],target:secondId,sessions:[one,two],census,restarters:{strictness:"migration" as const,ok:true as const},successors:[successor],async verifySuccessor(){},async verifyControllerLast(){}};
  await expect(requireRestartReadiness({...input,census:{...census,busy:[{session:"unknown",kind:"write",ageMs:0}]}})).rejects.toThrow();
  const old=one.home.owner!;
  await expect(requireRestartReadiness({...input,census:{...census,homes:[{...one.home,owner:old},{...two.home,owner:null}],turns:[turn(firstId,"idle",old),turn(secondId,"stopped",two.home.owner!)]},successors:[{...successor,owner:old}]})).rejects.toThrow();
});

test("a changed PID alone does not prove a new owner", async () => {
  const one=session(firstId),two=session(secondId),old=one.home.owner!;
  const invalid={session:firstId,owner:{pid:99,birth:old.birth},boot:"boot"};
  const census:CensusResult={...quiet(),homes:[{...one.home,owner:invalid.owner},{...two.home,owner:null}],turns:[turn(firstId,"idle",invalid.owner),turn(secondId,"stopped",two.home.owner!)]};
  const input={run:rosterRun([one,two]),machine:machines[0],target:secondId,sessions:[one,two],census,restarters:{strictness:"migration" as const,ok:true as const},successors:[invalid],async verifySuccessor(){},async verifyControllerLast(){}};
  await expect(requireRestartReadiness(input)).rejects.toThrow();
  const reused={...invalid,owner:{pid:old.pid,birth:"new-birth"}};
  await expect(requireRestartReadiness({...input,successors:[reused],census:{...census,homes:[{...one.home,owner:reused.owner},{...two.home,owner:null}],turns:[turn(firstId,"idle",reused.owner),turn(secondId,"stopped",two.home.owner!)]}})).resolves.toBeUndefined();
});

test("a stale file generation holds the whole cohort", async () => {
  const f=fixture();
  f.sites[1].files[0].generation="d".repeat(64) as Sha;
  await expect(f.tryLaunch()).rejects.toThrow();
  expect(f.launches()).toBe(0);
});

test("stopped owners require their original boot and birth", async () => {
  const row=session(firstId);
  const census:CensusResult={...quiet(),homes:[{...row.home,owner:null}],turns:[turn(firstId,"stopped",{pid:11,birth:"different"})]};
  await expect(requireRestartReadiness({run:rosterRun([row]),machine:machines[0],target:firstId,sessions:[row],census,restarters:{strictness:"migration",ok:true},successors:[],async verifySuccessor(){},async verifyControllerLast(){}})).rejects.toThrow();
});

test("the controller cannot restart before the fleet has adopted", async () => {
  const row=session(firstId,"controller");
  const census:CensusResult={...quiet(),homes:[{...row.home,owner:null}],turns:[turn(firstId,"stopped",row.home.owner!)]};
  await expect(requireRestartReadiness({run:rosterRun([row]),machine:machines[0],target:firstId,sessions:[row],census,restarters:{strictness:"migration",ok:true},successors:[],async verifySuccessor(){},async verifyControllerLast(){throw Error("other site pending");}})).rejects.toThrow();
});


test('an authenticated ready replay verifies restricted starts instead of requiring cold services or activating twice',async()=>{
  const f=fixture();let granted=false;
  f.ports.activated=async()=>granted;
  f.ports.activateLoaders=async()=>{granted=true;f.events.push('activate');};
  f.ports.health=async()=>{throw Error('health-pending');};
  await expect(f.tryLaunch()).rejects.toThrow('health-pending');
  f.ports.health=async()=>{f.events.push('health');};
  await f.tryLaunch();
  expect(f.events.filter(e=>e==='activate')).toHaveLength(1);
  expect(f.events.filter(e=>e==='parked')).toHaveLength(2);
  expect(f.events.filter(e=>e.startsWith('cold:'))).toHaveLength(f.driver.sites.length);
  expect(f.launches()).toBe(1);
});
