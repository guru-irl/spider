import {readSpent} from './deploy-spent';
import {writerDocument} from './deploy-writer-enrollment';
import {trialSuccessors} from './deploy-ledger-trial';
import {checkObservedPolicy} from './deploy-snapshot';
import {MissingRestarterChannels,QuiesceBudgetExceeded,parseDeployPolicy,type DeployPolicy} from './deploy-ledger-policy';
import {validSnapshots,validStages} from './deploy-snapshot-map';
import {canonicalJson,type Site} from './deploy-wire';
import {sessionDigest} from './deploy-preflight';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {privateBytes} from './fleet-observe';
import {readRetainedCut,type RetireScope,type RetainedCut} from './deploy-cut-approval';
import type {EnrollmentReader,SiteDocuments} from './deploy-hub-channel';
import type {OwnerDeployment} from './deploy-compose';
import type {TrialHeader} from './deploy-trial-compose';
import type {MigrationSpec} from './fleet-migration';

export async function retainedSelection(root:string,pins:Pick<RetireScope,'expectSha256'|'protectSha256'>):Promise<{expect:Buffer;protect:Buffer}>{
  function read(digest:string,extension:string){
    if(!/^[a-f0-9]{64}$/.test(digest))throw Error('trial-selection-invalid');
    const data=privateBytes(join(root,'roam/deploy/cut-inputs',`${digest}.${extension}`),4*1048576);
    if(createHash('sha256').update(data).digest('hex')!==digest)throw Error('trial-selection-drift');
    return data;
  }
  return {expect:read(pins.expectSha256,'json'),protect:read(pins.protectSha256,'txt')};
}

export type CurrentDocuments=(...args:Parameters<EnrollmentReader>)=>Promise<SiteDocuments['current']>;

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
const digest=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
function requireEnrollment(ok:unknown,reason:string):asserts ok {if(!ok)throw Error(`trial-enrollment-${reason}`);}

/** A missing or stale policy must not spend the one-use approval. */
export function enrollmentPolicy(root:string,hub:string,{cut,scope}:RetainedCut):DeployPolicy{
  if (cut.policy!==scope.policy || !same(cut.helper,scope.helper)) throw Error('trial-policy-invalid');
  return scopePolicy(root,hub,scope);
}
export function scopePolicy(root:string,hub:string,scope:RetainedCut['scope']):DeployPolicy{
  try {
    const bytes=privateBytes(join(root,'roam/deploy/cut-inputs',`${scope.policy}.json`),65536);
    requireEnrollment(digest(bytes)===scope.policy,'policy');
    const policy=parseDeployPolicy(bytes);
    requireEnrollment(same(Object.keys(policy.machines).sort(),scope.cohort.map(m=>m.id).sort()),'policy');
    for(const {id,core} of scope.cohort){
      const {managers,roots,nodePath,arch,platform}=policy.machines[id];
      requireEnrollment(scope.helper[id]?.nodePath===nodePath && scope.helper[id].arch===arch && scope.helper[id].platform===platform && scope.helper[id].platform===(id===hub?'darwin':'linux'),'sync-helper');
      requireEnrollment((id!==hub || roots.approved.includes(root)) && managers.every(row=>row.route.coreId===core &&
        row.kind===(id===hub?'launchd':'systemd') && row.owner===managers[0].owner && same(row.route,managers[0].route)),'policy');
    }
    return policy;
  } catch(error) {
    if(error instanceof QuiesceBudgetExceeded)throw Error('trial-quiesce-budget');
    throw Error(error instanceof MissingRestarterChannels?'trial-restarters-missing':'trial-policy-invalid');
  }
}

export function quiesceOrder(policy:DeployPolicy,machines:readonly string[]):string[]{
  return machines.flatMap(m=>policy.machines[m].quiesce?.map(p=>p.session)??[]);
}

