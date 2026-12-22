import {createHash} from 'node:crypto';
import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export type StreamDigests={changesSha256:string;cursorsSha256:string;originsSha256:string;receiptsSha256:string;historySha256:string};

/** The neutral v14 bundle may not import the successor codec or its database runtime. */
export function streamDigests(machine:string,store:{key:unknown;stream:unknown;head:unknown;
  changes:readonly Record<string,unknown>[];receipts:readonly Record<string,unknown>[];cursors:readonly unknown[]}):StreamDigests {
  const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_,row)=>
    row && typeof row==='object' && !Array.isArray(row)?Object.fromEntries(Object.keys(row).sort().map(key=>[key,row[key]])):row)).digest('hex');
  const {key,stream,head,changes,receipts,cursors}=store;
  const origins=changes.map(row=>[row.change_id,row.origin_machine,row.origin_stream]);
  const hashes={changesSha256:digest(changes),cursorsSha256:digest(cursors),originsSha256:digest(origins),receiptsSha256:digest(receipts)};
  return {...hashes,historySha256:digest({machine,key,stream,head,...hashes})};
}

function stamp(file:string) {
  const dir=lstatSync(dirname(file)), st=lstatSync(file,{bigint:true});
  if (!dir.isDirectory() || (dir.mode & 0o7777)!==0o700 || dir.uid!==process.getuid?.() ||
      !st.isFile() || realpathSync(file)!==file || st.uid!==BigInt(dir.uid) || st.nlink!==1n ||
      (st.mode & 0o7777n)!==0o600n || st.size<100n || st.size>256n*1024n*1024n ||
      ["-wal","-shm","-journal"].some(suffix=>lstatSync(file+suffix,{throwIfNoEntry:false})))
    throw Error("delivery-copy-invalid");
  return `${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}`;
}

/** Called in the neutral helper, on a private copy of a settled database. */
export function readV14Stream(file:string,machine:string):Record<string,unknown>|null {
  return readCopy(file,machine);
}
function immutable<T>(file:string,read:(db:DatabaseSync)=>T):T {
  const before=stamp(file), uri=pathToFileURL(file);
  uri.searchParams.set("immutable","1");
  const db=new DatabaseSync(uri.href,{readOnly:true});
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    return read(db);
  } finally {
    db.close();
    if (stamp(file)!==before) throw Error("delivery-copy-changed");
  }
}


function metadata(db:DatabaseSync,machine:string){
    const tables=db.prepare("SELECT name,type FROM sqlite_schema WHERE name IN ('roam_meta','roam_changes','roam_cursors','roam_receipts')").all();
    if (!tables.length) return null;
    if (tables.length!==4 || tables.some(t=>t.type!=="table") || db.prepare("PRAGMA user_version").get()?.user_version!==14)
      throw Error("delivery-schema-invalid");
    const meta=db.prepare("SELECT id,machine_id,stream_id,store_key FROM roam_meta LIMIT 2").all();
    if (meta.length!==1 || meta[0].id!==1 || meta[0].machine_id!==machine) throw Error("delivery-store-invalid");
    const {store_key:key,stream_id:stream}=meta[0];
    if (key===null) return null;
    check(typeof key==='string' && uuid(stream));
    return {key,stream};
}
function readCopy(file:string,machine:string,observations?:Map<string,unknown>) {
  return immutable(file,db=>{
    const meta=metadata(db,machine);if(!meta)return null;
    const {key,stream}=meta;
    const changes=db.prepare("SELECT * FROM roam_changes ORDER BY seq LIMIT 1000001").all();
    const receipts=db.prepare("SELECT * FROM roam_receipts ORDER BY peer_machine,peer_stream,after_seq,batch_id LIMIT 1000001").all();
    const rows=db.prepare("SELECT peer_machine AS sender,peer_stream AS stream,last_seq AS through FROM roam_cursors ORDER BY peer_machine,peer_stream LIMIT 20001").all();
    if (changes.length>1000000 || receipts.length>1000000 || rows.length>20000) throw Error("delivery-limit");
    // v14 stores private state under the empty sender. Never send these rows
    // to the hub as delivery cursors or include them in the history digest.
    const cursors=rows.filter(row=>{
      if(row.sender!=='')return true;
      const match=typeof row.stream==='string' && /^spider-local:([^:]+):(.+)$/s.exec(row.stream);
      if(!match || row.through!==0)throw Error('delivery-local-invalid');
      const pair:unknown=JSON.parse(match[2]);
      if(!Array.isArray(pair) || pair.length!==2 || typeof pair[0]!=='string')throw Error('delivery-local-invalid');
      if(observations && key==='global' && match[1]==='sync-peer'){
        if(observations.has(pair[0]))throw Error('delivery-local-invalid');
        observations.set(pair[0],pair[1]?.observation);
      }
      return false;
    });
    const store={key,stream,head:changes.at(-1)?.seq ?? 0,changes,receipts,cursors};
    return {...store,digests:streamDigests(machine,store)};
  });
}

export type V14Readiness={keys:string[];pending:{map:number;operation:number;move:number}};
/** Only the settled A copies are inputs. A missing journal table is unknown,
 * not an empty set. Operation counts are admission checks, not delivery. */
