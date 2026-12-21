import {lstatSync} from 'node:fs';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import type {RetainedSite} from './deploy-site-record';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve} from 'node:path';
// @ts-expect-error The shim is an executable JavaScript build helper.
import {extensionShim} from '../../../scripts/extension-shim.mjs';
import {readEmbeddedBoxPiPin} from '../../../scripts/build-id.mjs';
import {generatePinnedShim,expectedJobDefinitions,localReplacementFiles} from './deploy-box';
import {boxLauncher} from './deploy-box-driver';
import {hubServiceLabel} from './launchd';
import {servicePi} from './deploy-preflight';
import {publicationInputs} from './deploy-publication-inputs';
import {publicationMarkerBytes,publicationRecordBytes,publishedMarkerPath} from './deploy-publication-record';
import type {Approval} from './deploy-release';
import type {SitePins} from './deploy-site';
import {installedBytes,sha} from './deploy-site-physical';
import {artifactPath,canonicalJson,strictFleetJson,type Site,type Job,type Stage} from './deploy-wire';

type LaunchPin=SitePins['pi'];
export type PublicationFacts={home:string;directory:string;pi:LaunchPin;piVersion:string;serviceSha256:string;
  pointer:string|null;link:string|null;launcher:string|null};
type Source={publication?:PublicationFacts;priorGeneration?:number;loaderSha256:string;jobs:readonly Job[];
  installed:{packageDir:string;treeSha256:string}};
export type PublicationPins=Omit<SitePins,'stage'|'priorGeneration'|'preflight'>;
const digest=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
const path=(v:unknown)=>typeof v==='string' && isAbsolute(v) && v!=='/' && resolve(v)===v && !/[\x00-\x1f\x7f]/.test(v);
const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
function check(ok:unknown):asserts ok {if(!ok)throw Error('snapshot-publication');}
export function checkPublicationFacts(value:unknown):asserts value is PublicationFacts {
  const v=value as PublicationFacts;
  check(v && Object.keys(v).sort().join()==='directory,home,launcher,link,pi,piVersion,pointer,serviceSha256' &&
    path(v.home) && path(v.directory) && v.pi && Object.keys(v.pi).sort().join()==='path,sha256' && path(v.pi.path) && digest(v.pi.sha256) &&
    typeof v.piVersion==='string' && /^\d+\.\d+\.\d+$/.test(v.piVersion) && digest(v.serviceSha256) &&
    [v.pointer,v.link,v.launcher].every(pin=>pin===null || digest(pin)));
}
function layout(site:Site,stage:Stage,prior:string,jobs:readonly Job[],home:string,directory:string){
  const box=site.role==='box',archive=stage.archiveSha256,job=jobs[0];
  check(jobs.length===1 && path(prior) && digest(archive) && path(home) && path(directory));
  const old=/^(\/.*)\/spider-releases\/([a-f0-9]{64})\/node_modules\/@guru-irl\/spider$/.exec(prior);
  const stable=join(home,'.local/share/spider');
  check(box?old && path(old[1]) && old[2]!==archive && job.mode==='supervisor-v0' && job.label==='spider-roam-supervisor-v0.service':
    prior===stable && job.mode==='hub-v0' && job.label===hubServiceLabel(site.root,'v0') && directory===join(home,'Library/LaunchAgents'));
  const prefix=box?old![1]:join(home,'.local');
  const installedRoot=box?join(prefix,'spider-releases',archive,'node_modules/@guru-irl/spider'):join(dirname(stable),`.spider-${archive}`);
  const service=join(directory,box?job.label:`${job.label}.plist`),link=join(prefix,'bin/spider');
  const program=box?join(installedRoot,'dist/roam/supervisor.mjs'):join(stable,'dist/roam/cli.mjs');
  const cli=join(installedRoot,'dist/roam/cli.mjs');
  return {box,job,prefix,installedRoot,link,program,cli,service,launcher:box?join(home,'bin/pi'):cli,
    pointer:box?join(site.root,'roam/active-release.json'):publishedMarkerPath(site),bundle:join(box?installedRoot:stable,'dist/extension.js')};
}