/** snapshotTrial verified the receipts and the stage against these facts before sealing the spec. */
export function snapshotDocuments(root:string,owner:OwnerDeployment,header:TrialHeader,current:CurrentDocuments):EnrollmentReader {
  const {spec,roster,facts}=structuredClone(header),{cut,run,stages,snapshots,machines}=spec;
  const {approval}=owner;
  requireEnrollment(facts && validSnapshots(snapshots,run,machines) && validStages(stages,run,machines) &&
    approval.attempt===run && approval.hub===spec.hub && (cut.mode==='trial' || owner.apply?.migration.mode==='apply') && spec.archiveSha256===approval.archiveSha256 &&
    digest(canonicalJson(approval))===cut.approval && digest(canonicalJson(roster))===spec.rosterSha256,'header');
  const retained=readRetainedCut(root,approval,spec.cutPin,run,cut);
  requireEnrollment(owner.retained && same(retained,owner.retained) && retained.scope.policy===cut.policy,'approval');
  readSpent(root,approval,retained);
  const policy=enrollmentPolicy(root,spec.hub,retained);
  requireEnrollment(same(spec.quiesceFirst??[],quiesceOrder(policy,machines)),'quiesce');
  const specSha256=digest(canonicalJson(spec));
  const observed=facts,receipts=stages,references=snapshots;
  function validate(site:Site) {
    const m=site.machine,member=owner.sites.get(m),f=observed[m],config=policy.machines[m];
    const core=retained.scope.cohort.find(row=>row.id===m)?.core;
    requireEnrollment(core && member && core===member.core && same(member.ctx.site,site) && (m===spec.hub ? site.root===root && site.role==='hub' :
      site.role==='box' && approval.peers.some(p=>p.uuid===m && p.core===core)),'member');
    requireEnrollment(f && config && receipts[m] && references[m] && member.ctx.stage.workerSha256===spec.workers[m] &&
      member.ctx.stage.archiveSha256===spec.archiveSha256 && 'deployPolicySha256' in f && f.deployPolicySha256===cut.policy,'snapshot');
    checkObservedPolicy(f,config,member.ctx.stage.node,{run,core},
      owner.apply && trialSuccessors(root,owner.apply.trial.receipt,m,cut.policy));
    requireEnrollment(f.priorGeneration+2===spec.generations[m] && f.settingsSha256===spec.settings[m] && f.rosterSha256===roster[m] &&
      f.sessions && f.sessions.every(s=>s.core===core) && sessionDigest(f.sessions)===roster[m] &&
      same(f.sessions.map(s=>s.home),spec.homes.filter(h=>h.machine===m)),'roster');
    const managers=f.managerInventory;
    requireEnrollment(f.roots.roots.includes(site.root) && f.roots.roots.includes(site.agentDir),'roots');
    requireEnrollment(f.installed.treeSha256===cut.old[m] && retained.scope.old[m]===cut.old[m],'tree');
    return {managers,roots:{...f.roots,rootIdentities:f.rootIdentities},installed:f.installed,staticInspection:f.staticInspection,readiness:receipts[m].receipt,shim:f.shim};
  }
  // Validate the entire cohort before opening a journal or contacting the first site.
  for(const machine of machines){
    const site=owner.sites.get(machine)?.ctx.site;
    requireEnrollment(site && site.machine===machine,'member');
    validate(site);
  }
  const installedBuilds=machines.map(machine=>{
    const {installed,staticInspection,managerInventory}=observed[machine],{platform,arch}=cut.helper[machine];
    const matches=owner.index.platforms.filter(p=>p.os===platform && p.arch===arch && p.nodeSha256===installed.handler.nodeSha256);
    requireEnrollment(matches.length===1 && `v${matches[0].node}`===staticInspection.nodeVersion,'sync-runtime');
    const {node:version,abi,nodeSha256:sha256}=matches[0];
    return {machine,core:managerInventory.route.coreId,tree:installed.treeSha256,handler:installed.handler.entrySha256,
      node:{platform,arch,sha256,version,abi}};
  });
  return async (site,log)=>{
    requireEnrollment(log.specSha256===specSha256 && same(log.spec,spec),'member');
    const fixed={...validate(site),installedBuilds};
    const mutable=await current(structuredClone(site),structuredClone(log));
    requireEnrollment(!Object.keys(mutable).some(key=>Object.hasOwn(fixed,key)||['approval','scope','sessions','manifest'].includes(key)),'shadow');
    requireEnrollment(!Object.hasOwn(mutable,'writer-authority'),'shadow');
    const machine=site.machine,{writers,rosterSha256}=observed[machine];
    const authority=writerDocument({machine,specSha256,revision:log.revision,snapshot:references[machine],rosterSha256,writers});
    return structuredClone({approved:fixed,current:{...mutable,'writer-authority':authority}});
  };
}

// The channel adds the retained scope, approval, manifest and snapshot sessions.
// Recheck the tree even when a supplier returns an otherwise complete document.
export function enrollmentReader(spec:MigrationSpec,read:EnrollmentReader):EnrollmentReader {
  return async (site,log)=>{
    const documents=await read(site,log);
    const installed=documents.approved.installed as {treeSha256?:unknown}|null;
    const expected=spec.cut.old[site.machine];
    if(!expected || installed?.treeSha256!==expected) throw Error('trial-installed-pin-mismatch');
    return documents;
  };
}
