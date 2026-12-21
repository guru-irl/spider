import {lstatSync} from 'node:fs';
import type {Journal,Operation} from './contracts';
import {privateBytes,publishEvidence} from './fleet-observe';
import {artifactPath,canonicalJson,encodeRequest,strictFleetJson,type Request,type Site} from './deploy-wire';
import {requireSite,sha} from './deploy-site-physical';
import {isMachineId} from './machine-id';
import type {RestartInputs} from './deploy-supervisor';

const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
type Entry=ReturnType<Journal['read']>[number];

/** Direct terminal.run has no hc child. The only successful path is one
 * attempt, its core selection and the correlated terminal reply. */
export function recoveryJournal(site:Site,q:Request,inputs:RestartInputs):Journal {
  const file=(name:string)=>artifactPath(site,q.run,q.action,'act',name);
  const session=inputs.sessions.find(s=>s.home.sessionId===q.session);
  const request=encodeRequest(q);
  requireSite(q.role==='act' && q.step==='restart' && q.target===site.machine && session && inputs.strict==='migration' &&
    q.inputsSha256===sha(encode(inputs)) && privateBytes(file('request.json'),65536).equals(request),'launch-journal');
  const operation:Operation={id:q.action,kind:'exact-session-launch',machineId:site.machine,expectedEpoch:session.home.epoch,args:{sessionId:q.session!}};
  const begin=file('exact-begin.json'),header=encode({request:sha(request),operation});
  const names=['exact-attempt','exact-core','exact-terminal'];
  function entry(index:number,row:Entry,prior:string){
    const {action,result}=row;
    requireSite(action===names[index] && (index===0?isMachineId(result.attemptId):index===1?result.coreId===inputs.core.coreId:
      typeof result.terminalId==='string' && /^[\w-]{1,64}$/.test(result.terminalId)),'launch-journal');
    return encode({action,result,prior});
  }
  function read(id:string){
    requireSite(id===operation.id && privateBytes(begin,65536).equals(header),'launch-journal');
    let prior=sha(header);
    const rows:Entry[]=[];
    for(const [index] of names.entries()){
      const path=file(`exact-${index}.json`);
      if(!lstatSync(path,{throwIfNoEntry:false}))continue;
      const data=privateBytes(path,65536),{action,result}=strictFleetJson(data) as Entry;
      requireSite(index===rows.length && data.equals(entry(index,{action,result},prior)),'launch-journal');
      prior=sha(data);rows.push({action,result});
    }
    return {rows,prior};
  }
  return {
    begin(op){
      requireSite(encode(op).equals(encode(operation)),'launch-journal');
      if(lstatSync(begin,{throwIfNoEntry:false})){
        const {rows}=read(op.id);
        return {kind:rows.length===names.length?'done':'pending',result:null};
      }
      publishEvidence(begin,header);return {kind:'new',result:null};
    },
    record(id,action,result){
      const {rows,prior}=read(id);
      publishEvidence(file(`exact-${rows.length}.json`),entry(rows.length,{action,result},prior));
    },
    read(id){return read(id).rows;},
  };
}
