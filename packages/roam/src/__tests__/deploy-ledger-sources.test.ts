import {scanPrivateState} from '../deploy-private-state';
import { readScratchActivities, readScratchRoots } from "../deploy-processes";
import { observeApprovedRoots } from "../deploy-site-producers";
import { createHash } from "node:crypto";
import nodeFs, { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { openSqliteRaw } from "@spider/db-core";
import { deployFakes } from "./deploy-fakes";
import { canonicalJson, type Request } from "../deploy-wire";
import { bindPreparationPorts, publishSettlementList, readJournaledSettlementList, type PreparationJoinPorts, type SettlementBinding } from '../deploy-ledger-prepare';
import type { MigrationState } from '../fleet-migration';
import { discoverEnrolledSources, discoverSources, inventoryEvidence, listSettlementStores, globalSettlementStores, type DiscoveryScope } from "../deploy-ledger-sources";

const MACHINE = "00000000-0000-4000-8000-000000000002";
function fixture(registerCleanup:(close:()=>void)=>void = onTestFinished) {
  const base = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "ledger-sources-"));
  registerCleanup(() => rmSync(base, {recursive:true, force:true}));
  const root = join(base,"global"), agentDir = join(base,"agent"), runDir = join(base,"runs");
  mkdirSync(join(root,"roam"),{recursive:true,mode:0o700});
  mkdirSync(join(agentDir,"sessions"),{recursive:true,mode:0o700});
  mkdirSync(runDir,{mode:0o700});
  writeFileSync(join(root,"roam","machine.json"),JSON.stringify({machineId:MACHINE}),{mode:0o600});
  writeFileSync(join(root,"roam","config.json"),JSON.stringify({role:"box",machineId:MACHINE,hubMachineId:"00000000-0000-4000-8000-000000000001",coreUnit:"fixture.service"}),{mode:0o600});
  const catalog = join(root,"spider.db"), db = openSqliteRaw(catalog);
  db.exec(`CREATE TABLE projects(project_key TEXT,real_path TEXT,git_common_dir TEXT,repo_key TEXT,db_path TEXT);
    CREATE TABLE roam_store_links(store_key TEXT,file TEXT,storage TEXT);
    CREATE TABLE roam_folder_associations(path TEXT,worktree_key TEXT,repo_key TEXT);
    CREATE TABLE roam_workspace_maps(repo_key TEXT,workspace_id TEXT,path TEXT);
    CREATE TABLE roam_repo_maps(repo_key TEXT,path TEXT);
    CREATE TABLE roam_cursors(peer_machine TEXT,peer_stream TEXT);
    CREATE TABLE roam_locations(session_id TEXT,file TEXT);`);
  db.close();
  const journal = openSqliteRaw(join(root,"roam","journal.db"));
  journal.exec("CREATE TABLE fixture(id INTEGER)"); journal.close();
  const site = {...deployFakes().site,root,agentDir,runDir};
  const scope:DiscoveryScope = {roots:[base],rootIdentities:observeApprovedRoots([base]),formerWriters:[],transcriptRoots:[],state:[]};
  return {base,root,agentDir,catalog,site,scope};
}

it('checks the catalog and unregistered data files before listing them for settlement',()=>{
  const f=fixture(), orphan=join(f.base,'unregistered.db');
  writeFileSync(orphan,'not opened');chmodSync(orphan,0o644);chmodSync(f.catalog,0o644);
  expect(listSettlementStores(f.site,f.scope).stores).toContain(orphan);
  chmodSync(orphan,0o664);
  expect(()=>listSettlementStores(f.site,f.scope)).toThrow();
  chmodSync(orphan,0o644);chmodSync(f.catalog,0o666);
  expect(()=>globalSettlementStores(f.site,f.scope)).toThrow();
});

it('lists present candidates and reports absent registrations without opening candidates',()=>{
  const f=fixture(), missing=join(f.base,'missing','project.db'), orphan=join(f.base,'unregistered.db');
  const catalog=openSqliteRaw(f.catalog);
  catalog.prepare('INSERT INTO roam_store_links VALUES (?,?,?)').run('worktree:old',missing,'private');catalog.close();
  writeFileSync(orphan,'not opened');
  const listing=listSettlementStores(f.site,f.scope);
  expect(listing.absent).toContain(missing);
  expect(listing.stores).toContain(orphan);
  expect(listing.stores).not.toContain(missing);
  expect(listing.stores).not.toContain(f.catalog);
  expect(globalSettlementStores(f.site,f.scope)).toEqual([f.catalog,join(f.root,'roam','journal.db')].sort());
});

