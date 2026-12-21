import {readInputs} from './deploy-action';
import {requireChildIntent} from './deploy-ledger-grant';
import {backup,backupIndex,candidatePorts,verifyBackupSet,type Cold} from './deploy-ledger-backup';
import type {PrepPorts} from './deploy-ledger-prepare';
import type {RetainedSite} from './deploy-site-record';
import {requireSite,sha} from './deploy-site-physical';
import {artifactPath,canonicalJson,parseReceipt,type Provider,type Request,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';

type Local=Pick<PrepPorts,'backup'|'backupResult'|'backupPorts'|'verify'>;
type Generation='A'|'B';
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);

export function siteBackups(record:RetainedSite,cold:Cold):{local:Local;pins:Record<'pin:backup-a'|'pin:backup-b',Provider>}{
  const {site,state,run}=record;
  function origin(target:Site,generation:Generation){
    const verb=generation==='A'?'db:backup-a':'db:backup-b';
    const matches=state.children.filter(c=>c.target===site.machine && c.step==='prepare' && c.verb===verb);
    const child=matches[0];
    requireSite(same(target,site) && matches.length===1 && child,'backup-origin');
    return {child,from:{run,action:child.action,slot:'act'}};
  }
  const local:Local={verify:verifyBackupSet,
    async backup(target,inventory,generation,ports,at){
      const {child,from}=origin(target,generation);
      requireSite(!child.result && same(at,from),'backup-origin');
      await record.current();
      const result=await backup(target,inventory,generation,candidatePorts(target,from,generation,ports.cold,'capture'),at);
      await record.current();return result;
    },
    backupPorts:{cold,async pin(target,generation,digest){
      const {child,from}=origin(target,generation);
      requireSite(!child.result || child.result.outcome==='success' && same(child.result.pin.ref.from,from) &&
        child.result.pin.ref.artifact.sha256===digest,'backup-origin');
      await record.current();
      return candidatePorts(target,from,generation,cold,'readback').pin(target,generation,digest);
    }},
    async backupResult(target,q){
      requireChildIntent(q);
      const {child,from}=origin(target,q.verb==='db:backup-a'?'A':'B');
      requireSite(q.role==='observe' && child.action===q.action && child.verb===q.verb,'backup-origin');
      const receipt=parseReceipt(privateBytes(artifactPath(site,run,q.action,'act','receipt.json'),65536));
      const artifact=receipt.artifacts.find(a=>a.name==='backup.json');
      requireSite(artifact && receipt.run===run && receipt.role==='act' && receipt.outcome==='success' && receipt.nonce===child.nonce &&
        receipt.machine===site.machine && receipt.action===child.action && receipt.workerSha256===child.worker,'backup-receipt');
      return {from,artifact};
    },
  };
  function provider(generation:Generation):Provider {
    const name='backup-index.json';
    async function publication(target:Site,q:Request){
      requireChildIntent(q);
      requireSite(same(site,target) && q.target===state.spec.hub && q.run===run && q.step==='prepare' &&
        q.verb===(generation==='A'?'pin:backup-a':'pin:backup-b'),'backup-publication');
      await record.current();
      const at={run,action:q.action,slot:q.role==='act'?'act':`observe-${q.nonce.replaceAll('-','')}`};
      await cold(site,at);
      const bytes=Buffer.from(canonicalJson(readInputs(site,q,value=>backupIndex(site,state,q.parent,generation,value))));
      await record.current();
      return {bytes,file:artifactPath(site,run,q.action,'act',name)};
    }
    return {async act(target,q){
      requireSite(q.role==='act','backup-role');
      const {file,bytes}=await publication(target,q);
      publishEvidence(file,bytes);
      requireSite(privateBytes(file,1048576).equals(bytes),'backup-publication');
      return {name,bytes:bytes.length,sha256:sha(bytes)};
    },async observe(target,q,nonce){
      requireSite(q.role==='observe' && q.nonce===nonce,'backup-role');
      const {file,bytes}=await publication(target,q);
      requireSite(privateBytes(file,1048576).equals(bytes),'backup-publication');
      const outputSha256=sha(bytes);
      return {target:site.machine,action:q.action,job:nonce,at:Date.now(),facts:{outputSha256},digest:outputSha256};
    }};
  }
  return {local,pins:{'pin:backup-a':provider('A'),'pin:backup-b':provider('B')}};
}
