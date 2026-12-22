import {prepareLedger,type PrepareBindings} from '../deploy-ledger-prepare';
import {physicalBindings} from '../deploy-hub-bindings';
import {artifactPath} from '../deploy-wire';
import {syncBackup} from '../deploy-sync-process';
import { readV14Stream,streamDigests } from "../deploy-v14-streams";
import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteRaw } from "@spider/db-core";
import { describe, expect, it, onTestFinished } from "vitest";
import { canonicalJson, type Artifact } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";
import { finalSync, observeStatuses, observeStreams, withDeliveryPorts, type DeliveryContext, type DeliveryPorts, type Driver, type Inventory, type Pin, type StreamSample, type SyncRow } from "../deploy-ledger-delivery";

const hub = "00000000-0000-4000-8000-000000000001";
const one = "00000000-0000-4000-8000-000000000002";
const two = "00000000-0000-4000-8000-000000000003";
const streamHub = "10000000-0000-4000-8000-000000000001";
const streamOne = "10000000-0000-4000-8000-000000000002";
const streamTwo = "10000000-0000-4000-8000-000000000003";
const run = "20000000-0000-4000-8000-000000000001";
const hash = (bytes:Buffer|string) => createHash("sha256").update(bytes).digest("hex");
const bytes = (value:unknown) => Buffer.from(canonicalJson(value));
function artifact(value:Buffer,name = "evidence.json"):Artifact { return {name,sha256:hash(value),bytes:value.length}; }

// One relayed change, with independent v14 batch receipts in each direction.
const change={seq:1,change_id:"saved-edit",entity:"global_memory",row_key:"memo",op:"delete",hlc_ms:1,hlc_count:0,
  origin_machine:hub,origin_stream:streamHub,writer_session:null,writer_epoch:null,schema_version:14,body_json:null,wire_json:null};
function receipt(peer_machine:string,peer_stream:string) {
  const batch_id=`from-${peer_machine}`;
  const header={protocol:1,schema:14,batchId:batch_id,senderMachine:peer_machine,senderStream:peer_stream,storeKey:"global",after:0,through:1,count:1};
  const record={seq:1,changeId:"saved-edit",entity:"global_memory",rowKey:"memo",op:"delete",clock:{ms:1,count:0,machine:hub,stream:streamHub},
    writerSession:null,writerEpoch:null,schema:14,body:null};
  const sha256=hash(`${JSON.stringify(header)}\n${JSON.stringify(record)}\n`);
  return {peer_machine,peer_stream,batch_id,after_seq:0,through_seq:1,sha256,applied_at:150};
}

