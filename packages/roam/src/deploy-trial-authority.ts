import {createHash} from 'node:crypto';
import type {RetainedSite} from './deploy-site-record';
import type {SnapshotRef} from './deploy-snapshot-map';
import {requireWriterCoverage,type FormerWriters} from './deploy-ledger-writers';
import type {Inventory} from './deploy-ledger-sources';
import {canonicalJson,type Session,type Site} from './deploy-wire';
import {sessionDigest} from './deploy-preflight';

export type PreStopAuthority={rosterSha256:string;formerWritersSha256:string;snapshot:SnapshotRef};
export type IndependentWriters=(site:Site,roots:readonly string[])=>Promise<FormerWriters>;
export type PreStopScope={reobserve:()=>Promise<FormerWriters>;authority:PreStopAuthority;former:FormerWriters;roots:readonly string[];transcriptRoots:readonly string[];sessions:readonly Session[]};
const writerDigest=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');

export async function preStopScope(record:RetainedSite,read:IndependentWriters|undefined):Promise<PreStopScope>{
  const {site,sessions,approved,discovery}=record;
  const snapshot=approved.snapshots?.[site.machine],rosterSha256=sessionDigest(sessions);
  if(!snapshot || snapshot.from.run!==approved.run || rosterSha256!==record.snapshot.rosterSha256) throw Error('trial-snapshot-unbound');
  if(!read)throw Error('trial-former-writers-unavailable');
  const reobserve=()=>read(site,discovery.roots);
  const former=await reobserve();
  await record.current();
  if(former.machine!==site.machine) throw Error('trial-former-writers-unbound');
  return {reobserve,authority:{snapshot,rosterSha256,formerWritersSha256:writerDigest(former)},former,
    roots:discovery.roots,transcriptRoots:discovery.transcriptRoots,sessions};
}

export function requireStoppedCoverage(site:Site,inventory:Inventory,former:FormerWriters):void {
  requireWriterCoverage(site,inventory,former);
  const covered=new Set(former.stores);
  if(inventory.stores.some(path=>!covered.has(path))) throw Error('trial-uncovered-store');
}
