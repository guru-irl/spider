import {loadHerdrConfig} from './host-config';
import {join} from 'node:path';
import {privateBytes} from './fleet-observe';
import {captureWriters,type WriterSnapshot} from './deploy-writer-enrollment';
import {journalWriterEnrollment} from './deploy-ledger-site-evidence';
import {observeLedgerWriters,writerIO,type StrictSnapshot} from './deploy-ledger-writers';
import {canonicalJson,strictFleetJson,type Job,type Session,type Site} from './deploy-wire';
import type {RetainedSite} from './deploy-site-record';
import type {PreStopScope} from './deploy-trial-authority';
import {installedBytes,sha} from './deploy-site-physical';

type Owner={pid:number;birth:string};
function check(ok:unknown):asserts ok {if(!ok)throw Error('published-writer-unverified');}
/** captureWriters classifies the physical tree. Only the bound launches,
 * the ready service and the verified release broker can change identity. */
export function publishedWriterPins(prior:WriterSnapshot,live:WriterSnapshot,owners:readonly Owner[],service:Owner,
    marker:unknown,brokerSha256:string,scope:{former:PreStopScope['former'];authority:Pick<PreStopScope['authority'],'formerWritersSha256'>}):WriterSnapshot['pins']{
  check(prior.formerWritersSha256===scope.authority.formerWritersSha256 && live.formerWritersSha256===sha(canonicalJson(scope.former)) &&
    new Set(live.pins.map(p=>p.pid)).size===live.pins.length &&
    live.pins.filter(p=>p.role==='owner').length===owners.length && live.pins.filter(p=>p.role==='service').length===1 &&
    live.pins.filter(p=>p.role==='broker').length<=1 && new Set(owners.map(p=>p.pid)).size===owners.length);
  const matches=(a:Owner,b:Owner)=>a.pid===b.pid && a.birth===b.birth;
  const unused=new Set(prior.pins);
  for(const pin of live.pins){
    check(!prior.pins.some(old=>old.pid===pin.pid));
    const old=[...unused].find(p=>p.role===pin.role && p.path===pin.path && p.executable===pin.executable && p.uid===pin.uid && p.boot===pin.boot &&
      (pin.role!=='child' || p.argvSha256===pin.argvSha256 && p.child && p.child.session===pin.child?.session && p.child.kind===pin.child.kind &&
        (p.child.kind!=='herdr-events' || pin.child.kind==='herdr-events' && p.child.clientSha256===pin.child.clientSha256)));
    check(old && unused.delete(old));
    switch(pin.role){
      case 'owner':check(owners.some(owner=>matches(owner,pin)));break;
      case 'service':check(matches(pin,service));break;
      case 'broker':check(owners.length && canonicalJson(marker)===canonicalJson({version:1,pid:pin.pid,birth:pin.birth,boot:pin.boot,sha256:brokerSha256}));break;
      case 'child':check(pin.child);break;
      default:throw Error('published-writer-unverified');
    }
  }
  return live.pins;
}
export async function publishedWriters(record:RetainedSite,site:Site,basis:PreStopScope,rows:Session[],adopted:Session[],job:Job,
    packageDir:string,brokerSha256:string,preparing?:{session:string;action:string}):Promise<StrictSnapshot>{
  const {state,snapshot}=record,owners=adopted.map(s=>{check(s.home.owner);return s.home.owner;});
  const fresh={...basis,former:await basis.reobserve()};
  const enrollment=journalWriterEnrollment(record.discovery.roots,async(head,target)=>{
    const frame=await record.writers(head,target);
    check(job.active && job.pid && job.birth);
    const service=frame.pins.find(p=>p.role==='service');check(service);
    const {node,nodeSha256}=record.install.handler;
    const current=await captureWriters(site,{sessions:adopted,jobs:[job],packageDir,
      herdr:{binary:loadHerdrConfig(site.root).core.binary,node:{path:node,sha256:nodeSha256}}},record.discovery.roots,service.boot);
    let marker:unknown=null;
    if(current.pins.some(p=>p.role==='broker')){
      check(sha(installedBytes(join(packageDir,'dist/intercom/broker.mjs')))===brokerSha256);
      marker=strictFleetJson(privateBytes(join(site.agentDir,'intercom/broker-build.json'),4096));
    }
    const pins=publishedWriterPins(snapshot.writers,current,owners,job,marker,brokerSha256,fresh);
    return {...frame,pins};
  },'apply');
  const io=writerIO(site,async input=>({pins:await enrollment.pins(state,site,input),residents:rows.flatMap(s=>s.kind==='resident'?
    [{session:s.home.sessionId,machine:site.machine,root:s.cwd,file:s.file}]:[])}),enrollment.roots,fresh);
  const result=await observeLedgerWriters(site,rows,fresh,io,{preparing});
  check(!result.unknown && result.rows.length===adopted.length);
  return result;
}