it('settles only the retained producer-bound list without opening the catalog',async()=>{
  const f=fixture(),store=join(f.base,'project.db'),db=openSqliteRaw(store);db.exec('CREATE TABLE fixture(id INTEGER)');db.close();chmodSync(store,0o600);
  const list=listSettlementStores(f.site,f.scope),run='00000000-0000-4000-8000-000000000100',parent=createHash('sha256').update('parent').digest('hex');
  const action=createHash('sha256').update('list').digest('hex'),slot=join(f.site.runDir,run,action,'act');mkdirSync(slot,{recursive:true,mode:0o700});
  const artifact=await publishSettlementList(f.site,{run,action,slot:'act'},list),ref={artifact,from:{run,action,slot:'act'}};
  const spec={run},specSha256=createHash('sha256').update(canonicalJson(spec)).digest('hex');
  const q={run,parent,target:f.site.machine,specSha256,action:createHash('sha256').update('settle').digest('hex')} as Request;
  const state={spec,specSha256,children:[{action,parent,target:f.site.machine,verb:'db:list',sample:0,
    result:{outcome:'success',pin:{machine:f.site.machine,ref},observation:{from:{run,action,slot:`observe-${'a'.repeat(32)}`},artifact:{name:'observation.json',sha256:'0'.repeat(64),bytes:0}}}}]} as unknown as MigrationState;
  const former={machine:f.site.machine,stores:[join(f.root,'spider.db')],state:[join(f.root,'roam','journal.db')],transcripts:[]};
  let clean:readonly string[]=[];
  const settlement:SettlementBinding={deps:{holders:()=>new Map()},exclusion:async()=>{},
    early:{exclusion:async()=>former,readList:async(site,request,pin)=>readJournaledSettlementList(site,request,pin,state),
      readPreSettlementWriters:async()=>former,readFirstInventory:async()=>{throw Error('unused');}},
    publish:async(_site,_at,result)=>{clean=result.clean;return {name:'settlement.json',bytes:0,sha256:'0'.repeat(64)};}};
  const joined=bindPreparationPorts({approvedScope:async()=>{throw Error('scope-must-not-be-read');},
    planIO:{staged:async()=>{throw Error('planning-must-not-run');}},settlement} as unknown as PreparationJoinPorts);
  const original=nodeFs.openSync;let catalogOpens=0;
  const spy=vi.spyOn(nodeFs,'openSync').mockImplementation(((path:nodeFs.PathLike,flags:unknown,mode?:unknown)=>{
    if (String(path)===f.catalog) {catalogOpens++;throw Error('catalog-opened');}
    return original(path,flags as never,mode as never);
  }) as typeof nodeFs.openSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  await expect(joined.settleScoped!(f.site,q,{version:1,verb:'db:settle',scope:'stores',input:ref},{run,action:q.action,slot:'act'})).resolves.toBeDefined();
  expect(clean).toEqual([store]);expect(catalogOpens).toBe(0);
  const wrongDigest={...ref,artifact:{...ref.artifact,sha256:'f'.repeat(64)}};
  const wrongProducer={...ref,from:{...ref.from,action:'f'.repeat(64)}};
  for (const bad of [wrongDigest,wrongProducer])
    await expect(joined.settleScoped!(f.site,q,{version:1,verb:'db:settle',scope:'stores',input:bad},{run,action:q.action,slot:'act'})).rejects.toThrow();
  expect(catalogOpens).toBe(0);
});

it('refuses to list from a catalog that is not yet sidecar-free',()=>{
  const f=fixture();writeFileSync(`${f.catalog}-wal`,'');writeFileSync(`${f.catalog}-shm`,'');
  expect(()=>listSettlementStores(f.site,f.scope)).toThrow('inventory-incomplete');
});

it("missing former writer blocks planning", async () => {
  const f = fixture();
  const missing = join(f.base,"retired","project.db");
  await expect(discoverSources(f.site,{...f.scope,formerWriters:[{path:missing,scope:"worktree"}]})).rejects.toThrow("inventory-incomplete");
  const valid = await discoverSources(f.site,f.scope);
  expect(valid.stores).toEqual([f.catalog]);
});

it('accepts a structurally valid but empty post-retirement catalog',async()=>{
  const f=fixture(), journal=openSqliteRaw(join(f.root,'roam','journal.db'));
  journal.exec('CREATE TABLE roam_operations(result_json TEXT);CREATE TABLE roam_operation_actions(result_json TEXT)');journal.close();
  chmodSync(f.catalog,0o600);chmodSync(join(f.root,'roam','journal.db'),0o600);
  await expect(discoverEnrolledSources(f.site,f.scope)).resolves.toMatchObject({stores:[f.catalog]});
});

it("requires independent former-writer coverage before returning an enrolled inventory", async () => {
  const f = fixture(), project = join(f.base,"former"), dir = join(project,".spider"), store = join(dir,"project.db");
  mkdirSync(dir,{recursive:true});
  const db = openSqliteRaw(store);
  db.exec("CREATE TABLE run_events(type TEXT,run_id TEXT,payload TEXT)"); db.close();
  const repo = join(dir,"repo.db"), repoDb = openSqliteRaw(repo);
  repoDb.exec("CREATE TABLE fixture(id INTEGER)"); repoDb.close();
  const catalog = openSqliteRaw(f.catalog);
  catalog.prepare("INSERT INTO projects VALUES (?,?,NULL,NULL,?)").run(project,project,store); catalog.close();
  const journalPath = join(f.root,"roam","journal.db"), journal = openSqliteRaw(journalPath);
  journal.exec("CREATE TABLE roam_operations(result_json TEXT); CREATE TABLE roam_operation_actions(result_json TEXT)"); journal.close();
  for (const file of [f.catalog,journalPath,store,repo]) chmodSync(file,0o600);
  const catalogued = await discoverEnrolledSources(f.site,f.scope);
  expect(catalogued.stores).toEqual([f.catalog,store,repo].sort());
  const scope:DiscoveryScope = {...f.scope,formerWriters:[{path:store,scope:"worktree",project}]};
  const result = await discoverEnrolledSources(f.site,scope);
  expect(result.stores).toEqual([f.catalog,store,repo].sort());
  expect(result.sources.projects).toContainEqual({path:store,project});
  const unknown = join(f.base,"unknown.db"), extra = openSqliteRaw(unknown);
  extra.exec("CREATE TABLE fixture(id INTEGER)"); extra.close(); chmodSync(unknown,0o600);
  await expect(discoverEnrolledSources(f.site,scope)).rejects.toThrow();
});

describe("registered stubs", () => {
  let f:ReturnType<typeof fixture>, repo = "", firstRoot = "", inode:number|bigint = 0, cleanup = () => {};
  const paths:string[] = [], count = 504;
  beforeAll(() => {
    f = fixture(close => {cleanup = close;});
    const template = join(f.base,"template.bin"), db = openSqliteRaw(template);
    db.pragma("page_size = 512");
    db.exec("CREATE TABLE run_events(type TEXT,run_id TEXT,payload TEXT,summary TEXT)"); db.close();
    const common = join(f.base,"common"), repoDir = join(common,"spider"); mkdirSync(repoDir,{recursive:true});
    repo = join(repoDir,"repo.db");
    const repoDb = openSqliteRaw(repo); repoDb.exec("CREATE TABLE fixture(id INTEGER)"); repoDb.close();
    const catalog = openSqliteRaw(f.catalog), insert = catalog.prepare("INSERT INTO projects VALUES (?,?,?,?,?)");
    catalog.transaction(() => {
      for (let i=0;i<count;i++) {
        const project = join(f.base,"retained",String(i));
        const dir = join(project,".spider"); mkdirSync(dir,{recursive:true});
        const path = join(dir,"project.db"); copyFileSync(template,path); paths.push(path);
        insert.run(project,project,common,"shared",path);
      }
    })();
    catalog.close(); unlinkSync(template);
    firstRoot = join(f.base,"retained","0"); inode = statSync(firstRoot).ino;
  });
  afterAll(() => cleanup());
  it("survives checkout removal", async () => {
    const inventory = await discoverSources(f.site,f.scope);
    expect(inventory.sources.projects).toHaveLength(count);
    expect(inventory.sources.projects).toContainEqual({project:firstRoot,path:paths[0]});
    expect(inventory.sources.repos).toContainEqual({project:firstRoot,path:repo});
    expect(inventory.stores).toEqual([f.catalog,repo,...paths].sort());
    expect(statSync(firstRoot).ino).toBe(inode);
  });
});

it("finds former native files, child transcripts and state beyond the roster", async () => {
  const f = fixture(), project = join(f.base,"work"), hidden = join(project,".spider");
  mkdirSync(hidden,{recursive:true});
  const work = join(hidden,"project.db"), repo = join(hidden,"repo.db");
  const childRoot = join(project,"children"), child = join(childRoot,"subagent-sessions","run-1");
  mkdirSync(child,{recursive:true});
  const transcript = join(child,"child.jsonl"), lock = join(hidden,"work.lock");
  writeFileSync(transcript,'{"type":"session"}\n'); writeFileSync(lock,"held");
  const db = openSqliteRaw(work);
  db.exec("CREATE TABLE run_events(type TEXT,run_id TEXT,payload TEXT,summary TEXT)");
  db.prepare("INSERT INTO run_events VALUES(?,?,?,CAST(x'ff' AS TEXT))")
    .run("child_transcript","run-1",JSON.stringify({version:1,directory:child}));
  db.close();
  const repodb = openSqliteRaw(repo); repodb.exec("CREATE TABLE fixture(id INTEGER)"); repodb.close();
  const journal = openSqliteRaw(join(f.root,"roam","journal.db"));
  journal.exec("ALTER TABLE fixture ADD COLUMN content BLOB");
  journal.prepare("INSERT INTO fixture(content) VALUES(zeroblob(?))").run(5*1024*1024); journal.close();
  const scope:DiscoveryScope = {...f.scope,formerWriters:[{path:work,scope:"worktree",project},{path:repo,scope:"repo",project}]};
  const result = await discoverSources(f.site,scope);
  expect(result.stores).toEqual([f.catalog,work,repo].sort());
  expect(result.sources.projects).toContainEqual({path:work,project});
  expect(result.sources.repos).toContainEqual({path:repo,project});
  expect(result.sources.transcriptRoots).toContain(childRoot);
  expect(result.state).toEqual(expect.arrayContaining([transcript,lock,join(f.root,"roam","journal.db")]));
  expect(statSync(join(f.root,"roam","journal.db")).size).toBeGreaterThan(4*1024*1024);
});

it("discovers children without loading unrelated event history", async () => {
  const f = fixture(), dir = join(f.base,"history"); mkdirSync(dir);
  const work = join(dir,"project.db"), db = openSqliteRaw(work);
  db.exec("CREATE TABLE run_events(type TEXT,run_id TEXT,payload TEXT,summary TEXT)");
  const insert = db.prepare("INSERT INTO run_events(type,summary) VALUES ('message',CAST(x'ff' AS TEXT))");
  db.transaction(() => {for (let i=0;i<100001;i++) insert.run();})(); db.close();
  const scope:DiscoveryScope = {...f.scope,formerWriters:[{path:work,scope:"worktree"}]};
  expect((await discoverSources(f.site,scope)).stores).toContain(work);
});

it("reads committed WAL data through a private copy without changing the source", async () => {
  const f = fixture(), db = openSqliteRaw(f.catalog);
  db.pragma("journal_mode = WAL");
  const project = join(f.base,"old"), dir = join(f.base,"stubs"); mkdirSync(dir);
  const store = join(dir,"project.db"), item = openSqliteRaw(store);
  item.exec("CREATE TABLE run_events(type TEXT,run_id TEXT,payload TEXT)"); item.close();
  db.prepare("INSERT INTO projects VALUES (?,?,NULL,NULL,?)").run(project,project,store);
  const wal = `${f.catalog}-wal`, shm = `${f.catalog}-shm`;
  const before = [f.catalog,wal,shm].map(p => readFileSync(p));
  try {
    const result = await discoverSources(f.site,f.scope);
    expect(result.sources.projects).toContainEqual({path:store,project});
    expect([f.catalog,wal,shm].map(p => readFileSync(p))).toEqual(before);
  } finally {db.close();}
});

it("keeps nested catalog locations under their existing transcript root", async () => {
  const f = fixture(), sessions = join(f.agentDir,"sessions"), directory = join(sessions,"project");
  mkdirSync(directory); const file = join(directory,"session.jsonl"); writeFileSync(file,'{"type":"session"}\n');
  const db = openSqliteRaw(f.catalog);
  db.prepare("INSERT INTO roam_locations VALUES (?,?)").run("session-1",file); db.close();
  const result = await discoverSources(f.site,f.scope);
  expect(result.sources.transcriptRoots).toEqual([sessions]);
  expect(result.state).toContain(file);
});

it("includes a repo-only linked replica and refuses unexplained files or aliases", async () => {
  const f = fixture(), replica = join(f.base,"replica"); mkdirSync(replica);
  const repo = join(replica,"repo.db"), db = openSqliteRaw(repo);
  db.exec("CREATE TABLE fixture(id INTEGER)"); db.close();
  const catalog = openSqliteRaw(f.catalog);
  catalog.prepare("INSERT INTO roam_store_links VALUES (?,?,?)").run("repo:peer",repo,"private"); catalog.close();
  const found = await discoverSources(f.site,f.scope);
  expect(found.sources.additional).toContainEqual({path:repo,scope:"repo"});
  const unknownDir = join(f.base,"unknown"); mkdirSync(unknownDir);
  const unknown = join(unknownDir,"project.db"), extra = openSqliteRaw(unknown);
  extra.exec("CREATE TABLE run_events(type TEXT,run_id TEXT,payload TEXT)"); extra.close();
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow("inventory-incomplete");
  const withFormer:DiscoveryScope = {...f.scope,formerWriters:[{path:unknown,scope:"worktree"}]};
  expect((await discoverSources(f.site,withFormer)).stores).toContain(unknown);
  symlinkSync(repo,join(f.base,"alias.db"));
  await expect(discoverSources(f.site,withFormer)).rejects.toThrow("inventory-incomplete");
});

it("retains private stores by their key and holds a missing replica", async () => {
  const f = fixture(), directory = join(f.root,"roam","stores"); mkdirSync(directory);
  const key = "repo:private", file = join(directory,`${createHash("sha256").update(key).digest("hex")}.db`);
  const db = openSqliteRaw(file); db.exec("CREATE TABLE roam_meta(id INTEGER,store_key TEXT)");
  db.prepare("INSERT INTO roam_meta VALUES(1,?)").run(key); db.close();
  expect((await discoverSources(f.site,f.scope)).sources.additional).toContainEqual({path:file,scope:"repo"});
  const other = join(directory,"wrong.db"); renameSync(file,other);
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow("inventory-incomplete");
  renameSync(other,file);
  const catalog = openSqliteRaw(f.catalog);
  catalog.prepare("INSERT INTO roam_store_links VALUES (?,?,?)").run("repo:missing",join(f.base,"missing.db"),"private"); catalog.close();
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow("inventory-incomplete");
});

it("holds unresolved journal operations before producing inventory", async () => {
  const f = fixture(), db = openSqliteRaw(join(f.root,"roam","journal.db"));
  db.exec("CREATE TABLE roam_operations(operation_id TEXT,result_json TEXT); INSERT INTO roam_operations VALUES ('pending',NULL)"); db.close();
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow("inventory-incomplete");
  const completed = openSqliteRaw(join(f.root,"roam","journal.db"));
  completed.exec("UPDATE roam_operations SET result_json = '{}' WHERE operation_id = 'pending'"); completed.close();
  expect((await discoverSources(f.site,f.scope)).stores).toEqual([f.catalog]);
});

it('excludes verified deploy run evidence from settlement and discovery without changing it',async()=>{
  const f=fixture(),run='00000000-0000-4000-8000-000000000050';
  const slot=join(f.root,'roam','deploy','runs',run,'a'.repeat(64),'act');
  mkdirSync(slot,{recursive:true,mode:0o700});
  const entry=join(slot,'entry-1');copyFileSync(join(f.root,'roam','journal.db'),entry);
  const before=readFileSync(entry);
  const found=await discoverSources(f.site,f.scope);
  expect(found.stores).toEqual([f.catalog]);
  expect(found.state).not.toContain(entry);
  const named=join(slot,'copy.db');copyFileSync(entry,named);
  expect(listSettlementStores(f.site,f.scope).stores).not.toContain(named);
  expect((await discoverSources(f.site,f.scope)).stores).toEqual([f.catalog]);
  expect(readFileSync(entry)).toEqual(before);
});

it.each(['deploy/other/x.db','deploy/other/x.bin','outside.db','outside.bin'])('still refuses unknown SQLite at %s',async location=>{
  const f=fixture(),runs=join(f.root,'roam','deploy','runs');mkdirSync(runs,{recursive:true,mode:0o700});
  const file=location.startsWith('outside')?join(f.base,location):join(f.root,'roam',location);
  mkdirSync(join(file,'..'),{recursive:true,mode:0o700});copyFileSync(join(f.root,'roam','journal.db'),file);
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow('inventory-incomplete');
});

it.each(['root','roam','deploy','runs','symlink','symlink-deploy'])('refuses an unverified deploy run boundary: %s',async kind=>{
  const f=fixture(),roam=join(f.root,'roam'),deploy=join(roam,'deploy'),runs=join(deploy,'runs');
  const slot=join(runs,'00000000-0000-4000-8000-000000000050','a'.repeat(64),'act');
  mkdirSync(slot,{recursive:true,mode:0o700});copyFileSync(join(roam,'journal.db'),join(slot,'entry-1'));
  if(kind==='symlink'){renameSync(runs,runs+'-old');symlinkSync(runs+'-old',runs);}
  else if(kind==='symlink-deploy'){renameSync(deploy,deploy+'-old');symlinkSync(deploy+'-old',deploy);}
  else chmodSync(({root:f.root,roam,deploy,runs} as Record<string,string>)[kind],0o755);
  expect(()=>listSettlementStores(f.site,f.scope)).toThrow('inventory-incomplete');
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow('inventory-incomplete');
});

it.each(['former writer','route','state','parent state','transcript'])('does not hide an explicit %s under run evidence',async kind=>{
  const f=fixture(),runs=join(f.root,'roam','deploy','runs'),slot=join(runs,'00000000-0000-4000-8000-000000000050','a'.repeat(64),'act');
  mkdirSync(slot,{recursive:true,mode:0o700});const file=join(slot,'entry-1');copyFileSync(join(f.root,'roam','journal.db'),file);
  if(kind==='former writer'){
    const scope={...f.scope,formerWriters:[{path:file,scope:'repo' as const}]};
    expect(()=>listSettlementStores(f.site,scope)).toThrow('inventory-incomplete');
    await expect(discoverSources(f.site,scope)).rejects.toThrow('inventory-incomplete');
  } else if(kind==='route'){
    const catalog=openSqliteRaw(f.catalog);
    catalog.exec('CREATE TABLE run_routes(db_path TEXT)');catalog.prepare('INSERT INTO run_routes VALUES (?)').run(file);catalog.close();
    expect(()=>listSettlementStores(f.site,f.scope)).toThrow('inventory-incomplete');
    await expect(discoverSources(f.site,f.scope)).rejects.toThrow('inventory-incomplete');
  } else {
    const scope=kind==='transcript'?{...f.scope,transcriptRoots:[slot]}:{...f.scope,state:[kind==='state'?file:join(f.root,'roam')]};
    await expect(discoverSources(f.site,scope)).rejects.toThrow('inventory-incomplete');
  }
});

it.each(['settlement','inventory'])('refuses a deploy runs directory replaced after the %s walk',async phase=>{
  const f=fixture(),runs=join(f.root,'roam','deploy','runs'),trigger=join(f.base,'zzz-trigger');
  mkdirSync(runs,{recursive:true,mode:0o700});mkdirSync(trigger);
  const original=nodeFs.readdirSync;let changed=false;
  const spy=vi.spyOn(nodeFs,'readdirSync').mockImplementation(((file:Parameters<typeof nodeFs.readdirSync>[0],...args:unknown[])=>{
    const result=(original as (...values:unknown[])=>unknown)(file,...args);
    if(file===trigger && !changed){changed=true;renameSync(runs,runs+'-old');mkdirSync(runs,{mode:0o700});}
    return result;
  }) as typeof nodeFs.readdirSync);
  onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});syncBuiltinESMExports();
  if(phase==='settlement')expect(()=>listSettlementStores(f.site,f.scope)).toThrow('inventory-incomplete');
  else await expect(discoverSources(f.site,f.scope)).rejects.toThrow('inventory-incomplete');
  expect(changed).toBe(true);
});

