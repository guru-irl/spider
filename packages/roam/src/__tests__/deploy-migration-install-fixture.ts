import {createHash} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {InstallInputs} from '../deploy-box';
import {canonicalJson,type Request,type Site} from '../deploy-wire';
import {inertNotice} from '../deploy-legacy-shim';
import type {RetainedSite} from '../deploy-site-record';
import type {MigrationInstall} from '../deploy-migration-install';

type FixtureState={revision:number;roots:{intent:{action:string;step:string;target?:string};result:null|{kind:string}}[];firstApply:{machine:string;ref:InstallInputs['node']}|null;progress:{converted:boolean;ready:boolean};
  targets:{history:{intent:{target:string;action:string;step:string};ordinal:number;nonce:string;revision:number;inputsSha256:string|null;result:null|{kind:string}}[]}[]};
export function applyFixture(site:Site,q:Request,base:InstallInputs,successor:Buffer):{
  inputs:InstallInputs;shim:string;bytes:Buffer;state:FixtureState;migration:MigrationInstall;calls():number;
}{
  const sha=(buf:Buffer)=>createHash('sha256').update(buf).digest('hex');
  const machine=site.machine,run=q.run,bytes=inertNotice(run),shim=join(site.agentDir,'extensions/spider.ts');
  writeFileSync(shim,bytes,{mode:0o600});
  const inputs:InstallInputs={...base,strictness:'migration'};
  const raw=Buffer.from(canonicalJson({version:1,publication:inputs}));
  const slot=join(site.runDir,run,q.action,'inputs');mkdirSync(slot,{mode:0o700});
  writeFileSync(join(slot,'inputs.json'),raw,{mode:0o600});q.inputsSha256=sha(raw);
  const from={run,action:'e'.repeat(64),slot:'act'},art=join(site.runDir,run,from.action,from.slot);
  mkdirSync(art,{recursive:true,mode:0o700});writeFileSync(join(art,'successor.ts'),successor,{mode:0o600});
  const next={from,artifact:{name:'successor.ts',bytes:successor.length,sha256:sha(successor)}};
  const spec={run,hub:machine,cut:{mode:'apply',id:'ledger-v15',attempt:run,old:{[machine]:inputs.before.tree}},workers:{[machine]:q.workerSha256},archiveSha256:inputs.archiveSha256};
  const parent='f'.repeat(64),firstApply={machine,ref:base.node};
  const state={spec,events:[],specSha256:q.specSha256,revision:q.revision,outcome:'active',firstApply,applyIntent:{firstApply:firstApply.ref,child:{target:machine,parent}},
    roots:[{intent:{action:parent,step:'convert'},result:{kind:'success'}}],progress:{converted:true,ready:false},
    children:['db:apply','db:committed'].map(verb=>({step:'convert',parent,verb,target:machine,document:firstApply,result:{outcome:'success'}})),
    targets:[{target:machine,history:[{intent:{target:machine,action:q.action,step:'install'},revision:q.revision,ordinal:q.ordinal,nonce:q.nonce,inputsSha256:q.inputsSha256,result:null}]}]};
  const record={site,run,state,approved:spec,snapshot:{loaderSha256:inputs.before.shim},async current(){return structuredClone(state);}} as unknown as RetainedSite;
  let calls=0;
  const migration:MigrationInstall={record,publication:{async prior(){return {tree:inputs.priorTree,sha:inputs.before.tree,path:site.root};},
    async inert(){return {bytes,sha256:sha(bytes),successor:next};},async beforePublish(){calls++;}}};
  return {inputs,shim,bytes,state,migration,calls:()=>calls};
}
