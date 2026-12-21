import {join} from 'node:path';
import {privateBytes,publishEvidence} from './fleet-observe';
import {artifactPath,canonicalJson,strictFleetJson,type TrialRequest,type Artifact} from './deploy-wire';
import {localReplacementFiles,type InstallInputs} from './deploy-box';
import {inertNotice} from './deploy-legacy-shim';
import {requireConverted} from './deploy-migration-install';
import {type LoaderExclusion} from './deploy-loader-exclusion';
import {sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';

function check(ok:unknown):asserts ok {if(!ok)throw Error('migration-adoption');}

/** A replay may encounter the exact pinned successor, never a third shim. */
export async function activateMigrationShim(record:RetainedSite,q:TrialRequest,root:string,
  readSuccessor:(input:InstallInputs,install:string)=>Promise<Buffer>,exclusion:(input:InstallInputs)=>Promise<LoaderExclusion>):Promise<Artifact>{
  const {site,run,state}=record;
  const authorize=async()=>{
    const head=await record.current();
    requireConverted(head,site.machine);
    const history=head.targets.find(t=>t.target===site.machine)?.history;
    const ready=head.roots.find(r=>r.intent.action===root && r.intent.step==='ready');
    check(q.verb==='activate' && q.run===run && q.slot==='act' && ready && !ready.result && ready.intent.target===head.spec.hub &&
      head.revision===state.revision && !head.progress.ready && head.spec.run===run && head.specSha256===state.specSha256 &&
      !head.events.some(e=>e.kind==='revoke-permits') && head.targets.every(t=>t.history.at(-1)?.intent.step==='verify' && t.history.at(-1)?.result?.kind==='success'));
    const installs=history?.filter(row=>row.intent.step==='install' && row.result?.kind==='success');
    check(installs?.length===1);
    const entry=installs[0],raw=privateBytes(artifactPath(site,run,entry.intent.action,'inputs','inputs.json'),1048576);
    check(sha(raw)===entry.inputsSha256);
    const {publication}=strictFleetJson(raw) as {publication:InstallInputs};
    check(publication.strictness==='migration' && publication.archiveSha256===head.spec.archiveSha256);
    return {publication,install:entry.intent.action};
  };
  const {publication:input,install}=await authorize(),next=await readSuccessor(input,install),inert=inertNotice(run).toString('base64');
  check(sha(next)===input.shimSha256 && !next.equals(inertNotice(run)));
  const after=next.toString('base64');
  const files=localReplacementFiles({shim:{path:join(site.agentDir,'extensions/spider.ts'),kind:'file',mode:0o600}});
  const before=await files.read('shim');
  check(before===inert || before===after);
  const proof=await exclusion(input);
  const name='loader-exclusion.json',path=artifactPath(site,run,q.action,q.slot,name);
  const data=Buffer.from(canonicalJson({version:1,run,root,action:q.action,install,machine:site.machine,specSha256:state.specSha256,
    revision:state.revision,successorSha256:input.shimSha256,loaderExclusion:proof}));
  if(before===inert){
    publishEvidence(path,data);
    const staged=await files.prepare('shim',before,after);
    try {
      check((await authorize()).publication.shimSha256===input.shimSha256 && privateBytes(path,65536).equals(data));
      check(canonicalJson(await exclusion(input))===canonicalJson(proof));
      staged.commit();
    } finally {staged.abort();}
  }
  check((await authorize()).publication.shimSha256===input.shimSha256 && await files.read('shim')===after && privateBytes(path,65536).equals(data));
  return {name,bytes:data.length,sha256:sha(data)};
}