it("holds an unexplained SQLite file or orphan child transcript", async () => {
  const f = fixture(), stray = join(f.base,"stray.sqlite");
  const db = openSqliteRaw(stray); db.exec("CREATE TABLE fixture(id INTEGER)"); db.close();
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow("inventory-incomplete");
  const writer:DiscoveryScope = {...f.scope,formerWriters:[{path:stray,scope:"repo"}]};
  expect((await discoverSources(f.site,writer)).stores).toContain(stray);
  const renamed = join(f.base,"stray.bin"); renameSync(stray,renamed);
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow("inventory-incomplete");
  const renamedWriter:DiscoveryScope = {...f.scope,formerWriters:[{path:renamed,scope:"repo"}]};
  expect((await discoverSources(f.site,renamedWriter)).stores).toContain(renamed);
  const child = join(f.base,"orphan","subagent-sessions","run-1");
  mkdirSync(child,{recursive:true}); writeFileSync(join(child,"child.jsonl"),"{}\n");
  await expect(discoverSources(f.site,renamedWriter)).rejects.toThrow("inventory-incomplete");
});

it("retains auxiliary journal and lock paths without exporting their contents", async () => {
  const f = fixture(), roam = join(f.root,"roam"), queueDir = join(roam,"intercom"), lockDir = join(roam,"locks","operation");
  mkdirSync(queueDir,{recursive:true}); mkdirSync(lockDir,{recursive:true});
  const queue = join(queueDir,"queue.db"), usage = join(f.root,"usage.db"), lock = join(lockDir,"owner.json"), policy = join(roam,"peer-policy.json");
  for (const file of [queue,usage]) {const db = openSqliteRaw(file); db.exec("CREATE TABLE fixture(id INTEGER)"); db.close();}
  writeFileSync(lock,'{"token":"private-marker"}'); writeFileSync(policy,'{"private":"other-marker"}');
  const inventory = await discoverSources(f.site,f.scope);
  expect(inventory.state).toEqual(expect.arrayContaining([queue,usage,lock,policy]));
  expect(inventory.stores).not.toContain(queue);
  expect(inventory.stores).not.toContain(usage);
  expect(JSON.stringify(inventory)).not.toContain("private-marker");
  expect(JSON.stringify(inventory)).not.toContain("other-marker");
});