function fixture() {
  const f = deployFakes();
  const machines = [hub,f.site.machine,two];
  const records = new Map<string,Buffer>();
  const originKey = (pin:Pin) => `${pin.machine}:${pin.ref.from.run}:${pin.ref.from.action}:${pin.ref.from.slot}:${pin.ref.artifact.name}:${pin.ref.artifact.sha256}`;
  let sequence = 1;
  const add = (machine:string,value:unknown,name="evidence.json"):Pin["ref"] => {
    const data = bytes(value), a = artifact(data,name);
    const pin:Pin={machine,ref:{artifact:a,from:{run,action:(sequence++).toString(16).padStart(64,"0"),slot:"act"}}};
    records.set(originKey(pin),data);
    return pin.ref;
  };
  const observation = (value:unknown,name:string,machine=hub):Pin => {
    const pin:Pin={machine,ref:add(machine,value,name)};
    pin.ref.from.slot=`observe-${(sequence++).toString(16).padStart(32,"0")}`;
    records.set(originKey(pin),bytes(value));
    return pin;
  };
  const digests:Record<string,string>={};
  const inventory = Object.fromEntries(machines.map(machine => {
    const root=`/synthetic/${machine}`;
    const data={sources:{version:1,machine,globalRoot:root,projects:[],repos:[],transcriptRoots:[],additional:[]},stores:[`${root}/store.db`],state:[],replyBytes:1024};
    const digest=hash(canonicalJson(data));digests[machine]=digest;
    const ref=add(machine,{...data,digest},"inventory.json");
    return [machine,{machine,ref}];
  }));
  const backups = Object.fromEntries(machines.map(machine => {
    const ref = add(machine,{machine,backup:"A"},"backup.json");
    return [machine,{machine,ref}];
  }));
  const backupObservations=Object.fromEntries(machines.map(machine => [machine,observation({version:1,machine,backup:backups[machine].ref,verified:true},"backup-check.json")]));
  const backupA = add(hub,{cohort:machines},"backups.json");
  const windows:SyncRow[] = [
    {machine:one,startedAt:110,finishedAt:120,code:0,reason:"ok"},
    {machine:two,startedAt:130,finishedAt:150,code:0,reason:"ok"},
  ];
  const old=Object.fromEntries(machines.map((machine,i) => [machine,String(i+1).repeat(64)]));
  const context:DeliveryContext = {hub,scope:"c".repeat(64),backupA,sites:machines.map((machine,i) => ({machine,core:`core-${i}`,old:old[machine],inventory:inventory[machine],inventoryDigest:digests[machine],backup:backups[machine],backupObservation:backupObservations[machine],ageLimitMs:100,common:["global"]})),
    configured:[{machine:one,core:"core-1"},{machine:two,core:"core-2"}],pending:{map:0,launch:0,operation:0,move:0},grant:{helper:"a".repeat(64),peers:[one,two],exclusive:true}};
  const state = {missing:false,wrongStream:false,staleSecond:false,hubCursorOne:1,headOne:1,historyBad:"",lost:false,alive:false,closed:0,started:0,statusBad:"",provisionBad:"",cohortDrift:false};
  let round = 0, cohortCount=0;
  const sampleCounts:Record<string,number>={};
  const makeSample = (machine:string):StreamSample => {
    const pass = Math.floor(round++ / 3);
    const cursors = machine === hub
      ? [{sender:one,stream:streamOne,through:state.headOne},{sender:two,stream:streamTwo,through:1}]
      : [{sender:hub,stream:state.wrongStream && machine === one ? streamTwo : streamHub,through:machine === one ? state.hubCursorOne : 1}];
    // A hub receipt and matching cursor are insufficient if the peer skipped the change.
    const missing=state.historyBad==='absent';
    if(missing && machine===hub)cursors[0].through=0;
    const receipts=machine===hub ? [receipt(one,streamOne),receipt(two,streamTwo)] : [receipt(hub,streamHub)];
    if (machine===hub && (missing || state.historyBad==="missing-return")) receipts.shift();
    if (machine===one && state.historyBad==="missing-forward") receipts.pop();
    if (machine===one && state.historyBad==="forged") receipts[0].sha256="a".repeat(64);
    const changes=machine===one && missing?[]:machine===one && state.historyBad==="skip" ? [{...change,row_key:"different"}] : [change];
    const store={key:'global',stream:machine===hub?streamHub:machine===one?streamOne:streamTwo,
      head:machine===one?(missing?0:state.headOne):1,changes,receipts,
      cursors:state.missing && machine===hub?cursors.filter(c=>c.sender!==one):cursors};
    const stamps=streamDigests(machine,store);
    if(machine===one && state.historyBad==='digest')stamps.historySha256=hash('wrong');
    return {version:1,machine,inventory:digests[machine],capturedAt:state.staleSecond && pass===1?159:160+pass,unassigned:[],
      stores:[{...store,digests:stamps}]};
  };
  const d = {
    run:{spec:{run}},cut:{helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,"a".repeat(64)),scope:"c".repeat(64),old},sites:machines,
    async effect(machine:string,verb:string,input:Pin["ref"],ordinal:number) {
      if (verb === "db:sync") {
        if (machine!==hub || canonicalJson(input)!==canonicalJson(backupA) || ordinal!==0) throw Error("invalid-sync");
        state.started++;
        if (state.lost) {state.alive = true; throw Error("lost-reply");}
        return add(machine,windows,"sync.json");
      }
      if (verb === "db:streams") {
        if (!inventory[machine] || canonicalJson(input)!==canonicalJson(inventory[machine].ref) || ordinal!==(sampleCounts[machine] ?? 0)) throw Error("invalid-sample");
        sampleCounts[machine]=(sampleCounts[machine] ?? 0)+1;
        return add(machine,makeSample(machine),"streams.json");
      }
      throw Error("unexpected-effect");
    },
    async read(machine:string,ref:Pin["ref"]) {const data=records.get(originKey({machine,ref}));if (!data) throw Error("missing");return data;},
    async transfer() {throw Error("unexpected-transfer");},async check() {},
  } as unknown as Driver;
  const fresh = {census:{homes:[],writers:backupA.artifact,unknown:0,turns:[],busy:[],strictness:"migration" as const,valid:true},
    restarters:{ok:true as const,strictness:"migration" as const}};
  const ports:DeliveryPorts = {
    async context() {return context;},
    async cohort() {cohortCount++;return observation({version:1,scope:context.scope,hub,configSha256:state.cohortDrift && cohortCount>1 ? "d".repeat(64) : "e".repeat(64),approved:context.sites.map(s => ({machine:s.machine,core:s.core})),ok:true},"cohort.json");},
    async provision(_d,machine) {return observation({version:1,machine,clear:state.provisionBad!==machine},"provision.json",machine);}, async fresh() {return fresh;},async cold() {return fresh;},
    async readPin(_d,pin) {const data=records.get(originKey(pin));if (!data) throw Error("missing");return data;},
    async statuses() {
      const rows=[one,two].map(machine => ({machine,connected:machine!==one || state.statusBad!=="disconnected",lastSyncAt:machine === one ? state.statusBad==="outside-window" ? 121 : 119 : 149,
        observedAt:machine===one && state.statusBad==="stale" ? 0 : machine===one && state.statusBad==="early" ? 125 : 155,backlog:machine===one && state.statusBad==="backlog" ? null : 0}));
      return {rows,ref:observation(rows,"status.json")};
    },
    async syncRows() {return windows;},async prior() {return state.started ? "existing" : "unpublished";},async settle() {return state.alive ? "in-flight" : "gone";},async close() {state.closed++;},
    async gone() {const proof={drained:true,revoked:true,hubGone:!state.alive,peersGone:state.alive ? [one] : [one,two]};return {proof,ref:observation(proof,"exit.json")};},
    async publish(_d,proof) {return add(hub,proof,"delivery.json");},now() {return 200;},
  };
  return {d,ports,backupA,state,context,windows};
}