/** Capture only names and hashes, never service definitions or environment values. */
export async function observePublicationFiles(site:Site,stage:Stage,prior:string,jobs:readonly Job[],directory:string,
    pi:LaunchPin,piVersion:string):Promise<PublicationFacts>{
  const home=homedir(),paths=layout(site,stage,prior,jobs,home,directory);
  const files=localReplacementFiles({pointer:{path:paths.pointer,kind:'file',mode:0o600},link:{path:paths.link,kind:'symlink'},
    launcher:{path:paths.launcher,kind:'file',mode:0o700,priorModes:[0o700,0o755]}});
  const read=async(name:string)=>{const raw=await files.read(name);return raw===null?null:Buffer.from(raw,'base64');};
  const pointer=await read('pointer'),link=await read('link'),launcher=paths.box?await read('launcher'):null;
  if(paths.box)check(pointer && strictFleetJson(pointer)===prior);
  else check(!pointer && link && resolve(dirname(paths.link),link.toString())===paths.program);
  const [expected]=await expectedJobDefinitions(site,jobs,stage,{async definition(){return installedBytes(paths.service,131072).toString();},
    async program(){return paths.program;}});
  check(paths.box || expected.job.definitionSha256===paths.job.definitionSha256);
  const facts={home,directory,pi,piVersion,serviceSha256:expected.job.definitionSha256,
    pointer:pointer && sha(pointer),link:link && sha(link),launcher:launcher && sha(launcher)};
  checkPublicationFacts(facts);
  return facts;
}
export async function capturePublication(site:Site,stage:Stage,prior:string,jobs:readonly Job[],directory:string):Promise<PublicationFacts>{
  const cli=join(site.root,'roam/deploy/staged',stage.archiveSha256,'package/dist/roam/cli-main.mjs');
  const version=readEmbeddedBoxPiPin(installedBytes(cli).toString());check(version);
  const pi=servicePi(site,jobs,version);
  return observePublicationFiles(site,stage,prior,jobs,directory,{path:pi,sha256:sha(installedBytes(pi))},version);
}

/** No reads of the old installation here: a resumed owner can be past the rename. */
export function publicationPins(site:Site,stage:Stage,approval:Approval,manifest:Buffer,platforms:Buffer,facts:Source,piVersion:string):PublicationPins {
  const {publication:p,installed:old,priorGeneration}=facts;
  checkPublicationFacts(p);
  check(p.piVersion===piVersion && stage.archiveSha256===approval.archiveSha256 && stage.manifest.from.run===approval.attempt &&
    stage.manifest.from.slot==='in' && stage.workerSha256===stage.manifest.artifact.sha256 && priorGeneration!==undefined &&
    Number.isSafeInteger(priorGeneration) && priorGeneration>=0 && Number.isSafeInteger(priorGeneration+2) && digest(old.treeSha256) && digest(facts.loaderSha256));
  const paths=layout(site,stage,old.packageDir,facts.jobs,p.home,p.directory);
  check(paths.box?p.pointer!==null:p.pointer===null && p.link!==null && p.launcher===null && p.serviceSha256===paths.job.definitionSha256);
  const refs=publicationInputs(site.machine,approval,manifest,platforms);
  const entries=(strictFleetJson(manifest) as {entries:{path:string;sha256:string}[]}).entries;
  function file(name:string){
    const rows=entries.filter(e=>e.path===name);check(rows.length===1 && digest(rows[0].sha256));return rows[0].sha256;
  }
  const pointer=paths.box?encode(paths.installedRoot):publicationMarkerBytes(site,paths.installedRoot,
    publicationRecordBytes(approval.attempt,approval.archiveSha256,encode(approval),manifest,platforms));
  const launcher=paths.box?sha(boxLauncher(site.agentDir,site.root,join(paths.prefix,'bin/pi'),stage.node.path)):file('dist/roam/cli.mjs');
  const node=encode(stage.node),generation=priorGeneration+2;
  return {...refs,node:{from:{...stage.manifest.from,slot:'act'},artifact:{name:'node.json',bytes:node.length,sha256:sha(node)}},
    before:{tree:old.treeSha256,shim:facts.loaderSha256,unit:paths.job.definitionSha256,pointer:p.pointer,link:p.link,launcher:p.launcher},
    installed:{installedRoot:paths.installedRoot,piVersion,pointer:{path:paths.pointer,sha256:sha(pointer)},
      launcher:{path:paths.launcher,sha256:launcher},service:{path:paths.service,sha256:p.serviceSha256},cli:{path:paths.box?paths.cli:paths.link},
      shim:{path:join(site.agentDir,'extensions/spider.ts'),sha256:sha(extensionShim(paths.bundle))}},
    pi:p.pi,brokerSha256:file('dist/intercom/broker.mjs'),servicesGeneration:generation,rosterGeneration:generation,normalGeneration:generation};
}