it("refuses a configured discovery root outside the approved walk", async () => {
  const f = fixture(), extra = join(f.base,"configured"); mkdirSync(extra);
  const config = join(f.root,"roam","config.json"), next = `${config}.next`;
  const value = JSON.parse(readFileSync(config,"utf8")) as Record<string,unknown>;
  writeFileSync(next,JSON.stringify({...value,discoveryRoots:[extra]}),{mode:0o600}); renameSync(next,config);
  const scope:DiscoveryScope = {...f.scope,roots:[f.root,f.agentDir],rootIdentities:observeApprovedRoots([f.root,f.agentDir])};
  await expect(discoverSources(f.site,scope)).rejects.toThrow("inventory-incomplete");
  expect((await discoverSources(f.site,{...scope,roots:[...scope.roots,extra],rootIdentities:observeApprovedRoots([...scope.roots,extra])})).stores).toEqual([f.catalog]);
});

it("does not accept an invalid linked repository as an observed source", async () => {
  const f = fixture(), repo = join(f.base,"bad.db"); writeFileSync(repo,"not a database");
  const writer:DiscoveryScope = {...f.scope,formerWriters:[{path:repo,scope:"repo"}]};
  await expect(discoverSources(f.site,writer)).rejects.toThrow("inventory-incomplete");
});

