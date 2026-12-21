import {createHash} from 'node:crypto';
import type {RetainedSite} from './deploy-site-record';
import type {SnapshotRef} from './deploy-snapshot-map';
import {formerWritersIndependent,requireWriterCoverage,type FormerWriters} from './deploy-ledger-writers';
import {checkDiscoveryScope,globalSettlementStores,type Inventory} from './deploy-ledger-sources';
import {readJournaledSettlementList} from './deploy-ledger-prepare';
import {verifyRetirementInputs,type RetirementInput} from './deploy-retirement-inputs';
import {pendingChild} from './deploy-ledger-grant';
import type {MigrationState,Pin} from './fleet-migration';
import {canonicalJson,type Request,type Session,type Site} from './deploy-wire';
import {sessionDigest} from './deploy-preflight';

export type PreStopAuthority={rosterSha256:string;formerWritersSha256:string;snapshot:SnapshotRef};
export type PreStopScope={reobserve:()=>Promise<FormerWriters>;authority:PreStopAuthority;former:FormerWriters;roots:readonly string[];transcriptRoots:readonly string[];sessions:readonly Session[]};
const writerDigest=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');

export async function preStopScope(record:RetainedSite):Promise<PreStopScope>{
  const {site,sessions,approved,discovery}=record;
  const snapshot=approved.snapshots?.[site.machine],rosterSha256=sessionDigest(sessions);
  if(!snapshot || snapshot.from.run!==approved.run || rosterSha256!==record.snapshot.rosterSha256) throw Error('trial-snapshot-unbound');
  const reobserve=()=>{checkDiscoveryScope(discovery);return formerWritersIndependent(site,discovery.roots);};
  const former=await reobserve();
  await record.current();
  if(former.machine!==site.machine || writerDigest(former)!==record.snapshot.writers.formerWritersSha256) throw Error('trial-former-writers-unbound');
  return {reobserve,authority:{snapshot,rosterSha256,formerWritersSha256:writerDigest(former)},former,
    roots:discovery.roots,transcriptRoots:discovery.transcriptRoots,sessions};
}

export function requireStoppedCoverage(site:Site,inventory:Inventory,former:FormerWriters,settled:readonly string[]=[]):void {
  requireWriterCoverage(site,inventory,former);
  const covered=new Set([...former.stores,...settled]);
  if(inventory.stores.some(path=>!covered.has(path))) throw Error('trial-uncovered-store');
}

type PreparationGrant=
  | {kind:'global';paths:readonly string[]}
  | {kind:'list';roots:readonly string[];globalRoot:string}
  | {kind:'stores'|'inventory';ref:Pin['ref'];paths:readonly string[]}
  | {kind:'retire';ref:Pin['ref'];paths:readonly string[];retirement:RetirementInput};
export function preparationGrant(record:RetainedSite,state:MigrationState,q:Request):PreparationGrant {
  const {site,discovery,ports}=record;
  if(q.run!==record.run || q.target!==site.machine || q.specSha256!==state.specSha256 || state.specSha256!==record.state.specSha256 ||
    state.spec.cut.mode!==record.approved.cut.mode || state.firstApply || state.spec.retirement!==1 || q.step!=='prepare' || state.events.some(e=>e.kind==='revoke-permits'))throw Error('trial-grant-unbound');
  checkDiscoveryScope(discovery);
  const child=pendingChild(state,q);
  if(child.verb==='db:settle' && child.sample===0)return {kind:'global',paths:globalSettlementStores(site,discovery)};
  if(child.verb==='db:list')return {kind:'list',roots:discovery.roots,globalRoot:site.root};
  const producer=state.children.find(c=>c.target===site.machine && c.parent===child.parent && c.verb==='db:list');
  if(producer?.result?.outcome!=='success')throw Error('trial-list-missing');
  const ref=producer.result.pin.ref;
  const {stores:paths}=readJournaledSettlementList(site,q,ref,state);
  if(child.verb==='db:settle' && child.sample===1)return {kind:'stores',ref,paths};
  if(child.verb==='db:inventory')return {kind:'inventory',ref,paths};
  if(child.verb==='catalog:retire' && child.document && ports.retirement){
    const retirement=verifyRetirementInputs(state.spec,site.machine,child.document.ref,ports.retirement);
    return {kind:'retire',ref,paths,retirement};
  }
  throw Error('trial-grant-unsupported');
}

/** The delivery is a hub observation. A peer must use its own journaled transfer. */
export function journalDelivery(state:MigrationState,site:Site,parent:string):Pin {
  const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
  const sources=state.producers.filter(p=>p.machine===state.spec.hub && p.ref.from.run===state.spec.run &&
    /^observe-[a-f0-9]{32}$/.test(p.ref.from.slot) && p.ref.artifact.name==='delivery.json');
  if(sources.length!==1)throw Error('trial-delivery-origin');
  const source=sources[0];
  const sync=state.children.find(c=>c.parent===parent && c.target===state.spec.hub && c.verb==='db:sync' && c.action===source.ref.from.action);
  if(sync?.result?.outcome!=='success')throw Error('trial-delivery-origin');
  if(site.machine===state.spec.hub)return source;
  const matches=state.transfers.filter(t=>t.kind==='transfer' && t.parent===parent && t.pin.machine===site.machine && same(t.source,source));
  if(matches.length!==1 || !same(matches[0].pin.ref.artifact,source.ref.artifact))throw Error('trial-delivery-origin');
  return matches[0].pin;
}
export function requireDeliveryInputs(state:MigrationState,site:Site,parent:string,delivery:Pin['ref'],previous?:Pin['ref']):void {
  const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
  if(!same(journalDelivery(state,site,parent).ref,delivery))throw Error('trial-delivery-origin');
  if(previous){
    const prior=state.children.find(c=>c.parent===parent && c.target===site.machine && c.verb==='db:backup-a')?.result;
    if(prior?.outcome!=='success' || prior.pin.machine!==site.machine || !same(prior.pin.ref,previous))throw Error('trial-backup-origin');
  }
}
