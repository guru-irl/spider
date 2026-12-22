import {lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import type {Approval} from './deploy-release';
import {isMachineId} from './machine-id';
import type {RetainedCut} from './deploy-cut-approval';
import {canonicalJson,strictFleetJson} from './deploy-wire';
import {privateBytes} from './fleet-observe';

export const spentDigest=(value:unknown):string=>createHash('sha256').update(canonicalJson(value)).digest('hex');
export type SpentApproval={
  version:2;attempt:string;archiveSha256:string;releaseSha256:string;operation:'trial'|'migration';
  approvalSha256:string;cutSha256:string;cohortSha256:string;aliasesSha256:string;enrollmentSha256:string;
};
type BoundCut=Pick<RetainedCut,'cut'|'scope'|'context'>;

/** The attempt file is published exactly once by useDeployApproval. The
 * launcher also binds its digest to the active run before starting the owner. */
export function spentApproval(a:Approval,{cut,scope,context}:BoundCut,aliasesSha256:string,enrollmentSha256:string):SpentApproval {
  if(!isMachineId(a.attempt) || cut.attempt!==a.attempt || cut.approval!==spentDigest(a) || ![aliasesSha256,enrollmentSha256,cut.release].every(s=>/^[0-9a-f]{64}$/.test(s)))
    throw Error('approval-scope-mismatch');
  return {version:2,attempt:a.attempt,archiveSha256:a.archiveSha256,releaseSha256:cut.release,operation:cut.mode==='apply'?'migration':'trial',
    approvalSha256:cut.approval,cutSha256:spentDigest({version:1,approval:a,scope,context,cut}),cohortSha256:spentDigest(scope.cohort),aliasesSha256,enrollmentSha256};
}
export function checkSpent(value:unknown,a:Approval,bound:BoundCut):SpentApproval {
  const row=value as SpentApproval;
  if(!row || canonicalJson(row)!==canonicalJson(spentApproval(a,bound,row.aliasesSha256,row.enrollmentSha256)))
    throw Error('approval-scope-mismatch');
  return row;
}
export function readSpent(root:string,a:Approval,bound:BoundCut):SpentApproval {
  if(!isMachineId(a.attempt))throw Error('approval-invalid');
  const bytes=privateBytes(join(root,'roam/deploy/approval-attempts',`${a.attempt}.json`),4096);
  const row=checkSpent(strictFleetJson(bytes),a,bound);
  if(!bytes.equals(Buffer.from(canonicalJson(row))))throw Error('approval-invalid');
  return row;
}

/** An append-only terminal outcome, not a replacement for the immutable spend. */
export function failedLaunchPath(root:string,attempt:string):string {
  if(!isMachineId(attempt))throw Error('approval-invalid');
  return join(root,'roam/deploy/approval-attempts',`${attempt}.launch-failed.json`);
}
export function requireLaunchable(root:string,attempt:string):void {
  if(lstatSync(failedLaunchPath(root,attempt),{throwIfNoEntry:false}))throw Error('approval-consumed');
}
