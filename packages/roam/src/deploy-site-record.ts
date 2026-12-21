import {join,relative} from 'node:path';
import {realpathSync} from 'node:fs';
import {parseApproval} from './deploy-release';
import {parseScopeDocument} from './deploy-cut-approval';
import {canonicalJson,parseSession,type Site} from './deploy-wire';
import {readSiteSnapshot} from './deploy-snapshot';
import {sessionDigest} from './deploy-preflight';
import {readSiteDocument,requireSite,sha,type InstalledPin} from './deploy-site-physical';
import {replayMigration,trialView,requireApplyState,validMigrationSpec,type MigrationPorts,type MigrationState,type Pin} from './fleet-migration';
import type {DiscoveryScope} from './deploy-ledger-sources';
import type {LedgerObservation} from './deploy-ledger-managers';
import type {PinnedCoreRoute} from './deploy-inhibit';

export type TrialHead={seq:number;prev:string|null;digest:string};
export type TrialApproval={spec:unknown;documents:Record<string,unknown>};
export type TrialLog=TrialHead & {approvedSha256:string;log:unknown;documents:Record<string,unknown>};
export type SiteAuthority={expectedHead:string;ports:MigrationPorts};
/** Delivery owns sequence serialization. Never accept a log or spec from the job. */
export function siteAuthority(site:Site,run:string,expectedHead:string):{approved:unknown;log:unknown;seq:number;digest:string;document<T>(name:string):T}{
  const {digest,...body}=readSiteDocument(site,run,'log') as TrialLog;
  requireSite(digest===expectedHead && sha(canonicalJson(body))===digest && Number.isSafeInteger(body.seq) && body.seq>=0 &&
    (body.seq===0?body.prev===null:typeof body.prev==='string' && /^[a-f0-9]{64}$/.test(body.prev) && body.prev!==digest) &&
    typeof body.approvedSha256==='string' && /^[a-f0-9]{64}$/.test(body.approvedSha256),'head-mismatch');
  const approved=readSiteDocument(site,run,'approved',body.approvedSha256) as TrialApproval;
  const fixed=['apply','approval','scope','sessions','manifest','managers','roots','installed','readiness','shim'];
  requireSite(approved?.documents && body.documents && !Object.keys(body.documents).some(k=>fixed.includes(k)||Object.hasOwn(approved.documents,k)),'head-conflict');
  const documents={...approved.documents,...body.documents};
  function document<T>(name:string):T {
    requireSite(Object.hasOwn(documents,name) && documents[name]!=null,`${name}-missing`);
    return structuredClone(documents[name]) as T;
  }
  return {approved:approved.spec,log:body.log,seq:body.seq,digest,document};
}
export type ManagerEnrollment=Pick<LedgerObservation,'expected'|'owner'> & {route:PinnedCoreRoute};
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
export async function retainedSite(site:Site,run:string,authority:SiteAuthority,purpose:'work'|'no-change'='work'):Promise<RetainedSite>{
  const head=siteAuthority(site,run,authority.expectedHead),{approved,document}=head;
  requireSite(validMigrationSpec(approved) && approved.run===run && approved.cut.attempt===run && approved.snapshots &&
    approved.retirement===1 && approved.machines.includes(site.machine) && (approved.hub===site.machine)===(site.role==='hub'),'approved-invalid');
  const raw=head.log,ports=authority.ports;
  const state=replayMigration(raw,approved,ports);
  if (approved.cut.mode==='trial') trialView(state);else requireApplyState(state);
  requireSite((state.outcome==='active' || purpose==='no-change' && !state.roots.length) && (!state.firstApply || state.applyIntent && purpose==='work'),'journal-stale');
  async function current(){
    const fresh=siteAuthority(site,run,head.digest);
    requireSite(fresh.seq===head.seq && same(fresh.approved,state.spec),'journal-stale');
    return replayMigration(fresh.log,state.spec,ports);
  }
  const {cut}=approved;
  const approval=parseApproval(document('approval'),approved.archiveSha256);
  const scope=parseScopeDocument(document('scope'));
  requireSite(sha(canonicalJson(approval))===cut.approval && sha(canonicalJson(scope))===cut.scope && approval.attempt===run && approval.hub===approved.hub && approved.authoritySha256===cut.approval &&
    approved.scopeSha256===cut.scope && scope.release===cut.release && scope.helper===cut.helper && scope.policy===cut.policy && same(scope.old,cut.old) &&
    same(scope.window,cut.window) && same(scope.cohort.map(m=>m.id).sort(),[...approved.machines].sort()),'scope-mismatch');
  if (cut.mode==='apply') {
    const {trial,marker,migration,operation}=document<import('./deploy-compose').ApplyAuthority>('apply');
    const before=trial.cut,prior={...approval,attempt:before.attempt};
    requireSite(operation==='migration' && migration.mode==='apply' && migration.scopeSha256===cut.scope &&
      migration.environment===cut.environment && same(migration.window,cut.window) && sha(canonicalJson(trial.context))===migration.contextSha256 &&
      same(marker,{version:1,attempt:run,archiveSha256:approved.archiveSha256}) && trial.archive===approved.archiveSha256 &&
      before.mode==='trial' && before.attempt!==run && before.approval===sha(canonicalJson(prior)) && before.environment===cut.environment &&
      before.window.end<=cut.window.start && before.scope===sha(canonicalJson(trial.scope)) && same({...trial.scope,window:cut.window},scope) &&
      trial.receipt.from.run===before.attempt && trial.receipt.from.slot==='act' && trial.receipt.artifact.name==='trial.json' &&
      /^[0-9a-f]{64}$/.test(trial.receipt.artifact.sha256),'apply-trial-missing');
  }
  const snapshot=readSiteSnapshot(site,approved.snapshots[site.machine],approved.cutPin.sha256,approved.workers[site.machine]);
  requireSite('deployPolicySha256' in snapshot && snapshot.deployPolicySha256===cut.policy,'snapshot-policy');
  for(const key of ['managers','roots','installed','readiness','shim'] as const)
    requireSite(snapshot[key] && same(snapshot[key],document(key)),'snapshot-documents');
  const managers=document<ManagerEnrollment>('managers');
  const core=scope.cohort.find(m=>m.id===site.machine)?.core;
  requireSite(managers.route?.coreId===core && !!core && (site.role==='hub' || approval.peers.some(p=>p.uuid===site.machine && p.core===core)),'core-mismatch');
  const sessions=document<unknown[]>('sessions').map(parseSession);
  requireSite(sessionDigest(sessions)===snapshot.rosterSha256 && same(sessions.map(s=>s.home),approved.homes.filter(h=>h.machine===site.machine)) &&
    sessions.every(s=>s.core===core) && snapshot.settingsSha256===approved.settings[site.machine],'sessions-mismatch');
  const discovery=document<DiscoveryScope>('roots');
  requireSite(Array.isArray(discovery.roots) && discovery.roots.includes(site.root) && discovery.roots.includes(site.agentDir) &&
    Array.isArray(discovery.transcriptRoots) && Array.isArray(discovery.formerWriters) && Array.isArray(discovery.state) &&
    [...discovery.roots,...discovery.transcriptRoots].every(p=>p!=='/' && realpathSync(p)===p) &&
    sessions.every(s=>discovery.transcriptRoots.some(root=>!relative(root,s.file).startsWith('..'))),'roots-mismatch');
  const install=document<InstalledPin>('installed');
  requireSite(install.treeSha256===cut.old[site.machine],'tree-mismatch');
  const manifest=Buffer.from(document<string>('manifest'),'utf8');
  requireSite(sha(manifest)===approval.manifestSha256,'manifest-mismatch');
  const stage=join(site.root,'roam/deploy/staged',approved.archiveSha256,'package');
  async function writers(s:MigrationState,target:Site):Promise<Pin>{
    await current();
    requireSite(s.specSha256===state.specSha256 && s.revision===state.revision && target.machine===site.machine,'writer-head');
    const pin=document<Pin>('writer-authority');
    requireSite(pin.machine===site.machine && pin.ref.from.run===run && pin.ref.artifact.name==='writer-authority.json','writer-authority-mismatch');
    return pin;
  }
  return {site,run,head,approved,ports,raw,state,current,document,approval,scope,snapshot,managers,sessions,discovery,install,stage,manifest,writers};
}
export type RetainedSite={
  site:Site;run:string;head:ReturnType<typeof siteAuthority>;approved:MigrationState['spec'];ports:MigrationPorts;raw:unknown;
  state:MigrationState;current():Promise<MigrationState>;document<T>(name:string):T;
  approval:ReturnType<typeof parseApproval>;scope:ReturnType<typeof parseScopeDocument>;snapshot:ReturnType<typeof readSiteSnapshot>;
  managers:ManagerEnrollment;sessions:ReturnType<typeof parseSession>[];discovery:DiscoveryScope;install:InstalledPin;
  stage:string;manifest:Buffer;writers(state:MigrationState,target:Site):Promise<Pin>;
};
