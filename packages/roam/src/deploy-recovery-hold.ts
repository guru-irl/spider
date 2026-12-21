import {timerHold} from './deploy-restarter-check';
import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {canonicalJson,strictFleetJson} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
import type {MigrationState} from './fleet-migration';

const reasons=new Set(['keep-recovery-unavailable','manager-recovery-after-latch','manager-recovery-unavailable',
  'manager-recovery-unproven','pause-recovery-incomplete','pause-recovery-unverified','shim-recovery-unproven','admission-recovery-unproven']);
const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
function eligible(state:MigrationState):boolean {
  return (state.outcome==='active' || state.outcome==='blocked') && state.targets.some(target=>target.history.some(entry=>
    entry.intent.step==='pause' && entry.result?.kind!=='success' && entry.result?.kind!=='unpublished'));
}
function path(state:MigrationState):string {return join(state.directory,`recovery-hold-${state.revision}.json`);}

/** A hold is diagnostic and keeps the original run fenced for explicit resumption. */
export function readRecoveryHold(state:MigrationState):string|null {
  if(!eligible(state) || !lstatSync(path(state),{throwIfNoEntry:false}))return null;
  try {
    const bytes=privateBytes(path(state),4096),row=strictFleetJson(bytes) as {specSha256:string;revision:number;reason:string};
    if(row.specSha256!==state.specSha256 || row.revision!==state.revision || !(reasons.has(row.reason) || timerHold(row.reason)) ||
      !bytes.equals(encode({specSha256:state.specSha256,revision:state.revision,reason:row.reason})))throw Error('invalid');
    return row.reason;
  } catch {throw Error('recovery-hold-invalid');}
}
export function persistRecoveryHold(state:MigrationState,error:unknown):void {
  if(!eligible(state))return;
  const known=error instanceof Error && (reasons.has(error.message) || timerHold(error.message)) ? error.message : null;
  const failed=state.targets.some(target=>target.history.some(entry=>entry.intent.step==='pause' && entry.result?.kind==='failed'));
  const reason=known ?? (failed?'pause-recovery-unverified':null);
  if(!reason)return;
  const data=encode({specSha256:state.specSha256,revision:state.revision,reason}),file=path(state);
  if(!lstatSync(file,{throwIfNoEntry:false}))publishEvidence(file,data);
  if(!privateBytes(file,4096).equals(data))throw Error('recovery-hold-conflict');
}