it("holds if the catalog changes during the independent walk", async () => {
  const f = fixture(), dir = join(f.base,"stubs"), project = join(f.base,"checkout");
  mkdirSync(dir); mkdirSync(join(project,"new"),{recursive:true});
  const store = join(dir,"project.db"), data = openSqliteRaw(store);
  data.exec("CREATE TABLE run_events(type TEXT,run_id TEXT,payload TEXT)"); data.close();
  const catalog = openSqliteRaw(f.catalog);
  catalog.prepare("INSERT INTO projects VALUES (?,?,NULL,NULL,?)").run(project,project,store); catalog.close();
  const trigger = join(f.base,"zzz-trigger"); mkdirSync(trigger);
  const original = nodeFs.readdirSync;
  let changed = false;
  const spy = vi.spyOn(nodeFs,"readdirSync").mockImplementation(((file:Parameters<typeof nodeFs.readdirSync>[0], ...args:unknown[]) => {
    const result = (original as (...values:unknown[])=>unknown)(file,...args);
    if (file === trigger && !changed) {
      changed = true;
      const db = openSqliteRaw(f.catalog);
      db.prepare("UPDATE projects SET real_path=?").run(join(project,"new")); db.close();
    }
    return result;
  }) as typeof nodeFs.readdirSync);
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  syncBuiltinESMExports();
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow("inventory-incomplete");
  expect(changed).toBe(true);
});

