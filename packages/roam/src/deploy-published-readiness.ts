import {dirname,join} from 'node:path';
import {statfsSync} from 'node:fs';
import {readInputs} from './deploy-action';
import {readAdmission} from './deploy-admission';
import {readInstallStage} from './deploy-box';
import {parseInstallActionInputs} from './deploy-install';
import {verifyLocalPublishedStage,verifyLocalApprovedCopy} from './deploy-stage';
import {inertNotice} from './deploy-legacy-shim';
import {readPublishedRecord} from './deploy-publication-record';
import {observeProcesses} from './deploy-processes';
import {checkLedgerInhibition} from './deploy-ledger-restarters';
import {requireMigrationRestarters} from './deploy-inhibit';
import {reserveObservation} from './deploy-site-fence';
import {installedBytes,requireSite,sha} from './deploy-site-physical';
import {artifactPath,canonicalJson,parseReceipt,parseRequest,strictFleetJson} from './deploy-wire';
import {privateBytes} from './fleet-observe';
import type {SiteReadiness} from './deploy-preflight';
import type {RetainedSite} from './deploy-site-record';

/** Reopen the successful install slot and the active successor. No prior-package probe is valid here. */
export async function publishedReadiness(record:RetainedSite,installAction:string):Promise<SiteReadiness>{
  const {site,state,run,approved:spec}=record,machine=site.machine;
  const installs=state.targets.find(t=>t.target===machine)?.history.filter(e=>e.intent.step==='install' && e.result?.kind==='success');
  const entry=installs?.[0];
  requireSite(spec.cut.mode==='apply' && state.progress.converted && state.firstApply && 'applyIntent' in state && state.applyIntent &&
    installs?.length===1 && entry?.intent.action===installAction && entry.result?.kind==='success','apply-install-action');
  const current=async()=>{
    const fresh=await record.current();
    requireSite(fresh.revision===state.revision && fresh.specSha256===state.specSha256 && fresh.spec.run===run,'apply-install-head');
  };
  await current();
  const read=(name:string,limit=65536)=>privateBytes(artifactPath(site,run,installAction,'act',name),limit);
  const q=parseRequest(read('request.json')),receipt=parseReceipt(read('receipt.json'));
  requireSite(q.step==='install' && q.verb==='install' && q.role==='act' && q.target===machine && q.run===run && q.action===installAction &&
    q.specSha256===state.specSha256 && q.workerSha256===spec.workers[machine] && q.nonce===entry.nonce && q.ordinal===entry.ordinal &&
    q.revision===entry.revision && q.intentAt===entry.intentAt && q.inputsSha256===entry.inputsSha256 &&
    receipt.outcome==='success' && receipt.run===run && receipt.machine===machine && receipt.role==='act' && receipt.nonce===q.nonce &&
    receipt.action===installAction && receipt.workerSha256===q.workerSha256 && receipt.effectSha256===entry.result.digest &&
    sha(read('claim.json',1048576))===entry.result.digest,'apply-install-receipt');
  const {publication,verification:v}=readInputs(site,q,parseInstallActionInputs);
  const stage=await readInstallStage(site,q,publication);
  requireSite(publication.strictness==='migration' && canonicalJson(stage.node)===canonicalJson(v.node) && v.archiveSha256===spec.archiveSha256 && v.releaseSha256===spec.releaseSha256 && v.build===spec.build.join('\n') &&
    v.workerSha256===q.workerSha256 && v.settings.sha256===spec.settings[machine] && v.settings.path===join(site.agentDir,'settings.json') &&
    v.generation===spec.generations[machine] && v.releaseManifest.artifact.sha256===record.approval.manifestSha256 &&
    v.shim.path===join(site.agentDir,'extensions/spider.ts') && canonicalJson(publication.route)===canonicalJson(record.managers.route),'apply-install-binding');
  async function checkPublished(){
    const admission=await readAdmission(site.root);
    requireSite(admission.state==='valid' && admission.run===run && admission.mode!=='normal' && admission.generation===v.generation,'apply-admission');
    const adopted=state.targets.find(t=>t.target===machine)?.history.some(e=>e.intent.step==='adoption' && e.result?.kind==='success');
    const active=await readPublishedRecord(site,adopted?{mode:'active'}:{mode:'inert',run});
    const root=dirname(dirname(active.path)),pkg=site.role==='hub'?root:join(root,'node_modules/@guru-irl/spider');
    const marker=strictFleetJson(active.bytes) as {run:string;approvalSha256:string};
    requireSite(active.sha===spec.archiveSha256 && active.manifestSha256===record.approval.manifestSha256 && marker.run===run &&
      marker.approvalSha256===sha(canonicalJson(record.approval)) && pkg===v.installedRoot &&
      (site.role==='hub'?await verifyLocalPublishedStage(site,stage,pkg,sha(active.bytes)):await verifyLocalApprovedCopy(site,stage,pkg,active.bytes)).ok,'apply-publication');
    const shim=installedBytes(v.shim.path,1048576);
    requireSite(v.shim.sha256===sha(inertNotice(run)) && (adopted?sha(shim)===publication.shimSha256:shim.equals(inertNotice(run))),'apply-installed-shim');
    for(const pin of [v.service,v.launcher,v.node])requireSite(sha(installedBytes(pin.path))===pin.sha256,'apply-installed-pin');
    requireSite(sha(privateBytes(v.settings.path,4*1048576))===v.settings.sha256,'apply-settings');
    return {mode:admission.mode,digest:sha(active.bytes)};
  }
  const before=await checkPublished();
  const {prior,journal}=publication.inhibition;
  requireSite(journal && prior.from.run===run && journal.from.run===run,'apply-inhibition');
  if(before.mode==='closed')requireMigrationRestarters(await checkLedgerInhibition(site,prior,journal,publication.route,reserveObservation(site,journal.from)));
  const sample=await observeProcesses(site);
  const homes=sample.rows.map(row=>{
    const saved=record.sessions.find(s=>s.home.sessionId===row.home?.sessionId);
    requireSite(saved && row.home && row.process.kind==='live' && row.home.owner?.pid===row.process.pid && row.home.owner.birth===row.process.birth &&
      row.home.machine===machine && row.home.epoch===saved.home.epoch,'apply-owner');
    return {...row.home,role:saved.home.role};
  });
  const floor=record.snapshot.safetyBytes;
  requireSite(floor && Number.isSafeInteger(floor) && floor>0 && sample.boot===receipt.boot && sample.unknown===0 && !sample.rosterProblems?.length,'apply-census');
  const reserved=[site.root,v.installedRoot,site.agentDir].every(dir=>{
    const fs=statfsSync(dir,{bigint:true});return fs.bavail*fs.bsize>=BigInt(floor);
  });
  const busy:Array<SiteReadiness['busy'][number]>=[...sample.busy];
  for(const row of sample.rows)if(row.presence.turn?.active && row.presence.sessionId)busy.push({session:row.presence.sessionId,kind:'turn',ageMs:Math.max(0,Date.now()-row.presence.turn.since)});
  const stopped=record.sessions.every(s=>state.targets.find(t=>t.target===machine)?.history.some(e=>e.intent.step==='stop' && e.intent.session===s.home.sessionId && e.result?.kind==='success'));
  requireSite(stopped && canonicalJson(before)===canonicalJson(await checkPublished()),'apply-publication-drift');
  await current();
  return {machine,specSha256:state.specSha256,workerSha256:q.workerSha256,settingsSha256:v.settings.sha256,authoritySha256:spec.authoritySha256,
    scopeSha256:spec.scopeSha256,revision:state.revision,at:Date.now(),stage:null,homes,busy,reserved,compatible:sample.unknown===0,
    inhibited:before.mode==='closed',routerHandoff:stopped && !homes.some(h=>h.role==='router'),reloadDrain:!busy.length && stopped};
}
