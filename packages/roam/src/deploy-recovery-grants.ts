import {lstatSync} from 'node:fs';
import {dirname} from 'node:path';
import {privateBytes} from './fleet-observe';
import type {MigrationState} from './fleet-migration';
import {actionId,artifactPath,canonicalJson,encodeRequest,parseRequest,type Request} from './deploy-wire';
import {capturedLaunch} from './deploy-terminal-record';
import {recoveryRows} from './deploy-recovery-roster';
import {stoppedCensus} from './deploy-recovery-census';
import {parseRestartInputs,restartSelectionSha256} from './deploy-supervisor';
import {requireSite,sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';

// A restore root may span several delivered heads. Only an already reserved
// actor keeps its old revision. Rebuild every other field from sealed evidence.
export function recoveryGrant(record:RetainedSite,root:MigrationState['roots'][number],step:Request['step'],session?:string):{request:Request;inputs:unknown}{
  const {site,state,run,approved,managers,sessions}=record,target=site.machine;
  requireSite(root.intent.target===target && root.intent.step==='restore' && state.roots.some(r=>canonicalJson(r)===canonicalJson(root)) &&
    !state.firstApply && !state.applyIntent && !state.progress.converted && root.worker===approved.workers[target] &&
    (step==='resume' || step==='finish' || step==='restart') && (step==='restart')===(session!==undefined),'launch-grant');
  let ordinal=root.ordinal+1,inputs:unknown={};
  if(session!==undefined){
    const {stopped}=recoveryRows(state,site,sessions),index=stopped.findIndex(r=>r.home.sessionId===session),row=stopped[index];
    requireSite(row?.home.owner && row.core===managers.route.coreId,'launch-grant');
    ordinal+=index;
    const {ref,pin}=stoppedCensus(state,site,row);
    requireSite(pin.launchSha256,'launch-grant');
    const {owner,pi,piSha256}=capturedLaunch(site,run,pin.launchSha256,session);
    requireSite(owner.file===row.file && owner.cwd===row.cwd && owner.boot===row.boot && owner.address===row.terminal &&
      owner.created_ms===row.createdAt && owner.pid===row.home.owner.pid && owner.birth===row.home.owner.birth,'launch-owner');
    const {provider,model,thinking}=row,selection={provider,model,thinking};
    inputs=parseRestartInputs({version:1,generation:root.generation,sessions:stopped,selection,census:ref,pi:{path:pi,sha256:piSha256},
      core:managers.route,expectedBuild:row.home.build,settingsSha256:approved.settings[target],strict:'migration',
      selectionSha256:restartSelectionSha256(session,selection)});
  }
  const {specSha256}=state,action=actionId(run,target,step,specSha256,ordinal);
  const file=artifactPath(site,run,action,'act','request.json');
  const prior=lstatSync(dirname(dirname(file)),{throwIfNoEntry:false})?privateBytes(file,65536):null;
  const revision=prior?parseRequest(prior).revision:state.revision;
  requireSite(revision>=root.revision && revision<=state.revision && root.intentAt<=Date.now() && (!root.result || prior),'launch-grant');
  const id=sha(canonicalJson({action,revision,root:root.nonce}));
  const nonce=`${id.slice(0,8)}-${id.slice(8,12)}-4${id.slice(13,16)}-8${id.slice(17,20)}-${id.slice(20,32)}`;
  const bytes=encodeRequest({version:1,step,verb:step,role:'act',run,target,action,parent:run,ordinal,nonce,revision,intentAt:root.intentAt,
    specSha256,workerSha256:root.worker,inputsSha256:sha(canonicalJson(inputs)),...(session?{session}:{}),
    input:{name:'spec.json',sha256:specSha256,bytes:Buffer.byteLength(canonicalJson(approved))}});
  requireSite(!prior || bytes.equals(prior),'launch-mismatch');
  return {request:parseRequest(bytes),inputs};
}

/** Select from the run's authenticated installation, never from a marker on
 * disk. The local resume actor starts before services or terminals are freed. */
export function recoveryBroker(record:RetainedSite):import('./deploy-legacy-broker').BrokerProof {
  const {site,install,snapshot,approved,state,run}=record;
  requireSite(canonicalJson(snapshot.installed)===canonicalJson(install) && install.treeSha256===approved.cut.old[site.machine],'tree-mismatch');
  if(!install.legacy)return {brokerSha256:record.document<string>('broker-sha256')};
  const roots=state.roots.filter(r=>r.intent.step==='restore' && r.intent.target===site.machine);
  requireSite(roots.length===1,'launch-grant');
  const {request}=recoveryGrant(record,roots[0],'resume');
  const file=artifactPath(site,run,request.action,'act','started.json');
  const stat=lstatSync(file);
  requireSite(stat.isFile() && stat.nlink===1 && stat.uid===process.getuid?.() && (stat.mode&0o777)===0o600,'launch-owner');
  return {legacyBroker:{packageDir:install.packageDir,treeSha256:install.treeSha256,after:stat.ctimeMs}};
}
