import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {privateBytes} from './fleet-observe';
import {captureLegacyShim,inertNotice} from './deploy-legacy-shim';
import {artifactPath,canonicalJson,strictFleetJson,type Request,type Site} from './deploy-wire';
import type {InstallInputs} from './deploy-box';
import type {RetainedSite} from './deploy-site-record';
import type {LegacyPublication} from './deploy-ledger-publication';
import type {MigrationState} from './fleet-migration';
import type {ApplyIntent} from './deploy-ledger-intent';

export type MigrationInstall={record:RetainedSite;publication:LegacyPublication};
export type MigrationShim={inert:Buffer;successor:Buffer};
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function requireLatch(ok:unknown):asserts ok {if(!ok)throw Error('migration-install-latch');}

/** The first cohort write and the local committed conversion must both survive replay. */
export function requireConverted(state:MigrationState,machine:string):void {
  const {spec,progress,firstApply,children}=state;
  const latch=(state as MigrationState & {applyIntent?:ApplyIntent}).applyIntent;
  const conversion=state.roots.find(r=>r.intent.step==='convert' && r.result?.kind==='success');
  requireLatch(spec.cut.mode==='apply' && spec.cut.id==='ledger-v15' && spec.cut.attempt===spec.run &&
    state.outcome==='active' && firstApply && latch && progress.converted && conversion &&
    latch.child.parent===conversion.intent.action && latch.child.target===firstApply.machine &&
    firstApply.ref.from.run===spec.run && isDeepStrictEqual(firstApply.ref,latch.firstApply));
  const writes=children.filter(c=>c.parent===conversion.intent.action && c.step==='convert');
  const first=writes.find(c=>c.verb==='db:apply');
  requireLatch(first && first.target===firstApply.machine && isDeepStrictEqual(first.document,firstApply) &&
    writes.every(c=>c.result?.outcome==='success') && writes.some(c=>c.target===machine && c.verb==='db:apply') &&
    writes.some(c=>c.target===machine && c.verb==='db:committed'));
}

/** A hold is not a service permit. It is valid only for the in-flight
 * conversion that already reserved the first database write. */
export function containmentRoot(state:MigrationState):string {
  const roots=state.roots.filter(r=>r.intent.step==='convert' && !r.result);
  requireLatch(state.spec.cut.mode==='apply' && state.outcome==='active' && !state.progress.converted && !state.progress.ready &&
    state.firstApply && state.applyIntent && roots.length===1 && roots[0].intent.action===state.applyIntent.child.parent &&
    !state.events.some(e=>e.kind==='revoke-permits'));
  return roots[0].intent.action;
}

/** Installation does not issue a second stop receipt. The activation barrier
 * must resample the original stopped set, never an install or verify action. */
export function coldOrigin(state:MigrationState,machine:string):MigrationState['targets'][number]['history'][number]{
  const history=state.targets.find(t=>t.target===machine)?.history;
  let last=history?.at(-1);
  if(last?.intent.step==='verify'){
    const install=history?.at(-2);
    if(last.result?.kind!=='success' || install?.intent.step!=='install' || install.result?.kind!=='success' || state.progress.ready)
      throw Error('trial-cold-origin');
    requireConverted(state,machine);
    last=history?.at(-3);
  }
  if(!last || last.result?.kind!=='success' || !(last.intent.step==='stop' ||
      last.intent.step==='pause' && !state.spec.homes.some(home=>home.machine===machine)))throw Error('trial-cold-origin');
  return last;
}

/** Called before any preparation, and again at the journal and publication boundaries. */
export async function migrationShim(site:Site,q:Request,input:InstallInputs,authority?:MigrationInstall):Promise<MigrationShim|undefined>{
  if(input.strictness==='compatible')return undefined;
  requireLatch(input.strictness==='migration' && authority && q.role==='act' && q.step==='install' && q.verb==='install' && q.target===site.machine);
  const {record,publication}=authority,head=await record.current();
  requireConverted(head,site.machine);
  const row=head.targets.find(t=>t.target===site.machine)?.history.at(-1);
  requireLatch(record.run===q.run && site.root===record.site.root && site.agentDir===record.site.agentDir && site.machine===record.site.machine &&
    site.runDir===record.site.runDir && site.role===record.site.role && head.spec.run===q.run && head.specSha256===q.specSha256 &&
    head.revision===record.state.revision && head.spec.workers[site.machine]===q.workerSha256 && head.spec.archiveSha256===input.archiveSha256 &&
    head.spec.cut.old[site.machine]===input.before.tree && input.before.shim===record.snapshot.loaderSha256 &&
    row && row.intent.action===q.action && row.intent.step==='install' && row.revision===q.revision && row.ordinal===q.ordinal &&
    (!row.result || row.result.kind==='observe') && row.inputsSha256===q.inputsSha256 && q.inputsSha256 && input.inhibition.journal);
  const raw=privateBytes(artifactPath(site,q.run,q.action,'inputs','inputs.json'),1048576);
  const doc=strictFleetJson(raw) as {publication:InstallInputs};
  requireLatch(hash(raw)===q.inputsSha256 && canonicalJson(doc.publication)===canonicalJson(input));
  const pin=await publication.inert(site,q),prior=await publication.prior(site,q),{from,artifact}=pin.successor;
  const inert=inertNotice(q.run);
  requireLatch(prior.sha===input.before.tree && isDeepStrictEqual(prior.tree,input.priorTree) && pin.bytes.equals(inert) && pin.sha256===hash(inert) &&
    captureLegacyShim(join(site.agentDir,'extensions/spider.ts')).bytes.equals(inert) && from.run===q.run && artifact.sha256===input.shimSha256);
  const successor=privateBytes(artifactPath(site,from.run,from.action,from.slot,artifact.name),256*1024);
  requireLatch(successor.length===artifact.bytes && hash(successor)===input.shimSha256 && !successor.equals(inert));
  return {inert,successor};
}
