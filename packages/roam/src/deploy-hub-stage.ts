import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { OwnerDeployment } from './deploy-compose';
import { recordIO } from './fleet-record';
import { privateBytes, privateDirectory, publishEvidence } from './fleet-observe';
import { checkStage, extractStage, verifyLocalStage, type Extraction, type ExtractionTarget } from './deploy-stage';
import { canonicalJson, strictFleetJson, type Site } from './deploy-wire';
import { checkSnapshotFields, reservePolicy, type SnapshotFacts } from './deploy-snapshot';
import { validStages, type StageRef } from './deploy-snapshot-map';

type Machine=Site['machine'];
const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const artifact=(name:string,bytes:Buffer)=>({name,bytes:bytes.length,sha256:hash(bytes)});
function requireStage(ok:unknown,reason='stage-authority'):asserts ok { if (!ok) throw Error(reason); }

function stageAuthority(root:string,owner:OwnerDeployment,target:Machine) {
  const {approval,retained,sites,pins,release}=owner,run=approval.attempt;
  const member=sites.get(target),hub=sites.get(approval.hub)?.ctx.site,platform=owner.platforms.get(target);
  requireStage(member && hub && hub.root===root && platform && retained && (retained.cut.mode==='trial' || owner.apply?.migration.mode==='apply') && retained.cut.attempt===run &&
    retained.cut.approval===hash(encode(approval)) && retained.archive===approval.archiveSha256 && release.archiveSha256===approval.archiveSha256 &&
    retained.scope.cohort.some(row=>row.id===target && row.core===member.core));
  const {ctx:{stage,site},route,peer}=member,from=stage.manifest.from;
  const helper=retained.cut.helper[target];
  requireStage(helper && helper.nodePath===stage.node.path && platform.startsWith(`${helper.platform}-${helper.arch}-`),'sync-helper');
  requireStage(site.machine===target && stage.archiveSha256===approval.archiveSha256 && stage.workerSha256===pins.workers[target] &&
    from.run===run && from.slot==='in' && encode(from).equals(encode(pins.bootstrap[target])) &&
    (target===hub.machine ? !route && !peer && site.role==='hub' : route && site.role==='box' && peer?.machineId===target && peer.globalRoot===site.root && peer.node===stage.node.path));
  const base=join(root,'roam/deploy'),dir=join(base,'runs',run);
  const marker=privateBytes(join(base,'approval-attempts',`${run}.json`),4096);
  const cutSha256=hash(privateBytes(join(dir,'cut.json'),1048576));
  const {pin}=strictFleetJson(privateBytes(join(dir,'cut-pin.json'),1048576)) as {pin:{attempt:string;sha256:string}};
  requireStage(pin.attempt===run && pin.sha256===cutSha256 && marker.equals(encode({version:1,attempt:run,archiveSha256:approval.archiveSha256})));
  let bytes:Buffer;
  try { bytes=privateBytes(join(base,'cut-inputs',`${retained.cut.policy}.json`),65536); } catch { throw Error('reserve-unavailable'); }
  const machines=retained.scope.cohort.map(m=>m.id),policy=reservePolicy(bytes,retained.cut.policy,machines);
  const at:ExtractionTarget={...from,slot:'in',hub,node:stage.node.path,platformsSha256:approval.platformsSha256,platform,pi:release.pi,
    safetyBytes:policy[target],remote:route && peer?{route,peer}:undefined};
  return {member,at,dir,policy,policyDocument:bytes.toString('utf8'),window:retained.cut.window,identity:{run,target,core:member.core,cutSha256,approvalSha256:retained.cut.approval,stage,policySha256:retained.cut.policy}};
}

