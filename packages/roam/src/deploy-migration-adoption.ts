import {join} from 'node:path';
import {privateBytes} from './fleet-observe';
import {artifactPath,strictFleetJson,type Request} from './deploy-wire';
import {localReplacementFiles,type InstallInputs} from './deploy-box';
import {inertNotice} from './deploy-legacy-shim';
import {requireConverted} from './deploy-migration-install';
import {sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';

function check(ok:unknown):asserts ok {if(!ok)throw Error('migration-adoption');}

/** A replay may encounter the exact pinned successor, never a third shim. */
export async function activateMigrationShim(record:RetainedSite,q:Request,readSuccessor:(input:InstallInputs)=>Promise<Buffer>):Promise<void>{
  const {site,run,state}=record;
  const authorize=async()=>{
    const head=await record.current();
    requireConverted(head,site.machine);
    const history=head.targets.find(t=>t.target===site.machine)?.history,action=history?.at(-1);
    check(head.revision===state.revision && head.progress.ready && head.spec.run===run && head.specSha256===q.specSha256 &&
      q.run===run && q.target===site.machine && q.workerSha256===head.spec.workers[site.machine] && q.role==='act' &&
      q.step==='adoption' && q.verb==='adoption' && action && !action.result && action.intent.step==='adoption' &&
      action.intent.action===q.action && action.revision===q.revision && action.nonce===q.nonce && action.ordinal===q.ordinal && action.inputsSha256===q.inputsSha256);
    const installs=history?.filter(row=>row.intent.step==='install' && row.result?.kind==='success');
    check(installs?.length===1);
    const entry=installs[0],raw=privateBytes(artifactPath(site,run,entry.intent.action,'inputs','inputs.json'),1048576);
    check(sha(raw)===entry.inputsSha256);
    const {publication}=strictFleetJson(raw) as {publication:InstallInputs};
    check(publication.strictness==='migration' && publication.archiveSha256===head.spec.archiveSha256);
    return publication;
  };
  const input=await authorize(),next=await readSuccessor(input),inert=inertNotice(run).toString('base64');
  check(sha(next)===input.shimSha256 && !next.equals(inertNotice(run)));
  const after=next.toString('base64');
  const files=localReplacementFiles({shim:{path:join(site.agentDir,'extensions/spider.ts'),kind:'file',mode:0o600}});
  const before=await files.read('shim');
  check(before===inert || before===after);
  if(before===inert){
    const staged=await files.prepare('shim',before,after);
    try {check((await authorize()).shimSha256===input.shimSha256);staged.commit();} finally {staged.abort();}
  }
  check((await authorize()).shimSha256===input.shimSha256 && await files.read('shim')===after);
}