export function readV14Readiness(files:readonly string[],machine:string,journal:string):V14Readiness {
  const keys:string[]=[],pending={map:0,operation:0,move:0};
  function count(db:DatabaseSync,sql:string){
    const n=db.prepare(`SELECT count(*) AS n FROM ${sql}`).get()?.n;
    check(typeof n==='number' && Number.isSafeInteger(n) && n>=0);return n;
  }
  for(const file of files)immutable(file,db=>{
    const meta=metadata(db,machine);if(!meta)return;
    keys.push(meta.key);
    pending.map+=count(db,"roam_cursors WHERE peer_machine='' AND peer_stream GLOB 'spider-local:mapping-intent:*'");
    pending.move+=count(db,"roam_cursors WHERE peer_machine='' AND peer_stream GLOB 'spider-local:relocate-incoming:*'");
  });
  check(keys.includes('global') && new Set(keys).size===keys.length);
  immutable(journal,db=>{
    const tables=db.prepare("SELECT type FROM sqlite_schema WHERE name IN ('roam_operations','roam_operation_actions','freeze_journal')").all();
    check(tables.length===3 && tables.every(t=>t.type==='table'));
    const open="result_json IS NULL OR completed_at IS NULL OR NOT json_valid(result_json) OR json_type(result_json)!='object'";
    pending.operation=count(db,`roam_operations WHERE ${open}`)+count(db,`roam_operation_actions a LEFT JOIN roam_operations o USING(operation_id)
      WHERE o.operation_id IS NULL OR a.result_json IS NULL OR NOT json_valid(a.result_json) OR json_type(a.result_json)!='object'`);
    pending.move+=count(db,`roam_operations WHERE kind IN ('move','relocate-v0') AND (${open})`)+
      count(db,"freeze_journal WHERE state IS NULL OR state NOT IN ('complete','aborted')");
  });
  return {keys:keys.sort(),pending};
}

type Window={machine:string;startedAt:number;finishedAt:number;code:number;common:readonly string[]};
type Position={storeKey:string;stream:string;through:number};
type Cached={machineId:string;connected:boolean;observedAt:number;lastSyncAt:number;failure?:unknown;cursors:Position[]};
const uuid=(value:unknown):value is string=>typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const storeKey=(value:unknown):value is string=>typeof value==='string' && /^(global|repo:.+|worktree:.+:.+)$/s.test(value);
function check(ok:unknown):asserts ok {if(!ok)throw Error('delivery-status-invalid');}

/** Read the v14 peer cache and compute backlog against shared heads. The
 * cached time is the start of a round; the status time is this separate read. */
export function readV14Statuses(files:readonly string[],machine:string,windows:readonly Window[]):{
  machine:string;connected:boolean;lastSyncAt:number;observedAt:number;backlog:number;
}[]{
  const cache=new Map<string,unknown>(),heads=new Map<string,{stream:string;head:number}>();
  for(const file of files){
    const row=readCopy(file,machine,cache);
    if(!row)continue;
    check(storeKey(row.key) && !heads.has(row.key) && uuid(row.stream) && typeof row.head==='number' && Number.isSafeInteger(row.head) && row.head>=0);
    heads.set(row.key,{stream:row.stream,head:row.head});
  }
  const observedAt=Date.now();
  check(heads.has('global') && windows.length && new Set(windows.map(w=>w.machine)).size===windows.length);
  return windows.map(w=>{
    const row=cache.get(w.machine) as Cached;
    check(uuid(w.machine) && w.machine!==machine && w.code===0 && Number.isSafeInteger(w.startedAt) && Number.isSafeInteger(w.finishedAt) &&
      w.startedAt>=0 && w.finishedAt<=observedAt && row && row.machineId===w.machine && row.connected===true && row.failure==null &&
      Number.isSafeInteger(row.observedAt) && Number.isSafeInteger(row.lastSyncAt) && row.observedAt>=w.startedAt &&
      row.observedAt<=row.lastSyncAt && row.lastSyncAt<=w.finishedAt && Array.isArray(row.cursors));
    const positions=new Map<string,number>();
    for(const c of row.cursors){
      check(c && storeKey(c.storeKey) && uuid(c.stream) &&
        Number.isSafeInteger(c.through) && c.through>=0);
      const source=heads.get(c.storeKey);
      if(source?.stream===c.stream)check(c.through<=source.head);
      const id=JSON.stringify([c.storeKey,c.stream]);check(!positions.has(id));positions.set(id,c.through);
    }
    check(Array.isArray(w.common) && w.common.includes('global') && new Set(w.common).size===w.common.length);
    let backlog=0;
    for(const key of w.common){
      const source=heads.get(key);check(source);
      const {stream,head}=source;
      const through=positions.get(JSON.stringify([key,stream]));
      check(through!==undefined);backlog+=head-through;check(Number.isSafeInteger(backlog));
    }
    return {machine:w.machine,connected:row.connected,lastSyncAt:row.lastSyncAt,observedAt,backlog};
  });
}