export async function stageSite(root:string,owner:OwnerDeployment,target:Machine,mode:'start'|'settle'):Promise<{ref:StageRef;policy:Record<Machine,number>;policyDocument:string;at:ExtractionTarget;result:Extraction}> {
  const {member,at,dir,identity,policy,policyDocument,window}=stageAuthority(root,owner,target);
  const {ctx:{site,stage,verify},route,peer}=member,run=identity.run;
  const intent=join(dir,`stage-${target}.json`);
  if (mode==='start' && lstatSync(join(dir,'spec.json'),{throwIfNoEntry:false})) throw Error('spec-changed');
  if (mode==='start' && lstatSync(intent,{throwIfNoEntry:false})) throw Error('stage-already-started');
  const slot=mode==='start'?`observe-${randomUUID().replaceAll('-','')}`:(strictFleetJson(privateBytes(intent,65536)) as {slot:string}).slot;
  requireStage(typeof slot==='string' && /^observe-[a-f0-9]{32}$/.test(slot),'stage-slot');
  const request=encode({...identity,slot}),out=join(dir,'stage',slot);
  const evidence=join(out,'stage.json'),receipt=join(out,'receipt.json');
  if (mode==='start') await recordIO.locked(dir,async()=>{
    if (lstatSync(join(dir,'spec.json'),{throwIfNoEntry:false})) throw Error('spec-changed');
    requireStage(Date.now()>=window.start && Date.now()<window.end && encode(stageAuthority(root,owner,target).identity).equals(encode(identity)));
    if (lstatSync(intent,{throwIfNoEntry:false})) throw Error('stage-already-started');
    publishEvidence(intent,request);
    privateDirectory(join(dir,'stage'));privateDirectory(out,true);
    const action=join(dir,at.action);
    privateDirectory(action,true);privateDirectory(join(action,'in'),true);
    const result=await extractStage(site,owner.release,owner.index,owner.archive,at);
    requireStage(encode(result.worker).equals(encode(stage)),'stage-worker');
    publishEvidence(evidence,encode(result));
  });
  requireStage(privateBytes(intent,65536).equals(request),'stage-conflict');
  if (!lstatSync(evidence,{throwIfNoEntry:false})) throw Error('stage-pending');
  const bytes=privateBytes(evidence,1048576),result=strictFleetJson(bytes) as Extraction;
  requireStage(bytes.equals(encode(result)) && encode(result.worker).equals(encode(stage)) &&
    result.packageDir===join(site.root,'roam/deploy/staged',stage.archiveSha256,'package'),'stage-conflict');
  const verified=route && peer?await verify(route,peer,site,stage):await verifyLocalStage(site,stage);
  requireStage(verified.ok,'stage-unverified');
  const proof=artifact('stage.json',bytes),ack=encode({requestSha256:hash(request),artifact:proof,outcome:'success'});
  if (!lstatSync(receipt,{throwIfNoEntry:false})) await recordIO.locked(dir,async()=>{
    requireStage(!lstatSync(join(dir,'spec.json'),{throwIfNoEntry:false}),'spec-changed');
    if (!lstatSync(receipt,{throwIfNoEntry:false})) publishEvidence(receipt,ack);
  });
  requireStage(privateBytes(receipt,65536).equals(ack),'stage-receipt');
  const ref:StageRef={artifact:proof,receipt:artifact('receipt.json',ack),from:{run,action:'stage',slot}};
  requireStage(validStages({[target]:ref},run,[target]),'stage-invalid');
  return {ref,policy,policyDocument,at,result};
}

export async function checkedSiteStage(root:string,owner:OwnerDeployment,target:Machine,facts:SnapshotFacts):Promise<{ref:StageRef;stage:import('./deploy-stage').Stage;generation:number}> {
  const {ref,at,result}=await stageSite(root,owner,target,'settle');
  checkSnapshotFields(facts,at.safetyBytes,at.node);
  const paths=new Set(facts.jobs.map(job=>job.path));
  const [servicePath]=paths;
  requireStage(paths.size===1 && servicePath,'snapshot-service');
  const {activeBuild,activeCli,activeSha256,freeBytes,detachedPath}=facts;
  const stage=await checkStage(owner.sites.get(target)!.ctx.site,owner.release,owner.index,owner.archive,
    {...at,activeBuild,activeCli,activeSha256,freeBytes,servicePath,detachedPath},result);
  requireStage(stage.service.deployPin && `v${stage.service.deployPin.nodeVersion}`===facts.staticInspection.nodeVersion,'snapshot-inspection');
  return {ref,stage,generation:facts.priorGeneration+2};
}
