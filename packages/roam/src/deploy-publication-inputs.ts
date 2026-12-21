import {lstatSync} from 'node:fs';
import {dirname} from 'node:path';
import type {SitePins} from './deploy-site';
import type {Approval} from './deploy-release';
import type {RetainedSite} from './deploy-site-record';
import {artifactPath,canonicalJson,type Site} from './deploy-wire';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {requireSite,sha} from './deploy-site-physical';
import {publicationRecordBytes} from './deploy-publication-record';

type PublicationInputs=Pick<SitePins,'approval'|'manifest'|'platforms'>;

/** Both endpoints derive the same private input slot. Keep manifest and
 * platform bytes verbatim, including any trailing newline covered by approval. */
export function publicationInputs(machine:Site['machine'],approval:Approval,manifest:Buffer,platforms:Buffer):PublicationInputs{
  const run=approval.attempt,bytes=Buffer.from(canonicalJson(approval));
  requireSite(machine===approval.hub || approval.peers.some(p=>p.uuid===machine),'publication-machine');
  const record=publicationRecordBytes(run,approval.archiveSha256,bytes,manifest,platforms);
  const action=sha(canonicalJson({kind:'publication-inputs',machine,run,record:sha(record)}));
  const ref=(name:string,data:Buffer)=>({from:{run,action,slot:'in' as const},artifact:{name,sha256:sha(data),bytes:data.length}});
  return {approval:ref('approval.json',bytes),manifest:ref('manifest.json',manifest),platforms:ref('platforms.json',platforms)};
}

export async function retainPublication(record:RetainedSite):Promise<PublicationInputs>{
  const {site,approved,manifest,approval,run}=record;
  await record.current();
  const bytes=Buffer.from(canonicalJson(approval)),platforms=Buffer.from(record.document<string>('platforms'));
  requireSite(approved.cut.mode==='apply' && run===approval.attempt && approved.cut.approval===sha(bytes) &&
    approval.archiveSha256===approved.archiveSha256,'publication-authority');
  const refs=publicationInputs(site.machine,approval,manifest,platforms);
  const data={approval:bytes,manifest,platforms};
  for(const key of ['approval','manifest','platforms'] as const){
    const {from,artifact}=refs[key],file=artifactPath(site,run,from.action,from.slot,artifact.name);
    if(key==='approval'){
      privateDirectory(dirname(dirname(file)));
      privateDirectory(dirname(file));
    }
    if(!lstatSync(file,{throwIfNoEntry:false}))publishEvidence(file,data[key]);
    requireSite(privateBytes(file,4*1048576).equals(data[key]),'publication-input-conflict');
  }
  await record.current();
  return refs;
}