it("refuses an inventory artifact changed during publication", async () => {
  const f = fixture(), run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", action = "c".repeat(64), slot = "act";
  mkdirSync(join(f.site.runDir,run,action,slot),{recursive:true,mode:0o700});
  const inventory = await discoverSources(f.site,f.scope);
  const file = join(f.site.runDir,run,action,slot,"inventory.json");
  const original = nodeFs.fsyncSync;
  let changed = false;
  const spy = vi.spyOn(nodeFs,"fsyncSync").mockImplementation(fd => {
    original(fd);
    if (!changed) {changed = true; writeFileSync(file,"changed");}
  });
  onTestFinished(() => {spy.mockRestore(); syncBuiltinESMExports();});
  syncBuiltinESMExports();
  await expect(inventoryEvidence(f.site,inventory,{run,action,slot})).rejects.toThrow("inventory-incomplete");
  expect(changed).toBe(true);
});

it("writes a separate inventory artifact larger than one MiB", async () => {
  const f = fixture(), run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", action = "d".repeat(64), slot = "act";
  mkdirSync(join(f.site.runDir,run,action,slot),{recursive:true,mode:0o700});
  const projects = Array.from({length:4000},(_,i) => {
    const id = String(i).padStart(4,"0");
    return {path:join(f.base,"stores",id,"a".repeat(120),"project.db"),project:join(f.base,"projects",id)};
  });
  const sources = {version:1 as const,machine:f.site.machine,globalRoot:f.root,projects,repos:[],additional:[],transcriptRoots:[]};
  const body = {sources,stores:[f.catalog,...projects.map(p => p.path)].sort(),state:[],replyBytes:1048576};
  const inventory = {...body,digest:createHash("sha256").update(canonicalJson(body)).digest("hex")};
  const ref = await inventoryEvidence(f.site,inventory,{run,action,slot});
  expect(ref.bytes).toBeGreaterThan(1024*1024);
  expect(JSON.parse(readFileSync(join(f.site.runDir,run,action,slot,ref.name),"utf8"))).toEqual(inventory);
});

