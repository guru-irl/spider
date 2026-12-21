import {AsyncLocalStorage} from 'node:async_hooks';
import {artifactPath,canonicalJson,type Request,type Site,type TrialRequest} from './deploy-wire';
import {privateBytes} from './fleet-observe';

const active=new AsyncLocalStorage<{run:string;action:string;slot:string;request:string}>();

/** Enter only after the job entry has verified the request and published its started record. */
export function withStartedWorker<T>(q:Request|TrialRequest,slot:string,work:()=>T):T {
  return active.run({run:q.run,action:q.action,slot,request:canonicalJson(q)},work);
}

export function startedWorker(site:Site,run:string,pid:number,birth:string):boolean {
  const job=active.getStore();
  if(pid!==process.pid || !job || job.run!==run)return false;
  const read=(name:string)=>privateBytes(artifactPath(site,run,job.action,job.slot,name),65536);
  return read('request.json').equals(Buffer.from(job.request)) && read('started.json').equals(Buffer.from(canonicalJson({pid,birth})));
}
