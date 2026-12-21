import {checkSnapshotFields} from './deploy-snapshot';
import type {EnrollmentFacts} from './deploy-snapshot-facts';
import {validSnapshots,validStages} from './deploy-snapshot-map';
import {canonicalJson,type Site} from './deploy-wire';
import {sessionDigest} from './deploy-preflight';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {privateBytes} from './fleet-observe';
import {readRetainedCut,type RetireScope} from './deploy-cut-approval';
import type {EnrollmentReader,SiteDocuments} from './deploy-hub-channel';
import type {OwnerDeployment} from './deploy-compose';
import type {TrialHeader} from './deploy-trial-compose';
import type {MigrationSpec} from './fleet-migration';
import type {HubJoin} from './deploy-hub-install';

export async function retainedSelection(root:string,pins:Pick<RetireScope,'expectSha256'|'protectSha256'>):Promise<{expect:Buffer;protect:Buffer}>{
  function read(digest:string,extension:string){
    if(!/^[a-f0-9]{64}$/.test(digest))throw Error('trial-selection-invalid');
    const data=privateBytes(join(root,'roam/deploy/cut-inputs',`${digest}.${extension}`),4*1048576);
    if(createHash('sha256').update(data).digest('hex')!==digest)throw Error('trial-selection-drift');
    return data;
  }
  return {expect:read(pins.expectSha256,'json'),protect:read(pins.protectSha256,'txt')};
}

// The serializer can check these fields but the collectors must also be
// available before a fresh trial can consume an approval.
export const snapshotRefusal:string='trial-snapshot-missing: '+[
  'managers.route.socket','managers.expected','managers.owner','roots','installed',
  'readiness.fixture','readiness.sha256','readiness.inspection','readiness.candidate',
  'readiness.newShim','readiness.newShimSha256','shim.mode',
].join(', ');

export const enrollmentReady:HubJoin['ready']=async (_root,operation)=>{
  if(operation==='trial') throw Error(snapshotRefusal);
  throw Error('driver-unavailable');
};

export type CurrentDocuments=(...args:Parameters<EnrollmentReader>)=>Promise<SiteDocuments['current']>;

type Roots=EnrollmentFacts['roots'];
export type DeployPolicyV2={v:2;machines:Readonly<Record<Site['machine'],{
  reserveBytes:number;
  shim?:{path:string;sha256:string};
  roots:{approved:Roots['roots'];transcripts:Roots['transcriptRoots'];formerWriters:Roots['formerWriters'];state:Roots['state']};
  managers:readonly {kind:string;id:string;owner:unknown;route:unknown}[];
}>>};
// The policy producer owns parsing and the mapping from service kinds to triggers.
export type EnrollmentPolicyPort={
  parse(bytes:Buffer):DeployPolicyV2;
  managers(entries:DeployPolicyV2['machines'][string]['managers'],core:string):EnrollmentFacts['managers'];
};
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
const digest=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
function requireEnrollment(ok:unknown,reason:string):asserts ok {if(!ok)throw Error(`trial-enrollment-${reason}`);}

/** snapshotTrial verified the receipts and the stage against these facts before sealing the spec. */
export function snapshotDocuments(root:string,owner:OwnerDeployment,header:TrialHeader,current:CurrentDocuments,port:EnrollmentPolicyPort):EnrollmentReader {
  const {spec,roster,facts}=structuredClone(header),{cut,run,stages,snapshots,machines}=spec;
  const {approval}=owner,base=join(root,'roam/deploy');
  requireEnrollment(facts && validSnapshots(snapshots,run,machines) && validStages(stages,run,machines) &&
    approval.attempt===run && approval.hub===spec.hub && (cut.mode==='trial' || owner.apply?.migration.mode==='apply') && spec.archiveSha256===approval.archiveSha256 &&
    digest(canonicalJson(approval))===cut.approval && digest(canonicalJson(roster))===spec.rosterSha256,'header');
  const retained=readRetainedCut(root,approval,spec.cutPin,run,cut);
  requireEnrollment(owner.retained && same(retained,owner.retained) && retained.scope.policy===cut.policy &&
    privateBytes(join(base,'approval-attempts',`${run}.json`),4096).equals(Buffer.from(canonicalJson({version:1,attempt:run,archiveSha256:approval.archiveSha256}))),'approval');
  const bytes=privateBytes(join(base,'cut-inputs',`${cut.policy}.json`),1048576);
  requireEnrollment(digest(bytes)===cut.policy,'policy-digest');
  const policy=port.parse(Buffer.from(bytes));
  requireEnrollment(policy.v===2 && bytes.equals(Buffer.from(canonicalJson(policy))) && same(Object.keys(policy.machines).sort(),[...machines].sort()),'policy');
  const specSha256=digest(canonicalJson(spec));
  return async (site,log)=>{
    const m=site.machine,member=owner.sites.get(m),f=facts[m],config=policy.machines[m];
    const core=retained.scope.cohort.find(row=>row.id===m)?.core;
    requireEnrollment(core && member && core===member.core && same(member.ctx.site,site) && (m===spec.hub ? site.root===root && site.role==='hub' :
      site.role==='box' && approval.peers.some(p=>p.uuid===m && p.core===core)) && log.specSha256===specSha256 && same(log.spec,spec),'member');
    requireEnrollment(f && config && stages[m] && snapshots[m] && member.ctx.stage.workerSha256===spec.workers[m] &&
      member.ctx.stage.archiveSha256===spec.archiveSha256 && 'deployPolicySha256' in f && f.deployPolicySha256===cut.policy,'snapshot');
    checkSnapshotFields(f,config.reserveBytes,member.ctx.stage.node.path,{run,core});
    requireEnrollment(f.priorGeneration+2===spec.generations[m] && f.settingsSha256===spec.settings[m] && f.rosterSha256===roster[m] &&
      f.sessions && f.sessions.every(s=>s.core===core) && sessionDigest(f.sessions)===roster[m] &&
      same(f.sessions.map(s=>s.home),spec.homes.filter(h=>h.machine===m)),'roster');
    const {approved,transcripts,formerWriters,state}=config.roots;
    const roots={roots:approved,transcriptRoots:transcripts,formerWriters,state};
    const managers=port.managers(structuredClone(config.managers),core);
    requireEnrollment(managers.route.coreId===core && same(managers,f.managers) && same(roots,f.roots) &&
      approved.includes(site.root) && approved.includes(site.agentDir),'policy-mismatch');
    requireEnrollment(f.installed.treeSha256===cut.old[m] && retained.scope.old[m]===cut.old[m],'tree');
    const inside=f.shim.path.startsWith(`${f.installed.packageDir}/`);
    requireEnrollment(config.shim ? config.shim.path===f.shim.path && config.shim.sha256===f.shim.sha256 : inside,'shim');
    const fixed={managers,roots,installed:f.installed,readiness:f.readiness,shim:f.shim};
    const mutable=await current(structuredClone(site),structuredClone(log));
    requireEnrollment(!Object.keys(mutable).some(key=>Object.hasOwn(fixed,key)||['approval','scope','sessions','manifest'].includes(key)),'shadow');
    return structuredClone({approved:fixed,current:mutable});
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
