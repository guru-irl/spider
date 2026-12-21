import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {privateBytes,publishEvidence} from './fleet-observe';
import {canonicalJson,encodeRequest,parseRequest,type Request} from './deploy-wire';

type LaunchDecision={arm():void;send():void;retire():'never-started'|'possible'};
/** Arm only after creating the remote or local slot exclusively. Older, unarmed slots cannot prove absence. */
export function childLaunch(root:string,request:Request):LaunchDecision {
  const bytes=encodeRequest(request),q=parseRequest(bytes);
  if(q.parent===q.run || q.step!=='prepare') throw Error('child-launch-invalid');
  const slot=q.role==='act'?'act':`observe-${q.nonce.replaceAll('-','')}`;
  const base=join(root,'roam/deploy/runs',q.run,`${q.action}.${slot}`);
  const armed=`${base}.armed`,decision=`${base}.launch`;
  const sent=Buffer.from(canonicalJson({q,decision:'send'}));
  const retired=Buffer.from(canonicalJson({q,decision:'retire'}));
  function requireArmed(){
    if(!privateBytes(armed,65536).equals(bytes)) throw Error('child-launch-conflict');
  }
  return {
    arm(){publishEvidence(armed,bytes);},
    send(){requireArmed();publishEvidence(decision,sent);},
    retire(){
      if(!lstatSync(armed,{throwIfNoEntry:false})) return 'possible';
      requireArmed();
      if(!lstatSync(decision,{throwIfNoEntry:false})) {
        try {publishEvidence(decision,retired);}
        catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;}
      }
      const saved=privateBytes(decision,65536);
      if(saved.equals(retired)) return 'never-started';
      if(saved.equals(sent)) return 'possible';
      throw Error('child-launch-conflict');
    },
  };
}
