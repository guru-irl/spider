import {privateBytes} from './fleet-observe';
import {artifactPath,canonicalJson,parseRequest,strictFleetJson,type Request,type Site,type Artifact} from './deploy-wire';
import {requireChildIntent} from './deploy-ledger-grant';
import {readMigrationRoster} from './deploy-ledger-site-evidence';
import {bindPreSettlementWriterExclusion} from './deploy-ledger-writers';
import {readJournaledSettlementList,readJournaledWriterCensus,type PreparationJoinPorts} from './deploy-ledger-prepare';
import {productionHolders} from './store-holders';
import {readSiteArtifact,reserveObservation} from './deploy-site-fence';
import {readRetireAudit,type RetirementAudit} from './deploy-retirement';
import {requireSite,sha} from './deploy-site-physical';
import {preparationGrant,requireStoppedCoverage} from './deploy-trial-authority';
import type {RetainedSite} from './deploy-site-record';
import type {Pin} from './fleet-migration';

type SitePreparation={
  readInventory:PreparationJoinPorts['readInventory'];
  retirementProof:NonNullable<PreparationJoinPorts['retirementProof']>;
  settlement:Required<Pick<PreparationJoinPorts['settlement'],'deps'|'early'>>;
};
export function sitePreparation(record:RetainedSite,cold:PreparationJoinPorts['cold']):SitePreparation {
  const {site,state,current,discovery,run}=record;
  function preparationParent(q:Request) {
    if(q.step==='prepare') return q.parent;
    const root=state.roots.find(r=>r.intent.step==='prepare' && r.result?.kind==='success');
    requireSite(state.spec.cut.mode==='apply' && q.step==='convert' && q.verb==='db:inventory' && !state.firstApply && root,'repeat-inventory-origin');
    return root.intent.action;
  }
  async function authorized(target:Site,q:Request){
    requireSite(canonicalJson(target)===canonicalJson(site) && q.target===site.machine && !!preparationParent(q),'preparation-target');
    await current();requireChildIntent(q);
  }
  const exclude=bindPreSettlementWriterExclusion({
    async roots(target,q){await authorized(target,q);return discovery.roots;},
    async roster(target,q){
      await authorized(target,q);
      const {roster,stopped}=readMigrationRoster(state,site);
      requireSite(canonicalJson(roster.sessions)===canonicalJson(record.sessions),'early-roster');
      const owners=roster.sessions.map(({home})=>{
        requireSite(home.owner,'stop-owner-missing');
        return {session:home.sessionId,pid:home.owner.pid,birth:home.owner.birth};
      });
      return {owners,stopped};
    },
    async restarters(target,q){
      await authorized(target,q);
      return (await cold(target,reserveObservation(target,{run,action:q.action,slot:'act'}))).restarters;
    },
  });
  function inventory(sample:number,ref?:Pin['ref'],step='prepare'){
    const matches=state.children.filter(c=>c.target===site.machine && c.verb==='db:inventory' && c.step===step && c.sample===sample);
    const child=matches[0],done=child?.result;
    requireSite(matches.length===1 && done?.outcome==='success' && done.pin.machine===site.machine &&
      done.pin.ref.from.run===run && done.pin.ref.from.action===child.action && done.pin.ref.from.slot==='act' &&
      done.pin.ref.artifact.name==='inventory.json' && (!ref || canonicalJson(ref)===canonicalJson(done.pin.ref)),'inventory-origin');
    return done.pin.ref;
  }
  const readInventory:PreparationJoinPorts['readInventory']=async(target,ref)=>{
    await current();requireSite(canonicalJson(target)===canonicalJson(site),'inventory-target');
    const child=state.children.find(c=>c.target===site.machine && !c.result);
    requireSite(child && (child.verb==='db:backup-a'||child.verb==='db:backup-b'||child.verb==='db:streams'||child.verb==='db:collect'||child.verb==='db:inventory'||child.verb==='db:repeat' && child.step==='convert' && child.sample===0),'inventory-consumer');
    const sample=child.verb==='db:backup-b'||child.verb==='db:collect'?1:0;
    const pin=inventory(sample,ref,child.step);
    const data=readSiteArtifact(site,pin,64*1024*1024);
    const value=strictFleetJson(data) as Awaited<ReturnType<PreparationJoinPorts['readInventory']>>;
    const {digest,...body}=value;
    requireSite(sha(canonicalJson(body))===digest && data.equals(Buffer.from(canonicalJson(value))),'inventory-invalid');
    const parent=state.roots.find(r=>r.intent.step==='prepare')?.intent.action;
    requireSite(parent && (parent===child.parent || child.step==='convert' && !state.firstApply),'inventory-parent');
    const former=readJournaledWriterCensus(site,{run,target:site.machine,specSha256:state.specSha256,parent},state);
    const list=state.children.find(c=>c.target===site.machine && c.parent===parent && c.verb==='db:list');
    requireSite(list?.result?.outcome==='success','list-missing');
    const {stores}=readJournaledSettlementList(site,{run,target:site.machine,specSha256:state.specSha256,parent},list.result.pin.ref,state);
    requireStoppedCoverage(site,value,former,stores);
    return value;
  };
  const early:NonNullable<PreparationJoinPorts['settlement']['early']>={
    async exclusion(target,q,known){
      await authorized(target,q);
      const grant=preparationGrant(record,state,q);
      const paths=grant.kind==='list'?known:[...new Set([...grant.paths,...known])];
      const former=await exclude(target,q,paths);
      await authorized(target,q);return former;
    },
    async readList(target,q,ref){
      await authorized(target,q);
      const grant=preparationGrant(record,state,q);
      requireSite(grant.kind==='stores' && canonicalJson(grant.ref)===canonicalJson(ref),'list-origin');
      return readJournaledSettlementList(site,q,ref,state);
    },
    async readPreSettlementWriters(target,q){await authorized(target,q);return readJournaledWriterCensus(site,{...q,parent:preparationParent(q)},state);},
    async readFirstInventory(target,q){await authorized(target,q);return readInventory(target,inventory(0));},
  };
  const retirementProof:NonNullable<PreparationJoinPorts['retirementProof']>=async(target,q)=>{
    await authorized(target,q);
    const parent=preparationParent(q);
    if (q.step==='prepare') requireSite(preparationGrant(record,state,q).kind==='inventory','inventory-grant');
    else {
      const list=state.children.find(c=>c.target===site.machine && c.parent===parent && c.verb==='db:list')?.result;
      requireSite(list?.outcome==='success','repeat-list-missing');
      readJournaledSettlementList(site,{...q,parent},list.pin.ref,state);
    }
    const matches=state.children.filter(c=>c.target===site.machine && c.parent===parent && c.verb==='catalog:retire');
    const child=matches[0],done=child?.result;
    requireSite(matches.length===1 && child.document && done?.outcome==='success','retirement-origin');
    const read=(name:string,limit:number)=>privateBytes(artifactPath(site,run,child.action,'act',name),limit);
    const request=parseRequest(read('request.json',65536));
    requireSite(request.action===child.action && request.run===run && request.target===site.machine,'retirement-request');
    const claim=read('claim.json',1048576),resultBytes=readSiteArtifact(site,done.pin.ref);
    const result=strictFleetJson(resultBytes) as {mode:string;audit?:RetirementAudit};
    const parts:{artifact:Artifact;bytes:Buffer}[]=[];
    if(result.mode==='retire'){
      requireSite(result.audit,'retirement-audit');
      readRetireAudit(site,request,result.audit);
      for(const artifact of result.audit.parts)parts.push({artifact,bytes:readSiteArtifact(site,{from:done.pin.ref.from,artifact})});
    }
    const observed=strictFleetJson(readSiteArtifact(site,done.observation)) as {facts:Record<string,unknown>};
    const facts={...observed.facts,specSha256:state.specSha256};
    return {state,request,document:child.document.ref,claim,resultBytes,parts,facts,authority:{
      scope:()=>record.scope,read:(_,machine,ref)=>{
        requireSite(machine===site.machine && ref.from.run===run,'retirement-site');
        return readSiteArtifact(site,ref,4*1048576);
      },
    }};
  };
  return {readInventory,retirementProof,settlement:{deps:{holders:productionHolders},early}};
}