describe("cold stream observation",() => {
  it("reads exact heads and cursor rows without opening the source for writing",async () => {
    const root=mkdtempSync(join(tmpdir(),"delivery-"));
    onTestFinished(() => rmSync(root,{recursive:true,force:true}));
    const file=join(root,"store.db"), db=openSqliteRaw(file);
    try {
      db.exec("CREATE TABLE roam_meta (id INTEGER, machine_id TEXT, stream_id TEXT, store_key TEXT); PRAGMA user_version=14; CREATE TABLE roam_receipts (peer_machine TEXT,peer_stream TEXT,after_seq INTEGER,batch_id TEXT); CREATE TABLE roam_cursors (peer_machine TEXT, peer_stream TEXT, last_seq INTEGER)");
      db.prepare("INSERT INTO roam_meta VALUES (1,?,?,?)").run(hub,streamHub,"global");
      db.exec(`CREATE TABLE roam_changes (${Object.keys(change).join(",")})`);
      const insert=db.prepare(`INSERT INTO roam_changes VALUES (${Object.keys(change).map(()=>"?").join(",")})`);
      for (let seq=1;seq<=7;seq++) insert.run(...Object.values({...change,seq,change_id:`change-${seq}`}));
      db.prepare("INSERT INTO roam_cursors VALUES (?,?,?)").run(one,streamOne,3);
    } finally {db.close();}
    chmodSync(file,0o600);
    const original=readFileSync(file);
    const site={...deployFakes().site,root,agentDir:root,machine:hub,role:"hub" as const,runDir:join(root,"runs")};
    const at={run,action:"b".repeat(64),slot:"act"};
    mkdirSync(join(site.runDir,run,at.action,at.slot),{recursive:true,mode:0o700});
    const data={sources:{version:1 as const,machine:hub,globalRoot:root,projects:[],repos:[],transcriptRoots:[],additional:[]},stores:[file],state:[],replyBytes:1024,
      retired:{run,action:"a".repeat(64),auditSha256:"b".repeat(64),entries:[],counts:{absent:0,legacy:0,orphanBinding:0,staleBinding:0,stub:0}}};
    const inventory:Inventory={...data,digest:hash(canonicalJson(data))};
    const f=fixture();
    const observe=(origin:typeof at)=>observeStreams(site,inventory,origin,f.ports.cold,files=>files.map(file=>readV14Stream(file,hub)));
    const windows=[{machine:one,startedAt:1,finishedAt:4,code:0,reason:'done'}];
    const status={machine:one,connected:true,lastSyncAt:3,observedAt:5,backlog:0};
    const statuses=()=>observeStatuses(site,inventory,at,f.ports.cold,windows,[{machine:one,common:["global"]}],copies=>{
      expect(copies[0]).not.toBe(file);
      expect(readFileSync(copies[0])).toEqual(original);
      return [status];
    });
    expect(await statuses()).toEqual([status]);
    status.lastSyncAt=6;await expect(statuses()).rejects.toThrow();
    const result=await observe(at);
    const raw=readFileSync(join(site.runDir,run,at.action,at.slot,result.name));
    expect(hash(raw)).toBe(result.sha256);
    expect(JSON.parse(raw.toString())).toMatchObject({machine:hub,stores:[{key:"global",stream:streamHub,head:7,cursors:[{sender:one,stream:streamOne,through:3}]}]});
    expect(readFileSync(file)).toEqual(original);
    await expect(observe(at)).rejects.toThrow();
    expect(readFileSync(join(site.runDir,run,at.action,at.slot,result.name))).toEqual(raw);
    mkdirSync(join(site.runDir,run,at.action,"in"),{mode:0o700});
    await expect(observe({...at,slot:"in"})).rejects.toThrow();
    writeFileSync(`${file}-wal`,"unaccounted",{mode:0o600});
    const later={...at,action:"c".repeat(64)};
    mkdirSync(join(site.runDir,run,later.action,later.slot),{recursive:true,mode:0o700});
    await expect(observe(later)).rejects.toThrow();
    expect(readFileSync(file)).toEqual(original);
  });
});

