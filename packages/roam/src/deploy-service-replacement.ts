import {lstatSync} from 'node:fs';
import {privateBytes} from './fleet-observe';
import {requireConverted} from './deploy-migration-install';
import {parseInstallInputs} from './deploy-box';
import {parseReplacements} from './deploy-replacements';
import {requireSite,sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';
import {artifactPath,canonicalJson,strictFleetJson} from './deploy-wire';

type Replacement={label:string;prior:string;successor:string};
/** Only the boxed supervisor moves to a new path. Prove that particular
 * transition before comparing the same physical switch to its old grant. */
export function installedService(record:RetainedSite):Replacement|undefined {
  const {snapshot,site,state,run}=record,planned=snapshot.publication;
  if(!planned || site.role!=='box')return;
  const target=site.machine,installs=state.targets.find(t=>t.target===target)?.history.filter(row=>row.intent.step==='install');
  const entry=installs?.at(-1);
  if(!entry)return;
  requireConverted(state,target);
  const action=entry.intent.action,from={run,action,slot:'act'};
  const file=(name:string)=>artifactPath(site,run,action,from.slot,name);
  if(entry.result?.kind!=='success' && !lstatSync(file('publication.json'),{throwIfNoEntry:false}))return;
  const raw=privateBytes(artifactPath(site,run,action,'inputs','inputs.json'),1048576);
  requireSite(sha(raw)===entry.inputsSha256,'manager-inputs');
  const {publication}=strictFleetJson(raw) as {publication:unknown},inputs=parseInstallInputs(publication);
  const [prior]=snapshot.jobs;
  requireSite(snapshot.jobs.length===1 && prior.mode==='supervisor-v0' && prior.label==='spider-roam-supervisor-v0.service' &&
    inputs.strictness==='migration' && inputs.before.unit===prior.definitionSha256 && inputs.archiveSha256===state.spec.archiveSha256 &&
    inputs.before.tree===state.spec.cut.old[target] && inputs.stage.artifact.sha256===state.spec.workers[target],'manager-install');
  const ref=(name:string,data:Buffer)=>({from,artifact:{name,bytes:data.length,sha256:sha(data)}});
  const journal=privateBytes(file('replacement.json'),1048576),jobs=privateBytes(file('replacements.json'),1048576);
  const claim=privateBytes(file('publication.json'),1048576),{recordSha256}=strictFleetJson(claim) as {recordSha256:string};
  requireSite(/^[a-f0-9]{64}$/.test(recordSha256) && claim.equals(Buffer.from(canonicalJson({version:1,run,action,target,
    archiveSha256:inputs.archiveSha256,workerSha256:state.spec.workers[target],recordSha256,priorTreeSha256:inputs.before.tree,
    journal:ref('replacement.json',journal),replacements:ref('replacements.json',jobs)}))),'manager-publication');
  const {replacements}=parseReplacements(jobs,run,action),row=replacements[0];
  requireSite(replacements.length===1 && row.kind==='systemd-service' && row.id===prior.label &&
    row.priorSha256===prior.definitionSha256 && row.newSha256===planned.serviceSha256,'manager-replacement');
  return {label:row.id,prior:row.priorSha256,successor:row.newSha256};
}