it("writes and reads a digest-bound private inventory artifact", async () => {
  const f = fixture(), run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", action = "b".repeat(64), slot = "act";
  mkdirSync(join(f.site.runDir,run,action,slot),{recursive:true,mode:0o700});
  const inventory = await discoverSources(f.site,f.scope);
  const ref = await inventoryEvidence(f.site,inventory,{run,action,slot});
  const file = join(f.site.runDir,run,action,slot,ref.name), bytes = readFileSync(file);
  expect(JSON.parse(bytes.toString())).toEqual(inventory);
  expect(ref).toEqual({name:"inventory.json",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")});
  expect(statSync(file).mode & 0o777).toBe(0o600);
  await expect(inventoryEvidence(f.site,inventory,{run,action,slot})).rejects.toThrow("inventory-incomplete");
  await expect(inventoryEvidence(f.site,{...inventory,replyBytes:1},{run,action,slot})).rejects.toThrow("inventory-incomplete");
  await expect(discoverSources(f.site)).rejects.toThrow("inventory-incomplete");
});

it('rejects a replaced approved directory before listing, settlement or inventory',async()=>{
  const f=fixture(),root=join(f.base,'extra');mkdirSync(root);
  const roots=[f.base,root],scope={...f.scope,roots,rootIdentities:observeApprovedRoots(roots)};
  expect(globalSettlementStores(f.site,scope)).toContain(f.catalog);
  renameSync(root,join(f.base,'prior'));mkdirSync(root);
  expect(()=>globalSettlementStores(f.site,scope)).toThrow('snapshot-roots');
  expect(()=>listSettlementStores(f.site,scope)).toThrow('snapshot-roots');
  await expect(discoverSources(f.site,scope)).rejects.toThrow();
});

it('prunes nested .spider/scratch and approved disposable trees before inspecting any files',async()=>{
  const f=fixture(),prefix=join(f.base,'trees');
  const scope={...f.scope,disposablePrefixes:[prefix]};
  for(const dir of [join(f.base,'project','.spider','scratch','nested'),join(prefix,'work')]) {
    mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'project.db'),'unreadable database');
  }
  expect(listSettlementStores(f.site,scope).stores).toEqual([]);
  symlinkSync(f.catalog,join(prefix,'link'));
  await expect(discoverSources(f.site,scope)).resolves.toMatchObject({stores:[f.catalog]});
  mkdirSync(`${prefix}-real`);writeFileSync(join(`${prefix}-real`,'project.db'),'unregistered');
  await expect(discoverSources(f.site,scope)).rejects.toThrow('inventory-incomplete');
});

it.each(['session_bindings','run_routes','roam_workspace_maps','roam_store_links','projects'])('holds a remaining disposable %s registration at inventory',async table=>{
  const f=fixture(),prefix=join(f.base,'trees'),project=join(prefix,'missing'),file=join(project,'project.db');
  const scope={...f.scope,disposablePrefixes:[prefix]};
  const db=openSqliteRaw(f.catalog);
  try {
    db.exec('CREATE TABLE session_bindings(worktree_root TEXT); CREATE TABLE run_routes(db_path TEXT)');
    if(table==='session_bindings') db.prepare('INSERT INTO session_bindings VALUES (?)').run(project);
    if(table==='run_routes') db.prepare('INSERT INTO run_routes VALUES (?)').run(file);
    if(table==='roam_workspace_maps') db.prepare('INSERT INTO roam_workspace_maps VALUES (?,?,?)').run('r','w',project);
    if(table==='roam_store_links') db.prepare('INSERT INTO roam_store_links VALUES (?,?,?)').run('worktree:r:w',file,'native');
    if(table==='projects') db.prepare('INSERT INTO projects VALUES (?,?,NULL,NULL,?)').run(project,project,file);
  } finally {db.close();}
  expect(listSettlementStores(f.site,scope).absent).toEqual([]);
  await expect(discoverSources(f.site,scope)).rejects.toThrow('inventory-incomplete');
});

function runtimeFixture(cleanup?: Parameters<typeof fixture>[0]) {
  const f=fixture(cleanup), runtime=join(f.root,'roam','state');
  mkdirSync(runtime,{mode:0o700});
  const roots=[f.base,runtime];
  return {...f,runtime,scope:{...f.scope,roots,rootIdentities:observeApprovedRoots(roots)}};
}

it('keeps 101000 runtime entries outside the settlement and backup budgets and checks the last name',async()=>{
  const f=runtimeFixture(),dir=join(f.runtime,'nested'),file=join(dir,'writable');
  mkdirSync(dir);writeFileSync(file,'');chmodSync(dir,0o775);chmodSync(file,0o664);
  // Stream synthetic directory entries instead of creating and removing 101000 files on every run.
  const open=nodeFs.opendirSync;
  let planted=false;
  const spy=vi.spyOn(nodeFs,'opendirSync').mockImplementation((...args)=>{
    const handle=open(...args);
    if(handle.path===dir){
      const sample=handle.readSync()!;
      let count=0;
      handle.readSync=()=>{
        if(++count>101000)return null;
        sample.name=planted && count===101000?'planted.db':String(count);
        return sample;
      };
    }
    return handle;
  });
  onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});syncBuiltinESMExports();
  expect(listSettlementStores(f.site,f.scope).stores).toEqual([]);
  const found=await discoverSources(f.site,f.scope);
  expect(found.stores).toEqual([f.catalog]);
  expect(found.state).toEqual([join(f.agentDir,'sessions'),...['config.json','machine.json','journal.db'].map(n=>join(f.root,'roam',n))].sort());
  planted=true;
  expect(()=>listSettlementStores(f.site,f.scope)).toThrow('private-state-store-unexplained');
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow('private-state-store-unexplained');
});

it.each(['hidden.db','temp.db3','temp.db3-wal','hidden.sqlite-wal','copy.DB-WAL','temp.db-shm','temp.Db3-ShM','upper.DB','mixed.Db3','copy.SqLite','cache.SQLITE-JOURNAL','copy.DB3-MJ123','pending-journal','archive.sqlite3.old'])('holds an unexplained runtime name %s',async name=>{
  const f=runtimeFixture(),dir=join(f.runtime,'nested');mkdirSync(dir);writeFileSync(join(dir,name),'');
  expect(()=>listSettlementStores(f.site,f.scope)).toThrow('private-state-store-unexplained');
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow('private-state-store-unexplained');
});

