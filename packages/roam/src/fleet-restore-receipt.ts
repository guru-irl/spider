import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { capturedObservation, privateBytes } from './fleet-observe';
import { verifyReceipt } from './fleet-evidence';
import { canonicalJson, encodeRequest, parseReceipt, strictFleetJson, type Request, type WireReceipt } from './deploy-wire';
import { workerFor, type CompatibleSpec, type Entry, type FleetEvent, type TargetState } from './fleet-record';

const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function requireProof(ok:unknown):asserts ok {if (!ok) throw Error('receipt-invalid');}
function readArtifacts(directory:string,action:string,slot:string,receipt:WireReceipt):void {
  requireProof(receipt.artifacts.length>0 && receipt.artifacts.length<=512 && receipt.artifacts.some(a=>a.name===(receipt.role==='act'?'claim.json':'observation.json')) &&
    receipt.artifacts.reduce((sum,a)=>sum+a.bytes,0)<=64*1048576 && new Set(receipt.artifacts.map(a=>a.name)).size===receipt.artifacts.length);
  for (const artifact of receipt.artifacts) {
    requireProof(artifact.bytes<=1048576);
    const bytes=privateBytes(join(directory,'evidence',action,slot,artifact.name),1048576);
    requireProof(bytes.length===artifact.bytes && hash(bytes)===artifact.sha256);
  }
}

/** A successful restore is replayable only while its independently verified receipts remain intact. */
export function verifyRestoreReceipt(directory:string,spec:CompatibleSpec,specSha256:string,target:TargetState,entry:Entry,
  event:Extract<FleetEvent,{kind:'success'}>,at:number):boolean {
  try {
    requireProof(entry.restoreOf && event.receiptSha256 && (!entry.result || entry.result.kind==='observe') && event.target===target.target && event.action===entry.intent.action);
    const run={directory,spec,specSha256,targets:[target]};
    const q:Request={version:1,run:spec.run,parent:spec.run,...entry.intent,verb:'resume',role:'act',nonce:entry.nonce,
      ordinal:entry.ordinal,revision:entry.revision,intentAt:entry.intentAt,specSha256,workerSha256:workerFor(run,target.target),
      inputsSha256:entry.inputsSha256 ?? null,input:{name:'spec.json',sha256:specSha256,bytes:Buffer.byteLength(canonicalJson(spec))}};
    requireProof(privateBytes(join(directory,'outbox',`${q.action}.json`),65536).equals(encodeRequest(q)));
    const actBytes=privateBytes(join(directory,'evidence',q.action,'act','_receipt'),65536), act=parseReceipt(actBytes);
    requireProof(hash(actBytes)===event.receiptSha256 && act.run===q.run && act.action===q.action && act.machine===q.target &&
      act.role==='act' && act.nonce===q.nonce && act.workerSha256===q.workerSha256 && act.outcome==='success' && act.effectSha256===event.digest);
    readArtifacts(directory,q.action,'act',act);
    const observation=capturedObservation(directory,q,at), slot=`observe-${observation.job.replaceAll('-','')}`;
    const readBytes=privateBytes(join(directory,'evidence',q.action,slot,'_receipt'),65536), read=parseReceipt(readBytes);
    requireProof(read.run===q.run && read.action===q.action && read.machine===q.target && read.role==='observe' && read.nonce===observation.job &&
      read.nonce!==q.nonce && read.workerSha256===q.workerSha256 && read.boot===act.boot && read.outcome==='success' && read.effectSha256===act.effectSha256);
    readArtifacts(directory,q.action,slot,read);
    const proof=strictFleetJson(privateBytes(join(directory,'inbox',`${observation.job}.proof`),4096)) as Record<string,unknown>;
    const capture=privateBytes(join(directory,'observations',q.action,`${observation.job}.capture`),1048576);
    requireProof(proof && Object.keys(proof).sort().join(',')==='capture,claim,effect,observation,read' && proof.claim===event.receiptSha256 &&
      proof.read===hash(readBytes) && proof.capture===hash(capture) && proof.effect===event.digest && proof.observation===observation.digest);
    const verified=verifyReceipt(run,{target:q.target,action:q.action,reference:`${q.target}.${q.action}.json`},observation,undefined,at);
    return verified.kind==='success' && verified.digest===event.digest;
  } catch {return false;}
}
