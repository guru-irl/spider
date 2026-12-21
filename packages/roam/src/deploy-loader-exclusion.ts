import {readAdmission} from './deploy-admission';
import {artifactPath,canonicalJson,parseReceipt,parseRequest,type Site,type Stage} from './deploy-wire';
import {privateBytes} from './fleet-observe';
import {ledgerPlatform} from './deploy-ledger-descriptors';
import {deployExecutable,parseWriterTable} from './deploy-ledger-writers';
import {startedWorker} from './deploy-started-worker';
import {checkLedgerInhibition} from './deploy-ledger-restarters';
import {readRestarterInventory,shellExclusion,requireMigrationRestarters} from './deploy-inhibit';
import {reserveObservation} from './deploy-site-fence';
import {sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';
import type {InstallInputs} from './deploy-box';

type Stop={session:string;receiptSha256:string};
type Census={boot:string;worker:{pid:number;birth:string};processes:readonly {pid:number;command:string}[]};
export type ExclusionReads={
  admission():ReturnType<typeof readAdmission>;
  stops():Stop[];
  restarters():Promise<string|null>;
  census():Promise<Census>;
};
export type LoaderExclusion={admissionGeneration:number;stopReceiptsSha256:string;censusSha256:string;restartersSha256:string};
const digest=(value:unknown)=>sha(canonicalJson(value));
function check(ok:unknown):asserts ok {if(!ok)throw Error('loader-exclusion');}

export async function observeLoaderExclusion(run:string,generation:number,sessions:readonly string[],io:ExclusionReads):Promise<LoaderExclusion>{
  async function fence(){
    const a=await io.admission();
    check(a.state==='valid' && a.mode==='closed' && a.run===run && a.generation===generation);
  }
  await fence();
  const stops=io.stops();
  check(new Set(sessions).size===sessions.length && stops.length===sessions.length && sessions.every(id=>
    stops.filter(s=>s.session===id && /^[a-f0-9]{64}$/.test(s.receiptSha256)).length===1));
  const first=await io.census();
  check(first.boot && first.worker.pid>0 && first.worker.birth && first.processes.length===0);
  const censusSha256=digest(first),restartersSha256=await io.restarters();
  check(restartersSha256 && /^[a-f0-9]{64}$/.test(restartersSha256));
  await fence();
  check(censusSha256===digest(await io.census()));
  return {admissionGeneration:generation,stopReceiptsSha256:digest(stops),censusSha256,restartersSha256};
}

function readStops(record:RetainedSite):Stop[]{
  const {site,run,state}=record,machine=site.machine;
  const history=state.targets.find(t=>t.target===machine)?.history;
  check(history);
  return history.filter(row=>row.intent.step==='stop').map(row=>{
    const {intent,result}=row,session=intent.session;
    check(session && result?.kind==='success' && result.action===intent.action && result.session===session);
    const read=(name:string,limit=65536)=>privateBytes(artifactPath(site,run,intent.action,'act',name),limit);
    const request=parseRequest(read('request.json')),raw=read('receipt.json'),receipt=parseReceipt(raw);
    const saved=record.sessions.find(row=>row.home.sessionId===session);
    check(request.run===run && request.action===intent.action && request.target===machine && request.role==='act' && request.step==='stop' &&
      request.verb==='stop' && request.session===session && request.revision===row.revision && request.intentAt===row.intentAt &&
      request.ordinal===row.ordinal && request.nonce===row.nonce && request.inputsSha256===row.inputsSha256 &&
      request.specSha256===state.specSha256 && request.workerSha256===state.spec.workers[machine] &&
      receipt.machine===machine && receipt.boot===saved?.boot && receipt.role==='act' && receipt.nonce===row.nonce &&
      receipt.action===intent.action && receipt.run===run && receipt.workerSha256===request.workerSha256 && receipt.outcome==='success' &&
      receipt.effectSha256===result.digest && (!result.receiptSha256 || sha(raw)===result.receiptSha256));
    const claim=read('claim.json',1048576);
    check(sha(claim)===result.digest && receipt.artifacts.some(a=>a.name==='claim.json' && a.sha256===result.digest && a.bytes===claim.length));
    return {session,receiptSha256:sha(raw)};
  });
}

async function census(site:Site,run:string):Promise<Census>{
  const os=ledgerPlatform(process.platform),uid=process.getuid!();
  const table=parseWriterTable(await os.table()),self=await os.probe(process.pid);
  check(self && self.uid===uid && table.has(process.pid) && startedWorker(site,run,process.pid,self.birth));
  const processes:Census['processes'][number][]=[];
  for(const row of table.values()){
    check(row.uid===uid);
    if(row.pid!==process.pid && deployExecutable(row.command))processes.push({pid:row.pid,command:row.command});
  }
  return {boot:self.boot,worker:{pid:process.pid,birth:self.birth},processes};
}

export async function loaderExclusion(record:RetainedSite,site:Site,at:Stage['manifest']['from'],input:InstallInputs):Promise<LoaderExclusion>{
  const {state,run,sessions}=record,{prior,journal}=input.inhibition,generation=state.spec.generations[site.machine];
  check(at.run===run && site.machine===record.site.machine && site.root===record.site.root && input.strictness==='migration' && journal &&
    prior.from.run===run && journal.from.run===run && canonicalJson(input.route)===canonicalJson(record.managers.route));
  return observeLoaderExclusion(run,generation,sessions.map(row=>row.home.sessionId),{
    admission:()=>readAdmission(site.root),stops:()=>readStops(record),census:()=>census(site,run),
    async restarters(){
      const read=reserveObservation(site,at);
      requireMigrationRestarters(await checkLedgerInhibition(site,prior,journal,input.route,read));
      const data=privateBytes(artifactPath(site,run,read.action,read.slot,'inhibited.json'),4096);
      const saved=readRestarterInventory(site,prior.from,prior.artifact);
      check(data.equals(Buffer.from(canonicalJson({version:1,run,generation,prior:prior.artifact.sha256,...shellExclusion(saved)}))));
      return sha(data);
    },
  });
}