it.each(['public','symlink','replaced','other'])('requires an intact private runtime boundary: %s',async kind=>{
  const f=runtimeFixture();
  if(kind==='public')chmodSync(f.runtime,0o755);
  if(kind==='symlink'||kind==='replaced'){
    renameSync(f.runtime,f.runtime+'-old');
    if(kind==='symlink')symlinkSync(f.runtime+'-old',f.runtime);else mkdirSync(f.runtime,{mode:0o700});
  }
  if(kind==='other'){
    const dir=join(f.root,'roam','other','state');mkdirSync(dir,{recursive:true,mode:0o700});
    const unsafe=join(dir,'project.db');writeFileSync(unsafe,'');chmodSync(unsafe,0o664);
  }
  expect(()=>listSettlementStores(f.site,f.scope)).toThrow();
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow();
});

it('retains registered runtime stores, selected transcripts and writer coverage',async()=>{
  const f=runtimeFixture(),file=join(f.runtime,'linked.db'),sessionDir=join(f.runtime,'history');
  mkdirSync(sessionDir);const session=join(sessionDir,'session.jsonl');writeFileSync(session,'{}');
  const db=openSqliteRaw(file);db.exec('CREATE TABLE fixture(id)');db.close();
  const catalog=openSqliteRaw(f.catalog);
  catalog.prepare('INSERT INTO roam_store_links VALUES (?,?,?)').run('repo:registered',file,'private');
  catalog.prepare('INSERT INTO roam_locations VALUES (?,?)').run('s',session);catalog.close();
  const former=join(f.runtime,'former.db');copyFileSync(file,former);
  const scope={...f.scope,formerWriters:[{path:former,scope:'repo' as const}]};
  expect(listSettlementStores(f.site,scope).stores).toEqual([former,file]);
  const found=await discoverSources(f.site,scope);
  expect(found.stores).toEqual([former,file,f.catalog].sort());
  expect(found.state).toEqual(expect.arrayContaining([sessionDir,session]));
  chmodSync(file,0o664);await expect(discoverSources(f.site,scope)).rejects.toThrow();
});

it('keeps private agent-tmp activity visible before catalog access',async()=>{
  const f=runtimeFixture(),key=createHash('sha256').update('worktree:repo:checkout').digest('hex');
  const store=join(f.root,'roam','stores',key+'.db'),active=join(f.runtime,key,'agent-tmp');
  const catalog=openSqliteRaw(f.catalog);
  for(const col of ['machine_id','stream_id','dev','ino'])catalog.exec(`ALTER TABLE roam_store_links ADD COLUMN ${col} TEXT`);
  catalog.close();
  const roots=readScratchRoots(f.site,[store]);
  expect(await readScratchActivities('s',roots,{now:()=>10000,mtime:async()=>9000,
    scan:async(_session,dir)=>({complete:true,blockers:dir===active?[{id:'running'}]:[]})})).toMatchObject({busy:[{session:'s',kind:'write'}],unknown:0});
});

it.each(['orphan.jsonl','ORPHAN.JSONL','Mixed.JsOnL','subagent-sessions/run/run.jsonl','empty subagent-sessions'])('holds an unexplained runtime transcript: %s',async name=>{
  const f=runtimeFixture(),base=join(f.runtime,'key','agent-tmp');
  mkdirSync(name.includes('subagent-sessions')?join(base,'subagent-sessions','run'):base,{recursive:true,mode:0o700});
  if(!name.startsWith('empty '))writeFileSync(join(base,name),'{}');
  await expect(discoverSources(f.site,f.scope)).rejects.toThrow('private-state-transcript-unexplained');
});

it('includes mixed-case sidecars and transcripts under registered runtime paths',async()=>{
  const f=runtimeFixture(),store=join(f.runtime,'linked.Db3'),sidecar=store+'-Mj123';
  const dir=join(f.runtime,'history'),session=join(dir,'session.JSONL');
  mkdirSync(dir);writeFileSync(session,'{}');
  const db=openSqliteRaw(store);db.exec('CREATE TABLE fixture(id)');db.close();
  writeFileSync(sidecar,'');
  const scope={...f.scope,formerWriters:[{path:store,scope:'repo' as const}],transcriptRoots:[...f.scope.transcriptRoots,dir]};
  const found=await discoverSources(f.site,scope);
  expect(found.stores).toContain(store);
  expect(found.state).toEqual(expect.arrayContaining([sidecar,session]));
});

it('rechecks the runtime inode after the directory handles close',()=>{
  const f=runtimeFixture(),observed=scanPrivateState(f.site,new Set());
  renameSync(f.runtime,f.runtime+'-before');mkdirSync(f.runtime,{mode:0o700});
  expect(observed.recheck).toThrow('private-state-unverified');
});

it.each(['depth','elapsed','entries','directory changed'] as const)('bounds private discovery: %s',limit=>{
  const f=runtimeFixture();
  if(limit==='depth')mkdirSync(join(f.runtime,'d/'.repeat(129)),{recursive:true});
  if(limit==='elapsed'){
    const clock=vi.spyOn(performance,'now').mockReturnValueOnce(0).mockReturnValue(60001);
    onTestFinished(()=>clock.mockRestore());
  }
  if(limit==='entries'||limit==='directory changed'){
    const open=nodeFs.opendirSync;
    writeFileSync(join(f.runtime,'entry'),'');
    const spy=vi.spyOn(nodeFs,'opendirSync').mockImplementation((...args)=>{
      const handle=open(...args);
      if(handle.path===f.runtime){
        if(limit==='directory changed')writeFileSync(join(f.runtime,'new'),'');
        else {const entry=handle.readSync()!;let left=5_000_001;handle.readSync=()=>left-->0?entry:null;}
      }
      return handle;
    });
    onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});syncBuiltinESMExports();
  }
  expect(()=>scanPrivateState(f.site,new Set())).toThrow('private-state-unverified');
});