describe("final delivery",() => {
  it("refuses without trusted delivery ports",async () => {
    const f=fixture();
    await expect(finalSync(f.d,f.backupA)).rejects.toThrow(/^delivery-held$/);
    expect(f.state.started).toBe(0);
  });
  it("requires a fresh migration census before sync",async () => {
    const f=fixture(), read=f.ports.fresh;
    f.ports.fresh=async (...args) => {const result=await read(...args);return {...result,census:{...result.census,strictness:"compatible"}};};
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects an old build that differs from the cut",async () => {
    const f=fixture();
    f.ports.context=async () => ({...f.context,sites:f.context.sites.map(s => ({...s,old:"f".repeat(64)}))});
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects noncanonical inventory references",async () => {
    const f=fixture();
    const input=f.context.sites[1].inventory.ref.artifact;
    const extended={...input,unexpected:true};
    f.context.sites[1].inventory.ref.artifact=extended;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects an inventory digest mismatch before sync",async () => {
    const f=fixture();f.context.sites[1].inventoryDigest="d".repeat(64);
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects corrupted A pin bytes before sync",async () => {
    const f=fixture(), read=f.ports.readPin;
    f.ports.readPin=async (...args) => args[1].machine===two && args[1].ref.artifact.name==="backup.json" ? Buffer.from("changed") : read(...args);
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("one missing sender cursor blocks backup B",async () => {
    const root=mkdtempSync(join(tmpdir(),"delivery-abort-"));
    onTestFinished(() => rmSync(root,{recursive:true,force:true}));
    const path=join(root,"store.db"), setup=openSqliteRaw(path);
    try {setup.exec("CREATE TABLE edits(value TEXT NOT NULL)");} finally {setup.close();}
    const f=fixture();f.state.missing=true;
    const effect=f.d.effect.bind(f.d);
    f.d.effect=async (...args) => {
      if (args[1]==="db:sync") {
        const writer=openSqliteRaw(path);
        try {writer.prepare("INSERT INTO edits VALUES (?)").run("saved-edit");} finally {writer.close();}
      }
      return effect(...args);
    };
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.closed).toBe(1);
    const read=openSqliteRaw(path,{readonly:true});
    try {expect(read.prepare("SELECT value FROM edits").all()).toEqual([{value:"saved-edit"}]);} finally {read.close();}
  });
  it("later peer advances hub head",async () => {
    const lagged=fixture();lagged.state.hubCursorOne=0;
    await expect(withDeliveryPorts(lagged.ports,() => finalSync(lagged.d,lagged.backupA))).rejects.toThrow();
    const complete=fixture();
    const proof=await withDeliveryPorts(complete.ports,() => finalSync(complete.d,complete.backupA));
    expect(proof.artifact.name).toBe("delivery.json");
    expect(proof.from).toMatchObject({run,slot:"act"});
    const saved=JSON.parse((await complete.d.read(hub,proof)).toString());
    expect(saved.sync.ref.artifact.name).toBe("sync.json");
    expect(saved.verdicts.map((v:{peer:string})=>v.peer)).toEqual([one,two]);
    for(const verdict of saved.verdicts){
      expect(verdict).toMatchObject({cutSha256:hash(bytes(complete.d.cut)),delivered:true,stores:[{key:'global',gaps:[]}]});
      for(const [name,machine] of [['hub',hub],['peer',verdict.peer]]){
        const side=verdict.stores[0][name];
        expect(side.machine).toBe(machine);
        expect(side.changesSha256).toBe(hash(bytes([change])));
        expect(side.originsSha256).toBe(hash(bytes([['saved-edit',hub,streamHub]])));
        for(const field of ['cursorsSha256','receiptsSha256','historySha256','originalsSha256'])expect(side[field]).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    expect(saved.cohortChecks).toHaveLength(2);
    expect(saved.provisions).toHaveLength(3);
    expect(saved.samples.map((sample:unknown[]) => sample.length)).toEqual([3,3]);
  });
  it("does not synthesize a missing zero cursor",async () => {
    const f=fixture();f.state.missing=true;f.state.headOne=0;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
  });
  it.each(["disconnected","stale","early","outside-window","backlog"] as const)("rejects %s status",async kind => {
    const f=fixture();f.state.statusBad=kind;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
  });
  it.each(["missing-return","missing-forward","forged","skip","digest"])("blocks backup B with matching heads but %s evidence",async fault=>{
    const f=fixture();f.state.historyBad=fault;
    await expect(withDeliveryPorts(f.ports,()=>finalSync(f.d,f.backupA))).rejects.toThrow("delivery-held");
    expect(f.state.started).toBe(1);
  });
  it.each(["wrongStream","staleSecond"] as const)("rejects %s evidence",async kind => {
    const f=fixture();f.state[kind]=true;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
  });
  it("does not accept an expanded age limit after sync",async () => {
    const f=fixture();let calls=0;
    f.ports.context=async () => { calls++; return {...f.context,sites:f.context.sites.map(s => ({...s,ageLimitMs:calls===1 ? 40 : 100}))}; };
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
  });
  it("requires independently readable A-set observations",async () => {
    const f=fixture();
    const invalid:Pin={machine:hub,ref:{artifact:{name:"backup-check.json",sha256:"f".repeat(64),bytes:2},from:{run,action:"e".repeat(64),slot:`observe-${"f".repeat(32)}`}}};
    f.ports.context=async () => ({...f.context,sites:f.context.sites.map(s => ({...s,backupObservation:invalid}))});
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects a pending move before starting sync",async () => {
    const f=fixture();f.context.pending.move=1;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects a changed cohort configuration before sync",async () => {
    const f=fixture();f.state.cohortDrift=true;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects an extra configured peer before starting sync",async () => {
    const f=fixture();f.context.configured=[...f.context.configured,{machine:"00000000-0000-4000-8000-000000000004",core:"extra"}];
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects a status claim that differs from the observed bytes",async () => {
    const f=fixture();f.state.statusBad="disconnected";
    const statuses=f.ports.statuses;
    f.ports.statuses=async (...args) => {const result=await statuses(...args);return {...result,rows:result.rows.map(row => ({...row,connected:true}))};};
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
  });
  it("rejects an exit claim that differs from the observed bytes",async () => {
    const f=fixture();f.state.lost=true;f.ports.settle=async () => "gone";
    const gone=f.ports.gone;
    f.ports.gone=async (...args) => {const result=await gone(...args);return {...result,proof:{...result.proof,hubGone:true,peersGone:[one,two]}};};
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.alive).toBe(true);
  });
  it("does not close a sync job that was never launched",async () => {
    const f=fixture();let calls=0;
    f.d.check=async () => {if (++calls===7) throw Error("gate closed");};
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
    expect(f.state.closed).toBe(0);
  });
  it("does not expose raw adapter errors",async () => {
    const f=fixture();f.ports.provision=async () => {throw Error("private-source-detail");};
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow(/^delivery-held$/);
  });
  it("rejects a pending local provision before starting sync",async () => {
    const f=fixture();f.state.provisionBad=hub;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("rejects an unproved provision check before starting sync",async () => {
    const f=fixture();f.state.provisionBad=one;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(0);
  });
  it("holds when the job is gone but a peer handler remains",async () => {
    const f=fixture();f.state.lost=true;f.ports.settle=async () => "gone";
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.closed).toBe(1);
    expect(f.state.alive).toBe(true);
  });
  it("never starts a second sync after an unknown reply",async () => {
    const f=fixture();f.state.lost=true;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    f.state.lost=false;f.state.alive=false;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.started).toBe(1);
  });
  it("lost sync reply leaves a handler alive",async () => {
    const f=fixture();f.state.lost=true;
    await expect(withDeliveryPorts(f.ports,() => finalSync(f.d,f.backupA))).rejects.toThrow();
    expect(f.state.closed).toBe(0);
    expect(f.state.alive).toBe(true);
    expect(f.state.started).toBe(1);
  });
});


it('requires a complete observed A set for the same preparation before sync',()=>{
  const parent=hash('prepare'),machines=[hub,one,two];
  function pin(machine:string,name:string,slot='act'):Pin {
    return {machine,ref:{artifact:artifact(bytes(machine),name),from:{run,action:hash(machine+name),slot}}};
  }
  const backups=machines.map(machine=>pin(machine,'backup.json'));
  const publication=pin(hub,'backup-set.json'),observed=pin(hub,'backup-reads.json',`observe-${'a'.repeat(32)}`);
  observed.ref.from.action=publication.ref.from.action;
  const results=[...backups,publication].map((pin,i)=>({parent,target:pin.machine,verb:i===machines.length?'pin:backup-a':'db:backup-a',
    result:{outcome:'success',pin}}));
  const readback={generation:'A',source:publication,readings:machines.map(m=>pin(m,'backup-read.json',observed.ref.from.slot))};
  const state={spec:{run,machines,hub},children:results,producers:[observed]} as unknown as import('../fleet-migration').MigrationState;
  const select=()=>syncBackup(state,parent,publication.ref,()=>bytes(readback));
  expect(select()).toEqual(backups[0].ref);
  results[1].parent=hash('elsewhere');expect(select).toThrow();results[1].parent=parent;
  readback.readings[1]=readback.readings[2];expect(select).toThrow();
  readback.readings[1]=pin(one,'backup-read.json',observed.ref.from.slot);
  observed.ref.from.action=hash('substitute');expect(select).toThrow();
});


it('publishes only the completed sync and its two exact journaled stream passes',async()=>{
  const f=fixture(),parent=hash('parent'),site={...deployFakes().site,role:'hub' as const,machine:hub};
  site.runDir=mkdtempSync(join(tmpdir(),'sync-journal-'));
  onTestFinished(()=>rmSync(site.runDir,{recursive:true,force:true}));
  const nonce='30000000-0000-4000-8000-000000000001';
  const spec={hub,machines:f.d.sites,run,cut:f.d.cut} as import('../fleet-migration').MigrationSpec;
  let published:Pin|undefined;
  f.ports.publish=async(_,proof)=>{
    const child=(verb:string,sample:number,pin:Pin,input:Pin)=>({verb,sample,parent,step:'prepare',action:pin.ref.from.action,
      target:pin.machine,input,result:{outcome:'success',pin}});
    const children=[child('db:sync',0,proof.sync,{machine:hub,ref:f.backupA}),
      ...proof.samples.flatMap((group,i)=>group.map(pin=>child('db:streams',i,pin,proof.context.sites.find(s=>s.machine===pin.machine)!.inventory)))];
    const state={spec,children,producers:[],roots:[{intent:{step:'prepare',action:parent},result:null}]} as unknown as import('../fleet-migration').MigrationState;
    const channel={fresh:(pin:Pin)=>f.ports.readPin(f.d,pin),evidence:{},revoked:{}} as unknown as import('../deploy-hub-channel').HubChannel;
    const bindings=physicalBindings(channel,spec,site,async()=>state);
    const observe=()=>bindings.observe(parent,proof.sync,nonce,{} as never,proof);
    const last=children.pop()!;
    await expect(observe()).rejects.toThrow('delivery');children.push(last);
    const sample=last.sample;last.sample=0;
    await expect(observe()).rejects.toThrow('delivery');last.sample=sample;
    const verdict=proof.verdicts[0],cut=verdict.cutSha256;
    verdict.cutSha256=hash('other-cut');await expect(observe()).rejects.toThrow('delivery');verdict.cutSha256=cut;
    const digests=verdict.stores[0].peer,history=digests.historySha256;
    digests.historySha256=hash('wrong-history');await expect(observe()).rejects.toThrow('delivery');digests.historySha256=history;
    published=await observe();
    expect(published.ref.from).toEqual({run,action:proof.sync.ref.from.action,slot:`observe-${nonce.replaceAll('-','')}`});
    const {from,artifact}=published.ref;
    const data=readFileSync(artifactPath(site,run,from.action,from.slot,artifact.name));
    expect(data).toEqual(bytes(proof));
    const read=f.d.read;f.d.read=async(m,ref)=>ref===published?.ref?data:read(m,ref);
    return published.ref;
  };
  const result=await withDeliveryPorts(f.ports,()=>finalSync(f.d,f.backupA));
  expect(result).toEqual(published?.ref);
});


it.each([true,false])('zero-exit sync reaches backup B only if the peer installed the change (missing=%s)',async missing=>{
  const {d,ports,context,backupA,state,windows}=fixture();
  const scope={cohort:d.sites,limits:Object.fromEntries(d.sites.map(m=>[m,{partBytes:1024,planBytes:1024}]))};
  context.scope=hash(bytes(scope));Object.assign(d.cut,{id:'ledger-v15',mode:'trial',release:hash('release'),scope:context.scope});
  Object.assign(d.run.spec,{hub,machines:d.sites});
  if(missing)state.historyBad='absent';
  const effect=d.effect,actions:string[]=[];
  d.effect=async(target,verb,input,sample)=>{
    actions.push(verb);
    const site=context.sites.find(s=>s.machine===target)!;
    if(verb==='db:backup-b')throw Error('reached-backup-B');
    if(verb==='db:inventory'||verb==='db:settle')return site.inventory.ref;
    if(verb==='db:backup-a')return site.backup.ref;
    return effect(target,verb,input,sample);
  };
  const observation={machine:hub,ref:{...backupA,from:{...backupA.from,slot:`observe-${'e'.repeat(32)}`}}};
  const preparation:Partial<PrepareBindings>={scopeDocument:async()=>bytes(scope),projectScope:()=>scope,completed:async()=>null,
    cold:m=>ports.fresh(d,m),input:async()=>backupA,pinBackups:async()=>({machine:hub,ref:backupA}),observePins:async()=>observation,
    syncIntent:async()=>null,compareInventory:async()=>{},recover:async()=>{},
    delivery:async driver=>({machine:hub,ref:await withDeliveryPorts(ports,()=>finalSync(driver,backupA))})};
  const read=d.read;
  ports.publish=async(_,proof)=>{
    const body=bytes(proof),ref={...observation.ref,artifact:artifact(body,'delivery.json')};
    d.read=async(machine,pin)=>pin===ref?body:read(machine,pin);return ref;
  };
  await expect(prepareLedger(d,preparation as PrepareBindings)).rejects.toThrow(missing?'delivery-held':'reached-backup-B');
  expect(state.started).toBe(1);
  expect(windows.every(w=>w.code===0)).toBe(true);
  expect(actions.filter(verb=>verb==='db:streams')).toHaveLength(2*d.sites.length);
  expect(actions.includes('db:backup-b')).toBe(!missing);
});