/** Only the stage actor issues a Node pin. The bootstrap input alone is not
 * evidence that this machine actually checked the approved executable. */
export function workerPublicationStage(record:RetainedSite):Stage {
  const {site,approved,run,snapshot}=record,{machine}=site;
  const from=approved.bootstrap[machine],workerSha256=approved.workers[machine];
  check(approved.cut.mode==='apply' && from.run===run && from.slot==='in' && approved.run===run);
  const tree=privateBytes(artifactPath(site,run,from.action,'in','tree.json'),4*1024*1024);
  if(sha(tree)!==workerSha256)throw Error('publication-tree');
  const node={path:snapshot.staticInspection.node,sha256:snapshot.staticInspection.nodeSha256};
  if(!privateBytes(artifactPath(site,run,from.action,'act','node.json'),8192).equals(encode(node)) ||
    node.path!==approved.cut.helper[machine].nodePath)throw Error('publication-node');
  return {archiveSha256:approved.archiveSha256,workerSha256,node,
    manifest:{from,artifact:{name:'tree.json',sha256:workerSha256,bytes:tree.length}}};
}

type SuccessorSource={site:Site;stage:Stage;approval:Approval;manifest:Buffer;platforms:Buffer;facts:Source};
export function successorSource(record:RetainedSite):SuccessorSource {
  const {site,approval,manifest,snapshot:facts}=record;
  return {site,stage:workerPublicationStage(record),approval,manifest,facts,platforms:Buffer.from(record.document<string>('platforms'))};
}
function successor(source:SuccessorSource){
  const {site,stage,approval,manifest,platforms,facts}=source,p=facts.publication;
  checkPublicationFacts(p);
  const pins=publicationPins(site,stage,approval,manifest,platforms,facts,p.piVersion);
  const {from}=pins.approval,name='successor.ts',file=artifactPath(site,from.run,from.action,from.slot,name);
  const {bundle}=layout(site,stage,facts.installed.packageDir,facts.jobs,p.home,p.directory);
  return {from,name,file,bundle,expected:pins.installed.shim.sha256};
}
export function readSuccessor(source:SuccessorSource):Stage['manifest']{
  const {from,name,file,expected}=successor(source),bytes=privateBytes(file,256*1024);
  if(sha(bytes)!==expected)throw Error('publication-shim');
  return {from,artifact:{name,sha256:expected,bytes:bytes.length}};
}
export async function retainSuccessor(source:SuccessorSource,generate:typeof generatePinnedShim=generatePinnedShim):Promise<Stage['manifest']>{
  const {file,bundle,expected}=successor(source);
  if(!lstatSync(file,{throwIfNoEntry:false})){
    const data=await generate(source.site,source.stage,bundle,expected);
    if(data.length>256*1024 || sha(data)!==expected)throw Error('publication-shim');
    privateDirectory(dirname(dirname(file)));privateDirectory(dirname(file));
    publishEvidence(file,data);
  }
  return readSuccessor(source);
}
