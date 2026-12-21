import { userDataDirectory, userDataFile } from "./user-data-integrity";
import {lstatSync,realpathSync,statfsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {calculateLegacySpace,type LegacyProbe,type SpaceKind,type SpaceVolume} from './deploy-ledger-bootstrap';
import type {FormerWriters} from './deploy-ledger-writers';
import {canonicalJson,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
import {isMachineId} from './machine-id';

type Demand={site:Site;run:string;former:FormerWriters;stage:string;specSha256:string;revision:number;safety:number;packageBytes:number};
type Reading=Pick<SpaceVolume,'device'|'free'>;
const mib=1024*1024;
function check(ok:unknown):asserts ok {if(!ok)throw Error('legacy-space-unverified');}
function volume(path:string):Reading {
  const stat=lstatSync(path,{bigint:true}),fs=statfsSync(path,{bigint:true});
  check(realpathSync(path)===path && stat.uid===BigInt(process.getuid!()) && !stat.isSymbolicLink() &&
    stat.dev===lstatSync(path,{bigint:true}).dev && fs.bsize>0n && fs.bavail>=0n);
  return {device:String(stat.dev),free:Number(fs.bavail*fs.bsize)};
}

/** Never open an enrolled database. Charge both backups and private readers
 * to the run volume, but allow each migrating store to live elsewhere. */
export function spaceBudget(input:Demand,read:(path:string)=>Reading=volume):SpaceVolume[]{
  const {site,run,former,stage,safety,packageBytes}=input,output=join(site.runDir,run,'site');
  check(isMachineId(run) && site.machine===former.machine && former.stores.length && Number.isSafeInteger(packageBytes) && packageBytes>0);
  const grouped=new Map<string,SpaceVolume>();
  function charge(path:string,kind:SpaceKind,bytes:number){
    const {device,free}=read(path);
    const row=grouped.get(device)??{device,free,safety,reserve:{backupA:0,backupB:0,validation:0,staging:0,collector:0,migration:0}};
    row.free=Math.min(row.free,free);row.reserve[kind]+=bytes;grouped.set(device,row);
  }
  const paths=[...former.stores,...former.state,...former.transcripts],seen=new Set<string>();
  // Backup and manifest writers need headroom even for an empty source.
  let copy=16*mib;
  for(const path of paths){
    check(userDataDirectory(lstatSync(dirname(path))));
    let bytes=0;
    for(const suffix of path.endsWith('.db')?['','-wal','-shm','-journal']:['']){
      const file=path+suffix,stat=lstatSync(file,{throwIfNoEntry:false});
      if(suffix && !stat)continue;
      check(stat && userDataFile(stat) && realpathSync(file)===file && !seen.has(file));
      seen.add(file);
      bytes+=Math.max(stat.blocks*512,stat.size,stat.blksize);
    }
    copy+=bytes;
    // SQLite may hold both a rewritten image and a rollback log.
    if(path.endsWith('.db'))charge(path,'migration',2*bytes);
  }
  charge(output,'backupA',copy);charge(output,'backupB',copy);
  charge(output,'validation',2*copy);
  charge(stage,'staging',2*packageBytes);
  // Each collector pass can transfer one 128 MiB part per participating site.
  charge(output,'collector',2*128*mib*(site.role==='hub'?8:1));
  return [...grouped.values()].sort((a,b)=>a.device.localeCompare(b.device));
}

/** The deploy reservation is a budget, not a filesystem quota. Publish the
 * exact demand once, then independently remeasure every device on readback. */
export function reserveSiteSpace(input:Demand):Pick<LegacyProbe,'space'|'reservations'>{
  const {site,run,specSha256,revision}=input;
  check(/^[0-9a-f]{64}$/.test(specSha256) && Number.isSafeInteger(revision) && revision>=0);
  const budget=calculateLegacySpace(spaceBudget(input));
  const binding=Buffer.from(canonicalJson({version:1,machine:site.machine,run,specSha256,revision,budget}));
  const path=join(site.runDir,run,'site',`space-reservation-${revision}.json`);
  if(!lstatSync(path,{throwIfNoEntry:false}))publishEvidence(path,binding);
  const space=spaceBudget(input),current=calculateLegacySpace(space);
  if(!privateBytes(path,1048576).equals(binding) || canonicalJson(current)!==canonicalJson(budget))throw Error('legacy-reservation-mismatch');
  const reservations=current.map(row=>({...row,verified:space.some(v=>v.device===row.device && v.free>=row.bytes)}));
  return {space,reservations};
}
