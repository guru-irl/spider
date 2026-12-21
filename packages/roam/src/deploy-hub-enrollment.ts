import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {privateBytes} from './fleet-observe';
import type {RetireScope} from './deploy-cut-approval';
import type {EnrollmentReader,SiteDocuments} from './deploy-hub-channel';
import type {OwnerDeployment} from './deploy-compose';
import type {TrialHeader} from './deploy-trial-compose';
import type {MigrationSpec} from './fleet-migration';
import type {HubJoin} from './deploy-hub-install';

export async function retainedSelection(root:string,pins:Pick<RetireScope,'expectSha256'|'protectSha256'>):Promise<{expect:Buffer;protect:Buffer}>{
  function read(digest:string,extension:string){
    if(!/^[a-f0-9]{64}$/.test(digest))throw Error('trial-selection-invalid');
    const data=privateBytes(join(root,'roam/deploy/cut-inputs',`${digest}.${extension}`),4*1048576);
    if(createHash('sha256').update(data).digest('hex')!==digest)throw Error('trial-selection-drift');
    return data;
  }
  return {expect:read(pins.expectSha256,'json'),protect:read(pins.protectSha256,'txt')};
}

// The serializer can check these fields but the collectors must also be
// available before a fresh trial can consume an approval.
export const snapshotRefusal:string='trial-snapshot-missing: '+[
  'managers.route.socket','managers.expected','managers.owner','roots','installed',
  'readiness.fixture','readiness.sha256','readiness.inspection','readiness.candidate',
  'readiness.newShim','readiness.newShimSha256','shim.mode',
].join(', ');

export const enrollmentReady:HubJoin['ready']=async (_root,operation)=>{
  if(operation==='trial') throw Error(snapshotRefusal);
  throw Error('driver-unavailable');
};

export type CurrentDocuments=(...args:Parameters<EnrollmentReader>)=>Promise<SiteDocuments['current']>;

// The existing snapshot proves space, PATH and generation only. It cannot
// establish the remaining immutable documents from the active jobs list.
export function snapshotDocuments(_root:string,_owner:OwnerDeployment,_header:TrialHeader,_current:CurrentDocuments):EnrollmentReader {
  throw Error(snapshotRefusal);
}

// The channel adds the retained scope, approval, manifest and snapshot sessions.
// Recheck the tree even when a supplier returns an otherwise complete document.
export function enrollmentReader(spec:MigrationSpec,read:EnrollmentReader):EnrollmentReader {
  return async (site,log)=>{
    const documents=await read(site,log);
    const installed=documents.approved.installed as {treeSha256?:unknown}|null;
    const expected=spec.cut.old[site.machine];
    if(!expected || installed?.treeSha256!==expected) throw Error('trial-installed-pin-mismatch');
    return documents;
  };
}
